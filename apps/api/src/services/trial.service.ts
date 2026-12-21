// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Free trial on paid plan upgrades.
 *
 * - Card is required up front (Stripe Checkout `payment_method_collection:
 *   'always'`, cards only), $0 due today, auto-charges when the trial ends.
 * - `missing_payment_method: 'cancel'` so a trial that ends without a payment
 *   method cancels instead of silently running free.
 * - One trial per user and per workspace. A card may start only one trial:
 *   its fingerprint is recorded in `trial_redemptions` and a second trial on
 *   the same card is cancelled right after it starts.
 * - While trialing, the workspace is entitled to its plan's rolling windows
 *   (`getEffectivePlanId` treats `trialing` as entitled), but the monthly
 *   allowance and overage wait for the first paid invoice.
 */

import type Stripe from 'stripe'
import { prisma } from '../lib/prisma'
import { checkoutAttributionMetadata } from '../lib/signup-attribution'
import {
  TRIAL_ELIGIBLE_PLANS,
  TRIAL_MAX_SEATS,
  TRIAL_PERIOD_DAYS,
  TRIAL_SEAT_LIMIT_CODE,
  trialSeatLimitMessage,
} from '../config/usage-plans'
import {
  collectSignupRiskFeatures,
  type SignupRequestInfo,
} from './signup-risk.service'
import { scoreSignupRisk, type SignupProvider } from './signup-risk-scoring'
import {
  findTrialIdentityLink,
  normalizeBillingPostal,
  normalizeCardholderName,
  recordAccountNetworkSighting,
  type TrialCardIdentity,
  type TrialIdentityVerdict,
} from './trial-identity.service'

/** Values stored on `trial_redemptions.status`. */
export const TRIAL_STATUS = {
  trialing: 'trialing',
  converted: 'converted',
  ended: 'ended',
  blockedDuplicateCard: 'blocked_duplicate_card',
  blockedDuplicateUser: 'blocked_duplicate_user',
  blockedDuplicateNetwork: 'blocked_duplicate_network',
  blockedPrepaidCard: 'blocked_prepaid_card',
  blockedSeatLimit: 'blocked_seat_limit',
  blockedLinkedIdentity: 'blocked_linked_identity',
} as const

const BLOCKED_STATUSES: readonly string[] = [
  TRIAL_STATUS.blockedDuplicateCard,
  TRIAL_STATUS.blockedDuplicateUser,
  TRIAL_STATUS.blockedDuplicateNetwork,
  TRIAL_STATUS.blockedPrepaidCard,
  TRIAL_STATUS.blockedSeatLimit,
  TRIAL_STATUS.blockedLinkedIdentity,
]

/**
 * A trial checkout asked for more seats than a trial may hold. Thrown by
 * `buildCheckoutTrialFields` as a second check behind the routes' own gate, so
 * a future caller cannot skip it; the routes map it to a 400.
 */
export class TrialSeatLimitError extends Error {
  readonly code = TRIAL_SEAT_LIMIT_CODE
  constructor(readonly seats: number, readonly maxSeats: number = TRIAL_MAX_SEATS) {
    super(trialSeatLimitMessage(maxSeats))
    this.name = 'TrialSeatLimitError'
  }
}

export interface TrialEligibility {
  eligible: boolean
  reason?: 'plan_not_eligible' | 'already_used' | 'existing_subscription' | 'risk_review'
  /**
   * Which risk rule refused the trial. The public `reason` stays `risk_review`
   * so the client shows one message; this is for logs and admin.
   */
  detail?:
    | 'member_high_risk'
    | 'checkout_high_risk'
    | 'network_trial_used'
    | 'linked_identity'
  /** The checkout re-score, when one ran. Surfaced in the Stripe session metadata. */
  checkoutRiskScore?: number
}

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
}

