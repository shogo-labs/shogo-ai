// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The conversions a paid checkout produces (SHO-611), and the one a trial's
 * first paid invoice produces (SHO-618).
 *
 * Split out of the Stripe webhook as a pure function so the mapping can be
 * tested against a fixture session without a webhook, a server or a network
 * call: given the session (or invoice) and the buyer's attribution row, which
 * events go where.
 *
 * A checkout's id is the one the browser already used (`Purchase` = the
 * checkout session id), so a Stripe redelivery and the pixel event both dedupe
 * to one conversion in Meta. Since SHO-635 `Purchase` is the only revenue
 * event — a second `Subscribe` event per sale made every sum double. A
 * trial→paid conversion has no paid checkout — the money arrives as an
 * `invoice.payment_succeeded` — so it keys on the *subscription* (`inv_<sub>`),
 * which dedupes every retried invoice to one conversion and can never equal a
 * `cs_…` session id. (The trial's $0 checkout is what stops a double count; the
 * prefix just keeps the two id spaces apart.)
 */
import {
  purchaseEventId,
  trialEventId,
  invoicePurchaseEventId,
  initiateCheckoutEventId,
  META_FBC_COOKIE,
  META_FBP_COOKIE,
} from '../../../../packages/shared-app/src/lib/conversion-events'
import { REGIONAL_PLAN_USD_BASE } from '../config/regional-plan-pricing'
import { minorToMajor } from '../config/currencies'
import type { CometlyEventInput } from './cometly'
import { buildMetaEvent, type MetaServerEvent } from './meta-capi'
import { parseCookieHeader } from './signup-attribution'

/** The parts of `Stripe.Checkout.Session` this mapping reads. */
export interface CheckoutSessionLike {
  id: string
  mode?: string | null
  amount_total?: number | null
  currency?: string | null
  /** Unix seconds, Stripe's own timestamp for the session. */
  created?: number | null
  customer_details?: { email?: string | null } | null
  metadata?: Record<string, string | null | undefined> | null
}

/** What the buyer's `signup_attributions` row (and the session metadata) can tell us. */
export interface CheckoutAttribution {
  userId?: string | null
  fbclid?: string | null
  fbc?: string | null
  fbp?: string | null
}

export interface CheckoutConversionEvents {
  meta: MetaServerEvent[]
  cometly: CometlyEventInput | null
}

/**
 * Meta's browser cookies, lifted out of a request's `Cookie:` header so the
 * create-checkout route can put them on the session. The webhook then has them
 * without a browser. Empty when the visitor blocked the pixel, which is fine —
 * Meta matches on the hashed email and external id too.
 */
export function metaBrowserCookies(
  cookieHeader: string | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  const fbp = parseCookieHeader(cookieHeader ?? '', META_FBP_COOKIE)
  const fbc = parseCookieHeader(cookieHeader ?? '', META_FBC_COOKIE)
  if (fbp) out.fbp = fbp
  if (fbc) out.fbc = fbc
  return out
}

/**
 * A checkout the app counts as a conversion: a subscription purchase, not an
 * instance/capacity add-on, and not a $0 session (a free trial's card
 * setup has charged nothing, so there is no purchase to report).
 */
/**
 * The USD list value of a checkout, computed the same way the app computes it
 * (`lookupPlanValue` in `apps/mobile/lib/tracking.ts`) so the browser pixel and
 * the server copy of `InitiateCheckout` report one number. `undefined` for a
 * plan we no longer sell.
 */
export function checkoutValueUsd(
  planId: string | null | undefined,
  billingInterval: string | null | undefined,
  seats: number | null | undefined = 1,
): number | undefined {
  const key = (planId ?? '').split('_')[0] as keyof typeof REGIONAL_PLAN_USD_BASE
  const base = REGIONAL_PLAN_USD_BASE[key]
  if (!base) return undefined
  const unit = billingInterval === 'annual' ? base.annual : base.monthly
  // Basic is one seat; Business (and the retired Pro) are per seat.
  const quantity = key === 'basic' ? 1 : Math.max(1, Math.floor(seats || 1))
  return unit * quantity
}

/**
 * The `InitiateCheckout` a created Checkout session produces (SHO-709).
 *
 * The app used to fire this on the plan-button tap, before Stripe had a session
 * — 97 events against 146 sessions actually opened, and every refused trial and
 * 4xx counted. Now the browser fires it with `event_id = session.id`, and this
 * server event carries the same id, so Meta dedupes the two into one checkout.
 *
 * Everything comes off the session the route just built: `fbc`/`fbp` were put
 * in its metadata from the request cookies (like `Purchase`), and
 * `planId`/`billingInterval`/`seats`/`userId` are already there for the webhook.
 */
