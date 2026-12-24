// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A refused hosting/storage charge is not cost (SHO-670).
 *
 * Before this, a wallet-refused published-hosting debit wrote a
 * `source: 'refused'` UsageEvent whose `rawUsd` carried the WHOLE cumulative
 * backlog — and the bill job retried it every hour, so one unpaid site wrote
 * that same amount 24 times a day. The spend chart's `rawUsd` fallback (added
 * for provider-charged AI calls in SHO-599) counted every one of them: prod
 * showed $381 / $549 / $730 per day for Nov 28-30 against ~$4 billed.
 *
 * The rule pinned here: a refused row whose action type is hosting or storage
 * contributes 0 to cost / model cost / fee, because no provider charged us for
 * it — `rawUsd` is only our own list price. A refused AI row still counts its
 * provider cost.
 *
 *   cd apps/api && bun --no-env-file test ./src/services/__tests__/analytics-refused-zero-cost.test.ts
 */

import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from '../../__tests__/helpers/channels-test-db'
import { pinClockIntoCacheBucket, restoreClock } from '../../__tests__/helpers/analytics-bucket'

setupChannelsTestDb()

const { prisma } = await import('../../lib/prisma')
const analytics = await import('../analytics.service')
const engagement = await import('../engagement-analytics.service')
const db = prisma as any

const DAY_MS = 24 * 60 * 60 * 1000

/** Real money on the fixture day: hosting we did bill, plus a paid AI call. */
const BILLED_HOSTING = 0.42
const BILLED_AI = 0.1
/** The backlog the refused rows keep repeating — must never reach the chart. */
const REFUSED_BACKLOG = 3.15
/** A refused AI call: the provider did charge us, so this one counts (SHO-599). */
const REFUSED_AI_COST = 0.3

let day = ''
let workspaceId = ''
let memberId = ''

