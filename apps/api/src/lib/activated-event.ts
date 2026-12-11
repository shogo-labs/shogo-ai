// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one `Activated` conversion per user (SHO-635).
 *
 * Meta saw a sign-up (~120/wk) and a purchase (~19/wk) and nothing between, so
 * an ad set had no event to leave learning on before the money. `Activated` is
 * the moment a new account actually *used* the product: their first agent turn.
 * It is a custom event because Meta has no standard one for it.
 *
 * Since SHO-708 it is the first *typed* message: the app sends a few turns on
 * the person's behalf (the onboarding build brief, the marketplace install
 * message) and counting one of those as activation inflated the event to ~71%
 * of sign-ups. The caller decides — see `reportTurnConversions`, which never
 * calls this for an `auto` turn.
 *
 * Exactly-once is enforced by the database, not by this function's bookkeeping:
 * `SignupAttribution.activatedAt` is claimed with a conditional update
 * (`where activatedAt: null`) *before* the send, so a second turn, a second
 * device or two turns racing each other produce one winner and one event. The
 * event id is `activated_<userId>`, so even a retried POST of the same send
 * dedupes in Meta.
 *
 * It only counts inside the 72h after sign-up: a first turn a month later says
 * nothing about the ad that brought the account in, and it would make every
 * weekly cohort's activation rate creep towards 100% for free.
 *
 * Never throws — a chat turn must not fail because an ad vendor is down.
 */
import { prisma } from './prisma'
import { buildMetaEvent, isMetaCapiConfigured, sendMetaEvents } from './meta-capi'
import { activatedEventId, adConversionsAllowed } from '../../../../packages/shared-app/src/lib/conversion-events'

/** How long after sign-up a first turn still counts as `Activated`. */
export const ACTIVATION_WINDOW_MS = 72 * 60 * 60 * 1000

export interface ActivatedInput {
  userId: string
  /** The turn's request IP, forwarded to Meta unhashed (it hashes itself). */
  clientIp?: string | null
  /** The turn's user agent, forwarded to Meta unhashed. */
  userAgent?: string | null
  /** The page the typed message came from (`event_source_url`, SHO-708). */
  sourceUrl?: string | null
  /** Test seam. */
  now?: number
}

/**
 * Report this user's first agent turn, if it is their first and it is early
 * enough. Returns whether an event was sent (tests assert the exactly-once
 * property through it).
 */
export async function reportActivatedConversion(input: ActivatedInput): Promise<boolean> {
  if (!isMetaCapiConfigured()) return false

  const now = input.now ?? Date.now()
  try {
    const [user, attribution] = await Promise.all([
      prisma.user.findUnique({
        where: { id: input.userId },
        select: { email: true, createdAt: true },
      }),
      prisma.signupAttribution.findUnique({
        where: { userId: input.userId },
        select: { fbc: true, fbp: true, fbclid: true, country: true, adConsent: true, activatedAt: true },
      }),
    ])
    if (!user) return false
    // No attribution row means there is nowhere to claim the marker, so there
    // is no way to keep the promise of one event per user; send nothing.
    if (!attribution) return false
    if (attribution.activatedAt) return false
    if (now - user.createdAt.getTime() > ACTIVATION_WINDOW_MS) return false
    // An EEA/UK/CH visitor who has not accepted the banner gets nothing — from
    // any of the four sends, `Activated` included.
    if (!adConversionsAllowed(attribution)) return false

    const claim = await prisma.signupAttribution.updateMany({
      where: { userId: input.userId, activatedAt: null },
      data: { activatedAt: new Date(now) },
    })
    if (claim.count !== 1) return false

    const event = buildMetaEvent({
      eventName: 'Activated',
      eventId: activatedEventId(input.userId),
      email: user.email,
      externalId: input.userId,
      fbc: attribution.fbc,
      fbclid: attribution.fbclid,
      fbp: attribution.fbp,
      clientIp: input.clientIp ?? null,
      userAgent: input.userAgent ?? null,
      sourceUrl: input.sourceUrl ?? null,
      eventTime: now,
    })
    void sendMetaEvents([event]).catch(() => {})
    return true
  } catch (error: any) {
    console.warn('[Activated] conversion skipped:', error?.message ?? error)
    return false
  }
}