export function buildInitiateCheckoutEvent(
  session: CheckoutSessionLike,
  options: { email?: string | null } = {},
  now: number = Date.now(),
): MetaServerEvent {
  const metadata = session.metadata ?? {}
  const planId = metadata.planId ?? undefined
  // The session knows what it is actually charging and in which currency — an
  // INR offer session is ₹99, not $8 — so prefer that over the USD list price.
  // The list price stays as the fallback for a session created without an
  // amount (older fixtures, a customer-portal session).
  const chargedMinor = session.amount_total
  const hasCharge = typeof chargedMinor === 'number' && Number.isFinite(chargedMinor) && chargedMinor > 0
  const currency = (hasCharge ? session.currency ?? 'usd' : 'usd').toUpperCase()
  const value = hasCharge
    ? minorToMajor(chargedMinor, currency)
    : checkoutValueUsd(planId, metadata.billingInterval, Number(metadata.seats ?? 1))

  return buildMetaEvent({
    eventName: 'InitiateCheckout',
    eventId: initiateCheckoutEventId(session.id),
    email: options.email ?? session.customer_details?.email ?? null,
    externalId: metadata.userId ?? null,
    fbc: metadata.fbc ?? null,
    fbp: metadata.fbp ?? null,
    eventTime: session.created ? session.created * 1000 : now,
    customData: {
      value,
      currency,
      ...(planId ? { content_ids: [planId], content_name: planId } : {}),
      ...(metadata.offer ? { offer: metadata.offer } : {}),
      content_category: 'subscription',
      content_type: 'product',
      num_items: 1,
    },
  }, now)
}

export function isPaidSubscriptionCheckout(session: CheckoutSessionLike): boolean {
  if (session.mode && session.mode !== 'subscription') return false
  const checkoutType = session.metadata?.checkoutType
  if (checkoutType === 'instance' || checkoutType === 'capacity') return false
  const total = session.amount_total
  return typeof total === 'number' && Number.isFinite(total) && total > 0
}

/**
 * The facts a single conversion needs, from whichever Stripe object it came
 * from (a checkout session, or a trial's first paid invoice). One builder so
 * the two paths cannot disagree on `custom_data`, the LTV estimate or what
 * Cometly receives.
 */
interface ConversionFacts {
  /** In cents, Stripe's unit. */
  valueCents: number
  currency?: string | null
  planId?: string | null
  /**
   * `metadata.offer` (`basic_intro`, `solo_founder`). Sent as `custom_data.offer`
   * so a Meta custom conversion can count one offer's purchases. The browser
   * pixel sends the same key, because Meta keeps whichever copy arrives first.
   */
  offer?: string | null
  email?: string | null
  externalId?: string | null
  fbc?: string | null
  fbp?: string | null
  fbclid?: string | null
  /** Unix milliseconds. */
  eventTime?: number | null
  cometToken?: string | null
  /** Meta `event_id` for the Purchase. */
  purchaseId: string
  /** Cometly's dedupe key. */
  cometlyKey: string
}

function buildConversionEvents(
  facts: ConversionFacts,
  now: number,
): CheckoutConversionEvents {
  const value = facts.valueCents / 100
  const currency = (facts.currency ?? 'usd').toUpperCase()
  const planId = facts.planId ?? undefined
  const eventTime = facts.eventTime ?? now

  const customData: Record<string, unknown> = {
    value,
    currency,
    ...(planId ? { content_ids: [planId], content_name: planId } : {}),
    ...(facts.offer ? { offer: facts.offer } : {}),
    content_type: 'product',
    num_items: 1,
  }

  const base = {
    email: facts.email ?? null,
    externalId: facts.externalId ?? null,
    fbc: facts.fbc ?? null,
    fbp: facts.fbp ?? null,
    fbclid: facts.fbclid ?? null,
    eventTime,
    customData,
  }
  // `Purchase` is the only revenue event (SHO-635): `Subscribe` reported the
  // same money a second time, so any report summing conversions doubled it.
  const meta = [
    buildMetaEvent({ ...base, eventName: 'Purchase', eventId: facts.purchaseId }, now),
  ]

  // Cometly keys its events on the email; without one there is nothing to send.
  const cometly: CometlyEventInput | null = facts.email
    ? {
        eventName: 'purchase',
        email: facts.email,
        idempotencyKey: facts.cometlyKey,
        cometToken: facts.cometToken ?? null,
        eventTime: new Date(eventTime).toISOString(),
      }
    : null

  return { meta, cometly }
}

export function buildCheckoutConversionEvents(
  session: CheckoutSessionLike,
  attribution: CheckoutAttribution | null,
  now: number = Date.now(),
): CheckoutConversionEvents {
  if (!isPaidSubscriptionCheckout(session)) return { meta: [], cometly: null }

  const metadata = session.metadata ?? {}
  return buildConversionEvents({
    valueCents: session.amount_total as number,
    currency: session.currency,
    planId: metadata.planId ?? null,
    offer: metadata.offer ?? null,
    email: session.customer_details?.email ?? null,
    externalId: attribution?.userId ?? metadata.userId ?? null,
    fbc: metadata.fbc ?? attribution?.fbc ?? null,
    fbp: metadata.fbp ?? attribution?.fbp ?? null,
    fbclid: attribution?.fbclid ?? null,
    eventTime: session.created ? session.created * 1000 : now,
    cometToken: metadata.comet_token ?? null,
    purchaseId: purchaseEventId(session.id),
    cometlyKey: session.id,
  }, now)
}

