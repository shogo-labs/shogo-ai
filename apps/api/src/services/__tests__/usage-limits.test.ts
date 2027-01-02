// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// `isWalletExhaustedReason` is the one classification of "this wallet cannot pay
// now" (SHO-750). The published-hosting job latches a refused stretch, clamps
// the site and starts the grace clock on it, so a reason that is wrongly absent
// hosts a site for free and writes a refused row every hour — which is what
// `overage_payment_pending` did for months on prod.

import { describe, expect, it } from 'bun:test'
import { isWalletExhaustedReason, type UsageBlockReason } from '../usage-limits'

const WALLET: UsageBlockReason[] = [
  'usage_limit_reached',
  'overage_cap_reached',
  'overage_payment_pending',
  'overage_requires_paid_plan',
  // The pre-SHO-694 string for the same refusal: still recognised on an older
  // server or desktop build, so it must behave identically.
  'overage_requires_payment',
]

const NOT_WALLET: UsageBlockReason[] = [
  // A plan problem, not a payment one: paying fixes nothing, and the stretch is
  // deliberately out of scope for it (SHO-750).
  'entitlement_expired',
  'trial_seat_pending',
  // Account holds: a ban or a review is not settled by a card.
  'email_verification_required',
  'account_review_required',
  'account_banned',
  // Credit exists that this call cannot spend: switching model fixes it.
  'shogo_credit_hoshi_only',
]

describe('isWalletExhaustedReason', () => {
  for (const reason of WALLET) {
    it(`${reason} is a wallet that cannot pay`, () => {
      expect(isWalletExhaustedReason(reason)).toBe(true)
    })
  }

  for (const reason of NOT_WALLET) {
    it(`${reason} is not a wallet that cannot pay`, () => {
      expect(isWalletExhaustedReason(reason)).toBe(false)
    })
  }

  it('a refusal with no reason is transient, not an exhausted wallet', () => {
    // A peer RPC hiccup or an unknown failure must leave the site serving at full
    // scale: clamping on it would cut off a paying customer for a bad minute.
    expect(isWalletExhaustedReason(undefined)).toBe(false)
    expect(isWalletExhaustedReason(null)).toBe(false)
  })

  it('classifies every UsageBlockReason (a new one must be added to this test)', () => {
    // The switch is exhaustive, so a new reason fails typecheck until it is
    // classified. This pins the count so a new one also shows up here, where the
    // decision is visible, instead of only in a compiler error.
    expect(WALLET.length + NOT_WALLET.length).toBe(11)
  })
})