/** Plain JSON for Prisma `Json` columns (interfaces lack an index signature). */
function toJsonValue(value: unknown): any {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Keep the Link email a redemption already carries when a later attempt blocks
 * it. A recorded Link trial stores `{ linkEmail }` in `linkEvidence`; the
 * blocking evidence describes the *matching* attempt instead (strong/weak keys),
 * so replacing the column would drop the weak key the next attempt is matched
 * against (SHO-709).
 */
function mergeLinkEvidence(
  existing: unknown,
  evidence: TrialIdentityVerdict['evidence'],
): Record<string, unknown> {
  const stored = (existing as { linkEmail?: unknown } | null)?.linkEmail
  const carried = typeof stored === 'string' && stored ? { linkEmail: stored } : {}
  return { ...carried, ...(toJsonValue(evidence) as Record<string, unknown>) }
}

/** The provider a signup was scored with, from the stored assessment signals. */
function providerFromSignals(signals: unknown): SignupProvider {
  return (signals as { provider?: string } | null)?.provider === 'social' ? 'social' : 'credential'
}

/**
 * Whether a checkout for `workspaceId` may start a trial. `planId` is optional:
 * the workspace-plan endpoint uses the plan-agnostic check to decide whether to
 * show the trial CTA at all.
 *
 * `workspaceId` is optional too (SHO-692): the New workspace checkout has no
 * workspace yet, so it passes none and only the user-level rules run — the
 * person cannot start a second trial, but a workspace that does not exist
 * cannot have used one or hold a subscription. Every rule tied to a specific
 * workspace (its redemption, its prior subscription, its members) is skipped
 * then; the checkout route re-checks the real id once it has created one.
 *
 * `request` is the checkout's own request info. When it is passed, the trial is
 * re-scored with the checkout's IP and device, so a farmed account cannot pass
 * on a clean signup score and then start a trial from the same network
 * (SHO-440). The signup assessment is never overwritten: signup credit depends
 * on it.
 */
export async function trialEligibility(params: {
  userId: string | null | undefined
  workspaceId?: string
  planId?: string
  request?: SignupRequestInfo
}): Promise<TrialEligibility> {
  if (params.planId && !(TRIAL_ELIGIBLE_PLANS as readonly string[]).includes(params.planId)) {
    return { eligible: false, reason: 'plan_not_eligible' }
  }

  const redemptionScope = [
    ...(params.workspaceId ? [{ workspaceId: params.workspaceId }] : []),
    ...(params.userId ? [{ userId: params.userId }] : []),
  ]
  const priorRedemption = redemptionScope.length
    ? await prisma.trialRedemption.findFirst({
        where: {
          OR: redemptionScope,
          // A seat-limit block is not a used trial (SHO-422): the workspace
          // never got a trial, it was refused for asking for more seats than a
          // trial allows. The owner is told to retry with <= TRIAL_MAX_SEATS,
          // so that row must not lock them out of doing exactly that.
          status: { not: TRIAL_STATUS.blockedSeatLimit },
        },
        select: { id: true },
      })
    : null
  if (priorRedemption) return { eligible: false, reason: 'already_used' }

  // A workspace that already had a subscription (any status) has used its
  // paid entry. Trials are for first-time upgrades only.
  const priorSubscription = params.workspaceId
    ? await prisma.subscription.findFirst({
        where: { workspaceId: params.workspaceId },
        select: { id: true },
      })
    : null
  if (priorSubscription) return { eligible: false, reason: 'existing_subscription' }

  if (!params.userId) return { eligible: true }

  const assessment = await prisma.signupRiskAssessment.findUnique({
    where: { userId: params.userId },
    select: { band: true, ipPrefix: true, deviceId: true, signals: true },
  })
  if (assessment?.band === 'high') return { eligible: false, reason: 'risk_review' }

  // Anyone in the workspace being upgraded counts, not just the buyer: the
  // Nov 18 farm put its one high-risk account into another account's trial
  // workspace (SHO-440). A manual `approved` review clears a member. A
  // workspace that does not exist yet has no members to check (SHO-692).
  const members = params.workspaceId
    ? await prisma.member.findMany({
        where: { workspaceId: params.workspaceId, projectId: null, userId: { not: params.userId } },
        select: { userId: true },
      })
    : []
  if (members.length > 0) {
    const riskyMember = await prisma.signupRiskAssessment.findFirst({
      where: {
        userId: { in: members.map((m) => m.userId) },
        band: 'high',
        OR: [{ reviewDecision: null }, { reviewDecision: { not: 'approved' } }],
      },
      select: { userId: true },
    })
    if (riskyMember) {
      console.warn('[trial] refused: a workspace member is high risk', {
        userId: params.userId,
        workspaceId: params.workspaceId,
        memberUserId: riskyMember.userId,
      })
      return { eligible: false, reason: 'risk_review', detail: 'member_high_risk' }
    }
  }

  // Re-score with the checkout's own network. The signup score is left alone.
  let checkoutRiskScore: number | undefined
  if (params.request) {
    const buyer = await prisma.user.findUnique({
      where: { id: params.userId },
      select: { email: true, emailVerified: true },
    })
    if (buyer) {
      const result = scoreSignupRisk(await collectSignupRiskFeatures({
        userId: params.userId,
        email: buyer.email,
        provider: providerFromSignals(assessment?.signals),
        emailVerified: Boolean(buyer.emailVerified),
        request: params.request,
      }))
      checkoutRiskScore = result.score
      if (result.band === 'high') {
        console.warn('[trial] refused: checkout risk re-score is high', {
          userId: params.userId,
          workspaceId: params.workspaceId,
          score: result.score,
          signals: result.signals,
        })
        return { eligible: false, reason: 'risk_review', detail: 'checkout_high_risk', checkoutRiskScore }
      }
    }
  }

  // One trial per person (SHO-693): a shared address or device from any
  // sighting on either side — signup, a later login or this checkout — plus
  // email, name and card identity. The buyer's own signup network counts even
  // when the caller passed no request; the request's does too, before any
  // sighting for it exists.
  const link = await findTrialIdentityLink({
    userId: params.userId,
    workspaceId: params.workspaceId,
    requests: [params.request],
  })
  if (link.linked) {
    console.warn('[trial] refused: this buyer is linked to an account that already had a trial', {
      userId: params.userId,
      workspaceId: params.workspaceId,
      strong: link.evidence.strong,
      weak: link.evidence.weak,
    })
    return {
      eligible: false,
      reason: 'risk_review',
      detail: link.networkOnly ? 'network_trial_used' : 'linked_identity',
      checkoutRiskScore,
    }
  }

  return { eligible: true, ...(checkoutRiskScore !== undefined && { checkoutRiskScore }) }
}

/**
 * Stripe Checkout parameters for a trial. Returns `{}` when `trialDays` is 0 so
 * callers can spread it unconditionally.
 *
 * `subscriptionMetadata` must carry `workspaceId`/`planId`/`billingInterval`:
 * the webhook handlers identify the workspace from the subscription's metadata
 * (see the invoice refill path), so a trial subscription has to be identifiable
 * the same way a paid one is.
 *
 * Cards and Link (SHO-709): the one-trial-per-card rule keys on the card
 * fingerprint. Link arrives either as a `card` with `wallet.type: 'link'`
 * (fingerprint available) or as a `link` payment method with no card behind it
 * — `readSubscriptionCard` and the linked-identity check handle both, so Link
 * no longer has to be excluded. Bank debits stay out: they carry no card
 * identity at all, so a trial funded by one could never be deduped.
 *
 * 3D Secure is `automatic` (risk-based) rather than `any`: forcing a challenge
 * on every trial card cancelled 14 of the 16 buyers who reached the card form
 * (SHO-409 → SHO-709).
 *
 * A PAID checkout (trialDays 0) deliberately returns `{}` — no
 * `payment_method_types` — so Stripe uses dynamic payment methods: Link, Apple
 * Pay and Google Pay appear there once enabled in the Dashboard (growth plan §0
 * G10). Only the trial narrows the list to `['card', 'link']`; do not "fix" the missing
 * `payment_method_types` on a paid checkout by setting it.
 */
export function trialCheckoutParams(
  trialDays: number,
  subscriptionMetadata: Record<string, string>,
): {
  payment_method_collection?: 'always'
  payment_method_types?: Stripe.Checkout.SessionCreateParams.PaymentMethodType[]
  payment_method_options?: Stripe.Checkout.SessionCreateParams.PaymentMethodOptions
  billing_address_collection?: 'required'
  subscription_data?: Partial<Stripe.Checkout.SessionCreateParams.SubscriptionData>
  metadata?: Record<string, string>
} {
  if (trialDays <= 0) return {}
  return {
    payment_method_collection: 'always',
    // Card plus Link (SHO-709). Apple Pay and Google Pay still arrive as
    // `card` (with `card.wallet`) when `card` is listed, so they keep a
    // fingerprint. A Link payment method that stands alone exposes no card —
    // the linked-identity check covers that case (see readSubscriptionCard).
    payment_method_types: ['card', 'link'],
    // A trial needs the card's billing country and postal code (SHO-693): two
    // accounts whose cards carry the same cardholder name at the same postal
    // code are the same person even when the fingerprints differ. Trial
    // checkouts only — paid checkouts stay exactly as they were.
    billing_address_collection: 'required',
    // `automatic` lets Stripe decide from its own risk signals (SHO-709):
    // requesting 3DS on every card (`any`, SHO-409) made 14 of 16 buyers who
    // reached the card form abandon at the challenge. Stripe still challenges
    // a card it considers risky.
    payment_method_options: { card: { request_three_d_secure: 'automatic' } },
    subscription_data: {
      trial_period_days: trialDays,
      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      metadata: { ...subscriptionMetadata, trial: 'true' },
    },
    metadata: { trial: 'true', trialDays: String(trialDays) },
  }
}

/** How a seat-plan checkout asked for its trial (SHO-692). */
export type CheckoutTrialMode = 'default' | 'requested' | 'declined'

/**
 * Read the three-state `trial` body field. Omitted (or anything that is not a
 * boolean) is `default`: the server decides, and an eligible buyer gets the
 * trial. `true` is an explicit request, `false` the explicit "or pay now".
 *
 * Both checkout routes parse it here so an old client that sends no field at
 * all gets the same trial as the new buttons.
 */
export function checkoutTrialMode(trial: unknown): CheckoutTrialMode {
  if (trial === true) return 'requested'
  if (trial === false) return 'declined'
  return 'default'
}

/**
 * Checkout session fields for a seat-plan checkout, with the trial applied when
 * the account is eligible (otherwise a normal paid checkout). Merges the
 * affiliate overrides so both checkout routes build the session the same way.
 * Spread the result into `checkout.sessions.create`.
 *
 * `trialMode` decides eligibility, and the seat cap follows it (SHO-692): a
 * `requested` trial above the cap still throws (the buyer asked for a trial and
 * a paid session is a different decision), while a `default` one quietly falls
 * back to the paid checkout — nobody asked for a trial, so there is nothing to
 * refuse.
 */
export async function buildCheckoutTrialFields(params: {
  trialMode: CheckoutTrialMode
  userId: string | undefined
  workspaceId: string
  planId: string
  /** Session metadata (`workspaceId`, `planId`, `billingInterval`, `seats`). */
  metadata: Record<string, string>
  /** The checkout request, so the trial is re-scored on its IP and device. */
  request?: SignupRequestInfo
  affiliate: {
    metadata?: Record<string, string>
    subscription_data?: { metadata?: Record<string, string> } & Record<string, unknown>
  }
}): Promise<{
  metadata: Record<string, string>
  subscription_data?: Record<string, unknown>
  payment_method_collection?: 'always'
  payment_method_types?: Stripe.Checkout.SessionCreateParams.PaymentMethodType[]
  payment_method_options?: Stripe.Checkout.SessionCreateParams.PaymentMethodOptions
  billing_address_collection?: 'required'
}> {
  const { affiliate } = params
  // This checkout's own network is a sighting (SHO-693): a buyer who never
  // signed in again still has their checkout address on the account. Written
  // before the check so the request's network is recorded even when the trial
  // is refused; best-effort inside.
  if (params.userId && params.request) {
    await recordAccountNetworkSighting({
      userId: params.userId,
      request: params.request,
      source: 'checkout',
    })
  }
  const eligibility: TrialEligibility = params.trialMode === 'declined'
    ? { eligible: false }
    : await trialEligibility({
        userId: params.userId,
        workspaceId: params.workspaceId,
        planId: params.planId,
        request: params.request,
      })
  // Second check behind the routes' own gate (SHO-422): a trial may never be
  // opened above `TRIAL_MAX_SEATS`, so a future caller cannot skip it. A paid
  // checkout keeps any seat count.
  const seats = Math.max(1, Math.floor(Number(params.metadata?.seats) || 1))
  let eligible = eligibility.eligible
  if (eligible && seats > TRIAL_MAX_SEATS) {
    if (params.trialMode === 'requested') throw new TrialSeatLimitError(seats)
    eligible = false
  }
  // Where the account came from (SHO-683): funnel letter, `ph_did` and the
  // UTMs, so Stripe itself can say which funnel produced this trial or sale.
  // Spread first everywhere below: attribution never overrides a key the
  // checkout route, the trial or an affiliate already set.
  const attribution = await checkoutAttributionMetadata(params.userId)
  const trial = trialCheckoutParams(eligible ? TRIAL_PERIOD_DAYS : 0, {
    ...attribution,
    ...params.metadata,
    ...(affiliate.subscription_data?.metadata ?? {}),
  })
  const subscriptionMetadata = {
    ...attribution,
    // A paid checkout had no subscription metadata at all before this; when we
    // create it, name the workspace and plan there too, because that is what a
    // webhook reads — a trial's subscription metadata already carries them.
    ...(Object.keys(attribution).length ? params.metadata : {}),
    ...(affiliate.subscription_data?.metadata ?? {}),
    ...(trial.subscription_data?.metadata ?? {}),
  }
  const subscriptionData = affiliate.subscription_data || trial.subscription_data || Object.keys(attribution).length
    ? {
        ...(affiliate.subscription_data ?? {}),
        ...(trial.subscription_data ?? {}),
        ...(Object.keys(subscriptionMetadata).length && { metadata: subscriptionMetadata }),
      }
    : undefined
  return {
    metadata: {
      ...attribution,
      ...params.metadata,
      ...(affiliate.metadata ?? {}),
      ...(trial.metadata ?? {}),
      // How the trial was asked for (SHO-692): an omitted flag that defaulted
      // into a trial reads `default`, the two Start-trial buttons `requested`,
      // the "or pay now" link `declined` — on a paid session too, so a sale
      // that should have been a trial is visible on the session itself.
      trialOffer: params.trialMode,
      // Visible on the Stripe session so a refused or accepted trial can be
      // traced back to the score that decided it (SHO-440).
      ...(eligibility.checkoutRiskScore !== undefined && {
        checkoutRiskScore: String(eligibility.checkoutRiskScore),
      }),
    },
    ...(subscriptionData && { subscription_data: subscriptionData }),
    ...(trial.payment_method_collection && { payment_method_collection: trial.payment_method_collection }),
    ...(trial.payment_method_types && { payment_method_types: trial.payment_method_types }),
    ...(trial.payment_method_options && { payment_method_options: trial.payment_method_options }),
    ...(trial.billing_address_collection && { billing_address_collection: trial.billing_address_collection }),
  }
}

/** The payment method behind a subscription, as the trial code needs it. */
export interface SubscriptionPaymentMethod {
  /** Stripe PaymentMethod `type`: `card`, `link`, `us_bank_account`, … */
  paymentMethodType: string | null
  fingerprint: string | null
  funding: string | null
  brand: string | null
  last4: string | null
  /** `billing_details.name` — the person or company on the card (SHO-693). */
  cardholderName: string | null
  billingCountry: string | null
  billingPostal: string | null
  /**
   * The Link account's email when this payment method came through Link —
   * either a `card` PM with `card.wallet.type: 'link'` or a `link` PM
   * (`link.email`) (SHO-709).
   */
  linkEmail: string | null
}

/**
 * The payment method behind a subscription, read through its default payment
 * method. Shared by the trial dedupe (one trial per card) and the Solo Founder
 * prepaid check (SHO-428) so both read the same field the same way.
 *
 * Any payment method type is read (SHO-709): billing details exist on all of
 * them, and a trial paid through Link must still record a cardholder name and
 * postal code for the linked-identity check. `fingerprint` and `funding` are
 * only set when Stripe exposes a card — a `card` PM, including one that came
 * through a wallet (Apple Pay, Google Pay, Link's saved card), carries both; a
 * bare `link` PM carries neither, so those stay `null` and the name + postal
 * (plus the Link email) is what identifies the buyer.
 *
 * Returns `null` when the subscription has no attached payment method at all —
 * the caller decides whether that is a block or a warning.
 */
export async function readSubscriptionCard(
  stripe: Stripe,
  subscriptionId: string,
): Promise<SubscriptionPaymentMethod | null> {
  const sub = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['default_payment_method'],
  })
  const pm = sub.default_payment_method
  if (!pm || typeof pm !== 'object') return null

  const billing = pm.billing_details
  const card = pm.type === 'card' ? pm.card : null
  // A `card` PM that came through Link carries `card.wallet.type === 'link'`
  // and no email of its own, so it inherits `billing_details.email` (which
  // Checkout fills with the Link account's address).
  const viaLink = card?.wallet?.type === 'link' || pm.type === 'link'
  const linkEmail =
    (viaLink ? (pm.type === 'link' ? pm.link?.email : null) ?? billing?.email ?? null : null) || null

  return {
    paymentMethodType: pm.type ?? null,
    fingerprint: card?.fingerprint ?? null,
    funding: card?.funding ?? null,
    brand: card?.brand ?? null,
    last4: card?.last4 ?? null,
    cardholderName: billing?.name ?? null,
    billingCountry: billing?.address?.country ?? null,
    billingPostal: billing?.address?.postal_code ?? null,
    linkEmail,
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2002'
}

