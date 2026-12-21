// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-703 acceptance — `GET /api/admin/analytics/first-72h-cohorts`, end to end.
 *
 * The suites that ship with the change split the surface: the service test
 * drives `getFirst72hCohorts` against a real database and the route test mounts
 * the real router over a stubbed Prisma. Neither runs the HTTP gate, the real
 * SQL, the real service and the five-minute analytics cache in one request, so
 * this file does: a real database (SQLite replayed from the desktop migrations,
 * or Postgres when `CHANNELS_TEST_PG_URL` is set), the real `requireAnyScope`
 * gate, the real `getFirst72hCohorts` and the real `cachedAnalytics`.
 *
 * Only `authMiddleware` is stubbed — it resolves a Better Auth session, which a
 * throwaway database cannot have. It sets the auth context to a real `users`
 * row, so `getAdminAccess` reads that row's `adminScopes` for real: the 200/403
 * matrix below is the gate that ships, not a re-declared one.
 *
 * Every seed timestamp is derived from `Date.now()` so the file cannot age out.
 *
 * Postgres run:
 *   CHANNELS_TEST_PG_URL=postgresql://shogo:shogo_dev@localhost:55433/shogo \
 *     bun --no-env-file --conditions=development test \
 *     src/__tests__/qa-sho703-first-72h-cohorts.acceptance.test.ts
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'

const NOW = Date.now()
const H = 3_600_000
const D = 24 * H
const ago = (ms: number) => new Date(NOW - ms)
const after = (start: Date, hours: number) => new Date(start.getTime() + hours * H)

let currentUserId = ''

mock.module('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { userId: currentUserId, isAuthenticated: true })
    await next()
  },
  requireAuth: async (_c: any, next: any) => {
    await next()
  },
}))

const { setupChannelsTestDb } = await import('./helpers/channels-test-db')
setupChannelsTestDb()

const { prisma } = (await import('../lib/prisma')) as { prisma: any }
const { adminRoutes } = await import('../routes/admin')
const { clearAnalyticsCache } = await import('../lib/analytics-cache')

const PATH = '/api/admin/analytics/first-72h-cohorts'

/**
 * `User.adminScopes` is `String[]` on Postgres and a JSON-encoded `String` in
 * the local/desktop schema. `getAdminAccess` normalizes both; the seed has to
 * write the shape the client under test expects.
 */
const pgRun = Boolean(process.env.CHANNELS_TEST_PG_URL)
const adminScopesFor = (scopes: string[]) => (pgRun ? scopes : JSON.stringify(scopes))

function app() {
  const router = new Hono()
  router.route('/api/admin', adminRoutes())
  return router
}

async function signInAs(email: string) {
  const user = await prisma.user.findUnique({ where: { email } })
  currentUserId = user.id as string
}

async function get(query = '') {
  const response = await app().request(`${PATH}${query}`)
  return { status: response.status, body: (await response.json()) as any }
}

interface Seeded {
  paid: string
  churned: string
  activeFree: string
  unclassified: string
  internal: string
  subscriptions: any[]
}

let seeded: Seeded

async function mkUser(email: string, name: string, signup: Date, extra: Record<string, unknown> = {}) {
  const user = await prisma.user.create({ data: { email, name, createdAt: signup, ...extra } })
  return user.id as string
}

async function mkSession(userId: string, label: string) {
  const workspace = await prisma.workspace.findFirst({ where: {}, select: { id: true } })
  const session = await prisma.chatSession.create({
    data: {
      inferredName: label,
      contextType: 'workspace',
      workspaceId: workspace?.id ?? null,
      createdByUserId: userId,
    },
  })
  return session.id as string
}

async function typed(sessionId: string, userId: string, at: Date) {
  await prisma.chatMessage.create({
    data: { sessionId, role: 'user', agent: 'technical', content: 'hi', authorUserId: userId, createdAt: at },
  })
}

