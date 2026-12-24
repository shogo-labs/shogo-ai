// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `GET /api/admin/conversions/weekly` (SHO-635, AC6).
 *
 * The authorization matrix runs the REAL `requireAnyScope` middleware against
 * the real router, so it checks the gate that actually ships — a plain user is
 * forbidden, the marketing scope (and super_admin) can read the counts, and an
 * AI-only admin cannot. The counts themselves come from real rows in a stubbed
 * prisma, so the shape is checked end to end rather than by inspection.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const superAdmin = { id: 'a', role: 'super_admin', adminScopes: [] as string[] }
const marketingAdmin = { id: 'e', role: 'user', adminScopes: ['marketing:read'] }
const aiAdmin = { id: 'f', role: 'user', adminScopes: ['ai:read'] }
const plainUser = { id: 'd', role: 'user', adminScopes: [] as string[] }

let currentUser = superAdmin

const NOW = new Date('2026-11-25T12:00:00.000Z')
const weeksAgo = (weeks: number, days = 0) =>
  new Date(NOW.getTime() - weeks * 7 * 24 * 60 * 60 * 1000 - days * 24 * 60 * 60 * 1000)

const mockPrisma = {
  user: {
    findUnique: mock(async () => ({ role: currentUser.role, adminScopes: currentUser.adminScopes })),
    findMany: mock(async () => [
      { id: 'user-1', createdAt: weeksAgo(0, 1) },
      { id: 'user-2', createdAt: weeksAgo(0, 2) },
    ]),
  },
  signupAttribution: {
    findMany: mock(async (args: any) => {
      // The handler asks each question in shape (SHO-708 added two more).
      if (args?.where?.activatedAt) {
        return [{ userId: 'user-1', activatedAt: weeksAgo(0, 1), fbc: 'fb.1.1.a' }]
      }
      if (args?.where?.engagedAt) {
        return [{ userId: 'user-1', engagedAt: weeksAgo(0, 1), fbc: 'fb.1.1.a' }]
      }
      if (args?.where?.returnedAt) {
        return [{ userId: 'user-2', returnedAt: weeksAgo(0, 2), fbc: null }]
      }
      if (args?.where?.userId?.in) {
        return [
          { userId: 'user-1', fbc: 'fb.1.1.a' },
          { userId: 'user-2', fbc: null },
          { userId: 'user-3', fbc: null },
        ]
      }
      return [
        { userId: 'user-1', createdAt: weeksAgo(0, 1), fbc: 'fb.1.1.a' },
        { userId: 'user-2', createdAt: weeksAgo(0, 2), fbc: null },
      ]
    }),
  },
  trialRedemption: {
    findMany: mock(async () => [
      { userId: 'user-1', createdAt: weeksAgo(0, 1), status: 'trialing' },
      { userId: 'user-9', createdAt: weeksAgo(0, 1), status: 'blocked_duplicate_card' },
    ]),
  },
  subscription: {
    findMany: mock(async () => [{ workspaceId: 'ws-1', firstPaidAt: weeksAgo(0, 1) }]),
  },
  member: {
    findMany: mock(async () => [{ workspaceId: 'ws-1', userId: 'user-1' }]),
  },
  infraSnapshot: { findFirst: mock(async () => null) },
  affiliate: { findUnique: mock(async () => null) },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: mockPrisma }))

mock.module('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { userId: currentUser.id, isAuthenticated: true })
    await next()
  },
  requireAuth: async (_c: any, next: any) => {
    await next()
  },
}))

// Deliberately NOT mocking `../services/analytics.service`: `mock.module` is
// process-global, so a stub here also replaces the real `deriveSourceTag` for
// every other file in the same run. This test only exercises
// `/conversions/weekly`, which never calls into that service, so it loads for
// real and leaves the other suites alone.

const { adminRoutes } = await import('../routes/admin')

function createApp() {
  const app = new Hono()
  app.route('/api/admin', adminRoutes())
  return app
}

const WEEKLY = '/api/admin/conversions/weekly?weeks=2'

beforeAll(() => {
  // The handler buckets against the real clock; the fixtures are built from
  // `NOW`, so pin it or the counts fall out of the window as time passes.
  setSystemTime(NOW)
})

afterAll(() => {
  setSystemTime()
})

beforeEach(() => {
  currentUser = superAdmin
})

describe('GET /api/admin/conversions/weekly', () => {
  test('a plain user is forbidden', async () => {
    currentUser = plainUser
    expect((await createApp().request(WEEKLY)).status).toBe(403)
  })

  test('an AI-only admin cannot read the marketing numbers', async () => {
    currentUser = aiAdmin
    expect((await createApp().request(WEEKLY)).status).toBe(403)
  })

  test('marketing:read returns the per-week counts, without any PII', async () => {
    currentUser = marketingAdmin
    const response = await createApp().request(WEEKLY)
    expect(response.status).toBe(200)

    const body = await response.json() as any
    expect(body.ok).toBe(true)
    expect(body.weeks).toBe(2)
    expect(body.data).toHaveLength(2)

    const current = body.data[1]
    expect(current).toMatchObject({
      newUsers: 2,
      newUsersWithFbc: 1,
      signups: 2,
      signupsWithFbc: 1,
      // The blocked trial is not a trial.
      newTrials: 1,
      newTrialsWithFbc: 1,
      newPaidSubscriptions: 1,
      newPaidSubscriptionsWithFbc: 1,
      activatedUsers: 1,
      activatedUsersWithFbc: 1,
      // The two early signals SHO-708 adds, so Russell can check the volumes
      // the card was planned from against what Meta was sent.
      engagedUsers: 1,
      engagedUsersWithFbc: 1,
      returnedUsers: 1,
      returnedUsersWithFbc: 0,
    })
    // Counts only: no ids, no emails.
    const serialised = JSON.stringify(body)
    expect(serialised).not.toContain('user-1')
    expect(serialised).not.toContain('@')
  })

  test('super_admin can read it too (the path an admin API key resolves to)', async () => {
    currentUser = superAdmin
    expect((await createApp().request(WEEKLY)).status).toBe(200)
  })
})