/**
 * Called from the subscription webhook for a `trialing` subscription. Records
 * the trial and enforces one trial per card and per user. Returns `'blocked'`
 * when the card or the owner already used a trial on another workspace (the
 * subscription is then cancelled), and `'already_blocked'` for later deliveries
 * of the same subscription. In both cases the caller must not allocate the
 * wallet; only `'blocked'` should notify the owner.
 *
 * Both `checkout.session.completed` and `customer.subscription.created` call
 * this for the same subscription, often concurrently, so every write is an
 * upsert on the workspace and a lost race on the card fingerprint's unique
 * index is treated as a duplicate card.
 */
export async function recordTrialStart(params: {
  stripe: Stripe
  workspaceId: string
  userId: string | null
  planId: string
  subscriptionId: string
  stripeCustomerId: string
}): Promise<'recorded' | 'already_recorded' | 'blocked' | 'already_blocked'> {
  const existing = await prisma.trialRedemption.findUnique({
    where: { workspaceId: params.workspaceId },
    select: { stripeSubscriptionId: true, status: true },
  })
  if (existing?.stripeSubscriptionId === params.subscriptionId) {
    // A re-delivered webhook (or the other of the two events) must not
    // un-block a duplicate trial.
    return BLOCKED_STATUSES.includes(existing.status) ? 'already_blocked' : 'already_recorded'
  }
  const userId = params.userId ?? (await workspaceOwnerUserId(params.workspaceId))
  if (!userId) throw new Error(`[trial] no owner user for workspace ${params.workspaceId}`)

  // Checkout checks the user, but two checkouts opened side by side (each
  // creating a new workspace) both pass that check before either completes.
  const sameUser = await prisma.trialRedemption.findFirst({
    where: { userId, workspaceId: { not: params.workspaceId } },
    select: { workspaceId: true },
  })
  if (sameUser) {
    return blockTrial(params, userId, TRIAL_STATUS.blockedDuplicateUser, sameUser.workspaceId)
  }

  const card = await readSubscriptionCard(params.stripe, params.subscriptionId)
  const fingerprint = card?.fingerprint ?? null
  if (!fingerprint) {
    console.warn('[trial] trial started without a card fingerprint; card dedupe skipped', {
      workspaceId: params.workspaceId,
      subscriptionId: params.subscriptionId,
      paymentMethodType: card?.paymentMethodType ?? null,
      linkEmail: card?.linkEmail ?? null,
    })
  }

  // A Link payment method exposes no card, so its funding is unknown and the
  // prepaid block below cannot run (SHO-709). Accepted: the first overage block
  // is already prepaid (SHO-694 §E), so a trial cannot run up an uncollectable
  // balance. Logged the same way as the missing fingerprint.
  if (card && card.funding == null) {
    console.warn('[trial] trial started without card funding (link)', {
      workspaceId: params.workspaceId,
      subscriptionId: params.subscriptionId,
      paymentMethodType: card.paymentMethodType ?? null,
    })
  }

  // Prepaid cards can't start a trial: they carry no recoverable balance, so a
  // trial that runs up overage on one is uncollectable (the KZ prepaid card in
  // the Nov 2026 fraud batch). Checkout can't filter by funding type, so this
  // is enforced here. Prepaid stays allowed for normal paid checkout.
  if (card?.funding === 'prepaid') {
    return blockTrial(params, userId, TRIAL_STATUS.blockedPrepaidCard, null)
  }

  if (fingerprint) {
    const sameCard = await prisma.trialRedemption.findUnique({
      where: { cardFingerprint: fingerprint },
      select: { workspaceId: true },
    })
    if (sameCard && sameCard.workspaceId !== params.workspaceId) {
      return blockTrial(params, userId, TRIAL_STATUS.blockedDuplicateCard, sameCard.workspaceId)
    }
  }

  // The full linked-identity check, now with the card's billing details in
  // hand (SHO-693). Two checkouts opened side by side both pass the checkout
  // check before either completes, so this is also the race backstop the
  // signup-network comparison used to be. A pure address/device match keeps
  // the old `blocked_duplicate_network` label; anything else is the new one.
  const link = await findTrialIdentityLink({
    userId,
    workspaceId: params.workspaceId,
    card: card
      ? {
          fingerprint,
          cardholderName: card.cardholderName,
          billingCountry: card.billingCountry,
          billingPostal: card.billingPostal,
          linkEmail: card.linkEmail,
        }
      : { fingerprint, cardholderName: null, billingCountry: null, billingPostal: null },
  })
  if (link.linked) {
    return blockTrial(
      params,
      userId,
      link.networkOnly ? TRIAL_STATUS.blockedDuplicateNetwork : TRIAL_STATUS.blockedLinkedIdentity,
      null,
      link.evidence,
    )
  }

  // A Link-funded trial has no fingerprint, so the one identity it leaves is
  // the Link account email; the linked-identity check reads it back from here
  // on the next attempt (SHO-709). Recorded on create only, so a later
  // re-delivery never overwrites a blocked row's evidence.
  const linkEmailEvidence = card?.linkEmail ? { linkEmail: card.linkEmail } : null

  try {
    await prisma.trialRedemption.upsert({
      where: { workspaceId: params.workspaceId },
      create: {
        userId,
        workspaceId: params.workspaceId,
        stripeCustomerId: params.stripeCustomerId,
        stripeSubscriptionId: params.subscriptionId,
        cardFingerprint: fingerprint,
        cardholderName: normalizeCardholderName(card?.cardholderName) ?? null,
        billingCountry: card?.billingCountry ?? null,
        billingPostal: normalizeBillingPostal(card?.billingPostal) ?? null,
        planId: params.planId,
        status: TRIAL_STATUS.trialing,
        ...(linkEmailEvidence && { linkEvidence: linkEmailEvidence }),
      },
      update: {
        stripeSubscriptionId: params.subscriptionId,
        cardFingerprint: fingerprint,
        cardholderName: normalizeCardholderName(card?.cardholderName) ?? null,
        billingCountry: card?.billingCountry ?? null,
        billingPostal: normalizeBillingPostal(card?.billingPostal) ?? null,
        planId: params.planId,
        status: TRIAL_STATUS.trialing,
      },
    })
  } catch (err) {
    // Another workspace claimed this card between the lookup and the write.
    if (fingerprint && isUniqueConstraintError(err)) {
      return blockTrial(params, userId, TRIAL_STATUS.blockedDuplicateCard, null)
    }
    throw err
  }
  return 'recorded'
}