beforeAll(async () => {
  // The signed-in admin. `adminScopes` is TEXT in the local schema (`String[]`
  // in cloud), so it is written JSON-encoded.
  await mkUser('analytics-admin@example.com', 'Analytics Admin', ago(200 * D), {
    adminScopes: adminScopesFor(['analytics:read']),
  })
  await mkUser('ai-admin@example.com', 'AI Admin', ago(200 * D), {
    adminScopes: adminScopesFor(['ai:read']),
  })
  await mkUser('plain-admin@example.com', 'Plain Admin', ago(200 * D), { adminScopes: adminScopesFor([]) })

  const paidSignup = ago(5 * D)
  seeded = {
    paid: await mkUser('sho703-paid@example.com', 'Sho703 Paid', paidSignup),
    churned: await mkUser('sho703-churned@example.com', 'Sho703 Churned', ago(20 * D)),
    activeFree: await mkUser('sho703-active-free@example.com', 'Sho703 Active Free', ago(20 * D)),
    unclassified: await mkUser('sho703-lurker@example.com', 'Sho703 Lurker', ago(4 * D)),
    internal: await mkUser('sho703@shogo.ai', 'Sho703 Ops', ago(20 * D)),
    subscriptions: [],
  }
  // 71h old: the 72h window has not closed, so it cannot be measured.
  await mkUser('sho703-too-new@example.com', 'Sho703 Too New', ago(71 * H))

  // ---- paid: owner of a workspace whose subscription charged at +30h ------
  const ws = await prisma.workspace.create({ data: { name: 'Sho703 Paid', slug: 'sho703-paid' } })
  await prisma.member.create({ data: { userId: seeded.paid, workspaceId: ws.id, role: 'owner' } })
  await prisma.subscription.create({
    data: {
      workspaceId: ws.id,
      stripeCustomerId: 'cus_sho703',
      stripeSubscriptionId: 'sub_sho703',
      planId: 'pro',
      billingInterval: 'monthly',
      status: 'active',
      currentPeriodStart: paidSignup,
      currentPeriodEnd: after(paidSignup, 30 * 24),
      firstPaidAt: after(paidSignup, 30),
    },
  })
  seeded.subscriptions = await prisma.subscription.findMany({ where: { workspaceId: ws.id } })

  const paidSession = await mkSession(seeded.paid, 'sho703 paid')
  await typed(paidSession, seeded.paid, after(paidSignup, 1))
  await typed(paidSession, seeded.paid, after(paidSignup, 71)) // last hour inside the window
  await typed(paidSession, seeded.paid, after(paidSignup, 73)) // outside: not a 72h metric
  // Neither of these is something the person typed.
  await prisma.chatMessage.create({
    data: { sessionId: paidSession, role: 'assistant', agent: 'technical', content: 'done', createdAt: after(paidSignup, 5) },
  })
  await prisma.chatMessage.create({
    data: {
      sessionId: paidSession,
      role: 'user',
      agent: 'claude-code',
      content: 'relayed project_call prompt',
      authorUserId: seeded.paid,
      createdAt: after(paidSignup, 5),
    },
  })

  const project = await prisma.project.create({
    data: { name: 'Sho703 app', workspaceId: ws.id, createdBy: seeded.paid, createdAt: after(paidSignup, 2) },
  })
  const checkpoint = (commitSha: string, commitMessage: string, hours: number, filesChanged: number) =>
    prisma.projectCheckpoint.create({
      data: {
        projectId: project.id,
        commitSha,
        commitMessage,
        isAutomatic: true,
        filesChanged,
        createdAt: after(paidSignup, hours),
      },
    })
  await checkpoint('sho703-seed', 'Initial import', 2, 12) // the project's first checkpoint
  await checkpoint('sho703-build', 'Agent: add hero section', 3, 2)
  await checkpoint('sho703-publish', 'Published sho703-paid.shogo.one', 4, 1)

  // ---- churned: last typed at +2h, paid attention never --------------------
  const churnedSession = await mkSession(seeded.churned, 'sho703 churned')
  await typed(churnedSession, seeded.churned, after(ago(20 * D), 2))

  // ---- active free: one message inside the window, one two days ago -------
  const freeSession = await mkSession(seeded.activeFree, 'sho703 free')
  await typed(freeSession, seeded.activeFree, after(ago(20 * D), 1))
  await typed(freeSession, seeded.activeFree, ago(2 * D))

})

beforeEach(() => {
  clearAnalyticsCache()
})

afterAll(async () => {
  await prisma.$disconnect?.()
})

