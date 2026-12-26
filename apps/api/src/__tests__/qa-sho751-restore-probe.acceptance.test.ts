// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-751 QA acceptance — the hourly restore sweep asks the wallet for a real
 * amount, so a drained workspace's site stays paused instead of flapping
 * restored → refused every hour (real database, real billing service).
 *
 * The dev's unit tests drive `runPublishedUsageBill` with `checkUsageBalance`,
 * `consumeUsage` and the clamp all mocked, so they can assert the probe's
 * argument but not what the real gate does with it. The bug only exists inside
 * the real gate: `checkUsageBalance` admits any window whose room is at or above
 * the amount asked for (`windowRoom >= minimumRequiredUsd`), and a drained
 * window's room is exactly `0` — so `checkUsageBalance(ws, 0)` answers `ok` for a
 * wallet that cannot pay a cent. The sweep then cleared `walletRefusedAt`, the
 * next tick refused the site's minutes, the stretch latched again, and a
 * low-traffic site served for free between flaps (541 `published_hosting`
 * refusals / 27 days on one prod workspace).
 *
 * This file seeds that exact wallet shape on desktop SQLite (Postgres with
 * `CHANNELS_TEST_PG_URL`) and runs the real job end to end, with
 * `checkUsageBalance` wrapped only to record the amount it was asked for.
 *
 * Covered (card ACs in brackets):
 *   - [1] window room exactly 0, no overage: the sweep's probe refuses, the site
 *         stays paused, `walletRefusedAt` is unchanged and no `refused` row is
 *         written;
 *   - [2] the same environment with an affordable backlog is charged and
 *         restored in one tick (0 refused, 1 charged), and a latched site with
 *         nothing left to charge still comes back once the wallet has room;
 *   - [3] three hourly ticks on a drained wallet with intermittent traffic write
 *         exactly one `refused` row in total and end paused, not restored;
 *   - [4] `0` never reaches `checkUsageBalance` from this job: every probe is
 *         either the priced backlog or `USAGE_GATE_MINIMUM_USD`.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho751-restore-probe.acceptance.test.ts
 */

import { describe, expect, test } from 'bun:test'

const { setupChannelsTestDb } = await import('./helpers/channels-test-db')
const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir

// Bind the SQLite Prisma client while local mode is on, then clear the flag so
// the cloud metering path runs (`isLocalMode` is captured at import).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

// Record every amount the job asks the gate for. The wrapper delegates to the
// real implementation, so the gate, the debit and the state machine are real —
// only the argument is observed (card AC4).
const realBilling = await import('../services/billing.service')
const probeAmounts: Array<number | undefined> = []
await import('bun:test').then(({ mock }) =>
  mock.module('../services/billing.service', () => ({
    ...realBilling,
    checkUsageBalance: async (
      workspaceId: string,
      minimumRequiredUsd?: number,
      memberId?: string,
      opts?: Parameters<typeof realBilling.checkUsageBalance>[3],
    ) => {
      probeAmounts.push(minimumRequiredUsd)
      return realBilling.checkUsageBalance(workspaceId, minimumRequiredUsd, memberId, opts)
    },
  })),
)

// The paused page is a Cloudflare KV key; count the writes instead of making them.
const realKv = await import('../lib/cloudflare-server-backed-kv')
const pausedMarkerWrites: string[] = []
const pausedMarkerClears: string[] = []
await import('bun:test').then(({ mock }) =>
  mock.module('../lib/cloudflare-server-backed-kv', () => ({
    ...realKv,
    setPublishedPaused: async (subdomain: string) => {
      pausedMarkerWrites.push(subdomain)
      return true
    },
    clearPublishedPaused: async (subdomain: string) => {
      pausedMarkerClears.push(subdomain)
      return true
    },
  })),
)

const { runPublishedUsageBill, restoreProbeUsd } = await import('../jobs/published-usage')
const { USAGE_GATE_MINIMUM_USD } = await import('../services/usage-limits')
const { getPlanAllowance } = await import('../config/usage-plans')
const { computePublishedCost, roundUsd } = await import('../config/published-pricing')
const db = prisma as any

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** `published-environments.service.ts`: PUBLISHED_REFUSED_GRACE_MS. */
const GRACE_MS = 7 * DAY
/** Seeded minutes are a warm pod: 100 pod-seconds each (~$0.042 of compute). */
const POD_SECONDS_PER_MINUTE = 6000

let seq = 0

interface Seeded {
  workspaceId: string
  projectId: string
  userId: string
  environmentId: string
  subdomain: string
}

