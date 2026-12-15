// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Every ad conversion a single chat turn can produce (SHO-635, SHO-708).
 *
 * Called once from the one place a person's message is written
 * (`chat-user-message.ts`), so a new chat surface gets all three for free, and
 * every one of them is fire-and-forget: a turn must never wait on an ad vendor.
 *
 *   - **`Activated`** — the first *typed* message inside 72h of sign-up.
 *   - **`Engaged`** — the 5th typed message inside 24h (SHO-708).
 *   - **`Returned`** — a typed message 20h–7d after sign-up (SHO-708).
 *
 * An `auto` turn — one the app sent on the person's behalf, such as the
 * onboarding build brief or the marketplace install message — produces none of
 * them: the person has not done anything yet, and counting it was what had
 * `Activated` firing for ~71% of sign-ups.
 *
 * The person and their attribution row are read **once** here, and a reporter
 * whose window is closed or whose marker is already claimed is not called at
 * all, so an ordinary message costs two point lookups rather than six. Each
 * reporter still re-checks its own claim, so this pre-filter can only skip a
 * send that could not have fired, never produce a duplicate.
 */
import { ACTIVATION_WINDOW_MS, reportActivatedConversion } from './activated-event'
import {
  ENGAGED_WINDOW_MS,
  RETURNED_WINDOW_END_MS,
  RETURNED_WINDOW_START_MS,
  loadEngagementSnapshot,
  reportEngagedConversion,
  reportReturnedConversion,
} from './engagement-events'
import { isMetaCapiConfigured } from './meta-capi'
import { ANALYTICS_EVENTS, trackAnalyticsEvent, type AnalyticsEvent } from './product-events'
import { adConversionsAllowed } from '../../../../packages/shared-app/src/lib/conversion-events'

/** How the app produced the message this turn is about. */
export type MessageOrigin = 'typed' | 'auto'

export interface TurnConversionsInput {
  userId: string
  /** `'auto'` when the app sent this message for the person; anything else is typed. */
  messageOrigin?: MessageOrigin
  /** The page the message came from, resolved once in the route. */
  sourceUrl?: string | null
  clientIp?: string | null
  userAgent?: string | null
  /** Test seam. */
  now?: number
}

export interface TurnConversionResults {
  activated: boolean
  engaged: boolean
  returned: boolean
}

const NONE: TurnConversionResults = { activated: false, engaged: false, returned: false }

/**
 * Report this turn to Meta. Resolves with what was sent (tests assert on it);
 * production callers ignore the result.
 */
export async function reportTurnConversions(
  input: TurnConversionsInput,
): Promise<TurnConversionResults> {
  if (input.messageOrigin === 'auto') return NONE
  if (!isMetaCapiConfigured()) return NONE

  const now = input.now ?? Date.now()

  let snapshot: Awaited<ReturnType<typeof loadEngagementSnapshot>>
  try {
    snapshot = await loadEngagementSnapshot(input.userId)
  } catch (error: any) {
    console.warn('[TurnConversions] skipped:', error?.message ?? error)
    return NONE
  }
  // No user or no attribution row: nothing can be claimed, so nothing is sent.
  if (!snapshot) return NONE

  const { attribution } = snapshot
  const sinceSignup = now - snapshot.user.createdAt.getTime()
  // An EEA/UK/CH visitor who has not accepted the banner gets none of the
  // three. Each reporter repeats this gate; deciding it here keeps a declined
  // visitor from paying for three reads on every message.
  if (!adConversionsAllowed(attribution)) return NONE

  const shared = {
    userId: input.userId,
    sourceUrl: input.sourceUrl ?? null,
    clientIp: input.clientIp ?? null,
    userAgent: input.userAgent ?? null,
    now,
  }

  const results: TurnConversionResults = { ...NONE }

  // Settled individually: one vendor hiccup must not cost the other two.
  const work: Promise<void>[] = []

  if (!attribution.activatedAt && sinceSignup <= ACTIVATION_WINDOW_MS) {
    work.push(
      reportActivatedConversion(shared)
        .then((sent) => {
          results.activated = sent
        })
        .catch(() => {}),
    )
  }
  if (!attribution.engagedAt && sinceSignup <= ENGAGED_WINDOW_MS) {
    work.push(
      reportEngagedConversion({ ...shared, snapshot })
        .then((sent) => {
          results.engaged = sent
        })
        .catch(() => {}),
    )
  }
  if (
    !attribution.returnedAt &&
    sinceSignup >= RETURNED_WINDOW_START_MS &&
    sinceSignup < RETURNED_WINDOW_END_MS
  ) {
    work.push(
      reportReturnedConversion({ ...shared, snapshot })
        .then((sent) => {
          results.returned = sent
        })
        .catch(() => {}),
    )
  }

  await Promise.all(work)
  mirrorToPostHog(input.userId, results)
  return results
}

/**
 * The same milestones as PostHog events, sent only when Meta's was, so a
 * PostHog cohort's `activated` count is exactly the number Meta optimises on.
 * Each one is once per user (its marker is claimed once), and its uuid is keyed
 * on the user, so PostHog keeps one copy even if a send escapes twice.
 */
function mirrorToPostHog(userId: string, results: TurnConversionResults): void {
  const mirrored: Array<[keyof TurnConversionResults, AnalyticsEvent]> = [
    ['activated', ANALYTICS_EVENTS.ACTIVATED],
    ['engaged', ANALYTICS_EVENTS.ENGAGED],
    ['returned', ANALYTICS_EVENTS.RETURNED],
  ]
  for (const [key, event] of mirrored) {
    if (results[key]) void trackAnalyticsEvent(userId, event, {}, { dedupeKey: userId })
  }
}
