// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The intro offers: a cheap first period on a real paid subscription, then the
 * list price. Two of them today, one shape:
 *
 *  - `basic_intro`: $3/mo for 3 months ($5 off), then $8/mo. The Meta "offer"
 *    ads send their traffic here instead of to the free trial: a real charge on
 *    day one, so trial farming and stolen-card trials get nothing.
 *  - `india_intro`: ₹99 for the first month, then ₹699/mo, INR, no trial. It is
 *    sold in India only — the plans are auto-renewing there, and a ₹99 entry
 *    price is what an Indian buyer compares against local apps.
 *
 * This module is the pure half: the offer specs, and the copy/prices/Stripe
 * objects derived from them. `basic-intro-offer.service.ts` adds the parts that
 * need the database (eligibility) and a Stripe client (the coupon, checkout).
 * Keeping the specs free of imports means the `/api/billing/regional-pricing`
 * endpoint can publish them without pulling Prisma or Stripe into that module.
 *
 * Two properties hold for every offer and are not configurable:
 *
 *  - **No trial.** The intro price *is* the low-risk entry; the checkout never
 *    sets `trial_period_days`, whatever the client sends.
 *  - **The discount is a coupon on the ordinary monthly price**, not a second
 *    price ladder, so Change plan keeps the discount and the amount is one
 *    number to audit. The India offer is the exception in one respect only: an
 *    INR price cannot be the USD plan price (a price carries one currency), so
 *    it owns a dedicated price object resolved by lookup key.
 */

export const INTRO_OFFER_KEYS = ['basic_intro', 'india_intro'] as const

export type IntroOfferKey = (typeof INTRO_OFFER_KEYS)[number]

/** Plans an intro offer may be bought on. Monthly, one seat. */
export type IntroOfferPlan = 'basic' | 'business'

export interface IntroOfferPlanPrice {
  /** What the first invoice charges, in the currency's minor unit. */
  introMinor: number
  /** What the subscription renews at, in the currency's minor unit. */
  renewalMinor: number
}

export interface IntroOfferSpec {
  key: IntroOfferKey
  /**
   * ISO-3166 alpha-2 country the offer is sold in, or `null` for an offer that
   * is not country-scoped. A scoped offer is advertised by
   * `/api/billing/regional-pricing` only in that country, and a checkout that
   * says otherwise is refused.
   */
  country: string | null
  currency: 'usd' | 'inr'
  symbol: string
  symbolPosition: 'prefix' | 'suffix'
  decimalPlaces: number
  /** Months the intro price covers. */
  months: number
  /** The coupon's `amount_off`, in the currency's minor unit. */
  discountMinor: number
  couponDuration: 'once' | 'repeating'
  /** Fixed id, so creating it is idempotent across pods and deploys. */
  couponId: string
  /**
   * Rendered as the discount line at checkout: it must say the price goes up,
   * in at most 40 characters (Stripe rejects a longer coupon name).
   */
  couponName: string
  /**
   * Stripe product a dedicated price belongs to, with a fixed id so the
   * provisioning script is idempotent on it. Not needed when the offer bills an
   * existing plan price.
   */
  product: { id: string; name: string } | null
  /**
   * `lookup_key` of a dedicated price per plan. Absent means the plan's own
   * monthly price in `stripe-prices` (a USD offer needs nothing of its own).
   */
  priceLookupKey: Partial<Record<IntroOfferPlan, string>>
  plans: Partial<Record<IntroOfferPlan, IntroOfferPlanPrice>>
  /**
   * Whether the disclosure spells out the charge today. India needs it: a ₹99
   * first month on an auto-renewing plan reads like a trial unless we say so.
   */
  discloseChargeToday: boolean
  /**
   * Whether this offer stands in for the 7-day trial in its country (SHO-727):
   * the CTAs that would open a trial open this checkout instead. Only an offer
   * whose payment methods include what local buyers actually use (India: UPI on
   * an INR price) earns it — the trial is card-only on purpose, so sending an
   * Indian visitor there is a dead end.
   */
  replacesTrial: boolean
}

