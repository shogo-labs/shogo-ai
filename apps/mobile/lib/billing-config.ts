// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Billing Configuration — single source of truth for the per-seat plan
 * ladder and usage constants on mobile.
 *
 * Pricing model (Cursor.com style), v2.5.0:
 *   - Basic    $8/mo ($78/yr) single user, $10 of usage included
 *   - Pro      $20/seat/mo legacy — $20 of usage included per seat
 *   - Business $16/seat/mo ($156/yr), $20 of usage included per seat
 *
 * Pro is no longer sold: no screen offers it at checkout, and a new `pro`
 * checkout is remapped to Business server-side. Existing Pro subscriptions
 * move to Business $16 at their next renewal. The `pro` entry stays so a
 * current subscriber's plan, price and included usage still render, and an
 * older client build still resolves a price.
 *
 * Every request is billed at provider raw cost + 20% markup; see
 * `usage-cost.ts` and `usage-plans.ts` on the backend.
 */

import type { UsageWindows, UsageWindowView } from '@shogo/shared-app/hooks'

export type PlanId = 'free' | 'basic' | 'pro' | 'business' | 'enterprise'

/** Included USD per seat per month. Free has no monthly pool; daily-only. */
export const SEAT_INCLUDED_USD: Record<PlanId, number> = {
  free: 0,
  basic: 10,
  pro: 20,
  business: 20,
  enterprise: 2000,
}

/**
 * Rolling usage-window durations (ms). Usage is "unlimited" within these two
 * parallel windows (time-gated, like Codex / Claude Code); when a window is
 * exhausted, usage falls through to metered overage and otherwise blocks
 * until the window resets. Mirrors the backend `usage-plans.ts`.
 */
export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000
export const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000

export interface WindowLimits {
  fiveHourUsd: number
  weeklyUsd: number
}

/**
 * Per-window included USD of compute for one seat. `null` = uncapped. Slack-
 * shaped ladder: the seat price buys the workspace and each seat carries its own
 * fixed weekly allowance (basic $8 → $2.30/wk, business $16 → $4.60/wk/seat),
 * with metered overage past it. Keep these in sync with the backend values and
 * with `usage-plans.ts`'s break-even assertions.
 */
export const ROLLING_WINDOW_LIMITS: Record<PlanId, WindowLimits | null> = {
  free: { fiveHourUsd: 0.2, weeklyUsd: 0.5 },
  basic: { fiveHourUsd: 0.92, weeklyUsd: 2.3 },
  pro: { fiveHourUsd: 1.96, weeklyUsd: 4.9 },
  business: { fiveHourUsd: 1.84, weeklyUsd: 4.6 },
  enterprise: null,
}

/** Average weeks per calendar month (365.25 / 12 / 7 ≈ 4.348). */
export const WEEKS_PER_MONTH = 365.25 / 12 / 7

/**
 * Rolling-window limits for **one seat** on `planId`. The allowance is per seat
 * and never pooled, so this never multiplies by the workspace's seat count —
 * mirrors the backend `getWindowLimitsForPlan`.
 */
export function getWindowLimitsForPlan(
  planId: string | null | undefined,
): WindowLimits | null {
  const normalized = String(planId ?? 'free').toLowerCase().trim()
  const key: PlanId = normalized.startsWith('enterprise') ? 'enterprise'
    : normalized.startsWith('business') ? 'business'
    : normalized.startsWith('pro') ? 'pro'
    : normalized.startsWith('basic') ? 'basic'
    : 'free'
  const base = ROLLING_WINDOW_LIMITS[key]
  if (base == null) return null
  return { fiveHourUsd: base.fiveHourUsd, weeklyUsd: base.weeklyUsd }
}

/**
 * Effective monthly included usage (marked-up USD) for the whole workspace:
 * `weeklyUsd × WEEKS_PER_MONTH × seats`. Reporting only — enforcement is per
 * seat. Returns `null` for uncapped (enterprise). Mirrors the backend helper.
 */
