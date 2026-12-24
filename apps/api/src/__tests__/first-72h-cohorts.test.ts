// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `getFirst72hCohorts` (SHO-703) against a real database.
 *
 * The query is raw SQL, so a stubbed `$queryRawUnsafe` would only prove the TS
 * reduces rows — not that the statement runs. This file replays the migration
 * history into a throwaway SQLite database (the desktop engine) and seeds real
 * users, sessions, messages, projects and checkpoints, then asserts the cohort
 * numbers end to end.
 *
 * Set `CHANNELS_TEST_PG_URL` to run the exact same fixture against a throwaway
 * Postgres database with the cloud migrations (the `rbac-postgres` CI job does):
 *
 *   CHANNELS_TEST_PG_URL=postgresql://shogo:shogo_dev@localhost:55432/shogo \
 *     bun --no-env-file ../../scripts/run-tests-isolated.ts apps/api/src/__tests__/first-72h-cohorts.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const { setupChannelsTestDb } = await import('./helpers/channels-test-db')
setupChannelsTestDb()

const { prisma } = await import('../lib/prisma') as { prisma: any }
const analytics = await import('../services/analytics.service')

// Derived from the clock, not a literal: the whole fixture is relative to this
// instant and every assertion is passed it as `asOf`, so the file cannot age
// out and `check:test-clock` stays green (SHO-505 / SHO-703 QA).
const AS_OF = new Date(Math.floor(Date.now() / 60_000) * 60_000)
const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(AS_OF.getTime() - ms)
const after = (start: Date, hours: number) => new Date(start.getTime() + hours * HOUR)

let ids: Record<string, string> = {}

async function mkUser(key: string, signup: Date, extra: Record<string, unknown> = {}) {
  const user = await prisma.user.create({
    data: { email: `${key}@example.com`, name: key, createdAt: signup, ...extra },
  })
  return user.id as string
}

/** A chat session owned by `userId` (workspace-agent surface). */
async function mkSession(userId: string, inferredName: string) {
  const workspace = await prisma.workspace.findFirst({ where: {}, select: { id: true } })
  const session = await prisma.chatSession.create({
    data: {
      inferredName,
      contextType: 'workspace',
      workspaceId: workspace?.id ?? null,
      createdByUserId: userId,
    },
  })
  return session.id as string
}

async function typedMessage(sessionId: string, userId: string, createdAt: Date, content = 'hello') {
  await prisma.chatMessage.create({
    data: { sessionId, role: 'user', agent: 'technical', content, authorUserId: userId, createdAt },
  })
}

