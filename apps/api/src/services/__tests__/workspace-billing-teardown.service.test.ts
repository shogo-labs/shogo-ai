// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
// test-clock: format-only — the period dates below are seeded and asserted as
// ISO strings; nothing here compares them against the current time.
/**
 * SHO-688 — cancelling a workspace's live Stripe subscriptions before delete.
 *
 * Prisma and Stripe are in-memory doubles here; the routes and the SQLite
 * cascade are covered by `sho-688-workspace-delete-billing.acceptance.test.ts`.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  cancelWorkspaceSubscriptionsForDeletion,
  listWorkspaceSubscriptions,
} from '../workspace-billing-teardown.service'

type Row = Record<string, any>

const WS = 'ws-1'

function makeDb(seed: {
  plans?: Row[]
  instance?: Row | null
  courses?: Row[]
  marketplace?: Row[]
} = {}) {
  const plans = seed.plans ?? []
  const instance = seed.instance ?? null
  const courses = seed.courses ?? []
  const marketplace = seed.marketplace ?? []
  const updates: Array<{ model: string; where: Row; data: Row }> = []

  const listWhere = (where: Row) => {
    const ids = (where.stripeSubscriptionId as { in?: string[] } | undefined)?.in
    return (row: Row) => (ids ? ids.includes(row.stripeSubscriptionId) : true)
  }

  const db: any = {
    subscription: {
      findMany: async ({ where }: { where: Row }) =>
        plans.filter((row) => row.workspaceId === where.workspaceId),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = plans.filter(
          (row) => row.workspaceId === where.workspaceId && listWhere(where)(row),
        )
        rows.forEach((row) => Object.assign(row, data))
        updates.push({ model: 'subscription', where, data })
        return { count: rows.length }
      },
    },
    instanceSubscription: {
      findFirst: async ({ where }: { where: Row }) =>
        instance && instance.workspaceId === where.workspaceId ? instance : null,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const hit = instance && instance.workspaceId === where.workspaceId && listWhere(where)(instance)
        if (hit) Object.assign(instance!, data)
        updates.push({ model: 'instanceSubscription', where, data })
        return { count: hit ? 1 : 0 }
      },
    },
    courseEnrollment: {
      findMany: async ({ where }: { where: Row }) =>
        courses.filter(
          (row) =>
            row.workspaceId === where.workspaceId &&
            (where.status === undefined || row.status === where.status),
        ),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = courses.filter(
          (row) =>
            row.workspaceId === where.workspaceId &&
            listWhere(where)(row) &&
            (where.status === undefined || row.status === where.status),
        )
        rows.forEach((row) => Object.assign(row, data))
        updates.push({ model: 'courseEnrollment', where, data })
        return { count: rows.length }
      },
    },
    marketplaceInstall: {
      findMany: async ({ where }: { where: Row }) =>
        marketplace.filter(
          (row) =>
            row.workspaceId === where.workspaceId &&
            (where.status === undefined || row.status === where.status),
        ),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const rows = marketplace.filter(
          (row) =>
            row.workspaceId === where.workspaceId &&
            listWhere(where)(row) &&
            (where.status === undefined || row.status === where.status),
        )
        rows.forEach((row) => Object.assign(row, data))
        updates.push({ model: 'marketplaceInstall', where, data })
        return { count: rows.length }
      },
    },
  }

  return { db, plans, instance, courses, marketplace, updates }
}

const planRow = (over: Row = {}): Row => ({
  workspaceId: WS,
  planId: 'business',
  seats: 3,
  status: 'active',
  billingInterval: 'annual',
  currentPeriodEnd: new Date('2027-12-03T00:00:00Z'),
  cancelAtPeriodEnd: false,
  stripeSubscriptionId: 'sub_plan',
  ...over,
})

describe('listWorkspaceSubscriptions', () => {
  test('collects plan, instance, course and marketplace subscriptions', async () => {
    const { db } = makeDb({
      plans: [planRow()],
      instance: {
        workspaceId: WS,
        instanceSize: 'large',
        status: 'active',
        billingInterval: 'monthly',
        currentPeriodEnd: new Date('2027-01-03T00:00:00Z'),
        cancelAtPeriodEnd: false,
        stripeSubscriptionId: 'sub_instance',
      },
      courses: [
        {
          workspaceId: WS,
          courseId: 'solo-founder-v1',
          status: 'active',
          stripeSubscriptionId: 'sub_course',
        },
      ],
      marketplace: [
        {
          workspaceId: WS,
          listingId: 'listing-1',
          listing: { title: 'Ops pack' },
          status: 'active',
          stripeSubscriptionId: 'sub_market',
        },
      ],
    })

    const subscriptions = await listWorkspaceSubscriptions(WS, db)

    expect(subscriptions.map((s) => s.stripeSubscriptionId).sort()).toEqual([
      'sub_course',
      'sub_instance',
      'sub_market',
      'sub_plan',
    ])
    expect(subscriptions.find((s) => s.kind === 'plan')).toMatchObject({
      label: 'Business plan',
      seats: 3,
      billingInterval: 'annual',
      currentPeriodEnd: '2027-12-03T00:00:00.000Z',
    })
    expect(subscriptions.find((s) => s.kind === 'marketplace')?.label).toBe(
      'Marketplace app (Ops pack)',
    )
  })

  test('ignores rows that no longer bill', async () => {
    const { db } = makeDb({
      plans: [planRow({ status: 'canceled' })],
      instance: { workspaceId: WS, instanceSize: 'micro', status: 'canceled', stripeSubscriptionId: 'sub_i' },
    })
    expect(await listWorkspaceSubscriptions(WS, db)).toEqual([])
  })

  test('a subscription shared by two sources is listed once', async () => {
    const { db } = makeDb({
      plans: [planRow({ stripeSubscriptionId: 'sub_shared' })],
      instance: {
        workspaceId: WS,
        instanceSize: 'large',
        status: 'active',
        billingInterval: 'monthly',
        stripeSubscriptionId: 'sub_shared',
      },
    })
    const subscriptions = await listWorkspaceSubscriptions(WS, db)
    expect(subscriptions).toHaveLength(1)
    expect(subscriptions[0].kind).toBe('plan')
  })
})

describe('cancelWorkspaceSubscriptionsForDeletion', () => {
  let cancelCalls: Array<{ id: string; params: any }>

  beforeEach(() => {
    cancelCalls = []
  })

  const fakeStripe = (impl?: (id: string) => Promise<any>) => ({
    subscriptions: {
      cancel: async (id: string, params: any) => {
        cancelCalls.push({ id, params })
        if (impl) return impl(id)
        return { id, status: 'canceled' }
      },
    },
  })

  test('cancels immediately with prorate false and no invoice, and marks the row canceled', async () => {
    const { db, plans } = makeDb({ plans: [planRow()] })

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, {
      prisma: db,
      stripe: fakeStripe(),
    })

    expect(result.failed).toEqual([])
    expect(result.blocked).toEqual([])
    expect(result.canceled.map((s) => s.stripeSubscriptionId)).toEqual(['sub_plan'])
    expect(cancelCalls).toEqual([
      {
        id: 'sub_plan',
        params: {
          prorate: false,
          invoice_now: false,
          cancellation_details: { comment: 'workspace_deleted' },
        },
      },
    ])
    expect(plans[0].status).toBe('canceled')
    expect(plans[0].cancelAtPeriodEnd).toBe(false)
  })

  test('invoices the final overage before cancelling', async () => {
    const { db } = makeDb({ plans: [planRow()] })
    const order: string[] = []

    await cancelWorkspaceSubscriptionsForDeletion(WS, {
      prisma: db,
      stripe: {
        subscriptions: {
          cancel: async (id: string) => {
            order.push(`cancel:${id}`)
            return { id }
          },
        },
      },
      chargeOverage: async (workspaceId, reason) => {
        order.push(`overage:${workspaceId}:${reason}`)
        return 12
      },
    })

    expect(order).toEqual(['overage:ws-1:final', 'cancel:sub_plan'])
  })

  test('a failed overage invoice warns and does not block the cancel', async () => {
    const { db } = makeDb({ plans: [planRow()] })

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, {
      prisma: db,
      stripe: fakeStripe(),
      chargeOverage: async () => {
        throw new Error('invoice failed')
      },
    })

    expect(result.canceled).toHaveLength(1)
    expect(result.failed).toEqual([])
  })

  test('collects a failure instead of throwing, and leaves the row live', async () => {
    const { db, plans } = makeDb({ plans: [planRow()] })

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, {
      prisma: db,
      stripe: fakeStripe(async (id) => {
        throw Object.assign(new Error('card declined'), { code: 'card_declined', id })
      }),
    })

    expect(result.canceled).toEqual([])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0].subscription.label).toBe('Business plan')
    expect(result.failed[0].message).toBe('card declined')
    expect(plans[0].status).toBe('active')
  })

  test('an already-canceled subscription (resource_missing) counts as success', async () => {
    const { db, plans } = makeDb({ plans: [planRow()] })

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, {
      prisma: db,
      stripe: fakeStripe(async () => {
        throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' })
      }),
    })

    expect(result.failed).toEqual([])
    expect(result.canceled).toHaveLength(1)
    expect(plans[0].status).toBe('canceled')
  })

  test('without a Stripe client a live subscription blocks the delete and cancels nothing', async () => {
    const { db, plans } = makeDb({ plans: [planRow()] })

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, { prisma: db, stripe: null })

    expect(result.canceled).toEqual([])
    expect(result.failed).toEqual([])
    expect(result.blocked.map((s) => s.stripeSubscriptionId)).toEqual(['sub_plan'])
    expect(plans[0].status).toBe('active')
  })

  test('a workspace with no subscriptions touches nothing', async () => {
    const { db, updates } = makeDb()

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, { prisma: db, stripe: null })

    expect(result).toEqual({ canceled: [], failed: [], blocked: [] })
    expect(updates).toEqual([])
  })

  test('a child workspace pooling its parent plan cancels nothing', async () => {
    // The plan row belongs to the parent; the child only points at it through
    // `parentWorkspaceId`, which this service never reads.
    const { db, plans } = makeDb({ plans: [planRow({ workspaceId: 'ws-parent' })] })

    const result = await cancelWorkspaceSubscriptionsForDeletion('ws-child', {
      prisma: db,
      stripe: fakeStripe(),
    })

    expect(result.canceled).toEqual([])
    expect(cancelCalls).toEqual([])
    expect(plans[0].status).toBe('active')
  })

  test('cancels every subscription of every kind', async () => {
    const { db } = makeDb({
      plans: [planRow()],
      instance: {
        workspaceId: WS,
        instanceSize: 'large',
        status: 'active',
        billingInterval: 'monthly',
        stripeSubscriptionId: 'sub_instance',
      },
      courses: [
        { workspaceId: WS, courseId: 'solo-founder-v1', status: 'active', stripeSubscriptionId: 'sub_course' },
      ],
      marketplace: [
        { workspaceId: WS, listingId: 'l1', listing: { title: 'Pack' }, status: 'active', stripeSubscriptionId: 'sub_market' },
      ],
    })

    const result = await cancelWorkspaceSubscriptionsForDeletion(WS, {
      prisma: db,
      stripe: fakeStripe(),
    })

    expect(cancelCalls.map((call) => call.id).sort()).toEqual([
      'sub_course',
      'sub_instance',
      'sub_market',
      'sub_plan',
    ])
    expect(result.canceled).toHaveLength(4)
  })
})
