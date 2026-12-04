// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shared chat transport URL builder.
 *
 * Builds the chat API endpoint URL for a project. Used by both web and mobile
 * to create their DefaultChatTransport instances.
 */

import { useMemo } from 'react'
import { createAutoResumingFetch, type QueuedChatTurn } from './auto-resuming-fetch'
import { trimLegacyInlineAttachments, type ChatHistoryMessage } from './trim-history-attachments'

export interface ChatTransportOptions {
  /** API base URL (e.g., "http://localhost:8002" or "" for same-origin) */
  apiBaseUrl?: string
  /** Project ID for routing to the correct chat endpoint */
  projectId: string | undefined
  /**
   * Workspace ID for routing to the workspace-scoped chat endpoint
   * (`/api/workspaces/:workspaceId/chat`). When set it takes precedence
   * over `projectId` so a workspace session chats against the merged-root
   * runtime instead of a single project pod. `localAgentUrl` still wins
   * (direct-to-runtime local dev).
   */
  workspaceId?: string | undefined
  /** Direct agent URL for local development (bypasses API proxy) */
  localAgentUrl?: string | null
  /** Fetch credentials mode */
  credentials?: RequestCredentials
  /** Custom fetch implementation (e.g., expo/fetch for React Native streaming) */
  fetch?: typeof globalThis.fetch
  /** Extra headers to include with every request (e.g. Cookie for native auth) */
  headers?: Record<string, string> | (() => Record<string, string>)
  /**
   * Chat-session id sent as `X-Chat-Session-Id` on every chat POST. The
   * server uses it to key the proxy billing session by
   * `(projectId, chatSessionId)` so concurrent chat panels on the same
   * project bill independently. Optional — omit on the very first turn of
   * a brand-new session (the server falls back to a legacy projectId-only
   * billing-session key for that one turn).
   */
  chatSessionId?: string | null
  /**
   * When true (default) the chat fetch is wrapped with auto-resume so a
   * mid-turn disconnect transparently reconnects via `?fromSeq=N` instead
   * of leaving the UI stuck on a half-rendered message. Set to false to
   * opt out (e.g. for legacy environments without the durable runtime).
   */
  durableResume?: boolean
  /**
   * Forwarded to the auto-resuming-fetch wrapper. Fires for every chunk
   * read off the underlying body, including SSE comment lines like the
   * API's `: proxy-keep-alive\n\n` heartbeat. Use this to feed a stall
   * watchdog that needs wire-level liveness rather than AI-SDK status
   * flips. Ignored when `durableResume` is false (no wrapper exists).
   */
  onChunk?: (info: { bytes: number; resumed: boolean }) => void
  /**
   * Accessor for the current send's client-generated turn idempotency id,
   * read fresh on every POST and forwarded as `X-Client-Turn-Id`. The caller
   * (e.g. `ChatPanel`) sets the value right before invoking `sendMessage()`
   * and reuses the SAME id across retries of one logical send (notably the
   * offline send queue re-POSTing a message after a network failure) so the
   * server can recognize a retry and attach to the existing turn instead of
   * starting a duplicate one — see `X-Client-Turn-Id` handling in
   * `apps/api/src/routes/project-chat.ts`. Return `undefined`/omit to send
   * no header (older servers ignore unknown headers).
   */
  getClientTurnId?: () => string | undefined
  /**
   * Ask the runtime to answer `resumeStream()` with the message built so far
   * as one `data-message-snapshot` chunk instead of replaying the buffered
   * turn. Only enable it when the transport is wrapped with
   * `withResumeReplayReset` (or otherwise consumes that chunk): the snapshot
   * chunk is not a message part and the SDK would not apply it. Runtimes that
   * predate it ignore the flag and replay as before.
   */
  resumeSnapshot?: boolean
  /**
   * Called when the server queued the send instead of running it (SHO-689):
   * the workspace's desktop is offline and the turn waits for it. The response
   * is an empty stream, so nothing else about the send changes.
   */
  onQueuedTurn?: (turn: QueuedChatTurn) => void
}

