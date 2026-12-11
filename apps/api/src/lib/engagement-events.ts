// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The two early signals an ad set can learn on before the purchase (SHO-708).
 *
 * Meta saw a sign-up (~700/wk) and a purchase (~19/wk) with only `Activated`
 * between them, and `Activated` fires for ~71% of sign-ups, so it is barely
 * more selective than `CompleteRegistration`. On prod-US sign-ups
 * (23 Nov – 10 Dec, 1,735 users, 28 checkouts, 1.6% base rate) two sharper
 * moments showed up, and both clear Meta's ~50 events/week guide:
 *
 *   - **Engaged** — the 5th typed message within 24h of sign-up: 14.5% of
 *     sign-ups (~100/wk), 4.8% checkout, 3.0× the base rate.
 *   - **Returned** — the first typed message 20h–7d after sign-up: 8.5%
 *     (~60/wk), 10.2% checkout, 6.4× the base rate.
 *
 * Dollar spend is deliberately not the measure: a free trial lifts the limit,
 * so spend partly measures having already checked out.
 *
 * Both keep `Activated`'s promises, and they are kept by the database, not by
 * this file's bookkeeping:
 *
 *   - the counter is a single atomic `increment`, so two turns arriving at once
 *     read 5 and 6 rather than both reading 4;
 *   - each claim is a conditional `updateMany where …At: null` *before* the
 *     send, so a retried POST or two racing turns produce one winner;
 *   - the event id is `<name>_<userId>`, so even a second escaped send dedupes
 *     in Meta.
 *
 * Never throws — a chat turn must not fail because an ad vendor is down.
 */
import { prisma } from './prisma'
import { buildMetaEvent, isMetaCapiConfigured, sendMetaEvents } from './meta-capi'
import {
  adConversionsAllowed,
  engagedEventId,
  returnedEventId,
} from '../../../../packages/shared-app/src/lib/conversion-events'

/**
 * Typed messages that make a sign-up `Engaged`. Five is the threshold the data
 * in this card's description was cut at: 14.5% of sign-ups, 3.0× lift.
 */
export const ENGAGED_MESSAGE_THRESHOLD = 5

/** How long after sign-up typed messages count towards `Engaged`: 24 hours. */
export const ENGAGED_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * The earliest a typed message counts as `Returned`: 20 hours after sign-up.
 *
 * The lower bound is what makes it a *return*: a message at 19h is still the
 * same sitting, and the 20h–7d cohort is the one that converted 6.4×.
 */
export const RETURNED_WINDOW_START_MS = 20 * 60 * 60 * 1000

/** The latest a typed message still counts as `Returned`: 7 days. */
export const RETURNED_WINDOW_END_MS = 7 * 24 * 60 * 60 * 1000

/** The person and their attribution row, read once for this turn. */
export interface EngagementSnapshot {
  user: { email: string | null; createdAt: Date }
  attribution: {
    fbc: string | null
    fbp: string | null
    fbclid: string | null
    country: string | null
    adConsent: boolean | null
    /** Read here too, so one snapshot answers all three conversions. */
    activatedAt: Date | null
    engagedAt: Date | null
    returnedAt: Date | null
  }
}

export interface EngagementInput {
  userId: string
  /** The turn's request IP, forwarded to Meta unhashed (it hashes itself). */
  clientIp?: string | null
  /** The turn's user agent, forwarded to Meta unhashed. */
  userAgent?: string | null
  /** The page the typed message came from (`event_source_url`). */
  sourceUrl?: string | null
  /**
   * The rows the caller already read for this turn, so a turn that reports more
   * than one conversion does not read them again. Null means "already looked,
   * nothing there"; omitted means this call reads them itself.
   */
  snapshot?: EngagementSnapshot | null
  /** Test seam. */
  now?: number
}

interface LoadedTurn extends EngagementSnapshot {
  now: number
}

/**
 * Read the person and their attribution row, or null when either is missing.
 *
 * A caller reporting several conversions for one turn reads this once and hands
 * it in (`snapshot`); each reporter still re-checks its own claim, so a stale
 * snapshot can only ever cost a skipped send, never a duplicate.
 */
