// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `GET /api/admin/analytics/first-72h-cohorts` — the route's auth matrix,
 * input validation and cache (SHO-703).
 *
 * This runs the REAL `requireAnyScope` middleware against the real router, so
 * it checks the gate that ships: an `analytics:read`-only key passes, an
 * `ai:read`-only key and an unscoped user get 403. The analytics service runs
 * for real too — its raw query is stubbed — so the response shape is checked
 * end to end instead of by inspection.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const scopedAdmin = { id: 'analytics-admin', role: 'user', adminScopes: ['analytics:read'] }
const aiAdmin = { id: 'ai-admin', role: 'user', adminScopes: ['ai:read'] }
const plainUser = { id: 'plain', role: 'user', adminScopes: [] as string[] }

let currentUser = scopedAdmin
let rawCalls = 0

const mockPrisma = {
  user: {
    findUnique: mock(async () => ({ role: currentUser.role, adminScopes: currentUser.adminScopes })),
  },
  $queryRawUnsafe: mock(async () => {
    rawCalls += 1
    return [] as unknown[]
  }),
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

const { adminRoutes } = await import('../routes/admin')
const { clearAnalyticsCache } = await import('../lib/analytics-cache')

function app() {
  const router = new Hono()
  router.route('/api/admin', adminRoutes())
  return router
}

const PATH = '/api/admin/analytics/first-72h-cohorts'

beforeEach(() => {
  clearAnalyticsCache()
  rawCalls = 0
  mockPrisma.$queryRawUnsafe.mockClear()
  currentUser = scopedAdmin
})

describe('GET /api/admin/analytics/first-72h-cohorts', () => {
  test('an analytics:read-only key gets 200 with the three cohorts', async () => {
    const response = await app().request(`${PATH}?period=90d`)
    expect(response.status).toBe(200)

    const body = (await response.json()) as any
    expect(body.ok).toBe(true)
    expect(body.data.period).toBe('90d')
    expect(body.data.windowHours).toBe(72)
    for (const cohort of ['paid', 'churned', 'active_free']) {
      expect(body.data.cohorts[cohort].users).toBe(0)
      expect(body.data.cohorts[cohort].metrics.messages).toEqual({
        p25: null, median: null, p75: null, mean: null,
      })
      expect(body.data.cohorts[cohort].milestones.firstMessage).toEqual({
        reachedPct: null, medianHoursToReach: null,
      })
    }
  })

  test('an ai:read-only key is forbidden', async () => {
    currentUser = aiAdmin
    expect((await app().request(PATH)).status).toBe(403)
  })

  test('an unscoped user is forbidden', async () => {
    currentUser = plainUser
    expect((await app().request(PATH)).status).toBe(403)
  })

  test('a bad period returns 400 invalid_period, never a silent 30d', async () => {
    const response = await app().request(`${PATH}?period=fortnight`)
    expect(response.status).toBe(400)
    expect(((await response.json()) as any).error.code).toBe('invalid_period')
    expect(rawCalls).toBe(0)
  })

  test('a bad inactiveDays returns 400 invalid_inactive_days', async () => {
    for (const value of ['0', '91', 'abc', '2.5']) {
      const response = await app().request(`${PATH}?inactiveDays=${value}`)
      expect(response.status).toBe(400)
      expect(((await response.json()) as any).error.code).toBe('invalid_inactive_days')
    }
    expect(rawCalls).toBe(0)
  })

  test('a second identical request is served from cache', async () => {
    await app().request(`${PATH}?period=90d&excludeInternal=true&inactiveDays=14`)
    await app().request(`${PATH}?period=90d&excludeInternal=true&inactiveDays=14`)
    expect(mockPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(1)
  })

  test('a different inactiveDays is a different cache entry', async () => {
    await app().request(`${PATH}?period=90d&inactiveDays=14`)
    await app().request(`${PATH}?period=90d&inactiveDays=30`)
    expect(mockPrisma.$queryRawUnsafe).toHaveBeenCalledTimes(2)
  })
})