export interface ChatTransportConfig {
  api: string
  credentials?: RequestCredentials
  fetch?: typeof globalThis.fetch
  headers?: Record<string, string> | (() => Record<string, string>)
  prepareSendMessagesRequest?: (options: {
    id: string
    messages: any[]
    body: Record<string, any> | undefined
    headers: HeadersInit | undefined
    credentials: RequestCredentials | undefined
    api: string
    trigger: 'submit-message' | 'regenerate-message'
    messageId: string | undefined
  }) => {
    body: object
    headers?: HeadersInit
    credentials?: RequestCredentials
    api?: string
  }
  prepareReconnectToStreamRequest?: (options: { id: string; api: string }) => { api?: string }
}

/**
 * Build the chat API endpoint URL for a given project.
 */
export function buildChatApiUrl(
  apiBaseUrl: string,
  projectId: string | undefined,
  localAgentUrl?: string | null,
  workspaceId?: string | undefined,
): string {
  if (localAgentUrl) return `${localAgentUrl}/agent/chat`
  if (workspaceId) return `${apiBaseUrl}/api/workspaces/${workspaceId}/chat`
  if (projectId) return `${apiBaseUrl}/api/projects/${projectId}/chat`
  return `${apiBaseUrl}/api/chat`
}

/**
 * Build the read-only durable-turn snapshot URL for a given chat session.
 *
 * Used by the client to ask the runtime "is there a live turn buffered for
 * this session?" *before* deciding whether to attach to /stream. Without
 * this probe we'd fire `useChat({ resume: true })` blindly on every mount
 * and the server logs would fill up with orphan
 * `[AgentChat] Stream reconnect ... snapshot=none` lines (and, worse, the
 * resume call would race the /chat-messages history fetch — see
 * `chat-load-decision.ts` for the regression that motivated probing).
 *
 * Mirrors `defaultBuildResumeUrl` in `auto-resuming-fetch.ts` so all three
 * URLs (post / resume / turn) share the same base path.
 */
export function buildChatTurnUrl(
  apiBaseUrl: string,
  projectId: string | undefined,
  localAgentUrl: string | null | undefined,
  chatSessionId: string,
  workspaceId?: string | undefined,
): string {
  const base = buildChatApiUrl(apiBaseUrl, projectId, localAgentUrl, workspaceId).replace(/\/+$/, '')
  return `${base}/${encodeURIComponent(chatSessionId)}/turn`
}

/**
 * Build the URL that lists a chat's still-running tasks.
 *
 * The list is how a window learns that background work is in flight and, when
 * it empties, that a `[Task update]` wake is about to be queued for this
 * session — so it has to exist for a workspace chat too, which resolves its
 * runtime differently from a project chat.
 *
 * Returns null when the caller has no chat scope at all.
 */
export function buildChatTasksUrl(
  apiBaseUrl: string,
  projectId: string | undefined,
  localAgentUrl: string | null | undefined,
  chatSessionId: string,
  workspaceId?: string | undefined,
): string | null {
  const session = encodeURIComponent(chatSessionId)
  if (localAgentUrl) return `${localAgentUrl.replace(/\/+$/, '')}/agent/chat/${session}/tasks`
  if (workspaceId) {
    return `${apiBaseUrl.replace(/\/+$/, '')}/api/workspaces/${workspaceId}/chat/${session}/tasks`
  }
  if (projectId) {
    return `${apiBaseUrl.replace(/\/+$/, '')}/api/projects/${projectId}/agent-proxy/agent/chat/${session}/tasks`
  }
  return null
}

/**
 * The `messages` array a chat turn POSTs.
 *
 * The runtime reads only the newest user message out of the body and treats its
 * own session as the source of truth, so a normal send posts just the turn
 * being sent instead of the whole loaded transcript — which used to be ~800 KB
 * at the median and 26 MB at the top end, and made a send on mobile data look
 * like it never went out (SHO-402).
 *
 * A cold or evicted runtime gets its context from `historySeed`, which every
 * typed-turn API route attaches (`historySeedForTurn`) and the runtime applies
 * only when its session is empty. `directToRuntime` is the exception: a
 * `localAgentUrl` request (and the remote-instance proxy, which has no
 * `prepareSendMessagesRequest` at all) goes straight to `/agent/chat` with no
 * API hop to attach the seed, so that path keeps the full transcript.
 */