/**
 * The audit's shape: a paid workspace whose per-seat rolling windows are spent
 * to the cent — `windowRoom` is exactly `0`, not negative — with overage off, so
 * the only thing that ever let this wallet through was the old `0` probe.
 */
async function seedDrainedWallet(): Promise<Seeded> {
  const suffix = `${crypto.randomUUID().slice(0, 8)}-${++seq}`
  const now = new Date()

  // One published world at a time: the job bills every environment in the
  // database, so a leftover from the previous test would show up in its counters.
  await db.publishedUsageMinute.deleteMany({})
  await db.publishedEnvironment.deleteMany({})

  const workspace = await db.workspace.create({
    data: { name: `SHO-751 ${suffix}`, slug: `sho751-${suffix}`, kind: 'team' },
  })
  const user = await db.user.create({
    data: { name: `user-${suffix}`, email: `user-${suffix}@example.com` },
  })

  // A paid plan meters the caller's own seat, so the owner's seat windows are
  // what the sweep's probe hits. Spent to exactly the limit → room exactly 0.
  const limits = getPlanAllowance('business', null).windowLimits!
  await db.member.create({
    data: {
      userId: user.id,
      workspaceId: workspace.id,
      role: 'owner',
      fiveHourWindowStart: now,
      fiveHourUsedUsd: limits.fiveHourUsd,
      weeklyWindowStart: now,
      weeklyUsedUsd: limits.weeklyUsd,
    },
  })
  const project = await db.project.create({
    data: { name: `project-${suffix}`, workspaceId: workspace.id },
  })

  // Paid, but overage is off: there is no credit and no usable overage, so the
  // wallet genuinely cannot pay a single cent.
  await db.subscription.create({
    data: {
      workspaceId: workspace.id,
      stripeSubscriptionId: `sub_${suffix}`,
      stripeCustomerId: `cus_${suffix}`,
      stripePriceId: null,
      planId: 'business',
      seats: 1,
      status: 'active',
      billingInterval: 'monthly',
      firstPaidAt: now,
      currentPeriodStart: new Date(now.getTime() - DAY),
      currentPeriodEnd: new Date(now.getTime() + 29 * DAY),
    },
  })
  await db.usageWallet.create({
    data: {
      workspaceId: workspace.id,
      monthlyIncludedUsd: 0,
      dailyIncludedUsd: 0,
      overageEnabled: false,
      overageAccumulatedUsd: 0,
      overagePaidBlocks: 0,
      overageHardLimitUsd: null,
      anniversaryDay: 1,
      lastDailyReset: now,
      lastMonthlyReset: now,
      fiveHourWindowStart: now,
      fiveHourUsedUsd: limits.fiveHourUsd,
      weeklyWindowStart: now,
      weeklyUsedUsd: limits.weeklyUsd,
    },
  })

  const subdomain = `sho751-${suffix}`
  const env = await db.publishedEnvironment.create({
    data: {
      projectId: project.id,
      name: 'production',
      subdomain,
      minReplicas: 1,
      maxReplicas: 2,
      size: 's',
      publishStatus: 'live',
    },
  })

  return {
    workspaceId: workspace.id,
    projectId: project.id,
    userId: user.id,
    environmentId: env.id,
    subdomain,
  }
}

/** Latch the environment into a refused stretch, the way the job does. */
async function latchRefused(environmentId: string, refusedSince: Date) {
  await db.publishedEnvironment.update({
    where: { id: environmentId },
    data: {
      walletRefusedAt: refusedSince,
      minReplicas: 0,
      maxReplicas: 1,
      preRefusalMinReplicas: 1,
      preRefusalMaxReplicas: 2,
    },
  })
}

async function seedMinutes(environmentId: string, count: number, now: Date) {
  const rows = []
  for (let i = 0; i < count; i++) {
    rows.push(
      await db.publishedUsageMinute.create({
        data: {
          environmentId,
          minute: new Date(now.getTime() - (count - i) * 60_000),
          podSeconds: POD_SECONDS_PER_MINUTE,
        },
      }),
    )
  }
  return rows
}

/** Hand the workspace room again: fresh windows, overage still off. */
async function giveRoom(s: Seeded, now: Date) {
  const member = { fiveHourUsedUsd: 0, weeklyUsedUsd: 0, fiveHourWindowStart: now, weeklyWindowStart: now }
  await db.member.updateMany({ where: { userId: s.userId, workspaceId: s.workspaceId }, data: member })
  await db.usageWallet.update({ where: { workspaceId: s.workspaceId }, data: member })
}