export const INTRO_OFFERS: Record<IntroOfferKey, IntroOfferSpec> = {
  basic_intro: {
    key: 'basic_intro',
    country: null,
    currency: 'usd',
    symbol: '$',
    symbolPosition: 'prefix',
    decimalPlaces: 2,
    months: 3,
    discountMinor: 500,
    couponDuration: 'repeating',
    couponId: 'basic-intro-5-off-3mo',
    couponName: 'Intro: $5 off 3 months, then list price',
    product: null,
    // The USD plan prices already exist; no price of the offer's own.
    priceLookupKey: {},
    plans: {
      basic: { introMinor: 300, renewalMinor: 800 },
      business: { introMinor: 1100, renewalMinor: 1600 },
    },
    discloseChargeToday: false,
    // Ad traffic that carries its own `?offer=` link; the trial stays the
    // generic offer in the countries this one sells to.
    replacesTrial: false,
  },
  india_intro: {
    key: 'india_intro',
    country: 'IN',
    currency: 'inr',
    symbol: '₹',
    symbolPosition: 'prefix',
    decimalPlaces: 2,
    months: 1,
    // ₹699 − ₹600 = ₹99 on the first invoice.
    discountMinor: 60_000,
    couponDuration: 'once',
    couponId: 'india-intro-600-off-1mo',
    couponName: 'Intro: ₹600 off first month, then ₹699',
    product: { id: 'shogo_basic_india', name: 'Shogo Basic (India)' },
    priceLookupKey: { basic: 'india_basic_monthly_v1' },
    plans: {
      basic: { introMinor: 9_900, renewalMinor: 69_900 },
    },
    discloseChargeToday: true,
    // India's trial funnel is a card-only checkout nobody completes
    // (SHO-727), and this offer bills in INR, so UPI is a method.
    replacesTrial: true,
  },
}

export function isIntroOfferKey(value: unknown): value is IntroOfferKey {
  return typeof value === 'string' && (INTRO_OFFER_KEYS as readonly string[]).includes(value)
}

/** The offer's spec, or null for anything that is not ours. */
export function introOfferSpec(key: unknown): IntroOfferSpec | null {
  return isIntroOfferKey(key) ? INTRO_OFFERS[key] : null
}

/** `basic` unless another plan the offer sells was asked for; anything else is not on offer. */
export function introOfferPlan(key: IntroOfferKey, planId: unknown): IntroOfferPlan | null {
  const spec = INTRO_OFFERS[key]
  if (planId === undefined || planId === null || planId === '' || planId === 'basic') {
    return spec.plans.basic ? 'basic' : null
  }
  if (planId === 'business') return spec.plans.business ? 'business' : null
  return null
}

/** The plans an offer sells, in display order. */
export function introOfferPlans(key: IntroOfferKey): IntroOfferPlan[] {
  return (['basic', 'business'] as const).filter((plan) => INTRO_OFFERS[key].plans[plan] !== undefined)
}

/** Minor units to the money a buyer reads: `₹99`, `$3`. */
export function formatIntroAmount(spec: IntroOfferSpec, minor: number): string {
  const divisor = 10 ** spec.decimalPlaces
  const amount = Math.round(minor) / divisor
  const formatted = amount.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : spec.decimalPlaces,
    maximumFractionDigits: spec.decimalPlaces,
  })
  return spec.symbolPosition === 'prefix' ? `${spec.symbol}${formatted}` : `${formatted} ${spec.symbol}`
}

/**
 * The disclosure under Checkout's pay button. It says what is charged now, what
 * it renews at and that there is no trial, because the offer is sold to people
 * who expect one.
 */
export function introOfferDisclosure(key: IntroOfferKey, plan: IntroOfferPlan = 'basic'): string {
  const spec = INTRO_OFFERS[key]
  const price = spec.plans[plan] ?? spec.plans.basic
  if (!price) return ''
  const intro = formatIntroAmount(spec, price.introMinor)
  const renewal = formatIntroAmount(spec, price.renewalMinor)
  const period = spec.months === 1 ? 'your first month' : `your first ${spec.months} months`
  const chargeToday = spec.discloseChargeToday
    ? ` You are charged ${intro} today; there is no free trial.`
    : ''
  return `${intro}/mo for ${period}, then ${renewal}/mo.${chargeToday} Cancel anytime in Billing.`
}

/** The coupon a checkout of this offer applies. */
export function introOfferCouponParams(key: IntroOfferKey) {
  const spec = INTRO_OFFERS[key]
  return {
    id: spec.couponId,
    name: spec.couponName,
    amount_off: spec.discountMinor,
    currency: spec.currency,
    duration: spec.couponDuration,
    ...(spec.couponDuration === 'repeating' ? { duration_in_months: spec.months } : {}),
    // No `applies_to`: the coupon must follow a Basic → Business change.
    metadata: { offer: spec.key },
  }
}