export function outgoingChatMessages<M extends ChatHistoryMessage>(
  messages: M[],
  options: { directToRuntime?: boolean } = {},
): M[] {
  if (options.directToRuntime) return trimLegacyInlineAttachments(messages)
  if (messages.length <= 1) return messages
  // Everything from the newest user message on is the turn being sent (a
  // regenerate re-sends that same message, so its attachments stay).
  let start = messages.length - 1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      start = i
      break
    }
  }
  return trimLegacyInlineAttachments(messages.slice(start))
}

/**
 * The body a chat turn POSTs: the caller's own fields plus the small set this
 * transport owns, with `messages` reduced by `outgoingChatMessages`.
 */
export function prepareChatSendBody({
  id,
  messages,
  body,
  trigger,
  messageId,
  directToRuntime,
}: {
  id: string
  messages: any[]
  body: Record<string, any> | undefined
  trigger: 'submit-message' | 'regenerate-message'
  messageId: string | undefined
  directToRuntime: boolean
}): Record<string, unknown> {
  return {
    ...body,
    id,
    messages: outgoingChatMessages(messages, { directToRuntime }),
    trigger,
    messageId,
  }
}

/**
 * Hook that returns a memoized chat transport config for DefaultChatTransport.
 */
export function useChatTransportConfig({
  apiBaseUrl = '',
  projectId,
  workspaceId,
  localAgentUrl,
  credentials,
  fetch: customFetch,
  headers,
  chatSessionId,
  durableResume = true,
  onChunk,
  getClientTurnId,
  resumeSnapshot = false,
  onQueuedTurn,
}: ChatTransportOptions): ChatTransportConfig | undefined {
  return useMemo(() => {
    if (!projectId && !workspaceId && !localAgentUrl) return undefined

    const baseFetch = customFetch ?? globalThis.fetch
    const fetch = durableResume
      ? createAutoResumingFetch(baseFetch.bind(globalThis), { onChunk, onQueued: onQueuedTurn })
      : baseFetch

    // Compose `headers` so the caller-provided headers (cookies, auth), the
    // chat-session header, and the per-send turn idempotency header are all
    // forwarded. The AI SDK accepts either a static record or a thunk;
    // collapse both forms here. `getClientTurnId` is read fresh on every
    // request (unlike `chatSessionId`, which is fixed for this transport
    // instance) so each send can carry its own id.
    const composedHeaders: ChatTransportConfig['headers'] | undefined =
      chatSessionId || getClientTurnId
        ? () => {
            const base = typeof headers === 'function' ? headers() : headers ?? {}
            const result: Record<string, string> = { ...base }
            if (chatSessionId) result['X-Chat-Session-Id'] = chatSessionId
            const clientTurnId = getClientTurnId?.()
            if (clientTurnId) result['X-Client-Turn-Id'] = clientTurnId
            return result
          }
        : headers

    return {
      api: buildChatApiUrl(apiBaseUrl, projectId, localAgentUrl, workspaceId),
      credentials,
      fetch,
      headers: composedHeaders,
      // Only the turn being sent rides in the body; the API attaches the
      // durable history seed for a cold runtime (SHO-402). A `localAgentUrl`
      // request bypasses that API hop, so it keeps the whole transcript.
      prepareSendMessagesRequest: ({ id, messages, body, headers: requestHeaders, credentials: requestCredentials, api, trigger, messageId }) => ({
        body: prepareChatSendBody({
          id,
          messages,
          body,
          trigger,
          messageId,
          directToRuntime: Boolean(localAgentUrl),
        }),
        headers: requestHeaders,
        credentials: requestCredentials,
        api,
      }),
      ...(resumeSnapshot && {
        // Same URL the SDK builds by default, plus the snapshot flag. The
        // auto-resuming fetch strips the query for its own `?fromSeq=N`
        // reconnects, which replay deltas and never ask for a snapshot.
        prepareReconnectToStreamRequest: ({ id, api }) => ({ api: `${api}/${id}/stream?snapshot=1` }),
      }),
    }
  }, [apiBaseUrl, projectId, workspaceId, localAgentUrl, credentials, customFetch, headers, chatSessionId, durableResume, onChunk, getClientTurnId, resumeSnapshot, onQueuedTurn])
}
