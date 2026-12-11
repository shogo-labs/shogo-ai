// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Billing funnel events (checkout_started → subscription_started): the
 * attribution they carry and the uuid that keeps a webhook redelivery from
 * counting a sale twice in PostHog.
 */
import { describe, test, expect } from 'bun:test'
import { billingAttributionProperties, billingEventUuid } from '../product-events'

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
