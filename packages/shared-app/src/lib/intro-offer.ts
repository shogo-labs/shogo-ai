// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The checkout that replaces the 7-day trial for a visitor, as
 * `GET /api/billing/workspace-plan` publishes it (SHO-727).
 *
 * The client holds no country list (SHO-709): the server decides from the
 * request's `cf-ipcountry` whether a visitor is offered the trial or a
 * country-scoped intro offer (India's ₹99 INR first month, where UPI is a
 * payment method), and this is what every CTA reads. Amounts are major units of
 * `currency` and always come from here — nothing on the client re-types ₹99,
 * ₹699 or a renewal period.
 *
 * `eligible` is a label, not the gate: `/api/billing/checkout` re-checks
 * eligibility and refuses, so a stale answer can only cost a message, never a
 * wrong charge.
 */
export interface IntroOffer {
  /** The offer key, sent back as `offer` on the checkout request. */
  key: string
  /** The plan it is sold on. One seat, monthly. */
  plan: string
  /** ISO currency code of the price, uppercase (`INR`). */
  currency: string
  /** What the first invoice charges. */
  amount: number
  /** What the subscription renews at. */
  renewalAmount: number
  /** Months the intro price covers. */
  months: number
  /** What Checkout prints under the pay button; says the price goes up. */
  disclosure: string
  /** The buyer may actually buy it. `false` carries the reason below. */
  eligible: boolean
  /**
   * Why not — `already_customer`, `existing_subscription`, `risk_review` or
   * `not_signed_in`. Never the internal risk detail.
   */
  ineligibleReason: string | null
}
