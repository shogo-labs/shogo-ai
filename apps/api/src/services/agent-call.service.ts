// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Invoke a project's agent-runtime pod for one turn, outside of any chat
 * session. Two callers:
 *
 *   - `POST /api/internal/projects/:id/agent-call` (`apps/api/src/routes/
 *     internal.ts`) — backs the `project_call` tool (`project-tools.ts`).
 *     The route authenticates the caller against a runtime token first,
 *     then calls `callProjectAgent` with the workspace it already proved.
 *   - GitHub webhook handlers (`github.service.ts`) — `issues` /
 *     `issue_comment` / `pull_request_review` / `pull_request_review_comment`
 *     events wake the connected project's agent the same way a sibling
 *     project would via `project_call`. The API is the caller here (not an
 *     external runtime token holder), so it already knows `workspaceId`
 *     from a trusted `GitHubConnection` → `Project` lookup and skips the
 *     token-auth step.
 *
 * Resolves the target the same way the public agent-proxy does (pinned
 * Instance tunnel first, then cloud pod / host runtime) and forwards to the
 * runtime's `/agent/pipeline/call`, which is guarded by the runtime token
 * alone — workspace runtimes are never given a `WEBHOOK_TOKEN`, so the
 * external `/agent/hooks/*` path can't be reused here.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { PROJECT_CALL_MESSAGE_AGENT, runChatSessionId } from '@shogo/shared-runtime/project-call-chat'
import { linkAgentCallSession, putAgentCall, startAgentCallHeartbeat, type AgentCallSessionLink } from '../lib/agent-call-store'
import { noteInflightCall } from '../lib/runtime/inflight-calls'
import { runtimeFetch } from '../lib/runtime-fetch'
import type { TrackedStreamResult } from '../routes/project-chat'
import { signupTrustHoldOf, signupTrustHoldPayload } from '../lib/signup-trust'

export { runChatSessionId } from '@shogo/shared-runtime/project-call-chat'

export interface AgentCallRequest {
  message: string
  /** Pipeline correlation id, threaded into the callee's AgentCostMetric.metadata. */
  runId?: string
  /** Callee session key. Defaults to `run:<runId>` when a runId is given. */
  sessionId?: string
  /** Block for the reply (default true). */
  wait?: boolean
  /** Reply timeout in ms when waiting (default 5 min, max 20 min). */
  timeoutMs?: number
  /** With `wait: false`, record the outcome so `GET .../agent-call/:runId` can poll it. */
  track?: boolean
  callerProjectId?: string
  /** Signed requester ticket for the callee, so it can act as the person behind the call. */
  requesterTicket?: string
}

export interface AgentCallOutcome {
  status: number
  body: any
  /** Response headers the caller should copy through (e.g. `Retry-After`). */
  headers?: Record<string, string>
}

/**
 * `wait=true` blocks for the reply (bounded by `timeoutMs`, default 5 min,
 * max 20 min); otherwise the runtime acks with 202 and the turn runs in the
 * background. Never throws — failures come back as a `4xx`/`5xx` outcome so
 * callers (an HTTP route, or a webhook handler that must still ack GitHub)
 * can decide how to surface it.
 */
export async function callProjectAgent(
  c: Context,
  projectId: string,
  workspaceId: string,
  req: AgentCallRequest,
): Promise<AgentCallOutcome> {
  if (!req.message || !req.message.trim()) {
    return { status: 400, body: { error: { code: 'bad_request', message: 'message is required' } } }
  }
  const wait = req.wait !== false
  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 5 * 60_000, 10_000), 20 * 60_000)

  const forwardBody = JSON.stringify({
    message: req.message,
    runId: req.runId,
    sessionId: req.sessionId,
    wait,
    callerProjectId: req.callerProjectId,
  })

  return forwardToProjectRuntime(c, projectId, workspaceId, '/agent/pipeline/call', forwardBody, {
    ...(req.requesterTicket ? { headers: { 'X-Requester-Ticket': req.requesterTicket } } : {}),
    timeoutMs: wait ? timeoutMs + 5_000 : 15_000,
    timeoutMessage: `The target agent did not reply within ${Math.round(timeoutMs / 1000)}s. Re-issue with wait=false and poll, or raise timeoutMs.`,
  })
}

// ---------------------------------------------------------------------------
// Chat persistence for project_call
// ---------------------------------------------------------------------------

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

let dbOverride: any = null

/** Test seam: replace the Prisma client used to record call chats. */
export function setCallChatDb(db: any | null): void {
  dbOverride = db
}

async function callChatDb(): Promise<any> {
  if (dbOverride) return dbOverride
  const { prisma } = await import('../lib/prisma')
  return prisma as any
}

async function ensureCallSession(
  projectId: string,
  sessionId: string,
  name: string,
  message: string,
  runId: string,
): Promise<boolean> {
  try {
    const db = await callChatDb()
    const label = oneLine(`${name}: ${message}`, 120)
    await db.chatSession.upsert({
      where: { id: sessionId },
      update: { lastActiveAt: new Date() },
      create: { id: sessionId, inferredName: label, contextType: 'project', contextId: projectId },
    })
    await db.chatMessage.create({
      data: {
        sessionId,
        role: 'user',
        content: message,
        // The marker lets an open chat keep watching for the call's turn.
        parts: JSON.stringify([
          { type: 'text', text: message },
          { type: 'data-project-call', data: { runId, callerName: name } },
        ]),
        // Not 'technical': funnels treat that pair (role user + agent technical)
        // as a person. The list hook still returns this row in the technical thread.
        agent: PROJECT_CALL_MESSAGE_AGENT,
      },
    })
    await db.chatSession.update({
      where: { id: sessionId },
      data: { cachedMessageCount: { increment: 1 } },
    }).catch(() => {})
    return true
  } catch (err: any) {
    console.warn('[AgentCall] could not persist call chat:', err?.message ?? err)
    return false
  }
}

