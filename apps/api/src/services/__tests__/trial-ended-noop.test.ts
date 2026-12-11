// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `customer.subscription.deleted` must be a clean no-op for a subscription
 * whose rows are already gone (SHO-688).
 *
 * After a workspace delete cancels the subscription in Stripe, Stripe still
 * fires `customer.subscription.deleted` — now with no `subscriptions` row and
 * (usually) no workspace behind it. The handler must answer 200 and write
 * nothing. Its other steps are already guarded (see
 * `sho-688-workspace-delete-billing.acceptance.test.ts`); this covers the trial
 * ledger, which is cloud-only and therefore not in that test's SQLite schema.
 *
 * `run-tests-isolated` gives this file its own process, so the prisma double
 * cannot reach another suite.
 */
import { describe, expect, mock, test } from 'bun:test'

const calls: Array<{ where: any; data: any }> = []

mock.module('../../lib/prisma', () => ({
  prisma: {
    trialRedemption: {
      updateMany: async (args: { where: any; data: any }) => {
        calls.push(args)
        return { count: 0 }
      },
    },
  },
}))

const { markTrialEndedForSubscription } = await import('../trial.service')

describe('markTrialEndedForSubscription', () => {
  test('a subscription with no redemption row updates nothing and does not throw', async () => {
    calls.length = 0

    await markTrialEndedForSubscription('sub_already_gone')

    expect(calls).toEqual([
      {
        where: { stripeSubscriptionId: 'sub_already_gone', status: 'trialing' },
        data: { status: 'ended' },
      },
    ])
  })
})