beforeAll(async () => {
  const signup = {
    paidA: ago(40 * DAY),
    paidB: ago(35 * DAY),
    churnedA: ago(30 * DAY),
    churnedB: ago(25 * DAY),
    activeFree: ago(20 * DAY),
    internal: ago(40 * DAY),
    newUser: ago(10 * HOUR),
    unclassified: ago(5 * DAY),
  }

  ids.paidA = await mkUser('paid-a', signup.paidA)
  ids.paidB = await mkUser('paid-b', signup.paidB)
  ids.churnedA = await mkUser('churned-a', signup.churnedA)
  ids.churnedB = await mkUser('churned-b', signup.churnedB)
  ids.activeFree = await mkUser('active-free', signup.activeFree)
  ids.internal = await mkUser('ops', signup.internal, { email: 'ops@shogo.ai' })
  ids.newUser = await mkUser('brand-new', signup.newUser)
  ids.unclassified = await mkUser('lurker', signup.unclassified)

  // ---- paid workspaces -----------------------------------------------------
  const ws1 = await prisma.workspace.create({ data: { name: 'Paid A', slug: 'paid-a' } })
  const ws2 = await prisma.workspace.create({ data: { name: 'Paid B', slug: 'paid-b' } })
  const ws3 = await prisma.workspace.create({ data: { name: 'Trial', slug: 'trial-co' } })

  await prisma.member.create({ data: { userId: ids.paidA, workspaceId: ws1.id, role: 'owner' } })
  await prisma.member.create({ data: { userId: ids.paidB, workspaceId: ws2.id, role: 'owner' } })
  // An invited teammate is not a paying user, even though the workspace pays.
  await prisma.member.create({ data: { userId: ids.churnedA, workspaceId: ws1.id, role: 'member' } })
  // A trial that was never charged is not paid either.
  await prisma.member.create({ data: { userId: ids.churnedB, workspaceId: ws3.id, role: 'owner' } })

  const sub = (workspaceId: string, suffix: string, extra: Record<string, unknown>) => ({
    workspaceId,
    stripeCustomerId: `cus_${suffix}`,
    stripeSubscriptionId: `sub_${suffix}`,
    planId: 'pro',
    billingInterval: 'monthly',
    currentPeriodStart: signup.paidA,
    currentPeriodEnd: ago(-30 * DAY),
    ...extra,
  })
  await prisma.subscription.create({
    data: sub(ws1.id, 'a', { status: 'active', firstPaidAt: after(signup.paidA, 30) }),
  })
  await prisma.subscription.create({
    data: sub(ws2.id, 'b', { status: 'active', firstPaidAt: after(signup.paidB, 60) }),
  })
  await prisma.subscription.create({
    data: sub(ws3.id, 'c', { status: 'trialing', firstPaidAt: null }),
  })

  // ---- paid A: messages on day 0, a project, one real build, a publish -----
  const sessionA = await mkSession(ids.paidA, 'paid a chat')
  for (const hours of [1, 2, 3]) await typedMessage(sessionA, ids.paidA, after(signup.paidA, hours))

  const projectA = await prisma.project.create({
    data: {
      name: 'Paid A app',
      workspaceId: ws1.id,
      createdBy: ids.paidA,
      createdAt: after(signup.paidA, 2),
      publishedAt: after(signup.paidA, 6),
    },
  })
  await prisma.projectCheckpoint.create({
    data: {
      projectId: projectA.id,
      commitSha: 'seed-a',
      commitMessage: 'Initial import',
      isAutomatic: true,
      filesChanged: 10,
      createdAt: after(signup.paidA, 4),
    },
  })
  await prisma.projectCheckpoint.create({
    data: {
      projectId: projectA.id,
      commitSha: 'build-a',
      commitMessage: 'Agent: add hero section',
      isAutomatic: true,
      filesChanged: 3,
      createdAt: after(signup.paidA, 5),
    },
  })
  await prisma.projectCheckpoint.create({
    data: {
      projectId: projectA.id,
      commitSha: 'publish-a',
      commitMessage: 'Published paid-a.shogo.one',
      isAutomatic: true,
      filesChanged: 1,
      createdAt: after(signup.paidA, 6),
    },
  })
  // Opening the preview 4.5h in beats the 5h build as the firstBuild milestone.
  await prisma.user.update({
    where: { id: ids.paidA },
    data: { firstPreviewSeenAt: after(signup.paidA, 4.5) },
  })

  // ---- paid B: three active days, a project, no builds/publishes -----------
  const sessionB = await mkSession(ids.paidB, 'paid b chat')
  for (const hours of [10, 30, 50]) await typedMessage(sessionB, ids.paidB, after(signup.paidB, hours))
  await prisma.project.create({
    data: {
      name: 'Paid B app',
      workspaceId: ws2.id,
      createdBy: ids.paidB,
      createdAt: after(signup.paidB, 5),
    },
  })

  // ---- churned B: the 72h edge, and messages that must not count ----------
  const sessionCB = await mkSession(ids.churnedB, 'churned b chat')
  await typedMessage(sessionCB, ids.churnedB, after(signup.churnedB, 2))
  await typedMessage(sessionCB, ids.churnedB, after(signup.churnedB, 71))
  // 73h is outside the window: it keeps the user "active" historically but is
  // not a first-72h metric.
  await typedMessage(sessionCB, ids.churnedB, after(signup.churnedB, 73))
  // The agent's reply is output, never a typed message.
  await prisma.chatMessage.create({
    data: {
      sessionId: sessionCB,
      role: 'assistant',
      agent: 'technical',
      content: 'done',
      createdAt: after(signup.churnedB, 5),
    },
  })
  // A project_call prompt: role 'user', but written by another agent.
  await prisma.chatMessage.create({
    data: {
      sessionId: sessionCB,
      role: 'user',
      agent: 'claude-code',
      content: 'relayed by the calling agent',
      authorUserId: ids.churnedB,
      createdAt: after(signup.churnedB, 5),
    },
  })

  // ---- active free: one early message, still active two days ago ----------
  const sessionAF = await mkSession(ids.activeFree, 'active free chat')
  await typedMessage(sessionAF, ids.activeFree, after(signup.activeFree, 3))
  await typedMessage(sessionAF, ids.activeFree, ago(2 * DAY))

  // ---- internal account that would otherwise look churned ------------------
  const sessionI = await mkSession(ids.internal, 'ops chat')
  await typedMessage(sessionI, ids.internal, after(signup.internal, 1))
})

const opts = { asOf: AS_OF, inactiveDays: 14 }

async function load(excludeInternal = true) {
  return analytics.getFirst72hCohorts('90d', { ...opts, excludeInternal })
}