async function saveCallReply(sessionId: string, reply: string): Promise<void> {
  try {
    const db = await callChatDb()
    await db.chatMessage.create({
      data: {
        sessionId,
        role: 'assistant',
        content: reply,
        parts: JSON.stringify([{ type: 'text', text: reply }]),
        agent: 'technical',
      },
    })
    await db.chatSession.update({
      where: { id: sessionId },
      data: { lastActiveAt: new Date(), cachedMessageCount: { increment: 1 } },
    })
  } catch (err: any) {
    console.warn('[AgentCall] could not save call reply:', err?.message ?? err)
  }
}

/**
 * Whether the call chat already ends with an assistant row for its newest
 * `project_call` prompt. This is the one idempotence gate for every writer of
 * a call reply (the stream tracker, the settle fallback, and the list hook's
 * reconcile), so one turn can never land twice.
 */
async function callReplyAlreadySaved(sessionId: string): Promise<boolean> {
  try {
    const db = await callChatDb()
    const findFirst = db?.chatMessage?.findFirst
    const count = db?.chatMessage?.count
    // A test/fake client without these can't be asked; assume nothing was saved.
    if (typeof findFirst !== 'function' || typeof count !== 'function') return false
    const prompt = await findFirst({
      where: { sessionId, role: 'user', agent: PROJECT_CALL_MESSAGE_AGENT },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    if (!prompt) return true
    const replies = await count({
      where: { sessionId, role: 'assistant', agent: 'technical', createdAt: { gte: prompt.createdAt } },
    })
    return replies > 0
  } catch (err: any) {
    console.warn('[AgentCall] could not check for an existing call reply:', err?.message ?? err)
    // Erring towards "saved" keeps a broken check from duplicating a reply.
    return true
  }
}

/** The row a call chat gets when its turn ended without any text to show. */
function noReplyRowText(status: string): string {
  return `The called agent's turn ended before its reply could be saved (${status}). The reply may still be in the caller's task result.`
}

/**
 * Terminal reply the callee runtime kept for a finished turn (Part C) — read
 * after the 30 s stream-buffer window, so a follower that missed the turn can
 * still persist what the agent said without re-running it.
 */
async function fetchTerminalTurnReply(projectId: string, chatSessionId: string): Promise<string | null> {
  try {
    const res = await fetchCalleeRuntime(projectId, `/agent/chat/${encodeURIComponent(chatSessionId)}/turn`)
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const turn = (await res.json().catch(() => null)) as { status?: string; reply?: unknown } | null
    if (!turn || turn.status === 'active' || turn.status === 'unknown') return null
    return typeof turn.reply === 'string' && turn.reply.trim() ? turn.reply : null
  } catch {
    return null
  }
}

/**
 * Guarantee a finished call leaves an answer in its chat. The stream tracker
 * usually writes the assistant row itself; when it could not (empty turn, lost
 * buffer, a persist step that bailed), fall back to the text this side has,
 * then to the runtime's terminal turn record, and finally to an explicit
 * failure row — a call chat showing only the prompt is the bug.
 */
async function ensureCallReplyRow(
  projectId: string,
  chatSessionId: string,
  text: string | null,
  outcome: string,
): Promise<void> {
  try {
    if (await callReplyAlreadySaved(chatSessionId)) return
    const reply = text?.trim() ? text : await fetchTerminalTurnReply(projectId, chatSessionId)
    console.warn(
      `[AgentCall] no assistant row for ${chatSessionId} (status ${outcome}); writing ${
        reply ? 'the reply' : 'a failure row'
      }`,
    )
    await saveCallReply(chatSessionId, reply?.trim() ? reply : noReplyRowText(outcome))
  } catch (err: any) {
    console.warn('[AgentCall] could not write a fallback call reply:', err?.message ?? err)
  }
}

async function callerName(callerProjectId: string | undefined): Promise<string> {
  if (!callerProjectId) return 'Project call'
  try {
    const project = await (await callChatDb()).project.findUnique({ where: { id: callerProjectId }, select: { name: true } })
    return project?.name || 'Project call'
  } catch {
    return 'Project call'
  }
}

/**
 * Minimal stand-in for the request context, safe to use after the HTTP
 * response has been sent (the tunnel relay reads only the request signal and
 * the origin header).
 */
function detachedContext(c: Context): Context {
  const origin = typeof c?.req?.header === 'function' ? c.req.header('origin') : undefined
  return {
    req: { raw: { signal: undefined }, header: (name: string) => (name.toLowerCase() === 'origin' ? origin : undefined) },
  } as unknown as Context
}

/**
 * `callProjectAgent`, but the call is also recorded as a normal project chat
 * (one ChatSession per project + runId) so the UI can open it. The ChatSession
 * id is handed to the runtime as the session key, so the transcript the
 * runtime keeps matches the chat. Persistence failures never fail the call.
 *
 * With `wait: false` the caller gets a 202 straight away and the API follows
 * the callee's turn like any project chat (`followCallTurn`): the reply is
 * saved as it streams, with no time limit, and the turn reattach job picks it
 * up if this API pod goes away. Add `track: true` to also record the outcome
 * in the agent-call store, where `GET .../agent-call/:runId` can poll it from
 * any API replica.
 */
export async function callProjectAgentAsChat(
  c: Context,
  projectId: string,
  workspaceId: string,
  req: AgentCallRequest,
): Promise<AgentCallOutcome> {
  if (req.message && req.message.trim() && req.wait === false && req.track) {
    return startTrackedCall(c, projectId, workspaceId, req)
  }
  if (!req.message || !req.message.trim() || req.sessionId) {
    return callProjectAgent(c, projectId, workspaceId, req)
  }
  const runId = req.runId?.trim() || randomUUID()
  const chatSessionId = runChatSessionId(projectId, runId)
  const persisted = await ensureCallSession(projectId, chatSessionId, await callerName(req.callerProjectId), req.message, runId)
  if (!persisted) return callProjectAgent(c, projectId, workspaceId, { ...req, runId })

  const call = { ...req, runId, sessionId: chatSessionId }
  const withChat = (body: any) =>
    body && typeof body === 'object' && !Array.isArray(body) ? { ...body, chatSessionId } : body
  const replyOf = (outcome: AgentCallOutcome): string | null =>
    outcome.status >= 200 && outcome.status < 300 && typeof outcome.body?.reply === 'string' && outcome.body.reply.trim()
      ? outcome.body.reply
      : null

  if (req.wait === false) {
    const background = await startBackgroundCall(c, projectId, workspaceId, call, chatSessionId, null)
    if (background) {
      return background.status >= 200 && background.status < 300
        ? { status: 202, body: { status: 'accepted', runId, sessionId: chatSessionId, chatSessionId } }
        : { status: background.status, body: withChat(background.body) }
    }
    const detached = detachedContext(c)
    void callProjectAgent(detached, projectId, workspaceId, { ...call, wait: true, timeoutMs: 20 * 60_000 })
      .then(async (outcome) => {
        const reply = replyOf(outcome)
        if (reply) await saveCallReply(chatSessionId, reply)
        else console.warn(`[AgentCall] background call ${runId} ended without a reply (status ${outcome.status})`)
      })
      .catch((err) => console.warn('[AgentCall] background call failed:', err?.message ?? err))
    return { status: 202, body: { status: 'accepted', runId, sessionId: chatSessionId, chatSessionId } }
  }

  const outcome = await callProjectAgent(c, projectId, workspaceId, call)
  const reply = replyOf(outcome)
  if (reply) await saveCallReply(chatSessionId, reply)
  return { status: outcome.status, body: withChat(outcome.body) }
}

async function startTrackedCall(
  c: Context,
  projectId: string,
  workspaceId: string,
  req: AgentCallRequest,
): Promise<AgentCallOutcome> {
  const runId = req.runId?.trim() || randomUUID()
  let chatSessionId: string | undefined
  if (!req.sessionId) {
    const candidate = runChatSessionId(projectId, runId)
    if (await ensureCallSession(projectId, candidate, await callerName(req.callerProjectId), req.message, runId)) {
      chatSessionId = candidate
    }
  }
  const sessionId = req.sessionId ?? chatSessionId
  const startedAt = Date.now()
  await putAgentCall(projectId, { status: 'running', runId, sessionId, chatSessionId, startedAt, updatedAt: startedAt })
  const accepted: AgentCallOutcome = {
    status: 202,
    body: { status: 'accepted', tracked: true, runId, ...(sessionId ? { sessionId } : {}), ...(chatSessionId ? { chatSessionId } : {}) },
  }

  if (chatSessionId) {
    const link = { projectId, runId, startedAt }
    const background = await startBackgroundCall(c, projectId, workspaceId, { ...req, runId, sessionId: chatSessionId }, chatSessionId, link)
    if (background) {
      if (background.status < 200 || background.status >= 300) {
        const err = background.body?.error
        await putAgentCall(projectId, {
          status: 'failed',
          runId,
          sessionId,
          chatSessionId,
          error: {
            code: typeof err === 'object' && err ? err.code : undefined,
            message: (typeof err === 'string' ? err : err?.message) ?? `Project agent call failed (HTTP ${background.status})`,
          },
          startedAt,
          updatedAt: Date.now(),
        })
      }
      return accepted
    }
  }

  const detached = detachedContext(c)
  const stopCallHeartbeat = startAgentCallHeartbeat(projectId, runId)
  void callProjectAgent(detached, projectId, workspaceId, {
    ...req,
    runId,
    sessionId,
    wait: true,
    timeoutMs: 20 * 60_000,
  })
    .then(async (outcome) => {
      const ok = outcome.status >= 200 && outcome.status < 300
      const reply = ok && typeof outcome.body?.reply === 'string' ? outcome.body.reply : null
      if (reply?.trim() && chatSessionId) await saveCallReply(chatSessionId, reply)
      const err = outcome.body?.error
      await putAgentCall(projectId, {
        status: ok ? 'completed' : 'failed',
        runId,
        reply,
        sessionId: (typeof outcome.body?.sessionId === 'string' ? outcome.body.sessionId : undefined) ?? sessionId,
        chatSessionId,
        ...(ok
          ? {}
          : {
              error: {
                code: typeof err === 'object' && err ? err.code : undefined,
                message:
                  (typeof err === 'string' ? err : err?.message) ?? `Project agent call failed (HTTP ${outcome.status})`,
              },
            }),
        startedAt,
        updatedAt: Date.now(),
      })
    })
    .catch(async (err) => {
      console.warn('[AgentCall] tracked background call failed:', err?.message ?? err)
      await putAgentCall(projectId, {
        status: 'failed',
        runId,
        sessionId,
        chatSessionId,
        error: { code: 'agent_call_failed', message: err?.message ?? String(err) },
        startedAt,
        updatedAt: Date.now(),
      }).catch(() => {})
    })
    .finally(stopCallHeartbeat)

  return accepted
}

// ---------------------------------------------------------------------------
// Background calls: follow the callee's turn like a project chat
// ---------------------------------------------------------------------------

/** Error code for a call whose callee turn ended without a reply this side saw. */
export const CALLEE_TURN_LOST = 'callee_turn_lost'

/**
 * Error code for a call whose callee turn never started at all. Distinct from
 * `callee_turn_lost`: nothing ran, so there is no partial reply to read and no
 * point polling — the caller should know immediately instead of waiting 15
 * minutes on a record that says `accepted`.
 */
export const CALLEE_TURN_NEVER_STARTED = 'callee_turn_never_started'

/**
 * Error code for a call that never reached the callee at all — the probe was
 * refused or unanswered for the whole presence budget, so the runtime was
 * booting, restarting or gone. Distinct from `callee_turn_never_started`, which
 * blames the runtime for dropping a call it was up for: this one says "we could
 * not reach it", and nothing was asked of the callee (SHO-265).
 */
export const CALLEE_UNREACHABLE = 'callee_unreachable'

/**
 * How long the callee may show no sign of this call before the follower
 * declares it lost. A call that is queued behind the chat's own turn keeps
 * pushing this window out (the runtime reports it as `queued`), so the budget
 * only runs out when nothing is waiting for the call any more — the runtime
 * restarted, or the queued item vanished. It does not cap how long a chat may
 * be busy: a message for a busy chat is queued, never dropped.
 */
export const CALLEE_TURN_START_TIMEOUT_MS = 90_000

/** The runtime's clock and ours can disagree by this much. */
const TURN_CLOCK_SKEW_MS = 30_000

/**
 * How long a call stays with a callee that is not answering at all before the
 * follower gives up on it.
 *
 * Separate from {@link CALLEE_TURN_START_TIMEOUT_MS} on purpose: a callee that
 * refuses the probe because it is booting (a cold microVM, a Knative pod the
 * activator is holding) has not had a chance to start the call yet, and
 * charging that boot time to the start budget settles accepted calls as
 * `callee_turn_never_started` while the runtime was still coming up — 24 of
 * them in one prod week (SHO-265). This budget covers only the wait.
 */
export const CALLEE_UNREACHABLE_TIMEOUT_MS = 10 * 60_000

type CallTurnDeps = {
  track: typeof import('../routes/project-chat').trackUsageFromStream
  markTurnStarted: (chatSessionId: string) => Promise<string>
  markTurnEnded: (chatSessionId: string, turnId: string) => Promise<void>
  startTurnHeartbeat: (chatSessionId: string, turnId: string) => () => void
  /** How often to look for the callee's turn while it waits to start. */
  turnPollIntervalMs: number
  /** Give up on a callee turn that never starts after this long. */
  turnStartTimeoutMs: number
  /** Give up on a callee that never answers the probe at all after this long. */
  calleeUnreachableTimeoutMs: number
}

let callTurnDepsOverride: Partial<CallTurnDeps> | null = null

/** Test seam: replace the stream tracker, turn-state writes, or poll timing. */
export function setCallTurnDeps(deps: Partial<CallTurnDeps> | null): void {
  callTurnDepsOverride = deps
}

async function callTurnDeps(): Promise<CallTurnDeps> {
  const o = callTurnDepsOverride ?? {}
  const needsTurnState = !o.markTurnStarted || !o.markTurnEnded || !o.startTurnHeartbeat
  const turnState = needsTurnState ? await import('./chat-turn-state.service') : null
  return {
    track: o.track ?? (await import('../routes/project-chat')).trackUsageFromStream,
    markTurnStarted: o.markTurnStarted ?? ((id) => turnState!.markTurnStarted(id)),
    markTurnEnded: o.markTurnEnded ?? turnState!.markTurnEnded,
    startTurnHeartbeat: o.startTurnHeartbeat ?? ((id, turnId) => turnState!.startTurnHeartbeat(id, turnId)),
    turnPollIntervalMs: o.turnPollIntervalMs ?? 1_000,
    turnStartTimeoutMs: o.turnStartTimeoutMs ?? CALLEE_TURN_START_TIMEOUT_MS,
    calleeUnreachableTimeoutMs: o.calleeUnreachableTimeoutMs ?? CALLEE_UNREACHABLE_TIMEOUT_MS,
  }
}

type CalleeRuntime = { kind: 'url'; url: string } | { kind: 'tunnel' } | { kind: 'error'; outcome: AgentCallOutcome }

/**
 * The callee runtime's direct URL. A pinned Instance is only reachable
 * through the tunnel relay, which can't hold a long stream open.
 */
async function resolveCalleeRuntime(projectId: string): Promise<CalleeRuntime> {
  try {
    const overridden = runtimeUrlOverride ? await runtimeUrlOverride(projectId) : null
    if (overridden) return { kind: 'url', url: overridden }
    if (process.env.SHOGO_LOCAL_MODE === 'true') {
      const { resolveProjectPodUrl } = await import('../lib/resolve-pod-url')
      // An agent wake is BACKGROUND work: it must not take one of the three
      // warm-preview slots and evict the preview the user is looking at
      // (SHO-226). An already-foreground runtime stays foreground.
      return {
        kind: 'url',
        url: (await resolveProjectPodUrl(projectId, { logTag: 'AgentCall', background: true })).url,
      }
    }
    const { resolveAgentProxyPodUrl } = await import('../lib/agent-proxy-resolver')
    const resolution = await resolveAgentProxyPodUrl(projectId, { logTag: 'AgentCall' })
    if (!resolution.ok) return { kind: 'error', outcome: { status: resolution.status, body: resolution.body } }
    if (resolution.kind === 'tunnel') return { kind: 'tunnel' }
    return { kind: 'url', url: resolution.url }
  } catch (err: any) {
    // A banned workspace owner is a refusal, not a dead target (SHO-713).
    const hold = signupTrustHoldOf(err)
    if (hold) return { kind: 'error', outcome: { status: 403, body: signupTrustHoldPayload(hold) } }
    return {
      kind: 'error',
      outcome: { status: 502, body: { error: { code: 'agent_call_failed', message: err?.message ?? 'Failed to reach the target runtime' } } },
    }
  }
}

/** GET a path on the callee runtime, re-resolving each time so a moved runtime is still found. */
async function fetchCalleeRuntime(projectId: string, path: string): Promise<Response> {
  const { fetchFromProjectRuntime } = await import('../lib/chat-runtime-fetch')
  return fetchFromProjectRuntime(projectId, path, { method: 'GET' }, {
    // Following a callee's turn is agent work — background, never a preview.
    background: true,
    resolveUrl: async (id) => {
      const target = await resolveCalleeRuntime(id)
      if (target.kind === 'url') return target.url
      throw new Error(target.kind === 'tunnel' ? 'callee runtime is only reachable through a tunnel' : 'callee runtime unavailable')
    },
  })
}

/**
 * Start the callee's turn without holding a request open for it, then follow
 * it in the background. Returns null when the callee can't be followed this
 * way (only reachable through an Instance tunnel); the caller then falls back
 * to holding the request.
 */
async function startBackgroundCall(
  c: Context,
  projectId: string,
  workspaceId: string,
  call: AgentCallRequest & { runId: string },
  chatSessionId: string,
  link: AgentCallSessionLink | null,
): Promise<AgentCallOutcome | null> {
  const target = await resolveCalleeRuntime(projectId)
  if (target.kind === 'tunnel') return null
  if (target.kind === 'error') return target.outcome

  const startedAt = link?.startedAt ?? Date.now()
  const ack = await forwardToProjectRuntime(
    c,
    projectId,
    workspaceId,
    '/agent/pipeline/call',
    JSON.stringify({
      message: call.message,
      runId: call.runId,
      // The callee answers for this name on its turn probe, so the follower
      // never has to infer "is the chat's live turn our call?" from timestamps.
      callId: call.runId,
      sessionId: chatSessionId,
      wait: false,
      callerProjectId: call.callerProjectId,
    }),
    {
      runtimeUrl: target.url,
      timeoutMs: 15_000,
      ...(call.requesterTicket ? { headers: { 'X-Requester-Ticket': call.requesterTicket } } : {}),
    },
  )
  if (ack.status < 200 || ack.status >= 300) return ack

  if (link) await linkAgentCallSession(chatSessionId, link).catch(() => {})
  void followCallTurn(projectId, workspaceId, chatSessionId, call.runId, startedAt, link).catch((err) =>
    console.warn(`[AgentCall] following call ${call.runId} failed:`, err?.message ?? err),
  )
  return ack
}

/**
 * Wait until the callee reports a turn for **this call**. A call queued behind
 * the chat's own live turn is not a failure — the runtime answers `queued` for
 * the call by name (`?callId=`) and each such answer restarts the budget, so a
 * chat that is busy for ten minutes still runs the call. Only silence for the
 * whole budget, or an explicit `lost`, means the call was dropped.
 *
 * The call's own name is what makes this exact: the chat's live turn carries a
 * `createdAt` of its own, so "a turn exists and it is recent enough" used to
 * mistake a busy chat's turn for ours and settle the caller with its reply.
 * `queued` therefore wins over any `createdAt`; a turn answers for the call only
 * when the runtime echoes our `callId` (or, from a runtime that predates it,
 * when it started after we asked).
 */
async function waitForCalleeTurn(
  projectId: string,
  chatSessionId: string,
  callId: string,
  startedAt: number,
  deps: CallTurnDeps,
): Promise<CalleeTurn> {
  let deadline = Date.now() + deps.turnStartTimeoutMs
  // When the callee last answered nothing at all (probe threw, or answered
  // non-2xx while it boots). A callee that is not up yet cannot have started
  // the call, so that time is spent booting, not waiting — it must not eat the
  // start budget, and the moment the callee answers again the call gets a full
  // budget to become a turn (SHO-265).
  let unreachableSince: number | null = null
  for (;;) {
    const path = `/agent/chat/${encodeURIComponent(chatSessionId)}/turn?callId=${encodeURIComponent(callId)}`
    const res = await fetchCalleeRuntime(projectId, path).catch(() => null)
    // 5xx (or no response at all) means the callee is not up yet: a cold
    // microVM, a pod the activator is holding, a runtime mid-restart. A 4xx is
    // still an answer from a live runtime (it doesn't know this chat), so it
    // counts against the start budget like any other answer.
    const notReady = !res || res.status >= 500
    if (!notReady) {
      if (unreachableSince !== null) {
        deadline = Date.now() + deps.turnStartTimeoutMs
        unreachableSince = null
      }
      if (res!.ok) {
        const probe = (await res!.json().catch(() => null)) as CalleeTurnProbe | null
        const answer = readCalleeTurn(probe, startedAt)
        if (answer.kind === 'queued') deadline = Date.now() + deps.turnStartTimeoutMs
        else if (answer.kind !== 'waiting') return answer
      } else {
        await res!.body?.cancel().catch(() => {})
      }
    } else {
      await res?.body?.cancel().catch(() => {})
      const now = Date.now()
      unreachableSince ??= now
      if (now - unreachableSince >= deps.calleeUnreachableTimeoutMs) {
        return { kind: 'lost', reason: 'unreachable' }
      }
      deadline = Math.max(deadline, now + deps.turnStartTimeoutMs)
    }
    if (Date.now() >= deadline) return { kind: 'lost' }
    await new Promise((resolve) => setTimeout(resolve, deps.turnPollIntervalMs))
  }
}

/**
 * What the callee said about our call, decided by the call's name when the
 * runtime knows it and by the turn's age only for a runtime that does not.
 */
export type CalleeTurnLostReason = 'stopped' | 'unknown' | 'unreachable'

export type CalleeTurn =
  | { kind: 'started'; turnId?: string }
  | { kind: 'queued' }
  | { kind: 'waiting' }
  | { kind: 'lost'; reason?: CalleeTurnLostReason }

type CalleeTurnProbe = {
  status?: string
  callId?: string
  turnId?: string
  createdAt?: number
  queuedSince?: number
  reason?: string
  reply?: string | null
}

export function readCalleeTurn(probe: CalleeTurnProbe | null, startedAt: number): CalleeTurn {
  if (!probe) return { kind: 'waiting' }
  if (probe.status === 'lost') return { kind: 'lost', reason: probe.reason === 'stopped' ? 'stopped' : 'unknown' }
  // Queued is the answer for the call, and it beats any timestamps: while a call
  // is queued the only turn in the chat is the one it is waiting behind.
  if (probe.status === 'queued' || typeof probe.queuedSince === 'number') return { kind: 'queued' }
  const answeredForCall = typeof probe.callId === 'string' && probe.callId.length > 0
  const hasTurn = probe.status === 'started' || typeof probe.createdAt === 'number'
  if (answeredForCall) return hasTurn ? { kind: 'started', turnId: probe.turnId } : { kind: 'waiting' }
  // Runtime without per-call identity: fall back to the turn's start time.
  if (typeof probe.createdAt === 'number' && probe.createdAt >= startedAt - TURN_CLOCK_SKEW_MS) {
    return { kind: 'started', turnId: probe.turnId }
  }
  if (probe.status === 'active') return { kind: 'queued' }
  return { kind: 'waiting' }
}

/**
 * Persist the callee's turn into its call chat with the project chat tracker
 * (incremental saves, resume from the runtime buffer), then settle the call.
 */
async function followCallTurn(
  projectId: string,
  workspaceId: string,
  chatSessionId: string,
  callId: string,
  startedAt: number,
  link: AgentCallSessionLink | null,
): Promise<void> {
  const deps = await callTurnDeps()
  const turnId = await deps.markTurnStarted(chatSessionId).catch((err) => {
    console.warn(`[AgentCall] could not mark call turn active for ${chatSessionId}:`, err?.message ?? err)
    return null
  })
  const stopHeartbeat = turnId ? deps.startTurnHeartbeat(chatSessionId, turnId) : () => {}
  // Keeps the call record's `updatedAt` moving while this process follows the
  // turn, so another replica (or the next boot) can tell a live call from one
  // whose follower died.
  const stopCallHeartbeat = link ? startAgentCallHeartbeat(link.projectId, link.runId) : () => {}
  let result: TrackedStreamResult | null = null
  let neverStarted = false
  let lostReason: CalleeTurnLostReason | undefined
  try {
    const turn = await waitForCalleeTurn(projectId, chatSessionId, callId, startedAt, deps)
    if (turn.kind === 'started') {
      result = await trackCallTurn(projectId, workspaceId, chatSessionId, startedAt, deps, turn.turnId)
    } else {
      // Nothing in the queue and no turn for the whole budget, or the runtime
      // said the call is gone: the queued item vanished or the chat was
      // stopped. That is a different failure from a lost reply.
      neverStarted = true
      lostReason = turn.kind === 'lost' ? turn.reason : undefined
      console.warn(
        `[AgentCall] call ${link?.runId ?? chatSessionId} never started: ` +
          (turn.kind === 'lost' ? `lost (${turn.reason ?? 'unknown'})` : 'no turn and no queued call'),
      )
    }
  } finally {
    stopCallHeartbeat()
    stopHeartbeat()
    if (link) await settleAgentCallFromTurn(link, chatSessionId, result, { neverStarted, lostReason }).catch(() => {})
    if (turnId) await deps.markTurnEnded(chatSessionId, turnId).catch(() => {})
  }
}

/** Stream the callee's turn buffer from the start into the call chat. */
async function trackCallTurn(
  projectId: string,
  workspaceId: string,
  chatSessionId: string,
  startedAt: number,
  deps: CallTurnDeps,
  turnId?: string,
): Promise<TrackedStreamResult | null> {
  const streamPath = (fromSeq: number) => `/agent/chat/${encodeURIComponent(chatSessionId)}/stream?fromSeq=${fromSeq}`
  const res = await fetchCalleeRuntime(projectId, streamPath(0)).catch(() => null)
  if (!res || res.status !== 200 || !res.body) {
    await res?.body?.cancel().catch(() => {})
    return null
  }
  return deps.track(res.body, { chatSessionId }, { id: projectId, workspaceId }, {
    chatSessionId,
    suppressCompletionPush: true,
    expectedTurnStartedAt: startedAt,
    // The buffer is keyed by chat, so a turn that started after ours replaces
    // it. The callee told us which turn is ours; anything else is not persisted
    // as this call's reply.
    expectedTurnId: turnId,
    resume: async (fromSeq) => {
      try {
        return await fetchCalleeRuntime(projectId, streamPath(fromSeq))
      } catch {
        return null
      }
    },
  })
}

/**
 * Record a followed call's outcome. A turn this side didn't see finish (gone
 * buffer, superseded turn, never started) fails the call so the caller isn't
 * left waiting on it. Every terminal branch also makes sure the call chat got
 * an answer: the tracker writes it when it saw the turn, and when it didn't
 * (or its persist step bailed on an empty turn) the reply is recovered from
 * the runtime's turn record, or an explicit failure row is written.
 */
export async function settleAgentCallFromTurn(
  link: AgentCallSessionLink,
  chatSessionId: string,
  result: TrackedStreamResult | null,
  opts: { neverStarted?: boolean; lostReason?: CalleeTurnLostReason } = {},
): Promise<void> {
  const base = { runId: link.runId, sessionId: chatSessionId, chatSessionId, startedAt: link.startedAt, updatedAt: Date.now() }
  // The tracker owns the assistant row when it persisted one.
  const replyRowWritten = result?.assistantMessageId != null
  if (result?.outcome === 'complete' && result.status !== 'failed') {
    await putAgentCall(link.projectId, { ...base, status: 'completed', reply: result.text })
    if (!replyRowWritten) await ensureCallReplyRow(link.projectId, chatSessionId, result.text, 'completed')
    return
  }
  if (result?.outcome === 'complete') {
    await putAgentCall(link.projectId, {
      ...base,
      status: 'failed',
      reply: result.text || null,
      error: { code: 'agent_turn_failed', message: 'The target agent turn failed.' },
    })
    if (!replyRowWritten) await ensureCallReplyRow(link.projectId, chatSessionId, result.text || null, 'agent_turn_failed')
    return
  }
  const lost =
    opts.neverStarted && opts.lostReason === 'unreachable'
      ? {
          code: CALLEE_UNREACHABLE,
          message:
            "Could not reach the target project's runtime — it did not answer while the call was being placed, so " +
            'nothing can be said about whether it ran. Retry it once the project is up.',
        }
      : opts.neverStarted
        ? {
            code: CALLEE_TURN_NEVER_STARTED,
            message:
              'The target agent never started this run — the runtime lost the call before it began (it restarted, or the ' +
              'queued call was dropped). Nothing ran; retry it.',
          }
        : { code: CALLEE_TURN_LOST, message: 'The target agent turn ended before its reply could be read.' }
  await putAgentCall(link.projectId, {
    ...base,
    status: 'failed',
    reply: result?.text || null,
    error: lost,
  })
  if (!replyRowWritten) await ensureCallReplyRow(link.projectId, chatSessionId, result?.text || null, lost.code)
}

export interface RemoteToolRequest {
  tool: string
  args: Record<string, unknown>
  callerProjectId?: string
  /** Signed requester ticket for the target, so its tool can act as the person behind the call. */
  requesterTicket?: string
  timeoutMs?: number
}

/**
 * Run one tool on the target project's own runtime (`/agent/remote/tool`).
 * Resolving here is what brings the target online: it wakes `ws:proj:<id>`
 * and never mounts the project anywhere else. Never throws.
 */
export async function callProjectRemoteTool(
  c: Context,
  projectId: string,
  workspaceId: string,
  req: RemoteToolRequest,
): Promise<AgentCallOutcome> {
  const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 5 * 60_000, 10_000), 20 * 60_000)
  const resolved = await wakeRemoteTarget(projectId, 'RemoteTool')
  if ('status' in resolved) return resolved

  return forwardToProjectRuntime(
    c,
    projectId,
    workspaceId,
    '/agent/remote/tool',
    JSON.stringify({ tool: req.tool, args: req.args, callerProjectId: req.callerProjectId }),
    {
      runtimeUrl: resolved.url,
      timeoutMs,
      // Reads and polls are safe to replay once against a runtime that is still
      // warming up; writes and shell commands are not (SHO-125).
      retryOnTransportError: isRemoteIdempotentTool(req.tool),
      reportUndelivered: true,
      ...(req.requesterTicket ? { headers: { 'X-Requester-Ticket': req.requesterTicket } } : {}),
      timeoutMessage: `The target project did not finish ${req.tool} within ${Math.round(timeoutMs / 1000)}s.`,
    },
  )
}

