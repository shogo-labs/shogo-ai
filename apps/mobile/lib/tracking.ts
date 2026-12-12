// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { Platform } from 'react-native'
import { PLAN_PRICING } from './billing-config'
import { initiateCheckoutEventId, signupEventId, trialEventId } from '@shogo/shared-app/conversion-events'

declare global {
  interface Window {
    fbq?: (...args: unknown[]) => void
    gtag?: (...args: unknown[]) => void
  }
}

function isWeb() {
  return Platform.OS === 'web' && typeof window !== 'undefined'
}

function fbq(...args: unknown[]) {
  if (!isWeb()) return
  window.fbq?.(...args)
}

function gtag(...args: unknown[]) {
  if (!isWeb()) return
  window.gtag?.(...args)
}

/**
 * A new account was created. The id is `signup_<userId>` so the server's
 * CompleteRegistration (Conversions API, sent from `user.create.after`) and
 * this pixel event are one conversion to Meta, not two (SHO-611). The caller
 * passes the id it just got — `signUp`'s result, or the signed-in `user.id`
 * after an OAuth round trip.
 */
export function trackSignUp(method: 'email' | 'google' | 'apple', userId: string) {
  fbq('track', 'CompleteRegistration', {
    content_name: method,
    status: true,
  }, { eventID: signupEventId(userId) })

  gtag('event', 'sign_up', { method })
}

/** An account this young was created by the sign-in that just finished. */
export const NEW_ACCOUNT_WINDOW_MS = 60_000

export function isNewAccount(createdAt: string | Date | null | undefined, now = Date.now()): boolean {
  if (!createdAt) return false
  const created = new Date(createdAt).getTime()
  return Number.isFinite(created) && now - created < NEW_ACCOUNT_WINDOW_MS
}

/**
 * The email-code sign-in creates the account when the address is new, so the
 * tab the person is on says nothing about whether they signed up. Ad traffic
 * lands on the Sign up tab, and judging by the tab reported every returning
 * user there as a CompleteRegistration — without a user id, so Meta could not
 * dedupe it against the server's `signup_<userId>` either.
 */
export function trackEmailCodeAuth(
  user: { id: string; createdAt?: string | Date | null } | null,
  now = Date.now(),
): 'signup' | 'login' {
  if (user && isNewAccount(user.createdAt, now)) {
    trackSignUp('email', user.id)
    return 'signup'
  }
  trackLogin('email')
  return 'login'
}

/**
 * A sign-in, not a sign-up. This used to report `Lead`, which made every
 * returning user look like a new ad lead and trained Meta on the wrong event
 * (SHO-611). It is a custom event now; nothing in the app fires `Lead`.
 */
export function trackLogin(method: 'email' | 'google' | 'apple') {
  fbq('trackCustom', 'Login', {
    content_name: method,
  })

  gtag('event', 'login', { method })
}

/**
 * Look up the per-subscription dollar value for analytics.
 * For per-seat plans (Pro/Business), pass `seats` to get the total cost.
 */
export function lookupPlanValue(
  planId: string,
  billingInterval: string,
  seats: number = 1,
): number | undefined {
  const isAnnual = billingInterval === 'annual'
  const base = planId.split('_')[0]
  if (base !== 'basic' && base !== 'pro' && base !== 'business') return undefined
  const pricing = PLAN_PRICING[base as 'basic' | 'pro' | 'business']
  const safeSeats = pricing.perSeat ? Math.max(1, Math.floor(seats || 1)) : 1
  const unit = isAnnual ? pricing.annual : pricing.monthly
  return unit * safeSeats
}

/**
 * A Checkout session now exists (SHO-709). Call this only with the `sessionId`
 * the checkout route returned — never on the plan-button tap, which is
 * `trackPlanClick`. Firing it at the tap counted 97 "checkouts" in December
 * against 146 sessions actually opened, and every refused trial inflated it.
 *
 * The id is the session id, which is also what the server's Conversions API
 * `InitiateCheckout` uses, so the two are one conversion in Meta.
 */
export function trackInitiateCheckout(params: {
  planId: string
  billingInterval: string
  seats?: number
  value?: number
  /**
   * The ISO currency the session charges in. The server returns it with the
   * checkout (an offer that is not USD — the India ₹99 one — must not be
   * reported as dollars). Absent means the plan ladder's USD price.
   */
  currency?: string
  /** `metadata.offer` of the session (`basic_intro`, `india_intro`). */
  offer?: string | null
  workspaceId?: string
  sessionId: string
}) {
  const value = params.value ?? lookupPlanValue(params.planId, params.billingInterval, params.seats)
  const currency = (params.currency ?? 'USD').toUpperCase()
  const eventId = initiateCheckoutEventId(params.sessionId)

  fbq('track', 'InitiateCheckout', {
    content_ids: [params.planId],
    content_name: params.planId,
    content_category: 'subscription',
    currency,
    value,
    num_items: 1,
    ...(params.offer ? { offer: params.offer } : {}),
  }, { eventID: eventId })

  gtag('event', 'begin_checkout', {
    currency,
    value,
    items: [{
      item_id: params.planId,
      item_name: params.planId,
      item_category: 'subscription',
      item_variant: params.billingInterval,
      price: value,
      quantity: 1,
    }],
  })
}

