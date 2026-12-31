// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-757 — the /api/admin* WAF block is the edge guard, but the app must not
 * route an obfuscated admin path to an admin handler either. Mounts the real
 * admin routers the way server.ts does (with a super_admin session, so a route
 * that matched would answer 200) and sends the bypass shapes:
 *
 *   - percent-encoded letters  /api/%61dmin/users   (Hono decodes before routing)
 *   - case                     /api/ADMIN/users
 *   - duplicate slashes        /api//admin/users, //api/admin/users
 *   - encoded slash            /api/admin%2fusers, /api%2fadmin/users
 *   - trailing slash           /api/admin/users/
 *
 * Dot segments (`/api/x/../admin/users`) and backslashes are normalized by the
 * Bun/URL parser before the app ever sees them — they arrive identical to the
 * canonical path, so the WAF rule's normalized-path match is their guard (see
 * terraform/environments/edge-global/main.tf).
 *
 * Run: bun test apps/api/src/__tests__/admin-path-variants.test.ts
 */

import { describe, test, expect, mock } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const superAdmin = { id: 'a', role: 'super_admin', adminScopes: [] as string[] }

const mockPrisma = {
  user: {
    findUnique: mock(async () => ({ role: superAdmin.role, adminScopes: superAdmin.adminScopes })),
    findMany: mock(async () => []),
    count: mock(async () => 0),
  },
  infraSnapshot: { findFirst: mock(async () => null) },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: mockPrisma }))

// Keep the module's other exports (api-auth-gate imports isPublicPath).
const realAuth = await import('../middleware/auth')
mock.module('../middleware/auth', () => ({
  ...realAuth,
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { userId: superAdmin.id, isAuthenticated: true })
    await next()
  },
  requireAuth: async (_c: any, next: any) => {
    await next()
  },
}))

mock.module('../services/analytics.service', () => ({
  getOverviewStats: async () => ({}),
  getUsageAnalytics: async () => ({}),
  getCreatorStats: async () => [],
  getCreatorProfileDetail: async () => ({ userId: 'x', listings: [], affiliate: null }),
}))

const { authMiddleware, requireAuth } = await import('../middleware/auth')
const { requireSuperAdminUnlessScoped } = await import('../middleware/admin-access')
const { rejectEncodedAdminPath } = await import('../middleware/api-auth-gate')
const { adminRoutes } = await import('../routes/admin')
const { createAdminRoutes } = await import('../generated/admin-routes')

// Mirror server.ts: the non-canonical-path guard, then the generated CRUD
// router, then the hand-written scope-gated router, both at /api/admin.
function createApp(): Hono {
  const app = new Hono()
  app.use('/api/admin', rejectEncodedAdminPath)
  app.use('/api/admin/*', rejectEncodedAdminPath)
  app.route(
    '/api/admin',
    createAdminRoutes({
      prisma: mockPrisma,
      middleware: [authMiddleware, requireAuth, requireSuperAdminUnlessScoped],
    }),
  )
  app.route('/api/admin', adminRoutes())
  return app
}

describe('an obfuscated /api/admin path never reaches an admin handler (SHO-757)', () => {
  test('the canonical path reaches the handler as a super_admin (the control)', async () => {
    const res = await createApp().request('http://studio.shogo.ai/api/admin/users')
    expect(res.status).toBe(200)
  })

  test('percent-encoded, case, slash and trailing-slash variants are refused, not routed', async () => {
    const variants = [
      '/api/%61dmin/users',
      '/api/ad%6din/users',
      '/api/%61dmin',
      '/api/ADMIN/users',
      '/api//admin/users',
      '//api/admin/users',
      '/api/admin%2fusers',
      '/api%2fadmin/users',
      '/api/admin/users/',
      '/api/admin/analytics/%6fverview',
    ]
    for (const path of variants) {
      const res = await createApp().request(`http://studio.shogo.ai${path}`)
      expect([403, 404]).toContain(res.status)
    }
  })

  test('an encoded path under a non-admin prefix is not refused by this guard', async () => {
    // The guard is scoped to the admin surface; the router's own 404 is fine.
    const res = await createApp().request('http://studio.shogo.ai/api/projects/p%20x/files')
    expect(res.status).toBe(404)
  })
})