export interface RemoteImportRequest {
  /** Base64 tar.gz built by the caller runtime (packages/agent-runtime/src/project-transfer.ts). */
  archive: string
  dest?: string
  overwrite?: boolean
  callerProjectId?: string
  requesterTicket?: string
}

/**
 * Unpack an archive inside the target project's own runtime
 * (`/agent/remote/import`, `copy_to_project`). Wakes it like
 * callProjectRemoteTool. Never throws.
 */
export async function callProjectRemoteImport(
  c: Context,
  projectId: string,
  workspaceId: string,
  req: RemoteImportRequest,
): Promise<AgentCallOutcome> {
  const timeoutMs = 3 * 60_000
  const resolved = await wakeRemoteTarget(projectId, 'RemoteImport')
  if ('status' in resolved) return resolved

  return forwardToProjectRuntime(
    c,
    projectId,
    workspaceId,
    '/agent/remote/import',
    JSON.stringify({
      archive: req.archive,
      ...(req.dest !== undefined ? { dest: req.dest } : {}),
      ...(req.overwrite ? { overwrite: true } : {}),
      callerProjectId: req.callerProjectId,
    }),
    {
      runtimeUrl: resolved.url,
      timeoutMs,
      ...(req.requesterTicket ? { headers: { 'X-Requester-Ticket': req.requesterTicket } } : {}),
      reportUndelivered: true,
      timeoutMessage: `The target project did not finish importing files within ${Math.round(timeoutMs / 1000)}s.`,
    },
  )
}

