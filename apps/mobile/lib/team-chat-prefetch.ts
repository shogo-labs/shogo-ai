// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The first page of a channel the URL already names, fetched while the shell
 * is still resolving its own requests (SHO-705 AC5).
 *
 * A `/c/<id>` boot used to fetch `/api/conversations/:id` and only then start
 * `/messages`, because the timeline mounts behind the header. Both URLs are
 * known from the route, so the page can be asked for in the same tick as the
 * conversation detail and the timeline picks up the answer it already asked
 * for — one round trip from the session instead of two. A prefetch nobody
 * consumes (the user navigated away before the pane mounted) is dropped after
 * `PREFETCH_TTL_MS` so the map cannot grow.
 */
import { teamChatApi, type MessagePage } from './team-chat-api'
import { chatHistoryKey, conversationHistoryKey, peekChatHistory } from './chat-history-store'

/** Matches `PAGE_SIZE` in `hooks/useTeamChat` — the timeline asks for this page first. */
const PREFETCH_PAGE_SIZE = 50
/** Long enough for the shell to reach the timeline, short enough to never leak. */
const PREFETCH_TTL_MS = 60_000

const pending = new Map<string, Promise<MessagePage>>()

function prefetchKey(conversationId: string, threadRootId: string | null): string {
  return `${conversationId}|${threadRootId ?? ''}`
}

/**
 * Start the first page for the conversation on screen. Safe to call more than
 * once: a second call while the first is in flight returns the same promise.
 */
export function prefetchTimeline(
  conversationId: string,
  threadRootId: string | null = null,
  scope: { userId: string | null; origin: string } | null = null,
): Promise<MessagePage> | null {
  const key = prefetchKey(conversationId, threadRootId)
  const existing = pending.get(key)
  if (existing) return existing
  // A warm open paints its saved slice and only asks for a delta, so the page
  // would be a request nobody reads. `scope` is what the timeline keys that
  // slice under; without it (tests, a caller with no session) always prefetch.
  if (scope?.userId) {
    const historyKey = chatHistoryKey(
      scope.userId,
      scope.origin,
      conversationHistoryKey(conversationId, threadRootId),
    )
    if (peekChatHistory('team', historyKey)?.messages.length) return null
  }
  let request: Promise<MessagePage>
  try {
    request = teamChatApi().messages(conversationId, {
      threadRootId: threadRootId ?? undefined,
      limit: PREFETCH_PAGE_SIZE,
    })
  } catch {
    return null
  }
  pending.set(key, request)
  // A rejected prefetch must never be an unhandled rejection: the timeline
  // rethrows through its own error path when it takes the promise.
  request.catch(() => {})
  const timer = setTimeout(() => {
    if (pending.get(key) === request) pending.delete(key)
  }, PREFETCH_TTL_MS)
  // Timers keep a Bun test runner alive; the browser and RN do not care.
  const unref = (timer as unknown as { unref?: () => void }).unref
  unref?.call(timer)
  return request
}

/**
 * The page that was already asked for, handed to the timeline exactly once.
 * Returns null when nothing was prefetched, so the caller fetches as before.
 */
export function takePrefetchedTimeline(
  conversationId: string,
  threadRootId: string | null = null,
): Promise<MessagePage> | null {
  const key = prefetchKey(conversationId, threadRootId)
  const request = pending.get(key)
  if (!request) return null
  pending.delete(key)
  return request
}

/** Sign-out and tests: forget anything in flight. */
export function resetTimelinePrefetch(): void {
  pending.clear()
}