async function blockTrial(
  params: {
    stripe: Stripe
    workspaceId: string
    planId: string
    subscriptionId: string
    stripeCustomerId: string
  },
  userId: string,
  status:
    | typeof TRIAL_STATUS.blockedDuplicateCard
    | typeof TRIAL_STATUS.blockedDuplicateUser
    | typeof TRIAL_STATUS.blockedDuplicateNetwork
    | typeof TRIAL_STATUS.blockedPrepaidCard
    | typeof TRIAL_STATUS.blockedSeatLimit
    | typeof TRIAL_STATUS.blockedLinkedIdentity,
  matchedWorkspaceId: string | null,
  evidence?: TrialIdentityVerdict['evidence'],
): Promise<'blocked'> {
  try {
    await params.stripe.subscriptions.cancel(params.subscriptionId)
  } catch (err: any) {
    // Already cancelled — a re-delivered event, or the other of the two events
    // Stripe fires for one checkout. The block still has to be recorded.
    console.warn('[trial] cancel failed while blocking:', err?.message ?? err)
  }
  // A blocked row may already carry the Link email recorded when this
  // workspace's trial began. `evidence` describes the *matching* attempt, so
  // writing it alone would erase the one weak key a future attempt is matched
  // against (SHO-709).
  const prior = evidence
    ? await prisma.trialRedemption.findUnique({
        where: { workspaceId: params.workspaceId },
        select: { linkEvidence: true },
      })
    : null
  const linkEvidence = evidence ? mergeLinkEvidence(prior?.linkEvidence, evidence) : undefined

  await prisma.trialRedemption.upsert({
    where: { workspaceId: params.workspaceId },
    create: {
      userId,
      workspaceId: params.workspaceId,
      stripeCustomerId: params.stripeCustomerId,
      stripeSubscriptionId: params.subscriptionId,
      cardFingerprint: null,
      planId: params.planId,
      status,
      linkEvidence: linkEvidence ? toJsonValue(linkEvidence) : undefined,
    },
    update: {
      status,
      stripeSubscriptionId: params.subscriptionId,
      ...(linkEvidence ? { linkEvidence: toJsonValue(linkEvidence) } : {}),
    },
  })
  console.warn('[trial] blocked trial', {
    status,
    workspaceId: params.workspaceId,
    matchedWorkspaceId,
    ...(evidence && { links: { strong: evidence.strong, weak: evidence.weak } }),
  })
  return 'blocked'
}

