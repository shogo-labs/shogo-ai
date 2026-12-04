// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { expect, test } from 'bun:test'
import { isCheckoutPaymentConfirmed } from '../checkout-payment-status'

test('only completed paid checkouts or completed $0 trials can provision a plan', () => {
  expect(isCheckoutPaymentConfirmed('complete', 'paid', 'active')).toBe(true)
  expect(isCheckoutPaymentConfirmed('complete', 'no_payment_required', 'trialing')).toBe(true)
  expect(isCheckoutPaymentConfirmed('open', 'no_payment_required', 'trialing')).toBe(false)
  expect(isCheckoutPaymentConfirmed('complete', 'no_payment_required', 'active')).toBe(false)
  expect(isCheckoutPaymentConfirmed('complete', 'unpaid', 'trialing')).toBe(false)
  expect(isCheckoutPaymentConfirmed('complete', 'paid', 'canceled')).toBe(false)
})
