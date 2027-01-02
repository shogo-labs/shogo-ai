// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Chat forks in progress, kept outside the chat that started them.
 *
 * A fork request can wait a long time (a busy server, or no free connection to
 * it), and people leave the chat meanwhile. Held in the panel, the result was
 * lost with it: the fork existed but nothing said so. Here it always ends in
 * a notice (`ChatForkNotices`) and a refresh of every list that can show it.
 */
import { chatSessionEvents } from './chat-session-events'

/** `opened`: the screen switched to it. `ready`: made, but the person had moved on. */
export type ChatForkStatus = 'preparing' | 'opened' | 'ready' | 'failed'

export interface ChatFork {
  id: string
  status: ChatForkStatus
  /** The new chat, once the server has made it. */
  sessionId: string | null
  /** The project to open the fork in; null opens it in the workspace agent chat. */
  projectId: string | null
  /** What to tell the person when it failed. */
  problem: string | null
  /** False when asking again for the same message cannot work. */
  canRetry: boolean
}

export interface StartChatForkInput {
  sourceSessionId: string
  messageId: string
  projectId?: string | null
  workspaceId?: string | null
  /** `contextId` is the project the fork belongs to. Older servers do not send it. */
  request: () => Promise<{ sessionId: string; contextId?: string | null }>
  /** Switch to the fork if its source is still on screen. Returns whether it did. */
  open: (sessionId: string) => boolean
}

type Listener = (fork: ChatFork) => void

const listeners = new Set<Listener>()
const inputs = new Map<string, StartChatForkInput>()
const running = new Map<string, Promise<void>>()

export function subscribeChatForks(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function describeForkFailure(error: unknown): { problem: string; canRetry: boolean } {
  const status = (error as { status?: unknown } | null)?.status
  const code = (error as { details?: { error?: { code?: unknown } } } | null)?.details?.error?.code
  if (code === 'attachment_copy_failed') {
    return { problem: "One of this chat's files couldn't be copied.", canRetry: true }
  }
  // A reply that just finished shows a temporary id until its saved row loads.
  if (status === 404) {
    return {
      problem: 'This reply may still be saving. Wait a moment, then click Fork again.',
      canRetry: false,
    }
  }
  return {
    problem:
      typeof status === 'number'
        ? 'Something went wrong on our side. Check your chat list before trying again: it may still appear.'
        : 'The connection was lost. Check your chat list before trying again: it may still appear.',
    canRetry: true,
  }
}

/**
 * Fork a chat. Asking again for the same message while it is running joins the
 * first request, so a second click never makes a second copy.
 */
export function startChatFork(input: StartChatForkInput): Promise<void> {
  const id = `${input.sourceSessionId}:${input.messageId}`
  const existing = running.get(id)
  // A remounted panel passes a fresh `open`; the old one points at a screen that is gone.
  inputs.set(id, input)
  if (existing) return existing
  const promise = run(id).finally(() => running.delete(id))
  running.set(id, promise)
  return promise
}

export function retryChatFork(id: string): Promise<void> {
  const input = inputs.get(id)
  return input ? startChatFork(input) : Promise.resolve()
}

async function run(id: string): Promise<void> {
  const first = inputs.get(id)!
  const publish = (change: Partial<ChatFork> & { status: ChatForkStatus }) => {
    const fork: ChatFork = {
      id,
      sessionId: null,
      projectId: first.projectId ?? null,
      problem: null,
      canRetry: false,
      ...change,
    }
    listeners.forEach((listener) => listener(fork))
  }

  // Both ids: the screen and the fork's own list can differ. A workspace chat
  // can be open on a project screen, and a project's chat on the workspace one.
  const lists = {
    ...(first.projectId ? { projectId: first.projectId } : {}),
    ...(first.workspaceId ? { workspaceId: first.workspaceId } : {}),
  }

  publish({ status: 'preparing' })
  let made: Awaited<ReturnType<StartChatForkInput['request']>>
  try {
    made = await first.request()
  } catch (error) {
    console.error('[chat-forks] Failed to fork conversation:', error)
    // No answer is not proof of no fork: a slow remote computer can finish it
    // after the request gave up.
    chatSessionEvents.emit({ ...lists, refresh: true })
    publish({ status: 'failed', ...describeForkFailure(error) })
    return
  }

  const latest = inputs.get(id) ?? first
  inputs.delete(id)
  const { sessionId } = made
  const home = made.contextId === undefined ? (first.projectId ?? null) : made.contextId
  const opened = latest.open(sessionId)
  chatSessionEvents.emit({
    ...lists,
    ...(opened ? { activeSessionId: sessionId } : {}),
    refresh: true,
  })
  if (home && home !== first.projectId) {
    chatSessionEvents.emit({ projectId: home, refresh: true })
  }
  publish({
    status: opened ? 'opened' : 'ready',
    sessionId,
    // Forked from the workspace screen, it opens there too.
    projectId: first.projectId ? home : null,
  })
}