/** What the offer's prices come to in major units, for copy, the API and tests. */
export function introOfferPrices(key: IntroOfferKey): {
  currency: string
  months: number
  discount: number
  plans: Partial<Record<IntroOfferPlan, { intro: number; renewal: number }>>
} {
  const spec = INTRO_OFFERS[key]
  const divisor = 10 ** spec.decimalPlaces
  const plans: Partial<Record<IntroOfferPlan, { intro: number; renewal: number }>> = {}
  for (const plan of introOfferPlans(key)) {
    const price = spec.plans[plan]!
    plans[plan] = {
      intro: price.introMinor / divisor,
      renewal: price.renewalMinor / divisor,
    }
  }
  return {
    currency: spec.currency.toUpperCase(),
    months: spec.months,
    discount: spec.discountMinor / divisor,
    plans,
  }
}

/** Normalize a country code for comparison; `null` when there is nothing usable. */
function normalizedCountry(country: string | null | undefined): string | null {
  const code = country?.trim().toUpperCase() ?? ''
  return code || null
}

/**
 * Whether the offer may be sold to a buyer in `country`.
 *
 * An unscoped offer is sold everywhere. A scoped one is refused only when the
 * country is *known* to be different: a request with no country header (local
 * dev, a desktop install, a proxy that strips it) is not a reason to block a
 * sale the offer page already made, and the Checkout session is the same object
 * either way.
 */
export function isIntroOfferAvailableIn(key: IntroOfferKey, country: string | null | undefined): boolean {
  const spec = INTRO_OFFERS[key]
  if (!spec.country) return true
  const code = normalizedCountry(country)
  if (!code) return true
  return code === spec.country
}

/**
 * The offer that stands in for the trial for a visitor in `country`, or null
 * when the trial is the right checkout there (SHO-727).
 *
 * Fail-closed on an unknown country, like `regionalOffers`: a visitor we cannot
 * place is never routed away from the trial. The client has no country list
 * (SHO-709), so this is the one place the decision is made — it is published on
 * `/api/billing/workspace-plan` and every CTA renders what it says.
 */
export function trialReplacementOffer(country: string | null | undefined): IntroOfferKey | null {
  const code = normalizedCountry(country)
  if (!code) return null
  for (const key of INTRO_OFFER_KEYS) {
    const spec = INTRO_OFFERS[key]
    if (spec.replacesTrial && spec.country === code) return key
  }
  return null
}

/** One priced offer, as the app reads it. Amounts are major units of `currency`. */
export interface RegionalIntroOffer {
  key: IntroOfferKey
  plan: IntroOfferPlan
  /** ISO currency code, uppercase (`INR`). */
  currency: string
  /** First-period price. */
  amount: number
  /** Price after the intro period. */
  renewalAmount: number
  /** Months the intro price covers. */
  months: number
  /** Every intro offer is a charge today; nothing here starts a trial. */
  noTrial: true
  /** The line Checkout prints under the pay button, and the app shows first. */
  disclosure: string
}

/**
 * The country-scoped offers a visitor in `country` may buy.
 *
 * Only scoped offers are published: `basic_intro` is ad traffic that carries
 * its own `?offer=` link, so listing it here would advertise a discount to
 * everyone. A country-scoped offer is safe to publish because only that
 * country's visitors are shown it — and the checkout refuses a buyer outside it.
 */
export function regionalOffers(country: string | null | undefined): RegionalIntroOffer[] {
  const code = normalizedCountry(country)
  const out: RegionalIntroOffer[] = []
  // Advertising is fail-closed where the sale is fail-open: an unknown country
  // is not shown an offer it may not be allowed to buy.
  if (!code) return out
  for (const key of INTRO_OFFER_KEYS) {
    const spec = INTRO_OFFERS[key]
    if (!spec.country) continue
    if (!isIntroOfferAvailableIn(key, code)) continue
    for (const plan of introOfferPlans(key)) {
      const price = spec.plans[plan]!
      const divisor = 10 ** spec.decimalPlaces
      out.push({
        key,
        plan,
        currency: spec.currency.toUpperCase(),
        amount: price.introMinor / divisor,
        renewalAmount: price.renewalMinor / divisor,
        months: spec.months,
        noTrial: true,
        disclosure: introOfferDisclosure(key, plan),
      })
    }
  }
  return out
}
