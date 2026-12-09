// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-690 — `DELETE /api/admin/workspaces/:id` runs the user delete's teardown
 * before the row goes: child guard, fail-closed Stripe cancel, bucket purge.
 *
 * The route under test is the hand-written override mounted ahead of
 * `createAdminRoutes` in `server.ts`. Real service, fake Prisma, fake Stripe:
 * the assertion is the ORDER (`subscription.updateMany` then
 * `workspace.delete`), which is what a bare generated delete got wrong.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const WORKSPACE_ID = 'ws-ops-1'
const SUBSCRIPTION_ID = 'sub_ops_live'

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

// Authenticated as whoever sets `currentUser`; the role check under test is the
// real `requireSuperAdmin`.
let currentUser = 'admin-1'
mock.module('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { userId: currentUser, isAuthenticated: true })
    await next()
  },
  requireAuth: async (_c: any, next: any) => next(),
}))

// The final-overage invoice talks to Stripe and Redis; the cancel is what this
// test is about.
mock.module('../services/billing.service', () => ({
  chargeOverage: async () => 0,
}))

const events: string[] = []
let workspaceRow: any = { id: WORKSPACE_ID, children: [] }
let subscriptionRows: any[] = []

const prisma: any = {
  user: {
    findUnique: async ({ where }: any) =>
      where.id === 'admin-1' ? { role: 'super_admin' } : { role: 'user' },
  },
  workspace: {
    findUnique: async ({ where }: any) => (where.id === WORKSPACE_ID ? workspaceRow : null),
    delete: async ({ where }: any) => {
      events.push('workspace.delete')
      return { id: where.id }
    },
  },
  subscription: {
    findMany: async () => subscriptionRows,
    updateMany: async () => {
      events.push('subscription.updateMany')
      return { count: subscriptionRows.length }
    },
  },
  instanceSubscription: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
  courseEnrollment: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
  marketplaceInstall: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
  project: { findMany: async () => [] },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma }))

const { adminWorkspaceDeleteRoutes } = await import('../routes/admin-workspace-delete')

const app = new Hono()
app.route('/api/admin', adminWorkspaceDeleteRoutes({ prisma }))

const del = (id = WORKSPACE_ID) => app.request(`/api/admin/workspaces/${id}`, { method: 'DELETE' })

beforeEach(() => {
  cancelCalls.length = 0
  cancelImpl = async (id) => ({ id, status: 'canceled' })
  currentUser = 'admin-1'
  events.length = 0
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
  process.env.STRIPE_SECRET_KEY = 'sk_test_sho690'
})

describe('DELETE /api/admin/workspaces/:id', () => {
  test('cancels the live subscription BEFORE the row is deleted', async () => {
    const response = await del()

    expect(response.status).toBe(200)
    expect(cancelCalls).toEqual([SUBSCRIPTION_ID])
    expect(events).toEqual(['subscription.updateMany', 'workspace.delete'])
    const body: any = await response.json()
    expect(body.ok).toBe(true)
    expect(body.canceledSubscriptions).toBe(1)
  })

  test('a failed cancel is 502 billing_cancel_failed and the row survives', async () => {
    cancelImpl = async () => {
      throw Object.assign(new Error('This card cannot be charged.'), { code: 'card_declined' })
    }

    const response = await del()

    expect(response.status).toBe(502)
    const body: any = await response.json()
    expect(body.error.code).toBe('billing_cancel_failed')
    expect(body.error.message).toContain('Business plan')
    expect(events).toEqual([])
  })

  test('without a Stripe key a paid workspace is 409 billing_active and the row survives', async () => {
    delete process.env.STRIPE_SECRET_KEY

    const response = await del()

    expect(response.status).toBe(409)
    const body: any = await response.json()
    expect(body.error.code).toBe('billing_active')
    expect(cancelCalls).toEqual([])
    expect(events).toEqual([])
  })

  test('a parent workspace with children is 409 has_child_workspaces', async () => {
    workspaceRow = { id: WORKSPACE_ID, children: [{ id: 'child-1' }] }

    const response = await del()

    expect(response.status).toBe(409)
    const body: any = await response.json()
    expect(body.error.code).toBe('has_child_workspaces')
    expect(events).toEqual([])
  })

  test('a missing workspace is 404 (the load-test cleanup treats 404 as success)', async () => {
    const response = await del('ws-gone')

    expect(response.status).toBe(404)
    const body: any = await response.json()
    expect(body.error.code).toBe('not_found')
    expect(events).toEqual([])
  })

  test('a non-super-admin is 403 and nothing is deleted', async () => {
    currentUser = 'someone-else'

    const response = await del()

    expect(response.status).toBe(403)
    expect(events).toEqual([])
    expect(cancelCalls).toEqual([])
  })
})