export function getMonthlyIncludedEquivalent(
  planId: string | null | undefined,
  seats: number = 1,
): number | null {
  const limits = getWindowLimitsForPlan(planId)
  if (limits == null) return null
  const normalized = String(planId ?? 'free').toLowerCase().trim()
  const singleSeat = normalized.startsWith('basic') || !normalized || normalized.startsWith('free')
  const safeSeats = singleSeat ? 1 : Math.max(1, Math.floor(seats || 1))
  return limits.weeklyUsd * WEEKS_PER_MONTH * safeSeats
}

/**
 * Human-readable countdown to when a window resets, e.g. "2h 13m" or "3d 4h".
 * Returns "now" when the reset is in the past / imminent and "" when there is
 * no reset time (window not yet opened).
 */
export function formatResetCountdown(resetsAt: string | Date | null | undefined, now: number = Date.now()): string {
  if (!resetsAt) return ''
  const target = typeof resetsAt === 'string' ? Date.parse(resetsAt) : resetsAt.getTime()
  if (Number.isNaN(target)) return ''
  const ms = target - now
  if (ms <= 0) return 'now'
  const totalMinutes = Math.ceil(ms / 60000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/** Display-ready state for a single rolling usage window. */
export interface WindowDisplay {
  /** 0..100 integer, with the weekly -> 5-hour coupling already applied. */
  pct: number
  /** True when the plan is uncapped (enterprise) and reports a null limit. */
  uncapped: boolean
  /** True when the window is effectively at its limit (`pct >= 100`). */
  atLimit: boolean
  /** Human-readable reset countdown, e.g. "2h 13m" (empty if not opened). */
  countdown: string
  /** True when there is no window data yet. */
  empty: boolean
  /** Spend in this window so far (shown when the plan is uncapped). */
  usedUsd: number
}

function windowPct(window: UsageWindowView | undefined): number {
  if (!window) return 0
  return Math.round(Math.min(1, Math.max(0, window.utilization)) * 100)
}

/** Pixel fill width. Yoga treats percentage `width` as 0 in overflow-hidden cards. */
export function usageFillPixelWidth(trackWidth: number, pct: number): number {
  if (trackWidth <= 0 || pct <= 0) return 0
  return Math.round((Math.min(100, Math.max(0, pct)) / 100) * trackWidth)
}

/**
 * Derive display state for both rolling windows, applying the coupling rule:
 * because usage is blocked when *either* window is exhausted, an exhausted
 * weekly window means the user is maxed out regardless of 5-hour headroom.
 * So when the weekly window is at 100%, the 5-hour bar is forced to 100% too,
 * keeping the two indicators from contradicting each other.
 */
export function getWindowDisplays(windows: UsageWindows | undefined): {
  fiveHour: WindowDisplay
  weekly: WindowDisplay
} {
  const weekly = windows?.weekly
  const fiveHour = windows?.fiveHour

  const weeklyPct = windowPct(weekly)
  const rawFivePct = windowPct(fiveHour)
  const fivePct = weeklyPct >= 100 ? 100 : rawFivePct

  return {
    fiveHour: {
      pct: fivePct,
      uncapped: !!fiveHour && fiveHour.limitUsd == null,
      atLimit: fivePct >= 100,
      countdown: fiveHour ? formatResetCountdown(fiveHour.resetsAt) : '',
      empty: !fiveHour,
      usedUsd: fiveHour?.usedUsd ?? 0,
    },
    weekly: {
      pct: weeklyPct,
      uncapped: !!weekly && weekly.limitUsd == null,
      atLimit: weeklyPct >= 100,
      countdown: weekly ? formatResetCountdown(weekly.resetsAt) : '',
      empty: !weekly,
      usedUsd: weekly?.usedUsd ?? 0,
    },
  }
}

/**
 * Build the Shogo Cloud billing page URLs for a linked cloud workspace.
 * Mirrors `cloudBillingUrls()` in `apps/api/src/routes/local-cloud-billing.ts`
 * so the client can still open the right pages when the local API is older
 * than the UI and doesn't serve `/api/local/cloud-billing/summary`.
 */
export function buildCloudBillingUrls(
  cloudUrl: string | undefined | null,
  workspaceId: string | undefined | null,
): { manageUrl?: string; upgradeUrl?: string } {
  if (!cloudUrl || !workspaceId) return {}
  const base = cloudUrl.replace(/\/$/, '')
  const workspace = encodeURIComponent(workspaceId)
  return {
    manageUrl: `${base}/settings?tab=billing&workspace=${workspace}`,
    upgradeUrl: `${base}/billing?workspace=${workspace}`,
  }
}

/** Overage context needed to phrase the at-limit notice. */
export interface UsageOverageContext {
  enabled: boolean
  /**
   * Why overage is blocked (SHO-694), from the server's
   * `overageBlockedReason` — `trialing`, `subscription_not_active`,
   * `no_paid_invoice`, `no_payment_method` or `unpaid_overage_invoice`.
   */
  reason?: OverageBlockedReason | null
  /**
   * Whether overage will actually apply right now (`enabled && paidTier`
   * server-side). Omit/`undefined` is treated as `true` (legacy callers that
   * haven't been updated to pass it yet). Pass `false` when the user turned
   * on-demand usage on but the paid entitlement behind it (subscription or
   * license grant) has since expired — this is what produces the `'expired'`
   * tone instead of incorrectly telling them usage is billed as overage.
   */
  active?: boolean
  accumulatedUsd?: number
  /**
   * Whether the next dollar of overage is still prepaid (SHO-694 §E): the
   * workspace has never paid a block, so the first $25 is charged to the card
   * before it is used. Omit/`undefined` is treated as "not prepaid" so an older
   * API answer doesn't invent a charge.
   */
  prepayRequired?: boolean
}

/**
 * Why a paid workspace cannot spend overage right now (SHO-694). Mirrors the
 * API's `OverageBlockedReason`; the server is the source of truth for which one
 * applies.
 */
export type OverageBlockedReason =
  | 'trialing'
  | 'subscription_not_active'
  | 'no_paid_invoice'
  | 'no_payment_method'
  | 'unpaid_overage_invoice'

/**
 * One line explaining why on-demand usage is off. Shown next to the on-demand
 * control whenever the server reports a blocked reason, and reused as the
 * at-limit notice so both screens say the same thing.
 */
export function overageBlockedMessage(reason: OverageBlockedReason | null | undefined): string {
  switch (reason) {
    case 'trialing':
      return 'On-demand usage starts once your trial ends and your first payment clears.'
    case 'subscription_not_active':
      return 'On-demand usage needs an active paid subscription. Reactivate your plan to switch it on.'
    case 'no_paid_invoice':
      return 'On-demand usage starts after your first payment. Add or verify a payment method to enable it now.'
    case 'no_payment_method':
      return 'Add a payment method in Billing to enable on-demand usage.'
    case 'unpaid_overage_invoice':
      return 'Your latest on-demand usage charge has not been paid. Pay the open invoice to keep using on-demand usage.'
    default:
      return 'On-demand usage needs an active paid plan with a payment method on file.'
  }
}

/**
 * What the on-demand control says while the first overage block is still
 * prepaid (SHO-694 §E). Billing ahead of use is what stops the first block from
 * being the one that never gets paid.
 */
export const OVERAGE_PREPAY_MESSAGE =
  "On-demand usage starts with a $25 prepaid block, charged to your card the first time you go past your plan's limits."

/** A user-facing notice shown when a usage window is exhausted. */
export interface UsageLimitNotice {
  tone: 'overage' | 'paused' | 'expired'
  text: string
}

/**
 * Build the at-limit notice. Returns `null` when not at limit. When overage is
 * active the user keeps working and is billed for overage; when it's enabled
 * but the entitlement behind it has expired, usage is paused with a
 * reactivate prompt (not the generic "enable usage-based pricing" message);
 * otherwise usage is paused until the soonest window resets.
 */
export function getUsageLimitNotice(opts: {
  atLimit: boolean
  overage: UsageOverageContext | undefined
  countdown?: string
}): UsageLimitNotice | null {
  if (!opts.atLimit) return null

  if (opts.overage?.enabled && opts.overage.active === false) {
    // A reported reason is a paid plan that cannot be billed yet (SHO-694); no
    // reason means the entitlement itself lapsed.
    return {
      tone: 'expired',
      text: opts.overage.reason
        ? `Limit reached. ${overageBlockedMessage(opts.overage.reason)}`
        : 'Limit reached — your on-demand billing entitlement has expired. Reactivate your subscription or license to continue.',
    }
  }

  if (opts.overage?.enabled) {
    const accumulated = opts.overage.accumulatedUsd ?? 0
    const suffix = accumulated > 0 ? ` Overage this period: ${formatUsd(accumulated)}.` : ''
    // The first block is prepaid (§E): say the charge is coming, not that
    // overage has already started.
    const lead = opts.overage.prepayRequired
      ? 'Limit reached — additional usage is billed as overage. ' + OVERAGE_PREPAY_MESSAGE
      : 'Limit reached — additional usage is now billed as overage.'
    return {
      tone: 'overage',
      text: `${lead}${suffix}`,
    }
  }

  const resumes = opts.countdown ? ` Resumes in ${opts.countdown}.` : ''
  return {
    tone: 'paused',
    text: `Limit reached — usage is paused.${resumes}`,
  }
}

export interface PlanPricing {
  /** Monthly subscription price in USD (per seat for `perSeat: true`). */
  monthly: number
  /** Annual subscription price in USD (per seat for `perSeat: true`). */
  annual: number
  /** True if quantity is the seat count, false for fixed single-user plans. */
  perSeat: boolean
  /** Lookup key in Stripe so we can resolve the actual price id. */
  monthlyLookupKey: string
  annualLookupKey: string
}

export const PLAN_PRICING: Record<'basic' | 'pro' | 'business', PlanPricing> = {
  basic: {
    monthly: 8,
    annual: 78,
    perSeat: false,
    monthlyLookupKey: 'shogo_basic_monthly_v2',
    annualLookupKey: 'basic_annual_v2',
  },
  // Pro is no longer offered at checkout (v2.5.0): every existing Pro
  // subscription moves to Business $16 at its next renewal. The entry stays so
  // an older client build or an existing holder still resolves a price.
  pro: {
    monthly: 20,
    annual: 200,
    perSeat: true,
    monthlyLookupKey: 'shogo_pro_monthly_v2',
    annualLookupKey: 'shogo_pro_annual_v2',
  },
  business: {
    monthly: 16,
    annual: 156,
    perSeat: true,
    monthlyLookupKey: 'business_seat_monthly_v2',
    annualLookupKey: 'business_seat_annual_v2',
  },
}

export const BASIC_FEATURES = [
  'Unlimited usage (fair-use 5-hour & weekly limits)',
  'Basic AI model (fast responses)',
  'Unlimited domains',
  'Single user — no seats',
]

export const PRO_FEATURES = [
  'Unlimited usage with higher 5-hour & weekly limits (per seat)',
  'All AI models',
  'Auto-billed overage in $25→$500 trust blocks (cap optional)',
  'Unlimited domains',
  'Custom domains',
  'Remove branding',
  'User roles & permissions',
]

export const BUSINESS_FEATURES = [
  'Everything in Basic, plus:',
  'Highest 5-hour & weekly usage limits (per seat)',
  'Team analytics & usage reporting',
  'SSO authentication',
  'Audit logs',
  'Personal & restricted projects',
  'Opt out of data training',
  'Per-member spending limits',
  'Unlimited workspaces for better organization',
  'Priority support',
]

export const ENTERPRISE_FEATURES = [
  'Everything in Business, plus:',
  'Uncapped usage — no 5-hour or weekly limits',
  'Dedicated support',
  'Onboarding services',
  'Custom connections',
  'Group-based access control',
  'SCIM provisioning',
  'Custom design systems',
]

/**
 * Daily included USD for the free plan. The daily allowance is a free-tier
 * only safety net — paid plans rely on their monthly included pool and
 * receive $0 from `getDailyIncludedForPlan`.
 */
export const FREE_DAILY_INCLUDED_USD = 1

/** Monthly cap on dispensed daily USD (free tier). */
export const MONTHLY_DAILY_CAP_USD = 5

/**
 * Daily included USD for a given plan. Only the free tier gets a daily
 * allowance; every paid plan returns 0. Mirrors the backend helper in
 * `apps/api/src/config/usage-plans.ts`.
 *
 * Missing / unrecognized plan ids fall back to the free amount so a
 * brand-new workspace whose plan hasn't been resolved still shows the
 * safety-net allowance.
 */
export function getDailyIncludedForPlan(planId: string | null | undefined): number {
  if (!planId) return FREE_DAILY_INCLUDED_USD
  const normalized = String(planId).toLowerCase().trim()
  if (normalized.startsWith('free')) return FREE_DAILY_INCLUDED_USD
  if (
    normalized.startsWith('basic') ||
    normalized.startsWith('pro') ||
    normalized.startsWith('business') ||
    normalized.startsWith('enterprise')
  ) {
    return 0
  }
  return FREE_DAILY_INCLUDED_USD
}

/**
 * Compute the included monthly USD for a (planId, seats) pair.
 *
 * The free-tier daily allowance is added in for display purposes; paid
 * plans show only their monthly included pool.
 *
 * Backwards-compat with legacy tier ids (`pro_200`, `business_1200`) that
 * may still appear on grandfathered subscriptions.
 */
export function getIncludedUsdForPlan(planId: string | undefined, seats: number = 1): number {
  const dailyForPlan = getDailyIncludedForPlan(planId)
  if (!planId) return dailyForPlan

  const normalizedId = planId.toLowerCase()
  const safeSeats = Math.max(1, Math.floor(seats || 1))

  if (normalizedId in SEAT_INCLUDED_USD) {
    const base = SEAT_INCLUDED_USD[normalizedId as PlanId]
    if (normalizedId === 'free' || normalizedId === 'basic') return base + dailyForPlan
    return base * safeSeats + dailyForPlan
  }

  // Legacy tier suffix (e.g. `pro_200`) — interpret as USD at $0.10/credit
  // so grandfathered subscriptions still display reasonable totals while we
  // wait for the migration script to bump them.
  const match = normalizedId.match(/^(free|basic|pro|business|enterprise)_(\d+)$/)
  if (match) return parseInt(match[2], 10) * 0.1 + dailyForPlan

  return dailyForPlan
}

/**
 * Compute "total capacity" for the "remaining / total" usage indicator.
 * Prefers the wallet's locked allocation when present.
 *
 * Uses a named-argument object to prevent positional confusion between
 * `seats` (an integer) and `remainingTotal` (a USD balance) — historic
 * positional callers passed the remaining balance as `seats`, which
 * produced absurd capacity totals (e.g. `$40.50 / $1,600.50`).
 */
export function getIncludedUsdCapacityForDisplay(opts: {
  planId: string | undefined
  seats: number
  remainingTotal?: number
  monthlyIncludedAllocationUsd?: number
}): number {
  const { planId, seats, remainingTotal, monthlyIncludedAllocationUsd } = opts
  if (monthlyIncludedAllocationUsd && monthlyIncludedAllocationUsd > 0) {
    return monthlyIncludedAllocationUsd + getDailyIncludedForPlan(planId)
  }

  const baseline = getIncludedUsdForPlan(planId, seats)
  if (remainingTotal === undefined) return baseline
  return Math.max(baseline, remainingTotal)
}

/** Format a USD amount for UI (e.g. `$12.34`, `$0`, `$1,234`). */
export function formatUsd(n: number): string {
  const rounded = Math.round(n * 100) / 100
  const opts: Intl.NumberFormatOptions = rounded % 1 === 0
    ? { minimumFractionDigits: 0, maximumFractionDigits: 0 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 }
  return `$${rounded.toLocaleString('en-US', opts)}`
}

/**
 * An amount an invoice was issued in, printed in that invoice's currency.
 *
 * The API sends the currency the charge was actually made in (`INR` for the
 * India offer), so the payment banner can no longer print ₹99 as `$0.99`. The
 * USD path is `formatUsd` unchanged, so nothing a US buyer sees today moves.
 */
export function formatInvoiceAmount(amount: number, currency: string | null | undefined): string {
  const code = (currency ?? 'USD').toUpperCase()
  if (code === 'USD') return formatUsd(amount)
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount)
  } catch {
    return `${code} ${amount.toFixed(2)}`
  }
}

