// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-750 QA acceptance — a refused stretch latches on every wallet-exhausted
 * reason, and only the stretch writes a `refused` row (real database).
 *
 * The dev's tests drive `runPublishedUsageBill` with `applyExhaustedWalletClamp`,
 * `consumeUsage` and `checkUsageBalance` all mocked, and they pin the debit's new
 * `refusalAlreadyRecorded` flag with an in-memory wallet. What none of them can
 * see is the state the prod audit actually found: the row a declined card leaves
 * behind, whether `walletRefusedAt` / the replicas / `walletPausedAt` really land
 * in `published_environments`, and whether the hour-after-hour ticks keep the
 * ledger at one row. So this runs the real job against the real billing service
 * on a real database (desktop SQLite migrations; Postgres with
 * `CHANNELS_TEST_PG_URL`), seeded with the audit's exact shape:
 *
 *   a paid workspace whose card left an overage invoice unpaid
 *   (`overageOutstandingInvoiceId`), so every debit is refused
 *   `overage_payment_pending` — the reason the job never latched.
 *
 * Covered (card ACs in brackets):
 *   - [1] the first tick latches the stretch: `walletRefusedAt` = the oldest
 *         unbilled minute, replicas clamped 1/2 → 0/1, the pre-refusal scale
 *         remembered, and exactly ONE `published_hosting` `refused` row;
 *   - [3] three more hourly ticks write no second row (ledger stays at one) and
 *         leave the backlog unbilled;
 *   - [3b] a retry debit flagged `refusalAlreadyRecorded` writes nothing, and the
 *         same debit unflagged still writes its one row — the flag, not a second
 *         code path, is what stops the row-per-hour;
 *   - [4] the pause fires at `PUBLISHED_REFUSED_GRACE_MS` for a
 *         payment-pending stretch, and the edge marker is re-asserted on every
 *         later tick instead of the row being "paused" on paper only;
 *   - [5] a wallet that pays restores the site, clears the pause, bills the
 *         backlog and clears the whole refusal state.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho750-refused-stretch-latch.acceptance.test.ts
 */

import { describe, expect, test } from 'bun:test'

const { setupChannelsTestDb } = await import('./helpers/channels-test-db')
const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir

// Bind the SQLite Prisma client while local mode is on, then clear the flag so
// the cloud metering path runs (`isLocalMode` is captured at import).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

// The paused page is a Cloudflare KV key; count the writes instead of making
// them, so "re-asserted every tick" is observable.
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

const { runPublishedUsageBill } = await import('../jobs/published-usage')
const db = prisma as any

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** `published-environments.service.ts`: PUBLISHED_REFUSED_GRACE_MS. */
const GRACE_MS = 7 * DAY

let seq = 0

interface Seeded {
  workspaceId: string
  projectId: string
  userId: string
  environmentId: string
  subdomain: string
}

/**
 * The audit's shape: a paid workspace with overage on, an unpaid overage invoice
 * on the wallet (a declined card), both windows spent, and a live published
 * environment with minutes waiting to be billed.
 */