function dayAt(now: number, daysAgo: number): Date {
  const d = new Date(now - daysAgo * DAY_MS)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

const isoDayOf = (d: Date) => d.toISOString().slice(0, 10)

beforeAll(async () => {
  pinClockIntoCacheBucket()
  const now = Date.now()
  day = isoDayOf(dayAt(now, 2))

  const suffix = crypto.randomUUID().slice(0, 8)
  const workspace = await db.workspace.create({
    data: { name: 'SHO-670', slug: `sho-670-${suffix}`, kind: 'team' },
  })
  workspaceId = workspace.id
  const user = await db.user.create({
    data: { name: 'sho670', email: `sho670-${suffix}@example.com` },
  })
  memberId = user.id

  const base = {
    workspaceId,
    projectId: null,
    memberId,
    balanceBefore: 0,
    balanceAfter: 0,
  }

  await db.usageEvent.createMany({
    data: [
      // The hourly repeats: same cumulative backlog, six times, refused.
      ...Array.from({ length: 6 }, (_, i) => ({
        ...base,
        actionType: 'published_hosting',
        source: 'refused',
        billedUsd: 0,
        rawUsd: REFUSED_BACKLOG,
        createdAt: new Date(dayAt(now, 2).getTime() + i * 3_600_000),
        actionMetadata: { model: 'published-hosting', provider: 'shogo', rawUsd: REFUSED_BACKLOG },
      })),
      // Storage the wallet refused: same rule, it is our own capacity.
      {
        ...base,
        actionType: 'storage',
        source: 'refused',
        billedUsd: 0,
        rawUsd: 12.5,
        createdAt: new Date(dayAt(now, 2).getTime() + 30_000),
        actionMetadata: { model: 's3-storage', provider: 'shogo', rawUsd: 12.5 },
      },
      // Hosting we actually charged: this IS the day's hosting cost.
      {
        ...base,
        actionType: 'published_hosting',
        source: 'daily',
        billedUsd: BILLED_HOSTING,
        rawUsd: BILLED_HOSTING,
        createdAt: new Date(dayAt(now, 2).getTime() + 120_000),
        actionMetadata: { model: 'published-hosting', provider: 'shogo' },
      },
      // A refused AI call: the provider billed us, so `rawUsd` still counts.
      {
        ...base,
        actionType: 'ai_proxy_completion',
        source: 'refused',
        billedUsd: 0,
        rawUsd: REFUSED_AI_COST,
        createdAt: new Date(dayAt(now, 2).getTime() + 180_000),
        actionMetadata: { model: 'paid-model', provider: 'anthropic', rawUsd: REFUSED_AI_COST },
      },
      {
        ...base,
        actionType: 'ai_proxy_completion',
        source: 'daily',
        billedUsd: BILLED_AI,
        rawUsd: BILLED_AI,
        createdAt: new Date(dayAt(now, 2).getTime() + 240_000),
        actionMetadata: { model: 'paid-model', provider: 'anthropic' },
      },
    ],
  })
}, 60_000)

afterEach(() => restoreClock())

describe('SHO-670: refused hosting is not cost', () => {
  test('getSpendTimeseries counts a refused hosting backlog as 0, and only the billed row', async () => {
    const data = await analytics.getSpendTimeseries(
      { workspaceId },
      '30d',
      { groupBy: 'category', metric: 'spend' },
    )
    const point = data.days.find((d) => d.date === day)
    expect(point).toBeDefined()
    // The series keys are category labels; the chart's per-day map is `byModel`.
    const hosting = point!.byModel.Hosting ?? 0
    const storage = point!.byModel.Storage ?? 0
    const chat = point!.byModel.Chat ?? 0
    // Hosting: the six refused repeats are 0, only the real charge counts.
    expect(hosting).toBeCloseTo(BILLED_HOSTING, 12)
    expect(storage).toBe(0)
    // Refused AI still carries its provider cost (SHO-599), plus the paid call.
    expect(chat).toBeCloseTo(REFUSED_AI_COST + BILLED_AI, 12)
    expect(data.totals.totalSpendUsd).toBeCloseTo(BILLED_HOSTING + REFUSED_AI_COST + BILLED_AI, 12)
  })

  test('getQualityTimeseries costPerActiveUser uses the same rule', async () => {
    const days = await analytics.getQualityTimeseries({ workspaceId }, '30d')
    const point = days.find((d) => d.date === day)
    expect(point).toBeDefined()
    // One active member, so the per-user cost is the day's real cost — not
    // $18.90 of repeated backlog.
    expect(point!.costPerActiveUser).toBeCloseTo(
      BILLED_HOSTING + REFUSED_AI_COST + BILLED_AI,
      12,
    )
  })

  test('the per-day model breakdown does not put a refused backlog on a model', async () => {
    const data = await analytics.getSpendTimeseries(
      { workspaceId },
      '30d',
      { groupBy: 'model', metric: 'spend' },
    )
    const point = data.days.find((d) => d.date === day)
    expect(point).toBeDefined()
    expect(point!.total).toBeCloseTo(BILLED_HOSTING + REFUSED_AI_COST + BILLED_AI, 12)
    // No series may hold the refused backlog.
    for (const value of Object.values(point!.byModel)) {
      expect(value).toBeLessThan(REFUSED_BACKLOG)
    }
  })

  test('getUsageLog shows no cost or raw price for a refused hosting row', async () => {
    const log = await analytics.getUsageLog({ workspaceId }, '30d', { limit: 100 })
    const refused = log.entries.filter(
      (e: any) => e.category === 'hosting' && e.billedUsd === 0,
    )
    // Six refused repeats + one refused storage row are in the fixture.
    expect(refused.length).toBeGreaterThanOrEqual(6)
    for (const entry of refused) {
      expect(entry.rawUsd).toBe(0)
      expect(entry.modelCostUsd).toBe(0)
      expect(entry.shogoFeeUsd).toBe(0)
    }
    const billed = log.entries.find(
      (e: any) => e.category === 'hosting' && e.billedUsd > 0,
    )
    expect(billed!.rawUsd).toBeCloseTo(BILLED_HOSTING, 12)
    expect(billed!.modelCostUsd).toBeCloseTo(BILLED_HOSTING, 12)
  })

  test('the engagement report does not report a refused backlog as cost', async () => {
    const raw = await engagement.collectActivity(
      { workspaceId },
      { from: new Date(Date.now() - 30 * DAY_MS), to: new Date() },
    )
    const hosting = (raw.usage as any[]).filter((u) => u.model === 'published-hosting')
    // Six refused repeats + the one row we actually charged.
    expect(hosting).toHaveLength(7)
    const zeroCost = hosting.filter((u) => u.costUsd === 0)
    expect(zeroCost).toHaveLength(6)
    for (const row of zeroCost) {
      expect(row.modelCostUsd).toBe(0)
      expect(row.shogoFeeUsd).toBe(0)
      expect(row.unitemizedUsd).toBe(0)
    }
    // The hosting we did charge is still cost, and only it.
    expect(hosting.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(BILLED_HOSTING, 12)
    // A refused AI row still carries the provider cost (SHO-599).
    const refusedAi = (raw.usage as any[]).filter(
      (u) => u.model === 'paid-model' || u.model === 'unknown',
    )
    expect(refusedAi.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(
      REFUSED_AI_COST + BILLED_AI,
      12,
    )
  })
})
