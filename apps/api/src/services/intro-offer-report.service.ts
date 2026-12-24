// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What an intro offer actually sold (SHO-727).
 *
 * The India ₹99 offer replaced the card-only trial at every CTA, and the
 * question two weeks later is not "did we build it" but "do Indians open the
 * UPI checkout and pay in it". That needs opens, payments and the payment
 * method per day, plus the trial it replaced as a baseline — without a second
 * event pipeline, so it is read from what already exists:
 *
 *  - **Opens**: Checkout Sessions created in the window whose
 *    `metadata.offer` is this offer (the route stamps it on every session).
 *  - **Paid**: those that completed and whose payment settled.
 *  - **UPI vs card**: the paying charge's `payment_method_details.type`.
 *  - **By entry point**: `metadata.entry`, the CTA that opened it.
 *  - **Baseline**: the same length of time immediately before the window, for
 *    card trials (`metadata.trial === 'true'`) from the same country — the
 *    funnel this offer was meant to beat.
 *
 * Days are IST, the market the offer is sold in: a session at 03:00 UTC is
 * still "today" for the person who made it.
 *
 * Read-only. Every Stripe read is optional in the type below so the report can
 * be tested against stubs and so a partial Stripe client degrades to `other`
 * instead of throwing.
 */

const DAY_MS = 24 * 60 * 60 * 1000
/** IST is UTC+5:30 with no DST, so a fixed offset buckets days correctly. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

/** `YYYY-MM-DD` at 00:00 IST, as the UTC instant Stripe filters on. */
export function istDayStart(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map((part) => Number(part))
  if (!y || !m || !d) throw new Error(`Expected a YYYY-MM-DD date, got "${ymd}"`)
  return new Date(Date.UTC(y, m - 1, d) - IST_OFFSET_MS)
}

/** The IST calendar day a Stripe timestamp falls on, `YYYY-MM-DD`. */
export function istDay(createdSeconds: number): string {
  return new Date(createdSeconds * 1000 + IST_OFFSET_MS).toISOString().slice(0, 10)
}

/** `[from, to)` for two inclusive IST calendar days. */
export function istDayWindow(fromYmd: string, toYmd: string): { from: Date; to: Date } {
  const from = istDayStart(fromYmd)
  const to = istDayStart(toYmd)
  if (!(to.getTime() > from.getTime())) throw new Error('`to` must be on or after `from`')
  return { from, to: new Date(to.getTime() + DAY_MS) }
}

export type PaymentMethodBucket = 'upi' | 'card' | 'other'

export interface IntroOfferDay {
  /** IST calendar day, `YYYY-MM-DD`. */
  day: string
  /** Checkout Sessions created that day. */
  opened: number
  /** Distinct `metadata.userId` behind them. */
  openedUsers: number
  /** Sessions that completed with the payment settled. */
  paid: number
  paidBy: Record<PaymentMethodBucket, number>
}

export interface IntroOfferEntryTotal {
  opened: number
  paid: number
}

export interface IntroOfferBaseline {
  from: Date
  to: Date
  /** Card trials opened in the window, from the same country. */
  opened: number
  /** Of those, sessions that completed — the trial actually started. */
  trialStarted: number
  /** Those whose subscription has since paid a non-zero invoice. */
  paidAfterTrial: number
}

export interface IntroOfferReport {
  window: { offer: string; country: string; from: Date; to: Date }
  totals: {
    opened: number
    openedUsers: number
    paid: number
    paidBy: Record<PaymentMethodBucket, number>
  }
  daily: IntroOfferDay[]
  byEntry: Record<string, IntroOfferEntryTotal>
  baseline: IntroOfferBaseline
}

// ---------------------------------------------------------------------------
// Stripe shapes, minimal and tolerant
// ---------------------------------------------------------------------------

interface CheckoutSessionLike {
  id: string
  created: number
  status?: string | null
  payment_status?: string | null
  payment_intent?: string | { id?: string } | null
  invoice?: string | { id?: string } | null
  subscription?: string | { id?: string } | null
  metadata?: Record<string, string | null> | null
}

export interface IntroOfferReportStripe {
  checkout: {
    sessions: {
      list: (params: Record<string, unknown>) => Promise<{ data: CheckoutSessionLike[]; has_more?: boolean }>
    }
  }
  paymentIntents?: {
    retrieve: (id: string, params?: Record<string, unknown>) => Promise<any>
  }
  invoices?: {
    retrieve: (id: string, params?: Record<string, unknown>) => Promise<any>
    list?: (params: Record<string, unknown>) => Promise<{ data: any[]; has_more?: boolean }>
  }
  subscriptions?: {
    retrieve: (id: string, params?: Record<string, unknown>) => Promise<any>
  }
}

