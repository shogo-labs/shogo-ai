// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/** A completed $0 trial has no payment to collect until its first invoice. */
export function isCheckoutPaymentConfirmed(
  sessionStatus: string | null,
  paymentStatus: string,
  subscriptionStatus: string,
): boolean {
  return sessionStatus === 'complete' && (
    (paymentStatus === 'paid' && (subscriptionStatus === 'active' || subscriptionStatus === 'trialing'))
    || (paymentStatus === 'no_payment_required' && subscriptionStatus === 'trialing')
  )
}