/** Resolve (and so wake) the target project's own runtime, or the outcome to return instead. */
async function wakeRemoteTarget(projectId: string, logTag: string): Promise<{ url: string } | AgentCallOutcome> {
  try {
    const overridden = runtimeUrlOverride ? await runtimeUrlOverride(projectId) : null
    if (overridden) return { url: overridden }
    const { resolveProjectPodUrl } = await import('../lib/resolve-pod-url')
    // A wake is agent work, not a UI open: background pool, so it can never
    // take a warm-preview slot from the preview on screen (SHO-226). A project
    // the user then opens is promoted by `markPreviewActive`.
    return { url: (await resolveProjectPodUrl(projectId, { logTag, background: true })).url }
  } catch (err: any) {
    const { WorkspaceCapacityError, describeCapacityRefusal } = await import('../lib/workspace-compute-budget')
    if (err instanceof WorkspaceCapacityError) {
      const described = await describeCapacityRefusal(err).catch(() => null)
      return {
        status: 409,
        body: {
          error: 'workspace_capacity',
          message:
            described?.message ??
            'Your workspace is out of room for running projects. Stop a project or upgrade your instance size.',
          capacity: described,
        },
      }
    }
    const hold = signupTrustHoldOf(err)
    if (hold) return { status: 403, body: signupTrustHoldPayload(hold) }
    console.warn(`[${logTag}] could not resolve runtime for ${projectId}: ${err?.message ?? err}`)
    return {
      status: 502,
      body: { error: { code: 'target_unavailable', message: `Project ${projectId} runtime is unavailable: ${err?.message ?? err}` } },
    }
  }
}