/**
 * Run one hourly bill tick. The job claims one run per region-hour on
 * `platform_settings`, and every test here shares one database, so clear the
 * claim first — otherwise the second test in the same hour is a no-op tick.
 */
async function bill(now: Date) {
  await db.platformSetting.deleteMany({
    where: { key: { startsWith: 'published-usage-bill:last-claimed' } },
  })
  return runPublishedUsageBill(now)
}

const envRow = (environmentId: string) =>
  db.publishedEnvironment.findUnique({ where: { id: environmentId } })

const hostingEvents = (workspaceId: string) =>
  db.usageEvent.findMany({
    where: { workspaceId, actionType: 'published_hosting' },
    orderBy: { createdAt: 'asc' },
  })

const unbilled = (environmentId: string) =>
  db.publishedUsageMinute.count({ where: { environmentId, billedAt: null } })

/** AC4's invariant, asserted after every tick in this file. */
function expectNoZeroProbe() {
  expect(probeAmounts.length).toBeGreaterThan(0)
  expect(probeAmounts.filter((a) => a === 0 || a == null)).toEqual([])
  for (const amount of probeAmounts) expect(amount!).toBeGreaterThan(0)
}

describe('SHO-751 AC1: a drained wallet does not get its site restored (real database)', () => {
  test('window room exactly 0: the probe refuses, the site stays paused and no refused row is written', async () => {
    const s = await seedDrainedWallet()
    const now = new Date()
    const refusedSince = new Date(now.getTime() - 8 * DAY)
    await latchRefused(s.environmentId, refusedSince)
    await db.publishedEnvironment.update({
      where: { id: s.environmentId },
      data: { walletPausedAt: refusedSince },
    })
    // Its backlog was already stamped by a charge whose restore failed, so this
    // tick reaches the sweep (the bug's exact path) rather than the charge loop.
    await seedMinutes(s.environmentId, 2, now)
    await db.publishedUsageMinute.updateMany({
      where: { environmentId: s.environmentId },
      data: { billedAt: now },
    })
    probeAmounts.length = 0

    // The premise of the bug, against the real gate: a drained window admits a
    // `0` probe and refuses a real amount. If this ever stops holding, the test
    // below stops meaning anything.
    expect((await realBilling.checkUsageBalance(s.workspaceId, 0, s.userId)).ok).toBe(true)
    expect(
      (await realBilling.checkUsageBalance(s.workspaceId, USAGE_GATE_MINIMUM_USD, s.userId)).ok,
    ).toBe(false)

    const summary = await bill(now)

    expect(summary.restored).toBe(0)
    expect(summary.environmentsCharged).toBe(0)
    expectNoZeroProbe()

    const env = await envRow(s.environmentId)
    // Still cut off: the latch is untouched, the replicas are still clamped, and
    // the paused page stays up.
    expect(env.walletRefusedAt!.getTime()).toBe(refusedSince.getTime())
    expect(env.walletPausedAt).not.toBeNull()
    expect(env.minReplicas).toBe(0)
    expect(env.maxReplicas).toBe(1)
    expect(pausedMarkerClears).not.toContain(s.subdomain)
    // Nothing to charge and nothing restored, so the ledger gains nothing.
    expect(await hostingEvents(s.workspaceId)).toHaveLength(0)
  })
})

