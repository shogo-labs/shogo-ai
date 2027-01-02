// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-690 — `prepareWorkspaceDeletion` is the one teardown both cloud delete
 * paths run before the row goes: child guard → fail-closed Stripe cancel →
 * bucket purge, in that order.
 *
 * Fake Prisma + a fake Stripe: a failed cancel is a failed cancel and nothing
 * reaches the network.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'

const cancelCalls: string[] = []
let cancelImpl: (id: string) => Promise<any> = async (id) => ({ id, status: 'canceled' })

mock.module('stripe', () => ({
  default: class FakeStripe {
    subscriptions = {
      cancel: async (id: string) => {
        cancelCalls.push(id)
        return cancelImpl(id)
      },
    }
  },
}))

// `prepareWorkspaceDeletion` defaults the final-overage charge to this; the
// real one talks to Stripe and Redis.
mock.module('../billing.service', () => ({
  chargeOverage: async () => 0,
}))

const { prepareWorkspaceDeletion } = await import('../workspace-deletion.service')

const WORKSPACE_ID = 'ws-1'
const SUBSCRIPTION_ID = 'sub_live_1'

let workspaceRow: any = { id: WORKSPACE_ID, children: [] }
let subscriptionRows: any[] = []
let events: string[] = []
let purgeImpl: (workspaceId: string) => Promise<{ deleted: number; projects: number }> = async () => ({
  deleted: 0,
  projects: 0,
})

function makePrisma() {
  return {
    workspace: {
      findUnique: async ({ where }: any) => (where.id === WORKSPACE_ID ? workspaceRow : null),
    },
    subscription: {
      findMany: async () => subscriptionRows,
      updateMany: async () => {
        events.push('mark-subscription-canceled')
        return { count: subscriptionRows.length }
      },
    },
    instanceSubscription: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
    courseEnrollment: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    marketplaceInstall: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    // SHO-743: the runtime teardown walks the workspace's projects before the
    // cascade takes them. No projects here, so nothing to destroy.
    project: { findMany: async () => [] },
  }
}

const run = (over: Record<string, unknown> = {}) =>
  prepareWorkspaceDeletion(WORKSPACE_ID, {
    prisma: makePrisma(),
    purgeBuckets: (workspaceId) => {
      events.push('purge')
      return purgeImpl(workspaceId)
    },
    ...over,
  })

beforeEach(() => {
  cancelCalls.length = 0
  cancelImpl = async (id) => ({ id, status: 'canceled' })
  workspaceRow = { id: WORKSPACE_ID, children: [] }
  subscriptionRows = [
    {
      workspaceId: WORKSPACE_ID,
      stripeSubscriptionId: SUBSCRIPTION_ID,
      planId: 'business',
      seats: 3,
      status: 'active',
      billingInterval: 'annual',
      currentPeriodEnd: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    },
  ]
  events = []
  purgeImpl = async () => ({ deleted: 0, projects: 0 })
  process.env.STRIPE_SECRET_KEY = 'sk_test_sho690'
})

describe('prepareWorkspaceDeletion', () => {
  test('cancels the live subscription before purging buckets, and reports it', async () => {
    purgeImpl = async () => ({ deleted: 7, projects: 2 })

    const result = await run()

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(cancelCalls).toEqual([SUBSCRIPTION_ID])
    expect(result.canceled.map((subscription) => subscription.kind)).toEqual(['plan'])
    expect(result.purged).toEqual({ deleted: 7, projects: 2 })
    // Rows are marked canceled while they still resolve, and the purge runs
    // after the cancel: both need the rows the delete would cascade away.
    expect(events).toEqual(['mark-subscription-canceled', 'purge'])
  })

  test('a missing workspace is 404 not_found and does nothing else', async () => {
    workspaceRow = null

    const result = await run()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatchObject({ code: 'not_found', status: 404 })
    expect(cancelCalls).toEqual([])
    expect(events).toEqual([])
  })

  test('a workspace with children is 409 has_child_workspaces and cancels nothing', async () => {
    workspaceRow = { id: WORKSPACE_ID, children: [{ id: 'child-1' }] }

    const result = await run()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatchObject({ code: 'has_child_workspaces', status: 409 })
    expect(cancelCalls).toEqual([])
    expect(events).toEqual([])
  })

  test('a failed cancel is 502 billing_cancel_failed and stops before the purge', async () => {
    cancelImpl = async () => {
      throw Object.assign(new Error('This card cannot be charged.'), { code: 'card_declined' })
    }

    const result = await run()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('billing_cancel_failed')
    expect(result.error.status).toBe(502)
    expect(result.error.message).toContain('Business plan')
    expect(result.error.message).toContain('This card cannot be charged.')
    expect(events).toEqual([])
  })

  test('without a Stripe key a live subscription is 409 billing_active (fails closed)', async () => {
    delete process.env.STRIPE_SECRET_KEY

    const result = await run()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('billing_active')
    expect(result.error.status).toBe(409)
    expect(cancelCalls).toEqual([])
    expect(events).toEqual([])
  })

  test('an already-canceled subscription counts as canceled', async () => {
    cancelImpl = async () => {
      throw Object.assign(new Error('No such subscription: sub_live_1'), { code: 'resource_missing' })
    }

    const result = await run()

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.canceled).toHaveLength(1)
  })

  test('a bucket purge failure warns and still allows the delete', async () => {
    purgeImpl = async () => {
      throw new Error('S3 is down')
    }

    const result = await run()

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.purged).toBeNull()
  })

  test('a workspace with no subscriptions deletes nothing in Stripe', async () => {
    subscriptionRows = []

    const result = await run()

    expect(result.ok).toBe(true)
    expect(cancelCalls).toEqual([])
  })
})