let runtimeUrlOverride: ((projectId: string) => Promise<string | null> | string | null) | null = null

/** Test seam: resolve project runtime URLs directly (null falls through to the real resolver). */
export function setProjectRuntimeUrlResolver(
  resolver: ((projectId: string) => Promise<string | null> | string | null) | null,
): void {
  runtimeUrlOverride = resolver
}

/**
 * Resolve a project's runtime URL the way every remote call does — including
 * the wake that opening its app requires — so a preview and a remote tool land
 * on the same pod. Returns the outcome to hand back instead when it cannot be
 * resolved (502 `target_unavailable`, 409 `workspace_capacity`).
 */
export async function resolveRemoteProjectUrl(
  projectId: string,
  logTag: string,
): Promise<{ url: string } | AgentCallOutcome> {
  return wakeRemoteTarget(projectId, logTag)
}

/**
 * Tools whose remote call is safe to repeat: reading and polling cannot
 * double-apply anything. Used to decide whether a transport failure may be
 * retried once against a runtime that was still warming up (SHO-125).
 * Mirrors `REMOTE_READONLY_TOOLS` in packages/agent-runtime/src/remote-tools.ts
 * — the API cannot import the runtime package, so they are listed here too and
 * a test asserts the two lists agree.
 *
 * `share_file` is on the list: a replay mints a second link, which is harmless
 * (links are independent rows), while a cold target runtime is exactly the
 * case the retry exists for (SHO-353).
 */
