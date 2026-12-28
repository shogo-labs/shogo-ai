// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one place a 402 usage gate records that it happened.
 *
 * Before this, only `project-chat.ts` reported it (`usage_limit_hit`), the
 * workspace chat — where nearly all traffic is — told nobody, and nothing was
 * persisted. So "how many people hit the free cap, and did they come back"
 * was unanswerable (SHO-258 §2), and the credits-reset job (§4) had no
 * durable "this wallet is owed a 'your agent is back'" flag to work from.
 *
 * Every 402 site reaches here through `buildUsageLimitInfo`, so adding a route
 * later can't silently skip the instrumentation.
 */
import { prisma } from './prisma'
import { ANALYTICS_EVENTS, createDailyOnce, trackAnalyticsEvent, utcDay } from './product-events'

export interface UsageLimitHit {
  workspaceId: string
  /** Whose cap it is. Omitted for runtime/internal turns, which have no user. */
  userId?: string | null
  /** The window that gated the request (`five_hour` / `weekly`) when known. */
  window?: string | null
  /** Which surface was blocked, for segmentation: chat / ai-proxy / voice. */
  source?: string
}

/**
 * An account this young is still in its first session for funnel purposes
 * (SHO-614, G8): the visitor whose first idea was refused before it finished
 * is a different problem from a long-standing user hitting a weekly cap.
 */
const FIRST_SESSION_MS = 24 * 60 * 60 * 1000

/**
 * Best-effort: a metrics write must never turn a 402 into a 500, so every step
 * is individually guarded and the whole thing resolves.
 */
export async function reportUsageLimitHit(hit: UsageLimitHit): Promise<void> {
  const userId = hit.userId && hit.userId !== 'system' ? hit.userId : null
  const now = new Date()
  let firstSession = false

  if (userId) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { createdAt: true },
      })
      firstSession =
        !!user?.createdAt && now.getTime() - user.createdAt.getTime() <= FIRST_SESSION_MS
    } catch (error: any) {
      console.warn('[usage-cap] createdAt read failed:', error?.message ?? error)
    }

    try {
      // Set once — the funnel wants "first cap", not "last cap".
      await prisma.user.updateMany({
        where: { id: userId, firstCapHitAt: null },
        data: { firstCapHitAt: now },
      })
    } catch (error: any) {
      console.warn('[usage-cap] firstCapHitAt write failed:', error?.message ?? error)
    }
  }

  try {
    // Set once per cap: refreshed only after the reset job clears it.
    await prisma.usageWallet.updateMany({
      where: { workspaceId: hit.workspaceId, capNotifyPendingAt: null },
      data: { capNotifyPendingAt: now },
    })
  } catch (error: any) {
    console.warn('[usage-cap] capNotifyPendingAt write failed:', error?.message ?? error)
  }

  if (userId) {
    // Fire-and-forget: neither call may slow down a 402 the user is waiting on.
    void trackAnalyticsEvent(userId, ANALYTICS_EVENTS.HIT_CAP, {
      workspace_id: hit.workspaceId,
      window: hit.window ?? null,
      source: hit.source ?? 'chat',
      first_session: firstSession,
    })
    void import('./usage-limit-email')
      .then((m) => m.sendUsageLimitUpgradeEmail(userId, hit.workspaceId))
      .catch((error: any) => console.warn('[usage-cap] upgrade email failed:', error?.message ?? error))
  }
}

const previewSeenOnce = createDailyOnce()

/**
 * Marks the first time a user opened one of their own project previews — the
 * funnel step between "sent a message" and "came back" (SHO-258 §7) — and
 * sends PostHog `preview_seen` once per user, project and UTC day, with
 * `first_preview` on the open that set the marker. Returns whether an event
 * was sent (tests assert on it).
 */
export async function recordFirstPreviewSeen(
  userId: string | null | undefined,
  projectId?: string | null,
  now: Date = new Date(),
): Promise<boolean> {
  if (!userId || userId === 'system') return false
  let firstPreview = false
  try {
    const claim = await prisma.user.updateMany({
      where: { id: userId, firstPreviewSeenAt: null },
      data: { firstPreviewSeenAt: now },
    })
    firstPreview = claim.count === 1
  } catch (error: any) {
    console.warn('[usage-cap] firstPreviewSeenAt write failed:', error?.message ?? error)
  }
  if (!projectId) return false
  const key = `${userId}:${projectId}`
  if (!previewSeenOnce(key, now)) return false
  void trackAnalyticsEvent(
    userId,
    ANALYTICS_EVENTS.PREVIEW_SEEN,
    { project_id: projectId, first_preview: firstPreview },
    { dedupeKey: `${key}:${utcDay(now)}` },
  )
  return true
}
