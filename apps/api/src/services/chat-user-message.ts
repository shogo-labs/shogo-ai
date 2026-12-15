// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Write the person's message before the turn starts (SHO-274).
 *
 * The send path used to persist the user row from a *separate* client POST that
 * nothing awaited, so a process that died right after Send — or a client that
 * was closed while that POST was in flight — left the agent with a turn and the
 * transcript with no question in it. The chat POST carries the same message id
 * the client's bubble already has (`messageId`, from the AI SDK), so the route
 * can write the row itself and wait for the commit before it proxies.
 *
 * That also removes the guesswork on the client: the bubble's id *is* the row
 * id, so nothing has to match a just-sent row back to a bubble by its text.
 */
import { prisma } from '../lib/prisma'
import { bumpChatSessionActivity } from '../generated/chat-message.hooks'
import { trackChatMessageEvent, type ChatSurface } from '../lib/product-events'

interface UiPart {
  type?: string
  text?: string
  [key: string]: unknown
}

interface UiMessage {
  id?: string
  role?: string
  content?: unknown
  parts?: unknown
}

/** The text of a message, from its parts or a plain `content` string. */
function messageText(message: UiMessage): string {
  if (Array.isArray(message.parts)) {
    return (message.parts as UiPart[])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('')
  }
  return typeof message.content === 'string' ? message.content : ''
}

/**
 * The turn's conversions: `Activated`, `Engaged`, `Returned` (SHO-635, SHO-708).
 *
 * Hooked here — the one place a person's chat turn is written, in both
 * project-chat and workspace-chat — rather than in each route, so a new chat
 * surface gets them for free. Fire-and-forget: a turn must never wait on an ad
 * vendor, and each reporter keeps its own exactly-once promise.
 */
function reportTurnConversions(
  options: PersistUserMessageOptions,
  messageOrigin: MessageOrigin,
) {
  if (!options.userId) return
  void import('../lib/turn-conversions')
    .then(({ reportTurnConversions: report }) =>
      report({
        userId: options.userId as string,
        messageOrigin,
        sourceUrl: options.sourceUrl ?? null,
        clientIp: options.clientIp ?? null,
        userAgent: options.userAgent ?? null,
      }),
    )
    .catch(() => {})
}

/**
 * Everything a newly written turn reports: the Meta conversions above and the
 * `chat_message_sent` product event. Only a *created* row gets here, so a
 * retried or reconnected POST of the same message is not counted twice.
 */
function reportTurnWritten(
  options: PersistUserMessageOptions,
  messageOrigin: MessageOrigin,
) {
  reportTurnConversions(options, messageOrigin)
  if (!options.userId || !options.surface) return
  void trackChatMessageEvent(options.userId, {
    surface: options.surface,
    typed: messageOrigin === 'typed',
    projectId: options.projectId ?? null,
  })
}

/** The message the turn is about: the one the client named, else the last user. */
function findUserMessage(body: Record<string, unknown>): UiMessage | null {
  const messages = Array.isArray(body.messages) ? (body.messages as UiMessage[]) : []
  const wanted = typeof body.messageId === 'string' ? body.messageId : null
  if (wanted) {
    const named = messages.find((message) => message?.id === wanted)
    if (named && named.role === 'user') return named
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return messages[i]
  }
  return null
}

export interface PersistUserMessageResult {
  /** Row id written (or already present). Null when the body had no user message. */
  id: string | null
  /** True when this call created the row; false when it was already there. */
  created: boolean
}

/**
 * How the app produced the message: `'auto'` when it sent the turn on the
 * person's behalf (onboarding build brief, marketplace install message).
 *
 * Missing or anything else is `'typed'`, so a client that predates SHO-708 keeps
 * today's behaviour of counting every turn.
 */
export type MessageOrigin = 'typed' | 'auto'

export interface PersistUserMessageOptions {
  /** The signed-in person whose turn this is, when the caller knows it. */
  userId?: string | null
  /** The turn request's IP and user agent, forwarded to Meta unhashed. */
  clientIp?: string | null
  userAgent?: string | null
  /**
   * The page this turn came from (`event_source_url`), resolved once by the
   * route in `resolveConversionSourceUrl` (SHO-708).
   */
  sourceUrl?: string | null
  /**
   * The model the person had picked when they sent, recorded on their own row.
   *
   * Their row is the pick, not the run: a run may be downgraded (or routed by
   * Auto), and stamping that on the question would rewrite the picker on every
   * reply (SHO-497). The assistant row keeps the model that actually ran.
   */
  model?: string | null
  /**
   * Which chat wrote the turn, for `chat_message_sent`. Without it the product
   * event is not sent (a caller that is not a person's chat).
   */
  surface?: ChatSurface
  /** The project the turn is about, on project chat. */
  projectId?: string | null
}