export const REMOTE_IDEMPOTENT_TOOLS: readonly string[] = ['read_file', 'search', 'exec_list', 'exec_wait', 'share_file']

/** One retry is enough to cover a guest that resolved but is not listening yet. */
const REMOTE_TRANSPORT_RETRY_DELAY_MS = 250

export function isRemoteIdempotentTool(tool: string): boolean {
  return REMOTE_IDEMPOTENT_TOOLS.includes(tool)
}

export interface ForwardOptions {
  timeoutMs: number
  timeoutMessage?: string
  headers?: Record<string, string>
  /** Already-resolved runtime URL; skips the resolver below. */
  runtimeUrl?: string
  /** The identity behind `runtimeUrl`, when the caller resolved both (SHO-699). */
  runtimeKey?: string
  /**
   * Retry once after a short delay when the fetch fails at the transport
   * level. Only for idempotent tools — a write must never be replayed.
   */
  retryOnTransportError?: boolean
  /**
   * This hop delivers a tool (or starts a build) on the target project. A
   * transport failure then means the work may not have run, which callers must
   * see as 503 `target_not_ready` with a retry hint. Chat and pipeline hops
   * leave it unset and keep their 502 `agent_call_failed`.
   */
  reportUndelivered?: boolean
}

/**
 * POST `body` to a runtime-token-guarded path on the project's runtime
 * (pinned Instance tunnel first, then cloud pod / host runtime).
 */