/**
 * The status written for a blocked trial (`blocked_duplicate_card`,
 * `blocked_duplicate_user`, `blocked_duplicate_network`, `blocked_prepaid_card`,
 * `blocked_seat_limit`, `blocked_linked_identity`), or null. `recordTrialStart` returns only `'blocked'`;
 * the webhook reads this to tell the owner *why*.
 */
export async function getTrialBlockStatus(workspaceId: string): Promise<string | null> {
  const row = await prisma.trialRedemption.findUnique({
    where: { workspaceId },
    select: { status: true },
  })
  return row?.status ?? null
}

/**
 * Cancel a trial that was created with more than `TRIAL_MAX_SEATS` seats and
 * record why (SHO-422). Same shape as a duplicate-card block: no invoice, no
 * proration, no wallet — the caller must not allocate one.
 *
 * This is the case we actually hit: a checkout session opened before the cap
 * existed, or a subscription made in the Stripe dashboard, arrives here with
 * 123 seats. Returns `'already_blocked'` for a re-delivered event so the owner
 * is emailed once.
 */
export async function blockTrialForSeatLimit(params: {
  stripe: Stripe
  workspaceId: string
  planId: string
  subscriptionId: string
  stripeCustomerId: string
}): Promise<'blocked' | 'already_blocked'> {
  const existing = await prisma.trialRedemption.findUnique({
    where: { workspaceId: params.workspaceId },
    select: { stripeSubscriptionId: true, status: true },
  })
  if (existing?.stripeSubscriptionId === params.subscriptionId
    && existing.status === TRIAL_STATUS.blockedSeatLimit) {
    return 'already_blocked'
  }
  const userId = await workspaceOwnerUserId(params.workspaceId)
  if (!userId) throw new Error(`[trial] no owner user for workspace ${params.workspaceId}`)
  await blockTrial(params, userId, TRIAL_STATUS.blockedSeatLimit, null)
  return 'blocked'
}