/**
 * A checkout was paid. `sessionId` is the Stripe checkout session id, which is
 * also the server's event id, so Stripe's webhook and this pixel event dedupe
 * to one conversion (SHO-611).
 *
 * `Purchase` is the only revenue event (SHO-635): Meta was shown `Purchase`
 * *and* `Subscribe` for the same money, so any report that sums conversions
 * doubled revenue. The browser sends nothing else.
 *
 * With no session id there is no id to dedupe on, so the pixel events are
 * skipped entirely — the server event still counts the purchase.
 */
export function trackPurchase(params: {
  planId?: string
  billingInterval?: string
  seats?: number
  value?: number
  currency?: string
  workspaceId?: string
  sessionId?: string
  /** `metadata.offer` from verify-checkout; the server's Purchase carries it too. */
  offer?: string | null
}) {
  const hasChargedValue = params.value != null
  const value = params.value ??
    (params.planId && params.billingInterval
      ? lookupPlanValue(params.planId, params.billingInterval, params.seats)
      : undefined)
  const currency = hasChargedValue && params.currency ? params.currency.toUpperCase() : 'USD'
  const eventId = params.sessionId

  if (eventId) {
    // Primary conversion event for ad optimization
    fbq('track', 'Purchase', {
      content_ids: params.planId ? [params.planId] : undefined,
      content_name: params.planId,
      content_category: 'subscription',
      content_type: 'product',
      currency,
      value,
      num_items: 1,
      ...(params.offer ? { offer: params.offer } : {}),
    }, { eventID: eventId })
  }

  gtag('event', 'purchase', {
    currency,
    value,
    transaction_id: params.sessionId ?? params.workspaceId,
    items: [{
      item_id: params.planId,
      item_name: params.planId,
      item_category: 'subscription',
      price: value,
      quantity: 1,
    }],
  })
}

/**
 * A free trial started (SHO-635). A $0 trial checkout charges nothing, so it
 * never reported a purchase: an account that had already given a card looked
 * exactly like one that had not, which is a worse signal to optimize on than
 * the sign-up itself.
 *
 * `StartTrial` is Meta's standard event for it. The id is the checkout session
 * (`trial_<cs_…>`), which the server sends from the webhook with the same id,
 * so the two dedupe into one conversion.
 */
export function trackTrialStart(params: {
  planId?: string
  currency?: string
  sessionId?: string
}) {
  if (!params.sessionId) return

  fbq('track', 'StartTrial', {
    content_ids: params.planId ? [params.planId] : undefined,
    content_name: params.planId,
    content_category: 'subscription',
    currency: (params.currency ?? 'USD').toUpperCase(),
    value: 0,
  }, { eventID: trialEventId(params.sessionId) })
}

/**
 * The billing page was opened (SHO-451). Fires once per mount so we can see
 * how often people land on billing and what plan they land on.
 */
export function trackBillingView(params: {
  workspaceId?: string
  planId?: string
  hasSubscription: boolean
}) {
  fbq('trackCustom', 'BillingView', {
    content_name: params.planId,
    content_category: 'billing',
    has_subscription: params.hasSubscription,
  })

  gtag('event', 'view_billing', {
    plan_id: params.planId,
    has_subscription: params.hasSubscription,
    workspace_id: params.workspaceId,
  })
}

/**
 * A plan button was pressed. `action` says which path it took, so a click that
 * opens Checkout is never confused with one that changes the existing
 * subscription in place.
 */
export function trackPlanClick(params: {
  planId: string
  action: 'checkout' | 'trial' | 'offer' | 'change' | 'contact'
  billingInterval?: string
  seats?: number
  workspaceId?: string
}) {
  const value = params.billingInterval
    ? lookupPlanValue(params.planId, params.billingInterval, params.seats)
    : undefined

  fbq('trackCustom', 'PlanClick', {
    content_ids: [params.planId],
    content_name: params.planId,
    content_category: 'subscription',
    action: params.action,
    currency: 'USD',
    value,
  })

  gtag('event', 'select_plan', {
    plan_id: params.planId,
    action: params.action,
    billing_interval: params.billingInterval,
    seats: params.seats,
    currency: 'USD',
    value,
    workspace_id: params.workspaceId,
  })
}

/** A plan change was applied to the existing subscription. */
export function trackPlanChange(params: {
  fromPlanId?: string
  planId: string
  billingInterval?: string
  seats?: number
  workspaceId?: string
}) {
  const value = params.billingInterval
    ? lookupPlanValue(params.planId, params.billingInterval, params.seats)
    : undefined

  fbq('trackCustom', 'PlanChange', {
    content_name: params.planId,
    content_category: 'subscription',
    previous_plan: params.fromPlanId,
    currency: 'USD',
    value,
  })

  gtag('event', 'change_plan', {
    plan_id: params.planId,
    previous_plan_id: params.fromPlanId,
    billing_interval: params.billingInterval,
    seats: params.seats,
    currency: 'USD',
    value,
    workspace_id: params.workspaceId,
  })
}

/** A subscription was cancelled at period end, or a cancellation was undone. */
export function trackCancel(params: {
  planId?: string
  action: 'cancel' | 'resume'
  workspaceId?: string
}) {
  fbq('trackCustom', params.action === 'cancel' ? 'CancelSubscription' : 'ResumeSubscription', {
    content_name: params.planId,
    content_category: 'subscription',
  })

  gtag('event', params.action === 'cancel' ? 'cancel_subscription' : 'resume_subscription', {
    plan_id: params.planId,
    workspace_id: params.workspaceId,
  })
}
