// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-709 §B — one plan price, in the buyer's currency.
 *
 * The number has to be the one Checkout charges: `GET /api/billing/regional-pricing`
 * converts at Stripe's fee-inclusive rate, and this formatter is the only thing
 * that turns it into text. A USD visitor keeps exactly the `$8` they saw before.
 */
import { describe, expect, test } from 'bun:test'
import { formatRegionalPrice } from '../regional-pricing'
import type { RegionalPricingResponse } from '../api'

const usd: RegionalPricingResponse = {
  country: 'US',
  currency: { code: 'USD', symbol: '$', name: 'US Dollar', symbolPosition: 'prefix', decimalPlaces: 2 },
  rate: 1,
  plans: { basic: { monthly: 8, annual: 78 } },
  notices: { recurringCardWarning: null },
}

const inr: RegionalPricingResponse = {
  country: 'IN',
  currency: { code: 'INR', symbol: '₹', name: 'Indian Rupee', symbolPosition: 'prefix', decimalPlaces: 0 },
  rate: 94.96,
  plans: { basic: { monthly: 760, annual: 7407 } },
  notices: {
    recurringCardWarning:
      'Auto-renewing plans need a credit card or a card enabled for international recurring payments. Many Indian debit cards are declined.',
  },
}

describe('formatRegionalPrice', () => {
  test('a USD buyer sees the dollars they saw before', () => {
    expect(formatRegionalPrice(8, usd)).toBe('$8')
    expect(formatRegionalPrice(78, usd)).toBe('$78')
    expect(formatRegionalPrice(48, usd)).toBe('$48')
  })

  test('a local buyer sees the converted price, marked as an approximation', () => {
    // 8 USD × 94.96 = ₹759.68 → ₹760 at zero decimal places.
    expect(formatRegionalPrice(8, inr)).toBe('~₹760')
    // 3 seats × 16 USD = 48 USD × 94.96 = ₹4,558.08.
    expect(formatRegionalPrice(48, inr)).toBe('~₹4,558')
  })

  test('a zero price stays zero in the local currency (the trial line)', () => {
    expect(formatRegionalPrice(0, inr)).toBe('~₹0')
  })

  test('no pricing yet, or a broken rate, falls back to dollars rather than ₹1-per-dollar', () => {
    expect(formatRegionalPrice(8, null)).toBe('$8')
    expect(formatRegionalPrice(8, undefined)).toBe('$8')
    expect(formatRegionalPrice(8, { ...inr, rate: 0 })).toBe('~₹8')
  })

  test('the India notice travels with the pricing response', () => {
    expect(inr.notices?.recurringCardWarning).toContain('Indian debit cards are declined')
    expect(usd.notices?.recurringCardWarning).toBeNull()
  })
})