/**
 * Upsert the user message for this turn and wait for the commit.
 *
 * Idempotent by construction: the id comes from the client, so a retried POST
 * (or a reconnect that replays the same body) updates nothing instead of
 * appending a second copy of the question.
 *
 * Never throws. A database that is down must not swallow the person's turn —
 * the caller logs and streams anyway, and the runtime still has the message in
 * the request body, so the agent can answer; only the durable copy is missing.
 */
export async function persistUserMessageForTurn(
  sessionId: string | null | undefined,
  body: Record<string, unknown>,
  options: PersistUserMessageOptions = {},
): Promise<PersistUserMessageResult> {
  if (!sessionId) return { id: null, created: false }
  const message = findUserMessage(body)
  if (!message) return { id: null, created: false }

  const id = typeof message.id === 'string' && message.id ? message.id : null
  if (!id) return { id: null, created: false }

  const content = messageText(message).trim()
  const parts = Array.isArray(message.parts) ? JSON.stringify(message.parts) : null
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null
  // Anything but the one known value is a typed message: an older client sends
  // no `messageOrigin` at all, and it must keep today's behaviour.
  const messageOrigin: MessageOrigin = body.messageOrigin === 'auto' ? 'auto' : 'typed'

  try {
    const existing = await prisma.chatMessage.findUnique({ where: { id }, select: { sessionId: true } })
    // Already written by an earlier attempt (or a retry of this same send).
    if (existing && existing.sessionId === sessionId) return { id, created: false }
    // Same id, another session: a collision, so this message needs its own row.
    if (existing) return createWithFreshId(sessionId, content, parts, model, options, messageOrigin)
    await prisma.chatMessage.create({
      data: {
        id,
        sessionId,
        role: 'user',
        content,
        ...(parts ? { parts } : {}),
        ...(model ? { model } : {}),
      },
    })
    // Same side effect the generated create route's `afterCreate` runs, so the
    // history sidebar and project row still move on a send (SHO-190).
    await bumpChatSessionActivity({ sessionId }, { prisma } as any).catch(() => {})
    reportTurnWritten(options, messageOrigin)
    return { id, created: true }
  } catch (error: any) {
    // P2002: a concurrent attempt (the same send retried, or a reconnect) won
    // the insert. The row is exactly what this call would have written — unless
    // the id it claimed belongs to another session, in which case it is a
    // collision and this message still needs a row of its own.
    if (error?.code === 'P2002') {
      const existing = await prisma.chatMessage
        .findUnique({ where: { id }, select: { sessionId: true } })
        .catch(() => null)
      if (!existing || existing.sessionId === sessionId) return { id, created: false }
      return createWithFreshId(sessionId, content, parts, model, options, messageOrigin)
    }
    console.warn(
      `[ChatUserMessage] USER ROW WRITE FAILED session=${sessionId} id=${id}:`,
      error?.message ?? error,
    )
    return { id: null, created: false }
  }
}

/** Last resort after an id collision: let the database mint the row's id. */
async function createWithFreshId(
  sessionId: string,
  content: string,
  parts: string | null,
  model: string | null = null,
  options: PersistUserMessageOptions = {},
  messageOrigin: MessageOrigin = 'typed',
): Promise<PersistUserMessageResult> {
  try {
    const row = await prisma.chatMessage.create({
      data: { sessionId, role: 'user', content, ...(parts ? { parts } : {}), ...(model ? { model } : {}) },
      select: { id: true },
    })
    await bumpChatSessionActivity({ sessionId }, { prisma } as any).catch(() => {})
    reportTurnWritten(options, messageOrigin)
    return { id: row.id, created: true }
  } catch (error: any) {
    console.warn(`[ChatUserMessage] USER ROW WRITE FAILED session=${sessionId}:`, error?.message ?? error)
    return { id: null, created: false }
  }
}
