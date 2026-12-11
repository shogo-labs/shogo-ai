// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What a paid checkout reports (SHO-611, AC3).
 *
 * The mapping is pure, so every case is a fixture session — no Stripe, no Meta,
 * no Cometly, no network.
 */
import { describe, test, expect } from 'bun:test'
import {
  buildCheckoutConversionEvents,
  buildInvoiceConversionEvents,
  buildStartTrialEvent,
  isPaidSubscriptionCheckout,
  isTrialConversionInvoice,
  isTrialSubscriptionCheckout,
  metaBrowserCookies,
  type CheckoutSessionLike,
  type InvoiceLike,
  type SubscriptionTrialFacts,
} from '../checkout-conversions'
import { hashEmail } from '../meta-capi'

const NOW = 1_700_000_000_000

function paidSession(overrides: Partial<CheckoutSessionLike> = {}): CheckoutSessionLike {
  return {
    id: 'cs_test_123',
    mode: 'subscription',
    amount_total: 4800,
    currency: 'usd',
    created: 1_699_999_000,
    customer_details: { email: 'Ada@Example.com' },
    metadata: { workspaceId: 'ws_1', planId: 'business', billingInterval: 'monthly', seats: '3' },
    ...overrides,
  }
}

describe('isPaidSubscriptionCheckout', () => {
  test('a paid plan checkout counts', () => {
    expect(isPaidSubscriptionCheckout(paidSession())).toBe(true)
  })

  test('a $0 session (a free trial\u2019s card setup) does not', () => {
    expect(isPaidSubscriptionCheckout(paidSession({ amount_total: 0 }))).toBe(false)
    expect(isPaidSubscriptionCheckout(paidSession({ amount_total: null }))).toBe(false)
  })

  test('instance and capacity add-ons do not', () => {
    for (const checkoutType of ['instance', 'capacity']) {
      const session = paidSession({
        metadata: { workspaceId: 'ws_1', checkoutType, instanceSize: 'small' },
      })
      expect(isPaidSubscriptionCheckout(session)).toBe(false)
    }
  })

  test('a one-off payment session is not a subscription purchase', () => {
    expect(isPaidSubscriptionCheckout(paidSession({ mode: 'payment' }))).toBe(false)
  })
})

describe('buildCheckoutConversionEvents', () => {
  test('builds exactly one Purchase — the only revenue event — with the browser\u2019s id (SHO-635)', () => {
    const { meta } = buildCheckoutConversionEvents(paidSession(), { userId: 'user-1' }, NOW)

    expect(meta).toHaveLength(1)
    expect(meta.map((event) => event.event_name)).toEqual(['Purchase'])
    // The same id `trackPurchase` sends from the browser.
    expect(meta[0]!.event_id).toBe('cs_test_123')
  })

  test('carries value and currency from the session, and the buyer\u2019s hashed ids', () => {
    const { meta } = buildCheckoutConversionEvents(paidSession(), { userId: 'user-1' }, NOW)

    for (const event of meta) {
      expect(event.custom_data?.value).toBe(48)
      expect(event.custom_data?.currency).toBe('USD')
      expect(event.custom_data?.content_ids).toEqual(['business'])
      expect(event.user_data.em).toEqual([hashEmail('ada@example.com')])
      expect(event.user_data.external_id).toEqual([hashEmail('user-1')])
      // `created` is Stripe's own timestamp, in seconds.
      expect(event.event_time).toBe(1_699_999_000)
    }
  })

  test('a retried webhook builds the same ids, so Meta keeps one purchase', () => {
    const first = buildCheckoutConversionEvents(paidSession(), { userId: 'user-1' }, NOW)
    const retry = buildCheckoutConversionEvents(paidSession(), { userId: 'user-1' }, NOW + 60_000)
    expect(retry.meta.map((e) => e.event_id)).toEqual(first.meta.map((e) => e.event_id))
  })

  test('an add-on session builds nothing at all', () => {
    const events = buildCheckoutConversionEvents(
      paidSession({ metadata: { workspaceId: 'ws_1', checkoutType: 'instance' } }),
      { userId: 'user-1' },
      NOW,
    )
    expect(events.meta).toEqual([])
    expect(events.cometly).toBeNull()
  })

  test('a $0 session builds nothing at all', () => {
    const events = buildCheckoutConversionEvents(paidSession({ amount_total: 0 }), null, NOW)
    expect(events.meta).toEqual([])
    expect(events.cometly).toBeNull()
  })

  test('takes fbc/fbp from the session metadata before the attribution row', () => {
    const { meta } = buildCheckoutConversionEvents(
      paidSession({ metadata: { workspaceId: 'ws_1', planId: 'business', fbc: 'fb.1.1.meta', fbp: 'fb.1.1.browser' } }),
      { userId: 'user-1', fbc: 'fb.1.1.rowe', fbp: 'fb.1.1.rowb' },
      NOW,
    )
    expect(meta[0]!.user_data.fbc).toBe('fb.1.1.meta')
    expect(meta[0]!.user_data.fbp).toBe('fb.1.1.browser')
  })

  test('falls back to the attribution row, and derives fbc from a bare fbclid', () => {
    const { meta } = buildCheckoutConversionEvents(
      paidSession(),
      { userId: 'user-1', fbclid: 'IwARclick', fbp: 'fb.1.1.rowb' },
      NOW,
    )
    expect(meta[0]!.user_data.fbc).toBe('fb.1.1700000000000.IwARclick')
    expect(meta[0]!.user_data.fbp).toBe('fb.1.1.rowb')
  })

  test('reports the purchase to Cometly, keyed by the session id, when there is an email', () => {
    const { cometly } = buildCheckoutConversionEvents(paidSession(), { userId: 'user-1' }, NOW)
    expect(cometly).toEqual({
      eventName: 'purchase',
      email: 'Ada@Example.com',
      idempotencyKey: 'cs_test_123',
      cometToken: null,
      eventTime: '2023-11-14T21:56:40.000Z',
    })
  })

  test('with no email there is nothing for Cometly to key on, so nothing is sent', () => {
    const { meta, cometly } = buildCheckoutConversionEvents(
      paidSession({ customer_details: null }),
      { userId: 'user-1' },
      NOW,
    )
    expect(cometly).toBeNull()
    // Meta still gets the purchase, matched on the hashed user id.
    expect(meta).toHaveLength(1)
    expect(meta[0]!.user_data.external_id).toEqual([hashEmail('user-1')])
  })

  test('a session with no metadata still reports the purchase', () => {
    const { meta } = buildCheckoutConversionEvents(paidSession({ metadata: null }), null, NOW)
    expect(meta.map((e) => e.event_name)).toEqual(['Purchase'])
  })
})