export async function loadEngagementSnapshot(userId: string): Promise<EngagementSnapshot | null> {
  const [user, attribution] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, createdAt: true },
    }),
    prisma.signupAttribution.findUnique({
      where: { userId },
      select: {
        fbc: true,
        fbp: true,
        fbclid: true,
        country: true,
        adConsent: true,
        activatedAt: true,
        engagedAt: true,
        returnedAt: true,
      },
    }),
  ])
  if (!user || !attribution) return null
  return { user, attribution }
}

/** The snapshot for this turn, plus the two gates every send passes. */
async function loadForSend(input: EngagementInput): Promise<LoadedTurn | null> {
  const snapshot =
    input.snapshot !== undefined ? input.snapshot : await loadEngagementSnapshot(input.userId)
  if (!snapshot) return null
  // An EEA/UK/CH visitor who has not accepted the banner gets nothing — from any
  // send, and nothing is claimed or counted for them either.
  if (!adConversionsAllowed(snapshot.attribution)) return null
  return { ...snapshot, now: input.now ?? Date.now() }
}

function eventFor(
  name: 'Engaged' | 'Returned',
  input: EngagementInput,
  loaded: LoadedTurn,
): ReturnType<typeof buildMetaEvent> {
  return buildMetaEvent({
    eventName: name,
    eventId: name === 'Engaged' ? engagedEventId(input.userId) : returnedEventId(input.userId),
    email: loaded.user.email,
    externalId: input.userId,
    fbc: loaded.attribution.fbc,
    fbclid: loaded.attribution.fbclid,
    fbp: loaded.attribution.fbp,
    clientIp: input.clientIp ?? null,
    userAgent: input.userAgent ?? null,
    sourceUrl: input.sourceUrl ?? null,
    eventTime: loaded.now,
  })
}

/**
 * Record a typed message and send `Engaged` when it is the 5th inside the first
 * 24 hours. Returns whether an event went out.
 *
 * The counter is read back from the increment itself, so this stays correct
 * under concurrent turns without a read-then-write race.
 */
export async function reportEngagedConversion(input: EngagementInput): Promise<boolean> {
  if (!isMetaCapiConfigured()) return false

  const now = input.now ?? Date.now()
  try {
    const loaded = await loadForSend(input)
    if (!loaded) return false
    if (loaded.attribution.engagedAt) return false
    if (now - loaded.user.createdAt.getTime() > ENGAGED_WINDOW_MS) return false

    const counted = await prisma.signupAttribution.update({
      where: { userId: input.userId },
      data: { typedMessages24h: { increment: 1 } },
      select: { typedMessages24h: true },
    })
    // Before the threshold there is nothing to send, and past it the event has
    // already been claimed: only the message that lands on exactly 5 qualifies.
    if (counted.typedMessages24h !== ENGAGED_MESSAGE_THRESHOLD) return false

    const claim = await prisma.signupAttribution.updateMany({
      where: { userId: input.userId, engagedAt: null },
      data: { engagedAt: new Date(now) },
    })
    if (claim.count !== 1) return false

    void sendMetaEvents([eventFor('Engaged', input, loaded)]).catch(() => {})
    return true
  } catch (error: any) {
    console.warn('[Engaged] conversion skipped:', error?.message ?? error)
    return false
  }
}

/**
 * Send `Returned` on the first typed message 20h–7d after sign-up. Returns
 * whether an event went out.
 */
export async function reportReturnedConversion(input: EngagementInput): Promise<boolean> {
  if (!isMetaCapiConfigured()) return false

  const now = input.now ?? Date.now()
  try {
    const loaded = await loadForSend(input)
    if (!loaded) return false
    if (loaded.attribution.returnedAt) return false
    const sinceSignup = now - loaded.user.createdAt.getTime()
    if (sinceSignup < RETURNED_WINDOW_START_MS) return false
    if (sinceSignup >= RETURNED_WINDOW_END_MS) return false

    const claim = await prisma.signupAttribution.updateMany({
      where: { userId: input.userId, returnedAt: null },
      data: { returnedAt: new Date(now) },
    })
    if (claim.count !== 1) return false

    void sendMetaEvents([eventFor('Returned', input, loaded)]).catch(() => {})
    return true
  } catch (error: any) {
    console.warn('[Returned] conversion skipped:', error?.message ?? error)
    return false
  }
}