describe('getFirst72hCohorts — real database', () => {
  test('every user lands in exactly one cohort, and the window edges are reported', async () => {
    const result = await load()

    expect(result.period).toBe('90d')
    expect(result.windowHours).toBe(72)
    expect(result.excludeInternal).toBe(true)
    expect(result.inactiveDays).toBe(14)
    expect(result.generatedAt).toBe(AS_OF.toISOString())

    expect(result.cohorts.paid.users).toBe(2)
    expect(result.cohorts.churned.users).toBe(2)
    expect(result.cohorts.active_free.users).toBe(1)
    expect(result.unclassified).toBe(1)
    expect(result.excludedIncompleteWindow).toBe(1)
  })

  test('paid cohort metrics, percentiles and milestones', async () => {
    const { paid } = (await load()).cohorts

    expect(paid.metrics.messages).toEqual({ p25: 3, median: 3, p75: 3, mean: 3 })
    expect(paid.metrics.activeDays).toEqual({ p25: 1.5, median: 2, p75: 2.5, mean: 2 })
    expect(paid.metrics.projectsCreated).toEqual({ p25: 1, median: 1, p75: 1, mean: 1 })
    // [1 build, 0 builds] — zeros stay in the distribution.
    expect(paid.metrics.builds).toEqual({ p25: 0.25, median: 0.5, p75: 0.75, mean: 0.5 })
    expect(paid.metrics.publishes).toEqual({ p25: 0.25, median: 0.5, p75: 0.75, mean: 0.5 })

    expect(paid.milestones.firstMessage).toEqual({ reachedPct: 100, medianHoursToReach: 5.5 })
    expect(paid.milestones.firstProject).toEqual({ reachedPct: 100, medianHoursToReach: 3.5 })
    // preview for A at 4.5h is earlier than its 5h build; B never built.
    expect(paid.milestones.firstBuild).toEqual({ reachedPct: 50, medianHoursToReach: 4.5 })
    expect(paid.milestones.firstPublish).toEqual({ reachedPct: 50, medianHoursToReach: 6 })
    expect(paid.medianHoursToFirstPayment).toBe(45)
  })

  test('churned cohort: the 72h edge holds, and seed/publish checkpoints are not builds', async () => {
    const { churned } = (await load()).cohorts

    expect(churned.metrics.messages).toEqual({ p25: 0.5, median: 1, p75: 1.5, mean: 1 })
    expect(churned.metrics.activeDays).toEqual({ p25: 0.5, median: 1, p75: 1.5, mean: 1 })
    // Nobody in this cohort built: paid A's build lives in the paid cohort.
    expect(churned.metrics.builds).toEqual({ p25: 0, median: 0, p75: 0, mean: 0 })
    expect(churned.metrics.publishes).toEqual({ p25: 0, median: 0, p75: 0, mean: 0 })
    expect(churned.milestones.firstMessage).toEqual({ reachedPct: 50, medianHoursToReach: 2 })
    expect(churned.milestones.firstBuild).toEqual({ reachedPct: 0, medianHoursToReach: null })
  })

  test('active_free cohort holds only the user who came back', async () => {
    const { active_free } = (await load()).cohorts
    expect(active_free.users).toBe(1)
    expect(active_free.metrics.messages).toEqual({ p25: 1, median: 1, p75: 1, mean: 1 })
    expect(active_free.milestones.firstMessage).toEqual({ reachedPct: 100, medianHoursToReach: 3 })
  })

  test('excludeInternal=false brings the internal account back as churned', async () => {
    const filtered = await load(true)
    const unfiltered = await load(false)

    expect(unfiltered.cohorts.churned.users).toBe(filtered.cohorts.churned.users + 1)
    expect(unfiltered.excludedIncompleteWindow).toBe(filtered.excludedIncompleteWindow)
  })

  test('the response carries no email, user id or name', async () => {
    const serialized = JSON.stringify(await load())
    expect(serialized).not.toContain('@')
    for (const id of Object.values(ids)) expect(serialized).not.toContain(id)
    expect(serialized).not.toContain('paid-a')
  })

  test('an empty window returns zeros and null stats, never NaN', async () => {
    const result = await analytics.getFirst72hCohorts('1d', { asOf: AS_OF, inactiveDays: 14 })
    expect(result.cohorts.paid.users).toBe(0)
    expect(result.cohorts.paid.metrics.messages).toEqual({ p25: null, median: null, p75: null, mean: null })
    expect(result.cohorts.paid.milestones.firstPublish).toEqual({ reachedPct: null, medianHoursToReach: null })
    expect(result.cohorts.paid.medianHoursToFirstPayment).toBeNull()
  })

  test('an active subscription row without firstPaidAt still counts as paid', async () => {
    const before = await load()
    const signup = ago(50 * DAY)
    const legacyUser = await mkUser('legacy-paid', signup)
    const workspace = await prisma.workspace.create({ data: { name: 'Legacy', slug: 'legacy-paid' } })
    await prisma.member.create({ data: { userId: legacyUser, workspaceId: workspace.id, role: 'owner' } })
    await prisma.subscription.create({
      data: {
        workspaceId: workspace.id,
        stripeCustomerId: 'cus_legacy',
        stripeSubscriptionId: 'sub_legacy',
        planId: 'business',
        billingInterval: 'annual',
        status: 'active',
        currentPeriodStart: signup,
        currentPeriodEnd: ago(-365 * DAY),
        firstPaidAt: null,
      },
    })

    const afterLoad = await load()
    expect(afterLoad.cohorts.paid.users).toBe(before.cohorts.paid.users + 1)
    // It has no first-payment timestamp, so the payment median is unchanged.
    expect(afterLoad.cohorts.paid.medianHoursToFirstPayment).toBe(before.cohorts.paid.medianHoursToFirstPayment)
  })
})

afterAll(async () => {
  if (typeof prisma.$disconnect === 'function') await prisma.$disconnect().catch(() => {})
})