describe('offer on the Purchase', () => {
  test('an intro-offer checkout tags custom_data.offer, so a custom conversion can count it', () => {
    const { meta } = buildCheckoutConversionEvents(
      paidSession({
        amount_total: 300,
        metadata: { workspaceId: 'ws_1', planId: 'basic', billingInterval: 'monthly', seats: '1', offer: 'basic_intro' },
      }),
      null,
      NOW,
    )
    expect(meta).toHaveLength(1)
    expect((meta[0] as any).custom_data).toMatchObject({ value: 3, offer: 'basic_intro', content_name: 'basic' })
  })

  test('a plain checkout carries no offer key', () => {
    const { meta } = buildCheckoutConversionEvents(paidSession(), null, NOW)
    expect((meta[0] as any).custom_data).not.toHaveProperty('offer')
  })
})

describe('metaBrowserCookies', () => {
  test('lifts _fbp and _fbc out of a busy cookie header', () => {
    const header = 'theme=dark; _fbp=fb.1.1.browser; better-auth.session=abc; _fbc=fb.1.1.click'
    expect(metaBrowserCookies(header)).toEqual({ fbp: 'fb.1.1.browser', fbc: 'fb.1.1.click' })
  })

  test('a visitor who blocked the pixel contributes nothing', () => {
    expect(metaBrowserCookies('theme=dark; better-auth.session=abc')).toEqual({})
    expect(metaBrowserCookies(null)).toEqual({})
  })
})

describe('StartTrial on a $0 trial checkout (SHO-635)', () => {
  function trialSession(overrides: Partial<CheckoutSessionLike> = {}): CheckoutSessionLike {
    return paidSession({ amount_total: 0, metadata: { workspaceId: 'ws_1', planId: 'business', billingInterval: 'monthly', trial: 'true' }, ...overrides })
  }

  test('a $0 subscription checkout is the trial, a paid one is not', () => {
    expect(isTrialSubscriptionCheckout(trialSession())).toBe(true)
    expect(isTrialSubscriptionCheckout(paidSession())).toBe(false)
    expect(isTrialSubscriptionCheckout(trialSession({ mode: 'payment' }))).toBe(false)
    expect(isTrialSubscriptionCheckout(trialSession({ metadata: { checkoutType: 'instance' } }))).toBe(false)
  })

  test('builds exactly one StartTrial, value 0, keyed on the checkout session', () => {
    const event = buildStartTrialEvent(trialSession(), { userId: 'user-1' }, NOW)

    expect(event).not.toBeNull()
    expect(event!.event_name).toBe('StartTrial')
    expect(event!.event_id).toBe('trial_cs_test_123')
    expect(event!.custom_data?.value).toBe(0)
    expect(event!.custom_data?.currency).toBe('USD')
    expect(event!.custom_data?.content_name).toBe('business')
    expect(event!.user_data.external_id).toEqual([hashEmail('user-1')])
  })

  test('a paid checkout never also sends a trial', () => {
    expect(buildStartTrialEvent(paidSession(), { userId: 'user-1' }, NOW)).toBeNull()
  })

  test('carries the fbc/fbp the create-checkout route put on the session', () => {
    const event = buildStartTrialEvent(
      trialSession({ metadata: { planId: 'business', fbc: 'fb.1.1.click', fbp: 'fb.1.1.browser' } }),
      null,
      NOW,
    )
    expect(event!.user_data.fbc).toBe('fb.1.1.click')
    expect(event!.user_data.fbp).toBe('fb.1.1.browser')
  })
})