interface AttributionLookup {
  signupAttribution: {
    findMany: (args: {
      where: { userId: { in: string[] } }
      select: { userId: true; country: true }
    }) => Promise<Array<{ userId: string; country: string | null }>>
  }
}

function idOf(value: string | { id?: string } | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : value.id ?? null
}

const SESSION_PAGE_LIMIT = 100
/** A hard stop on pagination, so a Stripe bug cannot make the report unbounded. */
const MAX_SESSION_PAGES = 200

async function listSessions(
  stripe: IntroOfferReportStripe,
  params: { gte: number; lt: number },
): Promise<CheckoutSessionLike[]> {
  const out: CheckoutSessionLike[] = []
  let startingAfter: string | undefined
  for (let page = 0; page < MAX_SESSION_PAGES; page++) {
    const res = await stripe.checkout.sessions.list({
      created: params,
      limit: SESSION_PAGE_LIMIT,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    out.push(...(res?.data ?? []))
    const last = res?.data?.[res.data.length - 1]
    if (!res?.has_more || !last) break
    startingAfter = last.id
  }
  return out
}

/**
 * How the money actually arrived: `upi`, `card`, or `other`.
 *
 * The charge is the only place Stripe names the method, and it is two hops
 * from a subscription session (`payment_intent` → `latest_charge`). An older
 * shape carries it on the invoice's payment instead, so both are tried; a
 * session we cannot resolve is `other` and is visible as such in the report
 * rather than guessed into a bucket.
 */
async function paymentBucket(
  stripe: IntroOfferReportStripe,
  session: CheckoutSessionLike,
  cache: Map<string, PaymentMethodBucket>,
): Promise<PaymentMethodBucket> {
  const cachedFor = (id: string) => cache.get(id)

  const fromIntent = async (intentId: string): Promise<PaymentMethodBucket> => {
    const known = cachedFor(intentId)
    if (known) return known
    const intent = await stripe.paymentIntents?.retrieve?.(intentId, { expand: ['latest_charge'] }).catch(() => null)
    const charge = intent?.latest_charge
    const type = typeof charge === 'object' ? charge?.payment_method_details?.type : null
    const bucket: PaymentMethodBucket = type === 'upi' ? 'upi' : type === 'card' ? 'card' : 'other'
    cache.set(intentId, bucket)
    return bucket
  }

  const direct = idOf(session.payment_intent)
  if (direct) return fromIntent(direct)

  const invoiceId = idOf(session.invoice)
  if (invoiceId && stripe.invoices?.retrieve) {
    const invoice: any = await stripe.invoices
      .retrieve(invoiceId, { expand: ['payments.data.payment.payment_intent'] })
      .catch(() => null)
    const intentId =
      idOf(invoice?.payment_intent) ??
      idOf(invoice?.payments?.data?.[0]?.payment?.payment_intent)
    if (intentId) return fromIntent(intentId)
  }
  return 'other'
}

function isPaid(session: CheckoutSessionLike): boolean {
  return session.status === 'complete' && session.payment_status === 'paid'
}

/** The first settled non-zero invoice, as the trial's real conversion. */
async function subscriptionHasPaid(
  stripe: IntroOfferReportStripe,
  subscriptionId: string,
  untilSeconds: number,
  cache: Map<string, boolean>,
): Promise<boolean> {
  const known = cache.get(subscriptionId)
  if (known !== undefined) return known

  let paid = false
  const invoices = await stripe.invoices
    ?.list?.({ subscription: subscriptionId, limit: 100 })
    .catch(() => null)
  if (invoices?.data?.length) {
    paid = invoices.data.some((invoice: any) => {
      if ((invoice?.amount_paid ?? 0) <= 0) return false
      const paidAt = invoice?.status_transitions?.paid_at ?? invoice?.created ?? 0
      return paidAt <= untilSeconds
    })
  } else if (stripe.subscriptions?.retrieve) {
    const sub: any = await stripe.subscriptions
      .retrieve(subscriptionId, { expand: ['latest_invoice'] })
      .catch(() => null)
    const latest = sub?.latest_invoice
    paid = typeof latest === 'object' && (latest?.amount_paid ?? 0) > 0
  }

  cache.set(subscriptionId, paid)
  return paid
}

function emptyBuckets(): Record<PaymentMethodBucket, number> {
  return { upi: 0, card: 0, other: 0 }
}

/**
 * @param offer   The `metadata.offer` value to count (e.g. `india_intro`).
 * @param country ISO country the baseline trials must come from.
 * @param from    Window start (inclusive), as a Stripe timestamp filter.
 * @param to      Window end (exclusive).
 */
export async function introOfferReport(params: {
  stripe: IntroOfferReportStripe
  prisma: AttributionLookup
  offer: string
  country: string
  from: Date
  to: Date
}): Promise<IntroOfferReport> {
  const { stripe, prisma, offer } = params
  const country = params.country.trim().toUpperCase()
  const fromSeconds = Math.floor(params.from.getTime() / 1000)
  const toSeconds = Math.floor(params.to.getTime() / 1000)

  const sessions = (await listSessions(stripe, { gte: fromSeconds, lt: toSeconds })).filter(
    (session) => session.metadata?.offer === offer,
  )

  const daily = new Map<string, IntroOfferDay>()
  const dayFor = (created: number): IntroOfferDay => {
    const key = istDay(created)
    let row = daily.get(key)
    if (!row) {
      row = { day: key, opened: 0, openedUsers: 0, paid: 0, paidBy: emptyBuckets() }
      daily.set(key, row)
    }
    return row
  }

  const usersByDay = new Map<string, Set<string>>()
  const byEntry: Record<string, IntroOfferEntryTotal> = {}
  const paidBy = emptyBuckets()
  const methodCache = new Map<string, PaymentMethodBucket>()
  const allUsers = new Set<string>()
  let paid = 0

  for (const session of sessions) {
    const row = dayFor(session.created)
    row.opened += 1

    const userId = session.metadata?.userId
    if (userId) {
      allUsers.add(userId)
      const seen = usersByDay.get(row.day) ?? new Set<string>()
      seen.add(userId)
      usersByDay.set(row.day, seen)
    }

    const entry = session.metadata?.entry || 'unknown'
    byEntry[entry] = byEntry[entry] ?? { opened: 0, paid: 0 }
    byEntry[entry].opened += 1

    if (!isPaid(session)) continue
    paid += 1
    row.paid += 1
    byEntry[entry].paid += 1
    const bucket = await paymentBucket(stripe, session, methodCache)
    row.paidBy[bucket] += 1
    paidBy[bucket] += 1
  }

  for (const [day, users] of usersByDay) {
    const row = daily.get(day)
    if (row) row.openedUsers = users.size
  }

  // The same length of time immediately before the window: the card trial this
  // offer replaced. Counted from the same country, so "3.1% paid" is compared
  // with the funnel it actually competes with and not with the whole world.
  const spanMs = params.to.getTime() - params.from.getTime()
  const baselineFrom = new Date(params.from.getTime() - spanMs)
  const baselineSessions = (
    await listSessions(stripe, {
      gte: Math.floor(baselineFrom.getTime() / 1000),
      lt: fromSeconds,
    })
  ).filter((session) => session.metadata?.trial === 'true')

  const baselineUsers = [
    ...new Set(
      baselineSessions
        .map((session) => session.metadata?.userId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ]
  const attribution = baselineUsers.length
    ? new Map(
        (
          await prisma.signupAttribution.findMany({
            where: { userId: { in: baselineUsers } },
            select: { userId: true, country: true },
          })
        ).map((row) => [row.userId, (row.country ?? '').toUpperCase()]),
      )
    : new Map<string, string>()

  let baselineOpened = 0
  let trialStarted = 0
  // Distinct subscriptions, not sessions: one person who opened two trial
  // checkouts has still converted once.
  const paidSubs = new Set<string>()
  const subCache = new Map<string, boolean>()
  for (const session of baselineSessions) {
    const sessionCountry = (session.metadata?.country ?? '').toUpperCase()
    const userCountry = session.metadata?.userId ? attribution.get(session.metadata.userId) : ''
    // `metadata.country` is stamped on every session since SHO-727; the
    // attribution row is the fallback for a trial that predates it.
    if (!(sessionCountry === country || (!sessionCountry && userCountry === country))) continue
    baselineOpened += 1
    if (session.status !== 'complete') continue
    trialStarted += 1
    const subscriptionId = idOf(session.subscription)
    if (!subscriptionId) continue
    if (await subscriptionHasPaid(stripe, subscriptionId, toSeconds, subCache)) paidSubs.add(subscriptionId)
  }

  return {
    window: { offer, country, from: params.from, to: params.to },
    totals: {
      opened: sessions.length,
      openedUsers: allUsers.size,
      paid,
      paidBy,
    },
    daily: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
    byEntry,
    baseline: {
      from: baselineFrom,
      to: params.from,
      opened: baselineOpened,
      trialStarted,
      paidAfterTrial: paidSubs.size,
    },
  }
}