async function seedRefusedStretch(opts: { refusedSince?: Date | null } = {}): Promise<Seeded> {
  const suffix = `${crypto.randomUUID().slice(0, 8)}-${++seq}`
  const now = new Date()

  // One published world at a time: the job bills every environment in the
  // database, so a leftover from the previous test would show up in its counters.
  await db.publishedUsageMinute.deleteMany({})
  await db.publishedEnvironment.deleteMany({})

  const workspace = await db.workspace.create({
    data: { name: `SHO-750 ${suffix}`, slug: `sho750-${suffix}`, kind: 'team' },
  })
  const user = await db.user.create({
    data: { name: `user-${suffix}`, email: `user-${suffix}@example.com` },
  })
  // A paid plan meters the caller's own seat window, so the owner's seat is
  // spent too — that is the state the job sees on the audit's workspaces.
  await db.member.create({
    data: {
      userId: user.id,
      workspaceId: workspace.id,
      role: 'owner',
      fiveHourWindowStart: now,
      fiveHourUsedUsd: 999,
      weeklyWindowStart: now,
      weeklyUsedUsd: 999,
    },
  })
  const project = await db.project.create({
    data: { name: `project-${suffix}`, workspaceId: workspace.id },
  })

  // Paid and billing-capable, but the last overage block is invoiced and unpaid.
  await db.subscription.create({
    data: {
      workspaceId: workspace.id,
      stripeSubscriptionId: `sub_${suffix}`,
      stripeCustomerId: `cus_${suffix}`,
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
      overageEnabled: true,
      overageAccumulatedUsd: 0,
      overagePaidBlocks: 0,
      overageOutstandingInvoiceId: `in_${suffix}`,
      overageOutstandingUsd: 10,
      overageHardLimitUsd: null,
      anniversaryDay: 1,
      lastDailyReset: now,
      lastMonthlyReset: now,
      // Both windows spent, so every debit reaches the overage branch.
      fiveHourWindowStart: now,
      fiveHourUsedUsd: 999,
      weeklyWindowStart: now,
      weeklyUsedUsd: 999,
    },
  })

  const subdomain = `sho750-${suffix}`
  const env = await db.publishedEnvironment.create({
    data: {
      projectId: project.id,
      name: 'production',
      subdomain,
      minReplicas: 1,
      maxReplicas: 2,
      size: 's',
      publishStatus: 'live',
      ...(opts.refusedSince
        ? {
            // Already inside a stretch: clamped, with the pre-refusal scale
            // remembered and the stretch start recorded.
            walletRefusedAt: opts.refusedSince,
            preRefusalMinReplicas: 1,
            preRefusalMaxReplicas: 2,
            minReplicas: 0,
            maxReplicas: 1,
          }
        : {}),
    },
  })

  // Three minutes of a warm pod waiting to be billed (~$0.076 of compute).
  const minutes = [30, 20, 10].map((m) => new Date(now.getTime() - m * 60_000))
  for (const minute of minutes) {
    await db.publishedUsageMinute.create({
      data: { environmentId: env.id, minute, podSeconds: 6000 },
    })
  }

  return {
    workspaceId: workspace.id,
    projectId: project.id,
    userId: user.id,
    environmentId: env.id,
    subdomain,
  }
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

describe('SHO-750 AC1: a declined card latches the refused stretch (real database)', () => {
  test('the first tick sets walletRefusedAt from the oldest unbilled minute, clamps the replicas and writes one refused row', async () => {
    const s = await seedRefusedStretch()
    const now = new Date()

    const summary = await bill(now)

    expect(summary.refused).toBe(1)
    expect(summary.environmentsCharged).toBe(0)

    const env = await envRow(s.environmentId)
    expect(env.walletRefusedAt).not.toBeNull()
    // The stretch starts when charging really began to fail, not at this tick.
    const oldestMinute = await db.publishedUsageMinute.findFirst({
      where: { environmentId: s.environmentId },
      orderBy: { minute: 'asc' },
    })
    expect(env.walletRefusedAt!.getTime()).toBe(oldestMinute.minute.getTime())
    // Clamped: no warm pod, and what it ran before is remembered for the restore.
    expect(env.minReplicas).toBe(0)
    expect(env.maxReplicas).toBe(1)
    expect(env.preRefusalMinReplicas).toBe(1)
    expect(env.preRefusalMaxReplicas).toBe(2)
    expect(env.walletPausedAt).toBeNull()

    const rows = await hostingEvents(s.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].source).toBe('refused')
    expect(rows[0].billedUsd).toBe(0)
    expect(rows[0].actionMetadata.refusalReason).toBe('overage_payment_pending')
    // The spend is recorded, not lost (SHO-599).
    expect(Number(rows[0].rawUsd)).toBeGreaterThan(0)

    // Nothing was billed: the owner's debt stays unpaid and unbilled.
    expect(await unbilled(s.environmentId)).toBe(3)
  })
})

describe('SHO-750 AC3: a latched stretch never writes a second row (real database)', () => {
  test('three more hourly ticks keep the ledger at one refused row and bill nothing', async () => {
    const s = await seedRefusedStretch()
    const start = new Date()

    await bill(start)
    expect(await hostingEvents(s.workspaceId)).toHaveLength(1)

    for (let hour = 1; hour <= 3; hour++) {
      const summary = await bill(new Date(start.getTime() + hour * HOUR))
      // Still refused, still the same stretch.
      expect(summary.refused).toBe(1)
      expect(summary.environmentsCharged).toBe(0)
      expect(summary.restored).toBe(0)
    }

    // The bug: 24 rows a day per environment. Now: exactly one per stretch.
    const rows = await hostingEvents(s.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].source).toBe('refused')
    expect(await unbilled(s.environmentId)).toBe(3)

    const env = await envRow(s.environmentId)
    // The stretch never restarts: the grace clock still measures from the first
    // refusal, so a later pause is honest about how long the owner has been unpaid.
    const oldestMinute = await db.publishedUsageMinute.findFirst({
      where: { environmentId: s.environmentId },
      orderBy: { minute: 'asc' },
    })
    expect(env.walletRefusedAt!.getTime()).toBe(oldestMinute.minute.getTime())
  })

  test('a retry debit flagged refusalAlreadyRecorded writes nothing, the same debit unflagged writes one row', async () => {
    const s = await seedRefusedStretch()
    const billing = await import('../services/billing.service')

    const flagged = await billing.consumeUsage({
      workspaceId: s.workspaceId,
      projectId: s.projectId,
      memberId: s.userId,
      actionType: 'published_hosting',
      billedUsd: 0.05,
      refusalAlreadyRecorded: true,
      actionMetadata: { environment: 'production' },
    })
    expect(flagged.success).toBe(false)
    expect(flagged.reason).toBe('overage_payment_pending')
    expect(await hostingEvents(s.workspaceId)).toHaveLength(0)

    const unflagged = await billing.consumeUsage({
      workspaceId: s.workspaceId,
      projectId: s.projectId,
      memberId: s.userId,
      actionType: 'published_hosting',
      billedUsd: 0.05,
      actionMetadata: { environment: 'production' },
    })
    expect(unflagged.success).toBe(false)
    expect(unflagged.reason).toBe('overage_payment_pending')
    const rows = await hostingEvents(s.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].actionMetadata.refusalReason).toBe('overage_payment_pending')
  })
})

