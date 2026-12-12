// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Basic intro offer: $3/mo for the first 3 months, then $8/mo.
 *
 * It replaces the free trial for the traffic that is sent to it (the Meta
 * "offer" ads): a real charge on day one, so trial farming and stolen-card
 * trials get nothing, while the buyer still risks only $3.
 *
 * The discount is a fixed **$5 off for 3 months** coupon on the ordinary
 * monthly subscription, not a separate price. Two consequences matter:
 *
 *  - The upsell carries the discount. A subscription-level coupon survives
 *    `subscriptions.update` (Change plan), so Basic → Business during the
 *    3 months bills Business at $16 − $5 = $11 with no extra code.
 *  - The same checkout can sell Business directly ($11/mo for 3 months), which
 *    is the upsell on the offer page itself.
 *
 * Everything is tagged `offer = basic_intro` on the session and on the
 * subscription, so Stripe, the webhook's conversions and the dashboards can
 * all split the offer from the trial.
 */

import type Stripe from 'stripe'
import { prisma } from '../lib/prisma'

/** `metadata.offer` on the checkout session, the subscription and the coupon. */
export const BASIC_INTRO_OFFER = 'basic_intro'

/** Fixed id so creating it is idempotent across pods and deploys. */
export const BASIC_INTRO_COUPON_ID = 'basic-intro-5-off-3mo'

export const BASIC_INTRO_DISCOUNT_USD = 5
export const BASIC_INTRO_MONTHS = 3

/** Plans the offer may be bought on. Monthly, one seat. */
export type BasicIntroPlan = 'basic' | 'business'

const LIST_PRICE_USD: Record<BasicIntroPlan, number> = { basic: 8, business: 16 }

/** What the offer prices come to, for copy, the API and tests. */
export const BASIC_INTRO_PRICING = {
  discountUsd: BASIC_INTRO_DISCOUNT_USD,
  months: BASIC_INTRO_MONTHS,
  basic: { introUsd: LIST_PRICE_USD.basic - BASIC_INTRO_DISCOUNT_USD, renewalUsd: LIST_PRICE_USD.basic },
  business: { introUsd: LIST_PRICE_USD.business - BASIC_INTRO_DISCOUNT_USD, renewalUsd: LIST_PRICE_USD.business },
} as const

export function isBasicIntroOffer(value: unknown): boolean {
  return value === BASIC_INTRO_OFFER
}

/** `basic` unless Business was asked for; anything else is not on offer. */
export function basicIntroPlan(planId: unknown): BasicIntroPlan | null {
  if (planId === undefined || planId === null || planId === '' || planId === 'basic') return 'basic'
  if (planId === 'business') return 'business'
  return null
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

export const BASIC_INTRO_ERROR_STATUS: Record<BasicIntroIneligibleReason, number> = {
  not_signed_in: 401,
  existing_subscription: 409,
  already_customer: 409,
  risk_review: 403,
}

/**
 * First-time buyers only.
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
// Coupon
// ---------------------------------------------------------------------------

export function introCouponParams(): Stripe.CouponCreateParams {
  return {
    id: BASIC_INTRO_COUPON_ID,
    name: `Intro: $${BASIC_INTRO_DISCOUNT_USD} off for ${BASIC_INTRO_MONTHS} months, then regular price`,
    amount_off: BASIC_INTRO_DISCOUNT_USD * 100,
    currency: 'usd',
    duration: 'repeating',
    duration_in_months: BASIC_INTRO_MONTHS,
    // No `applies_to`: the coupon must follow a Basic → Business change.
    metadata: { offer: BASIC_INTRO_OFFER },
  }
}

function isMissing(err: any): boolean {
  return err?.code === 'resource_missing' || err?.statusCode === 404 || err?.raw?.code === 'resource_missing'
}

function alreadyExists(err: any): boolean {
  return err?.code === 'resource_already_exists' || err?.raw?.code === 'resource_already_exists'
}

/**
 * The coupon, created on first use. It is a fixed-id object, so two pods racing
 * to create it both end up with the same one. A coupon that exists but was
 * deleted/invalidated in the dashboard is `null` — the route then refuses with
 * a 503 rather than selling the plan at full price under the offer's name.
 */
export async function ensureIntroCouponId(stripe: Pick<Stripe, 'coupons'>): Promise<string | null> {
  try {
    const coupon = await stripe.coupons.retrieve(BASIC_INTRO_COUPON_ID)
    return coupon?.valid === false ? null : coupon.id
  } catch (err: any) {
    if (!isMissing(err)) throw err
  }
  try {
    const created = await stripe.coupons.create(introCouponParams())
    console.log('[BasicIntro] created coupon', created.id)
    return created.id
  } catch (err: any) {
    if (!alreadyExists(err)) throw err
    const coupon = await stripe.coupons.retrieve(BASIC_INTRO_COUPON_ID)
    return coupon?.valid === false ? null : coupon.id
  }
}

// ---------------------------------------------------------------------------
// Checkout session params
// ---------------------------------------------------------------------------

export interface BasicIntroCheckoutInput {
  plan: BasicIntroPlan
  /** The plan's monthly price id, resolved by the route. */
  priceId: string
  couponId: string
  successUrl: string
  cancelUrl: string
  /** `workspaceId`, `planId`, `billingInterval`, `seats`, `offer`, attribution. */
  metadata: Record<string, string>
  userEmail?: string | null
  referralId?: string | null
  customerCreation?: Stripe.Checkout.SessionCreateParams.CustomerCreation | null
  customerId?: string | null
}

export function introDisclosure(plan: BasicIntroPlan): string {
  const { introUsd, renewalUsd } = BASIC_INTRO_PRICING[plan]
  return `$${introUsd}/mo for your first ${BASIC_INTRO_MONTHS} months, then $${renewalUsd}/mo. Cancel anytime in Billing.`
}

/**
 * The offer's Checkout session as a pure function of what the route resolved.
 *
 * No trial, whatever the client sends: the offer *is* the low-risk entry.
 * `payment_method_types` is deliberately left unset so Checkout shows the
 * dynamic methods (cards, Link, Apple Pay, Google Pay) — the in-app browsers
 * these ads open in convert better with wallets — while 3DS stays on for the
 * cards Stripe considers risky (`automatic`, SHO-709; it was forced on every
 * card under SHO-409).
 */
export function buildBasicIntroCheckoutParams(
  input: BasicIntroCheckoutInput,
): Stripe.Checkout.SessionCreateParams {
  const metadata = { ...input.metadata, offer: BASIC_INTRO_OFFER }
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
    custom_text: { submit: { message: introDisclosure(input.plan) } },
  }
}
