// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The intro offers, service half: who may buy one, the coupon it needs, and the
 * Checkout session it sends.
 *
 * The specs and the copy live in `config/intro-offers.ts`; this module adds the
 * two things that need more than data — the eligibility queries (Prisma) and
 * the Stripe objects (coupon, price, session). It serves both offers:
 *
 *  - `basic_intro`: $3/mo for 3 months, then $8/mo (Meta offer ads).
 *  - `india_intro`: ₹99 first month, then ₹699/mo, INR, India only.
 *
 * The `BASIC_INTRO_*` names are kept because the route, the tests and the
 * existing Meta reporting read them; they are the `basic_intro` spec, not a
 * second implementation.
 */

import type Stripe from 'stripe'
import { prisma } from '../lib/prisma'
import { lookupPriceIdByLookupKey, resolveCheckoutPriceId } from './stripe-price-lookup.service'
import {
  INTRO_OFFERS,
  introOfferCouponParams,
  introOfferDisclosure,
  introOfferPlan,
  introOfferPrices,
  type IntroOfferKey,
  type IntroOfferPlan,
} from '../config/intro-offers'

export {
  INTRO_OFFER_KEYS,
  introOfferCouponParams,
  introOfferDisclosure,
  introOfferPlan,
  introOfferPlans,
  introOfferPrices,
  introOfferSpec,
  isIntroOfferAvailableIn,
  isIntroOfferKey,
  type IntroOfferKey,
  type IntroOfferPlan,
} from '../config/intro-offers'

/** `metadata.offer` of the USD offer: $3/mo for 3 months, then $8/mo. */
export const BASIC_INTRO_OFFER = 'basic_intro' as const

/** The USD offer's plan type; the same union every intro offer uses. */
export type BasicIntroPlan = IntroOfferPlan

/** `metadata.offer` of the India-only offer: ₹99 first month, then ₹699/mo. */
export const INDIA_INTRO_OFFER = 'india_intro' as const

/** Fixed id so creating it is idempotent across pods and deploys. */
export const BASIC_INTRO_COUPON_ID = INTRO_OFFERS.basic_intro.couponId

/** Fixed id of the India offer's ₹600-off-once coupon. */
export const INDIA_INTRO_COUPON_ID = INTRO_OFFERS.india_intro.couponId

export const BASIC_INTRO_DISCOUNT_USD = INTRO_OFFERS.basic_intro.discountMinor / 100
export const BASIC_INTRO_MONTHS = INTRO_OFFERS.basic_intro.months

const BASIC_INTRO_PRICES = introOfferPrices(BASIC_INTRO_OFFER)

/** What the USD offer prices come to, for copy, the API and tests. */
export const BASIC_INTRO_PRICING = {
  discountUsd: BASIC_INTRO_DISCOUNT_USD,
  months: BASIC_INTRO_MONTHS,
  basic: {
    introUsd: BASIC_INTRO_PRICES.plans.basic?.intro ?? 0,
    renewalUsd: BASIC_INTRO_PRICES.plans.basic?.renewal ?? 0,
  },
  business: {
    introUsd: BASIC_INTRO_PRICES.plans.business?.intro ?? 0,
    renewalUsd: BASIC_INTRO_PRICES.plans.business?.renewal ?? 0,
  },
} as const

export function isBasicIntroOffer(value: unknown): boolean {
  return value === BASIC_INTRO_OFFER
}

/** `basic` unless Business was asked for; anything else is not on offer. */
export function basicIntroPlan(planId: unknown): BasicIntroPlan | null {
  return introOfferPlan(BASIC_INTRO_OFFER, planId)
}