describe('SHO-750 AC4: the pause fires on a payment-pending stretch, and its marker is re-asserted (real database)', () => {
  test('a stretch older than the grace period is paused on the next tick, and every tick after re-asserts the marker', async () => {
    const now = new Date()
    const s = await seedRefusedStretch()
    pausedMarkerWrites.length = 0

    // The stretch starts: refused, latched, one row, not yet paused.
    await bill(now)
    const latched = await envRow(s.environmentId)
    expect(latched.walletRefusedAt).not.toBeNull()
    expect(latched.walletPausedAt).toBeNull()
    expect(pausedMarkerWrites).toHaveLength(0)

    // The same stretch, a week and an hour later (the row is the only record of
    // when it began, so age it there rather than re-seeding the world).
    await db.publishedEnvironment.update({
      where: { id: s.environmentId },
      data: { walletRefusedAt: new Date(now.getTime() - GRACE_MS - HOUR) },
    })

    const pausing = await bill(new Date(now.getTime() + HOUR))
    expect(pausing.refused).toBe(1)

    const paused = await envRow(s.environmentId)
    expect(paused.walletPausedAt).not.toBeNull()
    expect(paused.minReplicas).toBe(0)
    expect(paused.maxReplicas).toBe(1)
    // The "paused, billing" page goes up for a declined card too — this is the
    // half that never happened while `walletRefusedAt` stayed null.
    expect(pausedMarkerWrites).toEqual([s.subdomain])

    const pausedAt = paused.walletPausedAt!.getTime()

    // Every later tick re-asserts the marker (a KV write that failed heals), and
    // none of them moves the pause time or writes another row.
    for (let hour = 2; hour <= 3; hour++) {
      const later = await bill(new Date(now.getTime() + hour * HOUR))
      expect(later.refused).toBe(1)
    }
    expect(pausedMarkerWrites).toEqual([s.subdomain, s.subdomain, s.subdomain])

    const still = await envRow(s.environmentId)
    expect(still.walletPausedAt!.getTime()).toBe(pausedAt)
    expect(await hostingEvents(s.workspaceId)).toHaveLength(1)
  })
})

describe('SHO-750 AC5: a wallet that pays restores the site (real database)', () => {
  test('the first tick that can pay bills the backlog, restores the pre-refusal scale and clears the pause', async () => {
    const now = new Date()
    const s = await seedRefusedStretch()
    pausedMarkerClears.length = 0

    // Refused → latched → paused, all through the job itself.
    await bill(now)
    await db.publishedEnvironment.update({
      where: { id: s.environmentId },
      data: { walletRefusedAt: new Date(now.getTime() - GRACE_MS - HOUR) },
    })
    await bill(new Date(now.getTime() + HOUR))
    const paused = await envRow(s.environmentId)
    expect(paused.walletPausedAt).not.toBeNull()
    expect(await hostingEvents(s.workspaceId)).toHaveLength(1)

    // The owner pays: the invoice is settled and both the wallet and the owner's
    // seat window have room again.
    await db.usageWallet.update({
      where: { workspaceId: s.workspaceId },
      data: {
        overageOutstandingInvoiceId: null,
        overageOutstandingUsd: 0,
        fiveHourUsedUsd: 0,
        weeklyUsedUsd: 0,
        fiveHourWindowStart: now,
        weeklyWindowStart: now,
      },
    })
    await db.member.updateMany({
      where: { userId: s.userId, workspaceId: s.workspaceId },
      data: {
        fiveHourUsedUsd: 0,
        weeklyUsedUsd: 0,
        fiveHourWindowStart: now,
        weeklyWindowStart: now,
      },
    })

    const paid = await bill(new Date(now.getTime() + 2 * HOUR))

    expect(paid.refused).toBe(0)
    expect(paid.environmentsCharged).toBe(1)
    expect(paid.restored).toBe(1)
    expect(paid.rowsBilled).toBe(3)
    expect(paid.totalUsd).toBeGreaterThan(0)

    const env = await envRow(s.environmentId)
    expect(env.walletRefusedAt).toBeNull()
    expect(env.walletPausedAt).toBeNull()
    // Back at the scale it ran before the refusal.
    expect(env.minReplicas).toBe(1)
    expect(env.maxReplicas).toBe(2)
    // The paused page is taken down.
    expect(pausedMarkerClears).toContain(s.subdomain)

    // The backlog is billed once, and the refused row stays the single record of
    // the stretch that preceded it.
    expect(await unbilled(s.environmentId)).toBe(0)
    const rows = await hostingEvents(s.workspaceId)
    expect(rows.filter((r: any) => r.source === 'refused')).toHaveLength(1)
    expect(rows.filter((r: any) => r.source !== 'refused')).toHaveLength(1)
  })
})
