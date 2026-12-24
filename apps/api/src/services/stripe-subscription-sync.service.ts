// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Resolve which workspace + plan a Stripe subscription event belongs to.
 *
 * The webhook used to require `metadata.workspaceId` + `metadata.planId` on the
 * Stripe subscription. 27 of the 36 live subscriptions have no metadata, so a
 * price change (a Subscription Schedule phase flipping legacy→$16 at renewal)
 * would never reach our DB for them — the workspace would keep the old plan,
 * the old seats and the old allowance while Stripe charged the new price.
 *
 * The order here is deliberate (SHO-339):
 *
 *   1. **price id → plan** (`planFromPriceId`), then the price's `lookup_key`
 *      → plan (`planFromLookupKey`). The price is the thing Stripe actually
 *      bills, so it is the most current signal — especially at a scheduled
 *      renewal, where metadata may still describe the old phase.
 *   2. **`metadata.planId`** for anything the price map does not recognise.
 *   3. **the DB `Subscription` row**, found by `stripeSubscriptionId`, for the
 *      `workspaceId` when metadata is missing.
 *
 * Only the *licensed* item is read. A shogo subscription also carries a metered
 * overage item; reading `items.data[0]` blindly can make the overage price look
 * like the plan (see `billing.service.ts`'s own `overageCfg.priceId` filter).
 */

import {
  getOveragePriceConfig,
  planFromLookupKey,
  planFromPriceId,
  type BillingInterval,
  type PlanType,
} from '../config/stripe-prices'

export interface StripePriceRefLike {
  id?: string | null
  /** The price's stable `lookup_key`; the only plan signal when the id map misses. */
  lookup_key?: string | null
  recurring?: {
    usage_type?: string | null
    /** `month` | `year` | `day` | `week` — the billed interval. */
    interval?: string | null
  } | null
}

export interface StripeSubscriptionItemLike {
  id?: string
  /** Seat count on the licensed item. */
  quantity?: number | null
  price?: StripePriceRefLike | string | null
  /** Period of this item, in seconds. Since `2025-03-31.basil` this is the real one. */
  current_period_start?: number | null
  current_period_end?: number | null
}

export interface StripeSubscriptionLike {
  id: string
  status?: string | null
  metadata?: Record<string, string> | null
  items?: { data?: StripeSubscriptionItemLike[] | null } | null
  /**
   * Period at the subscription level, in seconds. Absent on every API version
   * from `2025-03-31.basil` on (we pin `2026-01-28.clover`), so it is only here
   * as a fallback for an event serialized by an older version.
   */
  current_period_start?: number | null
  current_period_end?: number | null
  billing_cycle_anchor?: number | null
  start_date?: number | null
}

export interface ResolvedSubscriptionContext {
  workspaceId: string
  planId: string
  /** Price id of the licensed item, or null when the sub has no priced item. */
  priceId: string | null
  /** `lookup_key` of the licensed item's price, when Stripe expanded it. */
  lookupKey: string | null
  /** Seats on the licensed item (always ≥ 1). */
  seats: number
}

function priceIdOf(item: StripeSubscriptionItemLike): string | null {
  const price = item.price
  if (!price) return null
  if (typeof price === 'string') return price
  return price.id ?? null
}

/**
 * Whether an item bills by usage rather than by seat.
 *
 * Prefer the price's own `recurring.usage_type`: the configured overage price
 * id is only one of them (the current environment's), and a caller targeting
 * the other environment — the Phase 5 migration's `--env` — would otherwise
 * mistake the metered item for the plan and put a `quantity` on it, which
 * Stripe rejects.
 */
export function isMeteredItem(item: StripeSubscriptionItemLike, overagePriceId: string | null = null): boolean {
  const price = item.price
  if (price && typeof price === 'object' && price.recurring?.usage_type === 'metered') return true
  const priceId = priceIdOf(item)
  return !!priceId && !!overagePriceId && priceId === overagePriceId
}

/**
 * The plan (licensed) item of a subscription — the first item whose price is
 * neither metered nor the configured overage price.
 */
export function selectPlanItem(
  sub: StripeSubscriptionLike,
  overagePriceId: string | null = getOveragePriceConfig().priceId,
): StripeSubscriptionItemLike | null {
  const items = sub.items?.data ?? []
  for (const item of items) {
    const priceId = priceIdOf(item)
    if (!priceId) continue
    if (isMeteredItem(item, overagePriceId)) continue
    return item
  }
  return null
}

export function planItemSeats(
  sub: StripeSubscriptionLike,
  overagePriceId?: string | null,
): number {
  const item = selectPlanItem(sub, overagePriceId)
  return Math.max(1, Math.floor(item?.quantity ?? 1))
}

/** The plan item's price id and `lookup_key`, when Stripe expanded the price. */
export function planItemPriceOf(
  sub: StripeSubscriptionLike,
  overagePriceId?: string | null,
): { priceId: string | null; lookupKey: string | null } {
  const price = selectPlanItem(sub, overagePriceId)?.price
  if (!price) return { priceId: null, lookupKey: null }
  if (typeof price === 'string') return { priceId: price, lookupKey: null }
  return { priceId: price.id ?? null, lookupKey: price.lookup_key ?? null }
}

export interface SubscriptionPeriod {
  /** Start of the current billing period, ms since epoch. */
  start: number
  /** End of the current billing period, ms since epoch. */
  end: number
  /**
   * Where the period came from. `derived` means Stripe sent no period on the
   * event at all and the range was computed from the billing anchor — a caller
   * that already has a stored period (the billing-summary writes) prefers its
   * own value over a derived one.
   */
  source: 'plan_item' | 'subscription' | 'item' | 'derived'
}

function secondsOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function addBillingInterval(ms: number, interval: BillingInterval): number {
  const date = new Date(ms)
  if (interval === 'annual') date.setUTCFullYear(date.getUTCFullYear() + 1)
  else date.setUTCMonth(date.getUTCMonth() + 1)
  return date.getTime()
}

/**
 * The current billing period of a subscription, in **milliseconds**.
 *
 * Since API version `2025-03-31.basil`, Stripe sends `current_period_start/end`
 * on the subscription **items**, not the subscription; we pin
 * `2026-01-28.clover`, so a top-level read is always `undefined`. Every caller
 * that used it then fell back to `now + 30 days`, which turned an annual row
 * into a one-month period and moved a monthly row's renewal date on every
 * update. Read the plan item first, then the top level (older events), then any
 * item.
 *
 * There is one copy of this: the Phase 5 migration script and the reconcile
 * script call it too.
 */
export function subscriptionPeriodOf(
  sub: StripeSubscriptionLike,
  overagePriceId?: string | null,
): SubscriptionPeriod {
  const planItem = selectPlanItem(sub, overagePriceId)
  const candidates: Array<[SubscriptionPeriod['source'], StripeSubscriptionItemLike]> = []
  if (planItem) candidates.push(['plan_item', planItem])
  candidates.push(['subscription', sub])
  for (const item of sub.items?.data ?? []) {
    if (item !== planItem) candidates.push(['item', item])
  }

  const anchor = secondsOf(sub.billing_cycle_anchor) ?? secondsOf(sub.start_date)
  for (const [source, candidate] of candidates) {
    const end = secondsOf(candidate.current_period_end)
    if (end === null) continue
    const start = secondsOf(candidate.current_period_start) ?? anchor ?? end
    return { start: start * 1000, end: end * 1000, source }
  }

  // Nothing anywhere. Derive the range from the anchored interval rather than a
  // bare now+30d, so an annual subscription does not become a monthly one.
  const interval = billingIntervalOf(sub, 'monthly', overagePriceId)
  const start = (anchor ?? Math.floor(Date.now() / 1000)) * 1000
  console.warn('[Stripe] Subscription has no current_period_end; deriving it from the billing interval', {
    id: sub.id,
    interval,
    billingCycleAnchor: sub.billing_cycle_anchor ?? null,
    startDate: sub.start_date ?? null,
  })
  return { start, end: addBillingInterval(start, interval), source: 'derived' }
}

/**
 * The billing interval a subscription is actually billed at.
 *
 * The price's own `recurring.interval` is the truth (`year` → annual, `month` →
 * monthly); the `metadata.billingInterval` the webhook used to rely on is not
 * always set (a subscription created in the Stripe dashboard, or an annual sub
 * provisioned before the checkout stamped it, has none) and used to save every
 * such subscription as monthly.
 */
export function billingIntervalOf(
  sub: StripeSubscriptionLike,
  fallback: string | null | undefined = 'monthly',
  overagePriceId?: string | null,
): BillingInterval {
  const price = selectPlanItem(sub, overagePriceId)?.price
  const recurring = price && typeof price === 'object' ? price.recurring?.interval : null
  if (recurring === 'year') return 'annual'
  if (recurring === 'month') return 'monthly'

  const meta = sub.metadata?.billingInterval
  if (meta === 'annual' || meta === 'monthly') return meta
  return fallback === 'annual' ? 'annual' : 'monthly'
}

/** Plans that are an add-on subscription rather than a Shogo plan tier. */
const NON_PLAN_METADATA_PLANS = new Set(['instance', 'capacity'])

/**
 * Whether a subscription is an instance/capacity add-on, i.e. one that has no
 * Shogo plan tier on purpose. `resolveSubscriptionContext` returns `null` for
 * these, and callers must not treat that as an unresolved plan.
 */
export function isAddOnSubscription(sub: StripeSubscriptionLike): boolean {
  const metaPlanId = sub.metadata?.planId
  return !!metaPlanId && NON_PLAN_METADATA_PLANS.has(metaPlanId)
}

/**
 * Warn about a subscription event that resolved to no Shogo plan.
 *
 * The webhook used to skip such a subscription without a trace: an unresolvable
 * `customer.subscription.updated` did nothing, so a Business annual v2
 * subscription (price id only in env, `metadata.planId` absent, no DB row) was
 * silently never billed at the right plan. Instance/capacity add-ons are the one
 * legitimate case — they have no plan tier — so they stay quiet.
 */
export async function warnIfUnresolvedSubscription(
  sub: StripeSubscriptionLike,
  opts: {
    hadDbRow: boolean
    findInstanceSubscription: (stripeSubscriptionId: string) => Promise<unknown | null>
  },
): Promise<boolean> {
  if (isAddOnSubscription(sub)) return false
  const instanceRow = await opts.findInstanceSubscription(sub.id).catch(() => null)
  if (instanceRow) return false

  const { priceId, lookupKey } = planItemPriceOf(sub)
  console.warn('[Webhook] Subscription not resolved to a plan', {
    id: sub.id,
    priceId,
    lookupKey,
    metadataKeys: Object.keys(sub.metadata ?? {}),
    hadDbRow: opts.hadDbRow,
  })
  return true
}

/**
 * Resolve `{ workspaceId, planId, priceId, seats }` for a Stripe subscription,
 * preferring the billed price over the (often stale or missing) metadata.
 *
 * The price is matched twice: by id against the static map, then by the price's
 * `lookup_key` against `PLAN_PRICE_LOOKUP_KEYS`. A v2 Business price id only
 * reaches this process through `STRIPE_PRICE_*`, which k8s does not set for
 * every environment, so the id map misses while the key never does — before
 * this, a Business annual v2 subscription with no `metadata.planId` and no DB
 * row resolved to nothing and its events silently did nothing.
 *
 * `lookupSubscription` supplies the DB row by `stripeSubscriptionId` and is
 * injected so this stays unit-testable without a database.
 */
export async function resolveSubscriptionContext(
  sub: StripeSubscriptionLike,
  lookupSubscription: (
    stripeSubscriptionId: string,
  ) => Promise<{ workspaceId: string; planId: string | null } | null>,
): Promise<ResolvedSubscriptionContext | null> {
  const item = selectPlanItem(sub)
  const priceId = item ? priceIdOf(item) : null
  const lookupKey = planItemPriceOf(sub).lookupKey
  const pricePlan: PlanType | null = planFromPriceId(priceId) ?? planFromLookupKey(lookupKey)

  const metaPlanId = sub.metadata?.planId
  const metadataPlan =
    metaPlanId && !NON_PLAN_METADATA_PLANS.has(metaPlanId) ? metaPlanId : null

  let workspaceId = sub.metadata?.workspaceId ?? null
  let dbPlanId: string | null = null
  // One DB read, only when it can add something: a missing workspace or a price
  // we cannot map to a plan (e.g. a price id that only exists in this Stripe
  // account, so it is not in the static map).
  if (!workspaceId || !(pricePlan ?? metadataPlan)) {
    const row = await lookupSubscription(sub.id)
    workspaceId = workspaceId ?? row?.workspaceId ?? null
    dbPlanId = row?.planId ?? null
  }

  const planId = pricePlan ?? metadataPlan ?? dbPlanId
  if (!workspaceId || !planId) return null

  return {
    workspaceId,
    planId,
    priceId,
    lookupKey,
    seats: Math.max(1, Math.floor(item?.quantity ?? 1)),
  }
}