/** Display-friendly plan name from a plan id (e.g. "pro" → "Pro"). */
export function getPlanDisplayName(planId: string | undefined): string {
  if (!planId) return 'Free'
  const base = planId.split('_')[0]
  return base.charAt(0).toUpperCase() + base.slice(1)
}

/**
 * Whether the seats picked for a Business trial exceed the trial seat cap
 * (SHO-422).
 *
 * `maxSeats` is `limits.trialMaxSeats` from `GET /api/billing/workspace-plan`,
 * so no client hardcodes the number. `null`/`undefined` means the server did
 * not report a cap — treat that as "no cap" and let the API be the gate rather
 * than blocking a checkout the server would allow.
 */
export function trialSeatsExceedCap(
  seats: number,
  maxSeats: number | null | undefined,
): boolean {
  if (maxSeats == null) return false
  return Math.max(1, Math.floor(seats || 1)) > maxSeats
}

export interface CurrencyDisplay {
  code: string
  symbol: string
  name: string
  symbolPosition: 'prefix' | 'suffix'
  decimalPlaces: number
}

export function formatCurrencyPrice(amount: number, currency: CurrencyDisplay): string {
  const rounded = currency.decimalPlaces === 0
    ? Math.round(amount)
    : Math.round(amount * 100) / 100
  const formatted = currency.decimalPlaces === 0
    ? rounded.toLocaleString('en-US')
    : rounded.toLocaleString('en-US', {
        minimumFractionDigits: currency.decimalPlaces,
        maximumFractionDigits: currency.decimalPlaces,
      })
  return currency.symbolPosition === 'prefix'
    ? `${currency.symbol}${formatted}`
    : `${formatted} ${currency.symbol}`
}

