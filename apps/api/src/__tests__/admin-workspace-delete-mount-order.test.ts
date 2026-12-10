// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-690 — the ops workspace-delete override must be mounted BEFORE
 * `createAdminRoutes`, because Hono's first match wins and the generated
 * router's `DELETE workspaces/:id` is a bare `prisma.workspace.delete` with no
 * teardown.
 *
 * Asserts the override answers the DELETE (409 for a parent workspace, where
 * the generated route would answer 200), and that the generated route alone
 * really does delete — so this fails if the mount order is ever reversed.
 *
 * Run: bun test apps/api/src/__tests__/admin-workspace-delete-mount-order.test.ts
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const WORKSPACE_ID = 'ws-order-1'

mock.module('stripe', () => ({
  default: class FakeStripe {
    subscriptions = {
      cancel: async (id: string) => ({ id, status: 'canceled' }),
    }
  },
}))

mock.module('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { userId: 'admin-1', isAuthenticated: true })
    await next()
  },
  requireAuth: async (_c: any, next: any) => next(),
}))

mock.module('../services/billing.service', () => ({
  chargeOverage: async () => 0,
}))

const deletes: string[] = []
let workspaceRow: any = { id: WORKSPACE_ID, children: [{ id: 'child-1' }] }

const prisma: any = {
  user: { findUnique: async () => ({ role: 'super_admin', adminScopes: [] }) },
  workspace: {
    findUnique: async ({ where }: any) => (where.id === WORKSPACE_ID ? workspaceRow : null),
    findMany: async () => [],
    count: async () => 0,
    delete: async ({ where }: any) => {
      deletes.push(where.id)
      return { id: where.id }
    },
  },
  subscription: { findMany: async () => [] },
  instanceSubscription: { findFirst: async () => null },
  courseEnrollment: { findMany: async () => [] },
  marketplaceInstall: { findMany: async () => [] },
  project: { findMany: async () => [] },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma }))

const { authMiddleware, requireAuth } = await import('../middleware/auth')
const { requireSuperAdminUnlessScoped } = await import('../middleware/admin-access')
const { createAdminRoutes } = await import('../generated/admin-routes')
const { adminWorkspaceDeleteRoutes } = await import('../routes/admin-workspace-delete')

const generatedAdmin = () =>
  createAdminRoutes({
    prisma,
    middleware: [authMiddleware, requireAuth, requireSuperAdminUnlessScoped],
  })

/** server.ts order: the override first, the generated CRUD router second. */
function createApp(withOverride: boolean) {
  const app = new Hono()
  if (withOverride) app.route('/api/admin', adminWorkspaceDeleteRoutes({ prisma }))
  app.route('/api/admin', generatedAdmin())
  return app
}

beforeEach(() => {
  deletes.length = 0
  workspaceRow = { id: WORKSPACE_ID, children: [{ id: 'child-1' }] }
  process.env.STRIPE_SECRET_KEY = 'sk_test_sho690'
})

describe('admin workspace delete mount order', () => {
  test('the override answers the DELETE, not the generated bare delete', async () => {
    const app = createApp(true)

    const response = await app.request(`/api/admin/workspaces/${WORKSPACE_ID}`, { method: 'DELETE' })

    // The child guard is the discriminator: the generated route has none.
    expect(response.status).toBe(409)
    const body: any = await response.json()
    expect(body.error.code).toBe('has_child_workspaces')
    expect(deletes).toEqual([])
  })

  test('the generated router alone deletes without any teardown (why the override exists)', async () => {
    const app = createApp(false)

    const response = await app.request(`/api/admin/workspaces/${WORKSPACE_ID}`, { method: 'DELETE' })

    expect(response.status).toBe(200)
    expect(deletes).toEqual([WORKSPACE_ID])
  })
})
