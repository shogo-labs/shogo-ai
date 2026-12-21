// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Regional Plan Pricing
 *
 * USD base prices consumed by the `/api/billing/regional-pricing` endpoint.
 * Mirrors the per-seat plan ladder in `apps/mobile/lib/billing-config.ts`
 * (`PLAN_PRICING`) so every plan key the client looks up (`basic`, `pro`,
 * `business`) resolves to a converted local-currency price — not just Basic.
 */

export type RegionalPlanId = 'free' | 'basic' | 'pro' | 'business'

export interface RegionalPlanUsd {
  monthly: number
  annual: number
}

export const REGIONAL_PLAN_USD_BASE: Record<RegionalPlanId, RegionalPlanUsd> = {
  free: { monthly: 0, annual: 0 },
  basic: { monthly: 8, annual: 78 },
  // Pro is no longer offered at checkout (v2.5.0); kept so existing holders and
  // any older client still resolve a price.
  pro: { monthly: 20, annual: 200 },
  business: { monthly: 16, annual: 156 },
}

/**
 * Build the regional-pricing `plans` map by converting each USD base price
 * with the supplied `convert` function (local currency, already rounded per
 * the requesting currency's decimal places).
 */
export function buildRegionalPlans(
  convert: (usd: number) => number,
): Record<RegionalPlanId, RegionalPlanUsd> {
  const plans = {} as Record<RegionalPlanId, RegionalPlanUsd>
  for (const planId of Object.keys(REGIONAL_PLAN_USD_BASE) as RegionalPlanId[]) {
    const usd = REGIONAL_PLAN_USD_BASE[planId]
    plans[planId] = { monthly: convert(usd.monthly), annual: convert(usd.annual) }
  }
  return plans
}

/**
 * What a buyer in a given country is warned about before they reach Checkout
 * (SHO-709).
 *
 * India: every plan is auto-renewing, and an Indian bank refuses a recurring
 * charge on a card that has no RBI e-mandate — the buyer taps Subscribe and
 * Stripe answers `card_not_supported`, after the card form (3 of the 46 paid
 * attempts in Dec 2026). The warning is served from here, next to the prices,
 * so the app never carries its own country list.
 */
export interface RegionalNotices {
  /** One line about recurring card requirements, or null when there is none. */
  recurringCardWarning: string | null
}

export const RECURRING_CARD_WARNING =
  'Auto-renewing plans need a credit card or a card enabled for international recurring payments. Many Indian debit cards are declined.'

/** Countries that need the recurring-card warning before checkout. */
const RECURRING_CARD_WARNING_COUNTRIES: ReadonlySet<string> = new Set(['IN'])

export function regionalNotices(country: string | null | undefined): RegionalNotices {
  const code = country?.trim().toUpperCase() ?? ''
  return {
    recurringCardWarning: RECURRING_CARD_WARNING_COUNTRIES.has(code) ? RECURRING_CARD_WARNING : null,
  }
}