/**
 * The plan every upsell surface sells (v2.5.0, SHO-398).
 *
 * Pro is retired: no screen offers it at checkout and the API remaps a `pro`
 * request to Business, so an upsell that says "Pro" names a plan nobody can
 * buy. Publishing, staging, always-on and advanced models are all gated at
 * `PLAN_RANK >= pro`, which leaves Business as the cheapest purchasable plan
 * that unlocks them — so that is what the CTAs name.
 *
 * Read the name, price and CTA label from here rather than typing them at the
 * call site: when the ladder moves again (SHO-339 did it once already) there is
 * one place to change.
 */
export const UPGRADE_PLAN_ID = 'business' as const

/** Display name of the plan the upsells sell, e.g. "Business". */
export const UPGRADE_PLAN_NAME: string = getPlanDisplayName(UPGRADE_PLAN_ID)

/** Per-seat monthly list price of that plan, e.g. "$16/seat/mo". */
export const UPGRADE_PLAN_PRICE_LABEL: string = PLAN_PRICING[UPGRADE_PLAN_ID].perSeat
  ? `${formatUsd(PLAN_PRICING[UPGRADE_PLAN_ID].monthly)}/seat/mo`
  : `${formatUsd(PLAN_PRICING[UPGRADE_PLAN_ID].monthly)}/mo`

/** Button label every upgrade CTA uses, e.g. "Upgrade to Business". */
export const UPGRADE_CTA_LABEL = `Upgrade to ${UPGRADE_PLAN_NAME}`