describe('SHO-751 AC2: a wallet that can pay still gets its site back (real database)', () => {
  test('an affordable backlog is billed and the site restored in the same tick: 0 refused, 1 charged', async () => {
    const s = await seedDrainedWallet()
    const now = new Date()
    await giveRoom(s, now)
    await latchRefused(s.environmentId, new Date(now.getTime() - 2 * HOUR))
    const rows = await seedMinutes(s.environmentId, 3, now)
    probeAmounts.length = 0

    const summary = await bill(now)

    expect(summary.refused).toBe(0)
    expect(summary.environmentsCharged).toBe(1)
    expect(summary.restored).toBe(1)
    expect(summary.rowsBilled).toBe(3)
    // The probe asked for the backlog the debit was about to take — the same
    // aggregation, not a token amount (AC4).
    const expected = restoreProbeUsd(rows, 's')
    const priced = roundUsd(
      computePublishedCost({
        podSeconds: { s: rows.reduce((n: number, r: any) => n + r.podSeconds, 0) },
        egressBytes: 0,
        dbStorageBytes: 0,
        monthFraction: 0,
      }).podUsd,
    )
    expect(expected).toBe(priced)
    expect(probeAmounts).toContain(expected)
    expectNoZeroProbe()

    const env = await envRow(s.environmentId)
    expect(env.walletRefusedAt).toBeNull()
    expect(env.walletPausedAt).toBeNull()
    expect(env.minReplicas).toBe(1)
    expect(env.maxReplicas).toBe(2)
    expect(await unbilled(s.environmentId)).toBe(0)

    const events = await hostingEvents(s.workspaceId)
    expect(events.filter((e: any) => e.source === 'refused')).toHaveLength(0)
    expect(events.filter((e: any) => e.source !== 'refused')).toHaveLength(1)
  })

  test('a latched site with nothing left to charge comes back on the gate minimum once the wallet has room', async () => {
    const s = await seedDrainedWallet()
    const now = new Date()
    await giveRoom(s, now)
    await latchRefused(s.environmentId, new Date(now.getTime() - 8 * DAY))
    await db.publishedEnvironment.update({
      where: { id: s.environmentId },
      data: { walletPausedAt: new Date(now.getTime() - DAY) },
    })
    probeAmounts.length = 0

    const summary = await bill(now)

    expect(summary.restored).toBe(1)
    expect(summary.refused).toBe(0)
    // No backlog to price, so the sweep asks for the gate's own floor — a real
    // amount, never 0.
    expect(probeAmounts).toEqual([USAGE_GATE_MINIMUM_USD])
    expectNoZeroProbe()

    const env = await envRow(s.environmentId)
    expect(env.walletRefusedAt).toBeNull()
    expect(env.walletPausedAt).toBeNull()
    expect(env.minReplicas).toBe(1)
    expect(env.maxReplicas).toBe(2)
    expect(pausedMarkerClears).toContain(s.subdomain)
  })
})

describe('SHO-751 AC3: no flap (real database)', () => {
  test('three hourly ticks on a drained wallet with intermittent traffic write one refused row and end paused', async () => {
    const s = await seedDrainedWallet()
    const start = new Date()
    probeAmounts.length = 0

    // Tick 1 — traffic while the wallet is drained: the debit refuses, the
    // stretch latches and writes its one `refused` row.
    const firstMinute = await seedMinutes(s.environmentId, 1, start)
    const first = await bill(start)
    expect(first.refused).toBe(1)
    expect(first.restored).toBe(0)
    expect(first.environmentsCharged).toBe(0)
    const latched = await envRow(s.environmentId)
    expect(latched.walletRefusedAt).not.toBeNull()
    expect(await hostingEvents(s.workspaceId)).toHaveLength(1)

    // The prod state the sweep exists for: the backlog was stamped by a charge
    // whose restore failed, and the stretch is old enough to have paused the
    // site. (The row is the only record of when it began, so age it there.)
    await db.publishedUsageMinute.update({
      where: { id: firstMinute[0].id },
      data: { billedAt: start },
    })
    await db.publishedEnvironment.update({
      where: { id: s.environmentId },
      data: { walletRefusedAt: new Date(start.getTime() - GRACE_MS - HOUR) },
    })

    // Tick 2 — no traffic at all. This is the tick that used to probe with `0`,
    // get `ok` and restore the site at full scale: the flap.
    const second = await bill(new Date(start.getTime() + HOUR))
    expect(second.restored).toBe(0)
    // Nothing to charge, so the sweep neither bills nor records a refusal — it
    // only re-asserts the clamp and the paused page.
    expect(second.refused).toBe(0)
    expect(second.environmentsCharged).toBe(0)
    const paused = await envRow(s.environmentId)
    expect(paused.walletPausedAt).not.toBeNull()
    expect(paused.minReplicas).toBe(0)
    expect(paused.maxReplicas).toBe(1)

    // Tick 3 — traffic again. Probed read-only, so the stretch cannot accrue a
    // second row, and the site does not come back.
    await seedMinutes(s.environmentId, 1, new Date(start.getTime() + 2 * HOUR))
    const third = await bill(new Date(start.getTime() + 2 * HOUR))
    expect(third.restored).toBe(0)
    expect(third.refused).toBe(1)

    // The bug: restored → refused → restored, one row per hour, serving for free
    // in between. Now: one row for the whole stretch, and the site stays down.
    const events = await hostingEvents(s.workspaceId)
    expect(events).toHaveLength(1)
    expect(events[0].source).toBe('refused')
    const still = await envRow(s.environmentId)
    expect(still.walletPausedAt).not.toBeNull()
    expect(still.minReplicas).toBe(0)
    expect(still.maxReplicas).toBe(1)
    expectNoZeroProbe()
  })
})