/** The disclosure under Checkout's pay button for the USD offer. */
export function introDisclosure(plan: BasicIntroPlan): string {
  return introOfferDisclosure(BASIC_INTRO_OFFER, plan)
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

export type BasicIntroIneligibleReason =
  | 'not_signed_in'
  | 'existing_subscription'
  | 'already_customer'
  | 'risk_review'

export type BasicIntroEligibility =
  | { eligible: true }
  | { eligible: false; code: 'offer_not_eligible' | 'risk_review'; reason: BasicIntroIneligibleReason }

/**
 * HTTP status per ineligible reason. It is the same for every intro offer —
 * they all sell a first-time buyer their first paid plan — so the route reads
 * it once.
 */
export const BASIC_INTRO_ERROR_STATUS: Record<BasicIntroIneligibleReason, number> = {
  not_signed_in: 401,
  existing_subscription: 409,
  already_customer: 409,
  risk_review: 403,
}

/** The reason a buyer was refused an offer, whatever the offer. */
export type IntroOfferIneligibleReason = BasicIntroIneligibleReason
export type IntroOfferEligibility = BasicIntroEligibility
export const INTRO_OFFER_ERROR_STATUS = BASIC_INTRO_ERROR_STATUS

/**
 * First-time buyers only. Shared by every intro offer: the buyer has to be
 * new to Shogo, not new to one particular price.
 *
 * - the workspace has never had a subscription (any status, a trial included),
 * - the buyer has never owned a workspace that had one, so cancelling and
 *   opening a new workspace does not buy a second intro period,
 * - the signup is not high risk (the same rule trials use).
 */
export async function checkEligibility(params: {
  userId?: string | null
  workspaceId: string
}): Promise<BasicIntroEligibility> {
  const { userId, workspaceId } = params
  if (!userId) return { eligible: false, code: 'offer_not_eligible', reason: 'not_signed_in' }

  const workspaceSubscription = await prisma.subscription.findFirst({
    where: { workspaceId },
    select: { id: true },
  })
  if (workspaceSubscription) {
    return { eligible: false, code: 'offer_not_eligible', reason: 'existing_subscription' }
  }

  const ownedWorkspaces = await prisma.member.findMany({
    where: { userId, projectId: null, role: 'owner' },
    select: { workspaceId: true },
  })
  const ownedIds = ownedWorkspaces
    .map((m: { workspaceId: string | null }) => m.workspaceId)
    .filter((id: string | null): id is string => !!id && id !== workspaceId)
  if (ownedIds.length > 0) {
    const earlier = await prisma.subscription.findFirst({
      where: { workspaceId: { in: ownedIds } },
      select: { id: true },
    })
    if (earlier) return { eligible: false, code: 'offer_not_eligible', reason: 'already_customer' }
  }

  const risk = await prisma.signupRiskAssessment.findUnique({
    where: { userId },
    select: { band: true },
  })
  if (risk?.band === 'high') return { eligible: false, code: 'risk_review', reason: 'risk_review' }

  return { eligible: true }
}

export function eligibilityMessage(reason: BasicIntroIneligibleReason): string {
  switch (reason) {
    case 'not_signed_in':
      return 'Sign in first, then claim the offer.'
    case 'existing_subscription':
      return 'The intro offer is for a workspace that has never had a paid plan or trial. Change plan from Billing instead.'
    case 'already_customer':
      return 'The intro offer is for first-time customers. You can still pick any plan from Billing.'
    case 'risk_review':
      return 'This purchase needs a review before it can go through. Contact support and we will sort it out.'
  }
}

// ---------------------------------------------------------------------------
// Price + coupon
// ---------------------------------------------------------------------------

/**
 * The Stripe price a checkout of this offer bills, or null when it is not in
 * this Stripe account yet.
 *
 * An offer with its own `lookup_key` (India: an INR price) is resolved by that
 * key; one without (`basic_intro`) bills the plan's ordinary monthly price and
 * carries the discount as a coupon.
 */
export async function resolveIntroOfferPriceId(
  stripe: Parameters<typeof lookupPriceIdByLookupKey>[0],
  offer: IntroOfferKey,
  plan: IntroOfferPlan,
): Promise<string | null> {
  const lookupKey = INTRO_OFFERS[offer].priceLookupKey[plan]
  if (lookupKey) return lookupPriceIdByLookupKey(stripe, lookupKey)
  if (!INTRO_OFFERS[offer].plans[plan]) return null
  return resolveCheckoutPriceId(stripe, plan, 'monthly')
}

export function introCouponParams(offer: IntroOfferKey = BASIC_INTRO_OFFER): Stripe.CouponCreateParams {
  return introOfferCouponParams(offer) as Stripe.CouponCreateParams
}

function isMissing(err: any): boolean {
  return err?.code === 'resource_missing' || err?.statusCode === 404 || err?.raw?.code === 'resource_missing'
}

function alreadyExists(err: any): boolean {
  return err?.code === 'resource_already_exists' || err?.raw?.code === 'resource_already_exists'
}

/**
 * The offer's coupon, created on first use. It is a fixed-id object, so two
 * pods racing to create it both end up with the same one. A coupon that exists
 * but was deleted/invalidated in the dashboard is `null` — the route then
 * refuses with a 503 rather than selling the plan at full price under the
 * offer's name.
 */
export async function ensureIntroCouponId(
  stripe: Pick<Stripe, 'coupons'>,
  offer: IntroOfferKey = BASIC_INTRO_OFFER,
): Promise<string | null> {
  const { couponId } = INTRO_OFFERS[offer]
  try {
    const coupon = await stripe.coupons.retrieve(couponId)
    return coupon?.valid === false ? null : coupon.id
  } catch (err: any) {
    if (!isMissing(err)) throw err
  }
  try {
    const created = await stripe.coupons.create(introCouponParams(offer))
    console.log(`[IntroOffer] created coupon ${created.id}`)
    return created.id
  } catch (err: any) {
    if (!alreadyExists(err)) throw err
    const coupon = await stripe.coupons.retrieve(couponId)
    return coupon?.valid === false ? null : coupon.id
  }
}

// ---------------------------------------------------------------------------
// Checkout session params
// ---------------------------------------------------------------------------

export interface IntroCheckoutInput {
  offer: IntroOfferKey
  plan: IntroOfferPlan
  /** The price id `resolveIntroOfferPriceId` returned. */
  priceId: string
  couponId: string
  successUrl: string
  cancelUrl: string
  /** `workspaceId`, `planId`, `billingInterval`, `seats`, attribution. */
  metadata: Record<string, string>
  userEmail?: string | null
  referralId?: string | null
  customerCreation?: Stripe.Checkout.SessionCreateParams.CustomerCreation | null
  customerId?: string | null
}

/** The USD offer's builder input: everything but the offer key. */
export type BasicIntroCheckoutInput = Omit<IntroCheckoutInput, 'offer'>

/**
 * The offer's Checkout session as a pure function of what the route resolved.
 *
 * No trial, whatever the client sends: the offer *is* the low-risk entry.
 * `payment_method_types` is deliberately left unset so Checkout shows the
 * dynamic methods (cards, Link, Apple Pay, Google Pay) — the in-app browsers
 * the India and Meta offer pages open in convert better with wallets — while
 * 3DS stays on for the cards Stripe considers risky (`automatic`, SHO-709; it
 * was forced on every card under SHO-409). That matters more in India: an RBI
 * e-mandate *is* a 3DS-style authentication on the first charge.
 *
 * The session's currency is the price's (Stripe takes it from the price), which
 * is why `metadata.currency` records it too: the webhook, the analytics and the
 * recovery banner read the currency off the metadata rather than guessing it
 * from the display country.
 */
export function buildIntroCheckoutParams(
  input: IntroCheckoutInput,
): Stripe.Checkout.SessionCreateParams {
  const spec = INTRO_OFFERS[input.offer]
  const metadata = { ...input.metadata, offer: spec.key, currency: spec.currency }
  return {
    mode: 'subscription',
    line_items: [{ price: input.priceId, quantity: 1 }],
    discounts: [{ coupon: input.couponId }],
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    ...(input.customerId
      ? { customer: input.customerId }
      : {
          ...(input.userEmail ? { customer_email: input.userEmail } : {}),
          ...(input.customerCreation ? { customer_creation: input.customerCreation } : {}),
        }),
    ...(input.referralId ? { client_reference_id: input.referralId } : {}),
    payment_method_options: { card: { request_three_d_secure: 'automatic' } },
    after_expiration: { recovery: { enabled: true } },
    metadata,
    subscription_data: { metadata: { ...metadata } },
    custom_text: { submit: { message: introOfferDisclosure(spec.key, input.plan) } },
  }
}

/** The USD offer's Checkout session. Kept as its own name for the route and tests. */
export function buildBasicIntroCheckoutParams(
  input: BasicIntroCheckoutInput,
): Stripe.Checkout.SessionCreateParams {
  return buildIntroCheckoutParams({ ...input, offer: BASIC_INTRO_OFFER })
}