export async function forwardToProjectRuntime(
  c: Context,
  projectId: string,
  workspaceId: string,
  agentPath: string,
  forwardBody: string,
  opts: ForwardOptions,
): Promise<AgentCallOutcome> {
  const extraHeaders = opts.headers ?? {}
  // This request exists to make the target runtime work. Until its turn lock
  // shows up there it looks idle to a probe, and the background pool can be
  // evicting it in exactly that gap (SHO-143). Count it as work while it flies.
  noteInflightCall(projectId, 1)
  try {
    const { deriveProjectRuntimeToken } = await import('../lib/project-runtime-token')
    const runtimeToken = await deriveProjectRuntimeToken(projectId, { workspaceId })

    let runtimeUrl: string
    let runtimeKey: string | null = opts.runtimeKey ?? null
    const overridden = opts.runtimeUrl ?? (runtimeUrlOverride ? await runtimeUrlOverride(projectId) : null)
    if (overridden) {
      runtimeUrl = overridden
    } else if (process.env.SHOGO_LOCAL_MODE === 'true') {
      // Desktop: every project runs on the host RuntimeManager. The tunnel /
      // Redis resolver below is cloud-only and stays out of the local bundle.
      // Agent-initiated forwards are background work (SHO-226): they must not
      // consume a warm-preview slot.
      const { resolveProjectPodUrl } = await import('../lib/resolve-pod-url')
      const resolved = await resolveProjectPodUrl(projectId, { logTag: 'AgentCall', background: true })
      runtimeUrl = resolved.url
      runtimeKey = resolved.runtimeKey ?? runtimeKey
    } else {
      const { resolveAgentProxyPodUrl } = await import('../lib/agent-proxy-resolver')
      const resolution = await resolveAgentProxyPodUrl(projectId, { logTag: 'AgentCall' })
      if (!resolution.ok) return { status: resolution.status, body: resolution.body }

      if (resolution.kind === 'tunnel') {
        const { relayAgentProxyViaTunnel } = await import('../lib/tunnel-relay')
        const res = await relayAgentProxyViaTunnel({
          c,
          instanceId: resolution.instanceId,
          workspaceId: resolution.workspaceId,
          projectId,
          agentPath,
          cleanPath: agentPath,
          method: 'POST',
          body: forwardBody,
          headers: { 'content-type': 'application/json', 'x-runtime-token': runtimeToken, ...extraHeaders },
        })
        const json = await res.json().catch(() => ({}))
        return { status: res.status, body: json }
      }
      runtimeUrl = resolution.url
      runtimeKey = resolution.runtimeKey ?? runtimeKey
    }

    const post = () =>
      runtimeFetch({
        logTag: 'agent-call',
        runtimeKey,
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-runtime-token': runtimeToken, ...extraHeaders },
          body: forwardBody,
          signal: AbortSignal.timeout(opts.timeoutMs),
        },
        resolve: async () => `${runtimeUrl}${agentPath}`,
      })

    // `wakeRemoteTarget` returns as soon as it has a URL, which on metal can be
    // before the guest accepts connections. One retry turns that instant into a
    // normal call instead of a hard failure (SHO-125).
    //
    // A timeout is not that: it already spent the whole budget, so retrying
    // doubles the wait on a hung target for no new information.
    const isTimeout = (err: any) => err?.name === 'TimeoutError' || err?.name === 'AbortError'
    let res: Response
    try {
      res = await post()
    } catch (err) {
      if (!opts.retryOnTransportError || isTimeout(err)) throw err
      await new Promise((resolve) => setTimeout(resolve, REMOTE_TRANSPORT_RETRY_DELAY_MS))
      res = await post()
    }
    const json = await res.json().catch(() => ({}))
    return { status: res.status, body: json }
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    if (!timedOut) {
      if (!opts.reportUndelivered) {
        // A chat/pipeline hop keeps its old contract: the runtime was reachable
        // but the call failed. Only a tool delivery (below) reports "not
        // delivered".
        return {
          status: 502,
          body: { error: { code: 'agent_call_failed', message: err?.message ?? 'Failed to reach the target runtime' } },
        }
      }
      // A transport failure means we could not deliver, not that a gateway
      // returned a bad response. MDN's 502 is the latter; the target simply
      // was not ready, and that is a 503 with a retry hint (SHO-125).
      return {
        status: 503,
        body: {
          error: {
            code: 'target_not_ready',
            message:
              opts.retryOnTransportError
                ? `Project ${projectId}'s runtime is not accepting requests yet (${err?.message ?? err}). Retry shortly.`
                : `Project ${projectId}'s runtime did not accept the request (${err?.message ?? err}), so it may not have run. Check the project's files before retrying.`,
            retryAfterSeconds: 2,
          },
        },
        // Also in the body: a keepalive response has already sent its status
        // line, so `Retry-After` can only travel in the body for those callers.
        headers: { 'Retry-After': '2' },
      }
    }
    return {
      status: 504,
      body: {
        error: {
          code: 'agent_call_timeout',
          message: opts.timeoutMessage ?? `The target runtime did not reply within ${Math.round(opts.timeoutMs / 1000)}s.`,
        },
      },
    }
  } finally {
    noteInflightCall(projectId, -1)
  }
}