export type TrialSeatCapOutcome =
  | { action: 'none' }
  | { action: 'clamped'; seats: number }
  | { action: 'blocked' }
  | { action: 'already_blocked' }

/**
 * Enforce the trial seat cap on a subscription that is already `trialing`
 * (SHO-422). One function for every Stripe path, so the webhook, the checkout
 * completion and `verify-checkout` cannot drift:
 *
 * - `created` over the cap: block the trial (cancel, record, no wallet).
 * - `updated` over the cap: put the seat item back to the cap with no
 *   proration, and report the capped quantity so the DB syncs to it rather
 *   than to Stripe's raised one.
 *
 * `seats` at or under the cap is a no-op.
 */
export async function enforceTrialSeatCap(params: {
  stripe: Stripe
  /** `created` blocks an over-cap trial; `updated` clamps it back. */
  event: 'created' | 'updated'
  workspaceId: string
  planId: string
  subscriptionId: string
  stripeCustomerId: string
  seats: number
  /** The licensed (plan) item, so `updated` can reset its quantity. */
  seatItemId: string | null
}): Promise<TrialSeatCapOutcome> {
  if (params.seats <= TRIAL_MAX_SEATS) return { action: 'none' }

  if (params.event === 'created') {
    const outcome = await blockTrialForSeatLimit(params)
    return { action: outcome }
  }

  if (params.seatItemId) {
    await params.stripe.subscriptionItems.update(params.seatItemId, {
      quantity: TRIAL_MAX_SEATS,
      proration_behavior: 'none',
    })
  }
  console.warn('[trial] seat cap: reset quantity', {
    workspaceId: params.workspaceId,
    from: params.seats,
    to: TRIAL_MAX_SEATS,
  })
  return { action: 'clamped', seats: TRIAL_MAX_SEATS }
}