/**
 * A free trial's checkout: a subscription session that charged nothing
 * (SHO-635). `isPaidSubscriptionCheckout` is false for it, which is exactly why
 * the trial used to report nothing at all — the account had given a card, but
 * no event marked it.
 */
export function isTrialSubscriptionCheckout(session: CheckoutSessionLike): boolean {
  if (session.mode && session.mode !== 'subscription') return false
  const checkoutType = session.metadata?.checkoutType
  if (checkoutType === 'instance' || checkoutType === 'capacity') return false
  return session.amount_total === 0
}

/**
 * The `StartTrial` a $0 trial checkout produces (SHO-635): one server event,
 * `value: 0`, the currency and the plan, with `trial_<sessionId>` as its id —
 * the same id the success page fires, so the two dedupe into one conversion.
 *
 * Null for anything that is not a $0 subscription checkout, so a paid checkout
 * (which sends `Purchase`) can never also send a trial.
 */
export function buildStartTrialEvent(
  session: CheckoutSessionLike,
  attribution: CheckoutAttribution | null,
  now: number = Date.now(),
): MetaServerEvent | null {
  if (!isTrialSubscriptionCheckout(session)) return null

  const planId = session.metadata?.planId ?? null
  return buildMetaEvent({
    eventName: 'StartTrial',
    eventId: trialEventId(session.id),
    email: session.customer_details?.email ?? null,
    externalId: attribution?.userId ?? session.metadata?.userId ?? null,
    fbc: session.metadata?.fbc ?? attribution?.fbc ?? null,
    fbp: session.metadata?.fbp ?? attribution?.fbp ?? null,
    fbclid: attribution?.fbclid ?? null,
    eventTime: session.created ? session.created * 1000 : now,
    customData: {
      value: 0,
      currency: (session.currency ?? 'usd').toUpperCase(),
      ...(planId ? { content_ids: [planId], content_name: planId } : {}),
      content_type: 'product',
      num_items: 1,
    },
  }, now)
}

/** The parts of `Stripe.Invoice` a trial conversion reads. */
export interface InvoiceLike {
  amount_paid?: number | null
  currency?: string | null
  billing_reason?: string | null
  /** Unix seconds, the first second of the billed period. */
  period_start?: number | null
  created?: number | null
  customer_email?: string | null
  customer_details?: { email?: string | null } | null
}

/** The subscription facts that tell a trial conversion from a renewal. */
export interface SubscriptionTrialFacts {
  /** Stripe subscription id — the dedupe anchor. */
  id: string
  /** Unix seconds when the trial ended; `null` for a subscription that never trialed. */
  trialEnd?: number | null
  planId?: string | null
}

/**
 * Whether this invoice is the first paid invoice *after a trial* — the moment
 * a trial converts to paid, and the only recurring invoice the app reports as
 * a conversion.
 *
 * Three conditions, each excluding the ways a renewal is not a conversion:
 *  - the subscription had a trial (`trial_end` set); a direct, non-trial
 *    subscription has none, so its renewals never qualify (SHO-618 AC2);
 *  - this invoice starts the first period after that trial
 *    (`period_start === trial_end`) — a later renewal starts a period later,
 *    so it does not match;
 *  - money actually moved (`amount_paid > 0`).
 */
export function isTrialConversionInvoice(
  invoice: InvoiceLike,
  subscription: SubscriptionTrialFacts,
): boolean {
  if (!subscription.trialEnd) return false
  const amount = invoice.amount_paid
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return false
  return invoice.period_start === subscription.trialEnd
}

/**
 * The conversion a trial's first paid invoice produces (SHO-618): exactly one
 * `Purchase` (and one Cometly `purchase`), with the value and currency from the
 * invoice. Empty for anything that is not a trial conversion, so a non-trial
 * renewal reports nothing.
 */
export function buildInvoiceConversionEvents(
  invoice: InvoiceLike,
  subscription: SubscriptionTrialFacts,
  attribution: CheckoutAttribution | null,
  now: number = Date.now(),
): CheckoutConversionEvents {
  if (!isTrialConversionInvoice(invoice, subscription)) return { meta: [], cometly: null }

  const eventTime = (invoice.period_start ?? invoice.created ?? Math.floor(now / 1000)) * 1000
  return buildConversionEvents({
    valueCents: invoice.amount_paid as number,
    currency: invoice.currency,
    planId: subscription.planId ?? null,
    email: invoice.customer_details?.email ?? invoice.customer_email ?? null,
    externalId: attribution?.userId ?? null,
    fbc: attribution?.fbc ?? null,
    fbp: attribution?.fbp ?? null,
    fbclid: attribution?.fbclid ?? null,
    eventTime,
    cometToken: null,
    purchaseId: invoicePurchaseEventId(subscription.id),
    cometlyKey: `inv_${subscription.id}`,
  }, now)
}
