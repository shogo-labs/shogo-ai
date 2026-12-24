// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-709 §C — `InitiateCheckout` counts a real checkout.
 *
 * The id is the Checkout session's, because that is what the browser can also
 * compute from the create-session response. Before this, the event fired on the
 * plan-button tap and counted 97 "checkouts" against 146 sessions, including
 * every refused trial.
 */
import { describe, expect, test } from 'bun:test'
import { initiateCheckoutEventId, purchaseEventId } from '../../../../../packages/shared-app/src/lib/conversion-events'
import { buildInitiateCheckoutEvent, checkoutValueUsd } from '../checkout-conversions'
import { RECURRING_CARD_WARNING, regionalNotices } from '../../config/regional-plan-pricing'

const session = {
  id: 'cs_test_709',
  created: 1_767_000_000,
  metadata: {
    planId: 'business',
    billingInterval: 'monthly',
    seats: '3',
    userId: 'u-1',
    fbc: 'fb.1.1767000000000.abc',
    fbp: 'fb.1.1767000000000.def',
  },
}

describe('initiateCheckoutEventId', () => {
  test('is the session id the browser and the server both know', () => {
    expect(initiateCheckoutEventId('cs_test_709')).toBe('cs_test_709')
    expect(initiateCheckoutEventId('cs_test_709')).toBe(purchaseEventId('cs_test_709'))
  })
})

describe('checkoutValueUsd', () => {
  test('mirrors the plan ladder the app reports', () => {
    expect(checkoutValueUsd('basic', 'monthly', 1)).toBe(8)
    expect(checkoutValueUsd('basic', 'annual', 4)).toBe(78) // Basic is one seat
    expect(checkoutValueUsd('business', 'monthly', 3)).toBe(48)
    expect(checkoutValueUsd('business', 'annual', 2)).toBe(312)
    expect(checkoutValueUsd('enterprise', 'monthly', 1)).toBeUndefined()
  })
})

describe('buildInitiateCheckoutEvent', () => {
  test('carries the session id as its event id, with USD value from the metadata', () => {
    const event = buildInitiateCheckoutEvent(session, { email: 'buyer@example.com' })
    expect(event.event_name).toBe('InitiateCheckout')
    expect(event.event_id).toBe('cs_test_709')
    expect(event.event_time).toBe(1_767_000_000)
    expect(event.custom_data).toMatchObject({
      value: 48,
      currency: 'USD',
      content_ids: ['business'],
      content_name: 'business',
      num_items: 1,
    })
    // The buyer is matched on the hashed email and the user id, like Purchase.
    expect(event.user_data.em).toHaveLength(1)
    expect(event.user_data.external_id).toHaveLength(1)
    expect(event.user_data.fbc).toBe('fb.1.1767000000000.abc')
    expect(event.user_data.fbp).toBe('fb.1.1767000000000.def')
  })

  test('a session with no plan metadata still sends the checkout, with no value', () => {
    const event = buildInitiateCheckoutEvent({ id: 'cs_bare', metadata: null })
    expect(event.event_id).toBe('cs_bare')
    expect(event.custom_data?.value).toBeUndefined()
    expect(event.custom_data?.currency).toBe('USD')
  })

  // The India-only intro offer charges ₹99, not the $8 USD list price. Reporting
  // the list price in dollars made every Indian checkout a $8 conversion.
  test("the India offer's session reports ₹99 in INR, tagged with the offer", () => {
    const event = buildInitiateCheckoutEvent({
      id: 'cs_in_1',
      created: 1_767_000_000,
      amount_total: 9_900,
      currency: 'inr',
      metadata: {
        planId: 'basic',
        billingInterval: 'monthly',
        seats: '1',
        offer: 'india_intro',
        userId: 'u-2',
      },
    })
    expect(event.custom_data).toMatchObject({
      value: 99,
      currency: 'INR',
      offer: 'india_intro',
      content_ids: ['basic'],
      num_items: 1,
    })
  })

  test('a USD session reports what it charged, in USD', () => {
    const event = buildInitiateCheckoutEvent({
      id: 'cs_us_1',
      amount_total: 1_100,
      currency: 'usd',
      metadata: { planId: 'basic', billingInterval: 'monthly', seats: '1', offer: 'basic_intro' },
    })
    expect(event.custom_data).toMatchObject({ value: 11, currency: 'USD', offer: 'basic_intro' })
  })
})

describe('regionalNotices', () => {
  test('IN gets the recurring-card warning, US does not', () => {
    expect(regionalNotices('IN').recurringCardWarning).toBe(RECURRING_CARD_WARNING)
    expect(regionalNotices('in').recurringCardWarning).toBe(RECURRING_CARD_WARNING)
    expect(regionalNotices('US').recurringCardWarning).toBeNull()
    expect(regionalNotices('').recurringCardWarning).toBeNull()
    expect(regionalNotices(null).recurringCardWarning).toBeNull()
  })

  test('the warning says what an Indian buyer has to do before Checkout', () => {
    expect(RECURRING_CARD_WARNING).toContain('international recurring payments')
    expect(RECURRING_CARD_WARNING).toContain('Indian debit cards are declined')
  })
})