/**
 * End a trial now and charge the card (SHO-422). Returns Stripe's status after
 * the change and the status of the invoice it created, so the caller can tell
 * "paid" from "open" instead of reporting a success it did not get.
 *
 * The trial -> paid conversion itself is the existing `invoice.payment_succeeded`
 * path (`markTrialConverted` + monthly allocation), not this function.
 */
export async function endTrialNow(params: {
  stripe: Stripe
  stripeSubscriptionId: string
}): Promise<{ status: string; latestInvoiceStatus: string | null }> {
  const updated = await params.stripe.subscriptions.update(params.stripeSubscriptionId, {
    trial_end: 'now',
    proration_behavior: 'none',
    expand: ['latest_invoice'],
  }) as Stripe.Subscription & { latest_invoice?: any }
  const latestInvoice = updated.latest_invoice
  return {
    status: updated.status,
    latestInvoiceStatus: latestInvoice && typeof latestInvoice === 'object'
      ? (latestInvoice.status ?? null)
      : null,
  }
}

async function workspaceOwnerUserId(workspaceId: string): Promise<string | null> {
  const owner = await prisma.member.findFirst({
    where: { workspaceId, role: 'owner', projectId: null },
    select: { userId: true },
    orderBy: { createdAt: 'asc' },
  })
  return owner?.userId ?? null
}

