// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Billing funnel events (checkout_started → subscription_started → trial_converted): the
 * attribution they carry and the uuid that keeps a webhook redelivery from
 * counting a sale twice in PostHog.
 */
import { describe, test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BILLING_EVENTS, billingAttributionProperties, billingEventUuid, trialConvertedProperties } from '../product-events'

describe('billingEventUuid', () => {
  test('the same Stripe session always maps to the same uuid', () => {
    expect(billingEventUuid('subscription_started', 'cs_1')).toBe(billingEventUuid('subscription_started', 'cs_1'))
  })

  test('different sessions and different events do not collide', () => {
    const a = billingEventUuid('subscription_started', 'cs_1')
    expect(billingEventUuid('subscription_started', 'cs_2')).not.toBe(a)
    expect(billingEventUuid('checkout_started', 'cs_1')).not.toBe(a)
  })

  test('is a UUID PostHog accepts', () => {
    expect(billingEventUuid('checkout_started', 'cs_1')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('billingAttributionProperties', () => {
  test('maps the checkout attribution metadata to PostHog property names', () => {
    expect(
      billingAttributionProperties({
        utmSource: 'facebook',
        utmCampaign: 'W51_offer',
        utmContent: '1202',
        utmTerm: 'offer',
        intentTag: 'basic_intro',
        workspaceId: 'ws1',
        fbc: 'fb.1.x',
      }),
    ).toEqual({
      utm_source: 'facebook',
      utm_campaign: 'W51_offer',
      utm_content: '1202',
      utm_term: 'offer',
      intent_tag: 'basic_intro',
    })
  })

  test('nothing in, nothing out', () => {
    expect(billingAttributionProperties(null)).toEqual({})
  })
})

describe('trialConvertedProperties', () => {
  const base = {
    amountPaid: 800,
    currency: 'usd',
    zeroDecimal: false,
    planId: 'basic',
    subscriptionId: 'sub_1',
    invoiceId: 'in_1',
    workspaceId: 'ws1',
  }

  test('carries the paid amount in major units and the sign-up attribution', () => {
    expect(
      trialConvertedProperties({
        ...base,
        attribution: {
          utmSource: 'meta',
          utmCampaign: 'PROS_IN_ENG_AdvantagePlus',
          utmContent: 'W49_R3-1a',
          utmTerm: 'buddy',
          signupIntentTag: 'funnel_b',
          funnel: 'build-it-live',
          sourceTag: 'facebook-ads',
        },
      }),
    ).toEqual({
      plan: 'basic',
      value: 8,
      currency: 'USD',
      subscription_id: 'sub_1',
      invoice_id: 'in_1',
      workspace_id: 'ws1',
      utm_source: 'meta',
      utm_campaign: 'PROS_IN_ENG_AdvantagePlus',
      utm_content: 'W49_R3-1a',
      utm_term: 'buddy',
      intent_tag: 'funnel_b',
      funnel: 'build-it-live',
      source_tag: 'facebook-ads',
    })
  })

  test('zero-decimal currencies are not divided by 100', () => {
    expect(trialConvertedProperties({ ...base, amountPaid: 1200, currency: 'JPY', zeroDecimal: true, attribution: null }).value).toBe(1200)
  })

  test('no attribution row still reports the conversion, without utm properties', () => {
    const props = trialConvertedProperties({ ...base, currency: null, attribution: null })
    expect(props.currency).toBe('USD')
    expect(Object.keys(props).some((k) => k.startsWith('utm_'))).toBe(false)
  })
})

describe('Stripe webhook billing-event wiring', () => {
  const src = readFileSync(join(import.meta.dir, '../../server.ts'), 'utf8')

  test('an expired checkout is visible as its own lifecycle event', () => {
    expect(BILLING_EVENTS.CHECKOUT_EXPIRED).toBe('checkout_expired')
    expect(src).toContain("case 'checkout.session.expired':")
    expect(src).toContain('BILLING_EVENTS.CHECKOUT_EXPIRED')
    expect(src).toContain('checkout_session_id: session.id')
  })

  test('the first paid invoice after a trial sends trial_converted', () => {
    expect(src).toContain('BILLING_EVENTS.TRIAL_CONVERTED, trialConvertedProperties(')
  })

  test('it is not gated on Meta or Cometly being configured', () => {
    expect(src).toContain('if (isTrialConversionInvoice(invoice, { id: subscriptionId')
    expect(src).not.toMatch(/isCometlyConfigured\(\)\)\s*&& isTrialConversionInvoice/)
  })
})