describe('SHO-703 acceptance — first-72h cohorts', () => {
  test('an analytics:read-only key gets 200 with the full cohort shape (AC1)', async () => {
    await signInAs('analytics-admin@example.com')
    const { status, body } = await get('?period=90d')

    expect(status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.data.period).toBe('90d')
    expect(body.data.windowHours).toBe(72)
    expect(body.data.inactiveDays).toBe(14)
    expect(body.data.excludeInternal).toBe(true)
    expect(typeof body.data.generatedAt).toBe('string')

    for (const cohort of ['paid', 'churned', 'active_free']) {
      const entry = body.data.cohorts[cohort]
      expect(typeof entry.users).toBe('number')
      for (const metric of ['messages', 'activeDays', 'projectsCreated', 'builds', 'publishes']) {
        expect(Object.keys(entry.metrics[metric]).sort()).toEqual(['mean', 'median', 'p25', 'p75'])
      }
      for (const milestone of ['firstMessage', 'firstProject', 'firstBuild', 'firstPublish']) {
        expect(Object.keys(entry.milestones[milestone]).sort()).toEqual(['medianHoursToReach', 'reachedPct'])
      }
    }
    // The ads agent reads these strings to know what it is looking at.
    expect(Object.keys(body.data.definitions).sort()).toEqual(
      ['active_free', 'builds', 'churned', 'messages', 'paid', 'publishes'],
    )
  })

  test('an ai:read-only key and an unscoped admin both get 403 (AC1)', async () => {
    await signInAs('ai-admin@example.com')
    expect((await get('?period=90d')).status).toBe(403)

    await signInAs('plain-admin@example.com')
    expect((await get('?period=90d')).status).toBe(403)
  })

  test('cohorts, the 72h window and incomplete windows (AC1/AC3)', async () => {
    await signInAs('analytics-admin@example.com')
    const { body } = await get('?period=90d')

    expect(body.data.cohorts.paid.users).toBe(1)
    expect(body.data.cohorts.churned.users).toBe(1)
    expect(body.data.cohorts.active_free.users).toBe(1)
    expect(body.data.unclassified).toBe(1)
    // The 71h-old signup: its window has not closed.
    expect(body.data.excludedIncompleteWindow).toBe(1)
  })

  test('only typed messages inside [signup, signup+72h) count (AC2/AC3)', async () => {
    await signInAs('analytics-admin@example.com')
    const { body } = await get('?period=90d')
    const paid = body.data.cohorts.paid

    // +1h and +71h count; +73h, the agent reply and the project_call prompt do not.
    expect(paid.metrics.messages).toEqual({ p25: 2, median: 2, p75: 2, mean: 2 })
    expect(paid.metrics.activeDays).toEqual({ p25: 2, median: 2, p75: 2, mean: 2 })
    expect(paid.milestones.firstMessage.reachedPct).toBe(100)
    expect(paid.milestones.firstMessage.medianHoursToReach).toBeCloseTo(1, 2)
  })

  test('projects, builds and publishes: seed and publish checkpoints are not builds (AC1)', async () => {
    await signInAs('analytics-admin@example.com')
    const { body } = await get('?period=90d')
    const paid = body.data.cohorts.paid

    expect(paid.metrics.projectsCreated.median).toBe(1)
    expect(paid.metrics.builds.median).toBe(1)
    expect(paid.metrics.publishes.median).toBe(1)
    expect(paid.milestones.firstProject.medianHoursToReach).toBeCloseTo(2, 1)
    expect(paid.milestones.firstBuild.medianHoursToReach).toBeCloseTo(3, 1)
    expect(paid.milestones.firstPublish.medianHoursToReach).toBeCloseTo(4, 1)
    expect(paid.medianHoursToFirstPayment).toBeCloseTo(30, 1)
  })

  test('a cohort of one reports that value, and an empty window is all-null (never NaN)', async () => {
    await signInAs('analytics-admin@example.com')

    const single = (await get('?period=90d')).body
    expect(single.data.cohorts.active_free.metrics.messages).toEqual({ p25: 1, median: 1, p75: 1, mean: 1 })
    expect(single.data.cohorts.churned.metrics.messages).toEqual({ p25: 1, median: 1, p75: 1, mean: 1 })

    // A one-day window contains no signup old enough to measure.
    const empty = await get('?period=1d')
    expect(empty.status).toBe(200)
    expect(empty.body.data.excludedIncompleteWindow).toBe(0)
    expect(empty.body.data.unclassified).toBe(0)
    for (const cohort of ['paid', 'churned', 'active_free']) {
      const entry = empty.body.data.cohorts[cohort]
      expect(entry.users).toBe(0)
      for (const metric of ['messages', 'activeDays', 'projectsCreated', 'builds', 'publishes']) {
        expect(entry.metrics[metric]).toEqual({ p25: null, median: null, p75: null, mean: null })
      }
      expect(entry.milestones.firstMessage).toEqual({ reachedPct: null, medianHoursToReach: null })
    }
    expect(JSON.stringify(empty.body)).not.toContain('NaN')
  })

  test('excludeInternal defaults to true and false brings the internal account back (AC4)', async () => {
    await signInAs('analytics-admin@example.com')

    const withInternal = await get('?period=90d&excludeInternal=false')
    expect(withInternal.status).toBe(200)
    expect(withInternal.body.data.excludeInternal).toBe(false)
    // The ops account types nothing and is 10 days old: churned once included.
    expect(withInternal.body.data.cohorts.churned.users).toBe(2)
    expect(withInternal.body.data.excludedIncompleteWindow).toBe(1)

    const withoutInternal = await get('?period=90d&excludeInternal=true')
    expect(withoutInternal.body.data.cohorts.churned.users).toBe(1)
  })

  test('the response carries no email, user id or name (AC5)', async () => {
    await signInAs('analytics-admin@example.com')
    const raw = JSON.stringify((await get('?period=90d')).body)

    expect(raw).not.toContain('@')
    expect(raw).not.toContain('sho703-')
    expect(raw).not.toContain('example.com')
    for (const id of Object.values(seeded)) {
      if (typeof id === 'string') expect(raw).not.toContain(id)
    }
  })

  test('identical requests are served from cache; a different param is not (AC6)', async () => {
    await signInAs('analytics-admin@example.com')

    const original = prisma.$queryRawUnsafe
    let queries = 0
    prisma.$queryRawUnsafe = (...args: any[]) => {
      queries += 1
      return original.apply(prisma, args)
    }
    try {
      const first = await get('?period=90d&excludeInternal=true&inactiveDays=14')
      const second = await get('?period=90d&excludeInternal=true&inactiveDays=14')
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      expect(queries).toBe(1)

      await get('?period=90d&excludeInternal=true&inactiveDays=30')
      expect(queries).toBe(2)
    } finally {
      prisma.$queryRawUnsafe = original
    }
  })

  test('invalid period and inactiveDays are 400 with a code, never a 500 (AC8)', async () => {
    await signInAs('analytics-admin@example.com')

    for (const period of ['fortnight', '', '90', '90D']) {
      const { status, body } = await get(`?period=${encodeURIComponent(period)}`)
      expect(status).toBe(400)
      expect(body.error.code).toBe('invalid_period')
    }
    for (const days of ['0', '91', '-1', 'abc', '2.5', '']) {
      const { status, body } = await get(`?inactiveDays=${encodeURIComponent(days)}`)
      expect(status).toBe(400)
      expect(body.error.code).toBe('invalid_inactive_days')
    }
  })

  test('a database with no subscriptions still returns 200 with paid.users = 0 (AC7)', async () => {
    await signInAs('analytics-admin@example.com')
    const keep = seeded.subscriptions
    await prisma.subscription.deleteMany({ where: { id: { in: keep.map((s: any) => s.id) } } })
    clearAnalyticsCache()
    try {
      const { status, body } = await get('?period=90d')
      expect(status).toBe(200)
      expect(body.data.cohorts.paid.users).toBe(0)
      expect(body.data.cohorts.paid.metrics.messages).toEqual({ p25: null, median: null, p75: null, mean: null })
      expect(body.data.cohorts.paid.medianHoursToFirstPayment).toBeNull()
      // The payer is not dropped: it typed until +73h, so with no subscription
      // it is simply an active free user now.
      expect(body.data.cohorts.active_free.users).toBe(2)
      expect(body.data.unclassified).toBe(1)
    } finally {
      for (const s of keep) {
        const { id, ...data } = s
        await prisma.subscription.create({ data: { ...data, id } })
      }
      clearAnalyticsCache()
    }
  })

  test('the endpoint stays in the marketing-only scope list (AC1)', () => {
    const admin = readFileSync(join(import.meta.dir, '..', 'routes', 'admin.ts'), 'utf8')
    const marketingList = admin.slice(
      admin.indexOf('// Marketing-only analytics endpoints.'),
      admin.indexOf('// AI / engineering-only analytics endpoints.'),
    )
    expect(marketingList).toContain("'/analytics/first-72h-cohorts'")
    expect(marketingList).toContain("requireAnyScope('analytics:read', 'marketing:read')")
  })

  test('funnel and cohorts share one typed-message definition (AC2)', () => {
    const service = readFileSync(join(import.meta.dir, '..', 'services', 'analytics.service.ts'), 'utf8')

    // The attribution SQL exists once, in the helper...
    expect(service.match(/cm\."agent" = 'technical'/g)?.length).toBeGreaterThanOrEqual(1)
    expect(service).toContain('function typedUserMessageRows()')
    // ...and both readers call it instead of carrying a copy.
    expect(service.match(/typedUserMessageRows\(\)/g)?.length).toBeGreaterThanOrEqual(3)
  })
})
