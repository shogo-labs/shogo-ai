// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-688 — the orphan report finds exactly the subscriptions whose workspace
 * is gone, and nothing else. Stripe and Prisma are doubles; the script is
 * dry-run by construction.
 */
import { describe, expect, mock, test } from 'bun:test'

// The script imports the API's prisma client at module scope; it must not be
// constructed for this test.
mock.module('../../src/lib/prisma', () => ({ prisma: {} }))

const { findOrphanedSubscriptions } = await import('../find-orphaned-subscriptions')

const workspaces = new Map<string, { id: string }>([['ws-alive', { id: 'ws-alive' }]])

const prisma = {
  subscription: {
    findUnique: async ({ where }: { where: { stripeSubscriptionId: string } }) =>
      where.stripeSubscriptionId === 'sub_row_alive'
        ? { workspaceId: 'ws-alive' }
        : where.stripeSubscriptionId === 'sub_row_gone'
        ? { workspaceId: 'ws-deleted' }
        : null,
  },
  billingAccount: {
    findFirst: async ({ where }: { where: { stripeCustomerId: string } }) =>
      where.stripeCustomerId === 'cus_account_gone' ? { workspaceId: 'ws-account-gone' } : null,
  },
  workspace: {
    findUnique: async ({ where }: { where: { id: string } }) => workspaces.get(where.id) ?? null,
  },
}

const subscription = (over: Record<string, unknown>) => ({
  id: 'sub_x',
  customer: 'cus_x',
  status: 'active',
  metadata: {},
  items: { data: [{ quantity: 1, price: { id: 'price_x', unit_amount: 1600, recurring: { interval: 'month' } } }] },
  current_period_end: 1800000000,
  ...over,
})

const stripe = {
  subscriptions: {
    list: async ({ status }: { status: string }) => ({
      data:
        status === 'active'
          ? [
              // Still billing a workspace that exists: not an orphan.
              subscription({ id: 'sub_metadata_alive', metadata: { workspaceId: 'ws-alive' } }),
              // The Dec 3 case: a Business annual, workspace gone.
              subscription({
                id: 'sub_business_annual',
                metadata: { workspaceId: 'ws-deleted' },
                items: { data: [{ quantity: 3, price: { id: 'price_biz', unit_amount: 15600, recurring: { interval: 'year' } } }] },
              }),
              // No metadata: the local row still names the workspace, gone.
              subscription({ id: 'sub_row_gone' }),
              // No metadata, no row: the customer's billing account names it.
              subscription({ id: 'sub_account_gone', customer: 'cus_account_gone' }),
              // Nothing attributes this one: reported as unresolved, not orphan.
              subscription({ id: 'sub_unknown', customer: 'cus_nobody' }),
            ]
          : [],
      has_more: false,
    }),
  },
}

describe('findOrphanedSubscriptions', () => {
  test('reports only subscriptions whose workspace no longer exists', async () => {
    const candidates = await findOrphanedSubscriptions({ stripe: stripe as any, prisma })
    const orphaned = candidates.filter((candidate) => candidate.orphaned)

    expect(orphaned.map((candidate) => candidate.subscriptionId).sort()).toEqual([
      'sub_account_gone',
      'sub_business_annual',
      'sub_row_gone',
    ])
    expect(candidates.filter((c) => c.attribution === 'unknown').map((c) => c.subscriptionId)).toEqual([
      'sub_unknown',
    ])
  })

  test('names the workspace and normalises an annual price to a monthly figure', async () => {
    const candidates = await findOrphanedSubscriptions({ stripe: stripe as any, prisma })
    const business = candidates.find((candidate) => candidate.subscriptionId === 'sub_business_annual')!

    expect(business).toMatchObject({
      workspaceId: 'ws-deleted',
      attribution: 'metadata',
      status: 'active',
      interval: 'year',
      // $156/yr × 3 seats ≈ $39/month.
      amountUsd: 39,
    })
    expect(business.currentPeriodEnd).toBe(new Date(1800000000 * 1000).toISOString())
  })

  test('attributes through the local row and through the billing account', async () => {
    const candidates = await findOrphanedSubscriptions({ stripe: stripe as any, prisma })
    const byRow = candidates.find((candidate) => candidate.subscriptionId === 'sub_row_gone')!
    const byAccount = candidates.find((candidate) => candidate.subscriptionId === 'sub_account_gone')!

    expect(byRow.attribution).toBe('subscription_row')
    expect(byRow.workspaceId).toBe('ws-deleted')
    expect(byAccount.attribution).toBe('billing_account')
    expect(byAccount.workspaceId).toBe('ws-account-gone')
  })

  test('writes nothing: no update/delete delegate is touched', async () => {
    // Any write would be a missing delegate on this double and throw.
    await expect(findOrphanedSubscriptions({ stripe: stripe as any, prisma })).resolves.toBeDefined()
  })
})