/** First paid invoice after a trial. Only an active trial row moves. */
export async function markTrialConverted(workspaceId: string): Promise<void> {
  await prisma.trialRedemption.updateMany({
    where: { workspaceId, status: TRIAL_STATUS.trialing },
    data: { status: TRIAL_STATUS.converted },
  })
}

export interface LinkedTrialSweep {
  scanned: number
  /** Trials that ended (or, in a dry run, would end) because they are linked. */
  ended: number
  /** Every link found, for the job log. */
  samples: Array<{
    workspaceId: string
    userId: string
    strong: string[]
    weak: string[]
  }>
}

/**
 * The daily re-link (SHO-693 §C). A trial can become linked *after* it starts:
 * the ring signs each account up from its own VPS and only later logs them all
 * in from one address. Nothing catches that at checkout, so the abuse job runs
 * this over every running trial and ends the linked ones with no charge —
 * cancel, `blocked_linked_identity` with the evidence, then the owner email.
 *
 * Honours `dryRun`: nothing is cancelled, recorded or emailed; the result says
 * what would have happened.
 */
export async function endLinkedTrials(params: {
  stripe: Stripe | null
  dryRun: boolean
  now?: Date
  /** Called for each ended trial, so the caller owns the email copy. */
  notify?: (params: {
    workspaceId: string
    userId: string
    planId: string
    evidence: TrialIdentityVerdict['evidence']
  }) => void | Promise<void>
}): Promise<LinkedTrialSweep> {
  const result: LinkedTrialSweep = { scanned: 0, ended: 0, samples: [] }
  const running = await prisma.trialRedemption.findMany({
    where: { status: TRIAL_STATUS.trialing },
    select: {
      userId: true,
      workspaceId: true,
      planId: true,
      stripeSubscriptionId: true,
    },
  })
  result.scanned = running.length

  for (const trial of running) {
    const link = await findTrialIdentityLink({
      userId: trial.userId,
      workspaceId: trial.workspaceId,
      now: params.now,
    })
    if (!link.linked) continue

    result.samples.push({
      workspaceId: trial.workspaceId,
      userId: trial.userId,
      strong: link.evidence.strong,
      weak: link.evidence.weak,
    })
    if (params.dryRun) {
      result.ended++
      continue
    }

    if (params.stripe && trial.stripeSubscriptionId) {
      try {
        await params.stripe.subscriptions.cancel(trial.stripeSubscriptionId, {
          // Nothing is invoiced: the trial is ended, not converted.
          invoice_now: false,
          prorate: false,
        })
      } catch (err: any) {
        // Already cancelled or gone. The block is still recorded so a retry
        // cannot hand the workspace its trial back.
        console.warn('[trial] re-link: cancel failed', trial.stripeSubscriptionId, err?.message ?? err)
      }
    }

    await prisma.trialRedemption.update({
      where: { workspaceId: trial.workspaceId },
      data: {
        status: TRIAL_STATUS.blockedLinkedIdentity,
        linkEvidence: toJsonValue(link.evidence),
      },
    })
    result.ended++
    console.warn('[trial] re-link ended a trial', {
      workspaceId: trial.workspaceId,
      userId: trial.userId,
      strong: link.evidence.strong,
      weak: link.evidence.weak,
    })
    await params.notify?.({
      workspaceId: trial.workspaceId,
      userId: trial.userId,
      planId: trial.planId,
      evidence: link.evidence,
    })
  }

  return result
}

/** Subscription deleted while still trialing (cancelled before the first charge). */
export async function markTrialEndedForSubscription(stripeSubscriptionId: string): Promise<void> {
  await prisma.trialRedemption.updateMany({
    where: { stripeSubscriptionId, status: TRIAL_STATUS.trialing },
    data: { status: TRIAL_STATUS.ended },
  })
}