describe('trial→paid conversion on invoice.payment_succeeded (SHO-618)', () => {
  const TRIAL_END = 1_700_000_000
  const MONTH = 30 * 24 * 60 * 60

  function trialInvoice(overrides: Partial<InvoiceLike> = {}): InvoiceLike {
    return {
      amount_paid: 4800,
      currency: 'usd',
      billing_reason: 'subscription_cycle',
      period_start: TRIAL_END,
      created: TRIAL_END,
      customer_email: 'Ada@Example.com',
      ...overrides,
    }
  }

  const trialSub: SubscriptionTrialFacts = { id: 'sub_trial_1', trialEnd: TRIAL_END, planId: 'business' }

  test('is a conversion only on the first invoice after a trial (AC1)', () => {
    expect(isTrialConversionInvoice(trialInvoice(), trialSub)).toBe(true)
  })

  test('builds exactly one Purchase, keyed on the subscription (AC1, SHO-635)', () => {
    const { meta } = buildInvoiceConversionEvents(trialInvoice(), trialSub, { userId: 'user-1' }, NOW)

    expect(meta).toHaveLength(1)
    expect(meta.map((event) => event.event_name)).toEqual(['Purchase'])
    expect(meta[0]!.event_id).toBe('inv_sub_trial_1')
  })

  test('carries value and currency from the invoice, and the period start', () => {
    const { meta } = buildInvoiceConversionEvents(trialInvoice(), trialSub, { userId: 'user-1' }, NOW)
    for (const event of meta) {
      expect(event.custom_data?.value).toBe(48)
      expect(event.custom_data?.currency).toBe('USD')
      expect(event.custom_data?.content_ids).toEqual(['business'])
      // `period_start` is Stripe's own timestamp, in seconds.
      expect(event.event_time).toBe(TRIAL_END)
    }
  })

  test('a retried invoice builds the same ids, so Meta keeps one purchase (AC3)', () => {
    const first = buildInvoiceConversionEvents(trialInvoice(), trialSub, { userId: 'user-1' }, NOW)
    const retry = buildInvoiceConversionEvents(trialInvoice(), trialSub, { userId: 'user-1' }, NOW + 60_000)
    expect(retry.meta.map((e) => e.event_id)).toEqual(first.meta.map((e) => e.event_id))
  })

  test('a direct (non-trial) subscription renewal builds nothing (AC2)', () => {
    // No `trial_end` on a subscription that started paid: its renewals are
    // `subscription_cycle` too, but they are not conversions.
    const { meta, cometly } = buildInvoiceConversionEvents(
      trialInvoice(),
      { id: 'sub_direct_1', trialEnd: null, planId: 'business' },
      { userId: 'user-1' },
      NOW,
    )
    expect(meta).toEqual([])
    expect(cometly).toBeNull()
  })

  test('a later renewal of a converted trial builds nothing (AC2)', () => {
    const renewal = trialInvoice({ period_start: TRIAL_END + MONTH, created: TRIAL_END + MONTH })
    const { meta } = buildInvoiceConversionEvents(renewal, trialSub, { userId: 'user-1' }, NOW)
    expect(meta).toEqual([])
  })

  test('a $0 trial invoice is not a purchase', () => {
    expect(isTrialConversionInvoice(trialInvoice({ amount_paid: 0 }), trialSub)).toBe(false)
  })

  test('reports the conversion to Cometly, keyed on the subscription', () => {
    const { cometly } = buildInvoiceConversionEvents(trialInvoice(), trialSub, { userId: 'user-1' }, NOW)
    expect(cometly).toEqual({
      eventName: 'purchase',
      email: 'Ada@Example.com',
      idempotencyKey: 'inv_sub_trial_1',
      cometToken: null,
      eventTime: new Date(TRIAL_END * 1000).toISOString(),
    })
  })

  test('with no email Meta still gets it, matched on the hashed user id', () => {
    const { meta, cometly } = buildInvoiceConversionEvents(
      trialInvoice({ customer_email: null, customer_details: null }),
      trialSub,
      { userId: 'user-1' },
      NOW,
    )
    expect(cometly).toBeNull()
    expect(meta).toHaveLength(1)
    expect(meta[0]!.user_data.external_id).toEqual([hashEmail('user-1')])
  })

  test('takes fbc/fbp/fbclid from the buyer\u2019s attribution row', () => {
    const { meta } = buildInvoiceConversionEvents(
      trialInvoice(),
      trialSub,
      { userId: 'user-1', fbclid: 'IwARclick', fbp: 'fb.1.1.rowb' },
      NOW,
    )
    expect(meta[0]!.user_data.fbc).toBe('fb.1.1700000000000.IwARclick')
    expect(meta[0]!.user_data.fbp).toBe('fb.1.1.rowb')
  })
})
