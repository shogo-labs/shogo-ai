// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The closed-day cache under the analytics aggregates.
 *
 * What it must guarantee: the answer is exactly the whole-window answer, a cold
 * window costs one read (the same read as without the cache), a warm window
 * reads only its open edges plus any day that settled since, a day that has not
 * settled is never stored, and without the table it is a plain live read.
 *
 *   bun test apps/api/src/__tests__/analytics-day-cache.test.ts
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  _setDayCacheStoreForTests,
  DAY_CACHE_SETTLE_MS,
  dayCacheKey,
  withClosedDayCache,
} from '../lib/analytics-day-cache'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-11T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10)

interface Row { day: string; n: number | bigint }

/** Events: one per hour across the last 40 days, so every day has 24. */
const events: number[] = []
for (let t = NOW.getTime() - 40 * DAY; t < NOW.getTime(); t += 60 * 60 * 1000) events.push(t)

let reads: { from: string; to: string }[]
const run = async (from: Date, to: Date): Promise<Row[]> => {
  reads.push({ from: from.toISOString(), to: to.toISOString() })
  const byDay = new Map<string, number>()
  for (const t of events) {
    if (t >= from.getTime() && t < to.getTime()) byDay.set(iso(t), (byDay.get(iso(t)) ?? 0) + 1)
  }
  return [...byDay].map(([day, n]) => ({ day, n: BigInt(n) }))
}
const total = (rows: Row[]) => rows.reduce((sum, row) => sum + Number(row.n), 0)
const window30 = (now = NOW) => ({ from: new Date(now.getTime() - 30 * DAY), to: now })

function fakeStore() {
  const rows = new Map<string, { rows: string; computedAt: Date }>()
  return {
    rows,
    async findMany({ where }: any) {
      return (where.day.in as string[])
        .filter((day) => rows.has(`${where.key}|${day}`))
        .map((day) => ({ day, rows: rows.get(`${where.key}|${day}`)!.rows }))
    },
    async upsert({ where, create }: any) {
      rows.set(`${where.key_day.key}|${where.key_day.day}`, { rows: create.rows, computedAt: create.computedAt })
    },
    async deleteMany({ where }: any) {
      for (const [k, v] of rows) if (v.computedAt < where.computedAt.lt) rows.delete(k)
    },
  }
}

let store: ReturnType<typeof fakeStore>

beforeEach(() => {
  // Every call passes `now`, but pin the wall clock too so nothing drifts.
  setSystemTime(NOW)
  reads = []
  store = fakeStore()
  _setDayCacheStoreForTests(store)
})

afterEach(() => {
  setSystemTime()
  _setDayCacheStoreForTests(undefined)
})

describe('withClosedDayCache', () => {
  test('a cold window is one read of the whole window, and its settled days are stored', async () => {
    const rows = await withClosedDayCache('k', window30(), run, (r) => r.day, { now: NOW })

    expect(reads).toHaveLength(1)
    expect(total(rows)).toBe(30 * 24)
    // 29 whole days lie inside a rolling 30-day window ending mid-day.
    expect(store.rows.size).toBe(29)
  })

  test('a warm window reads only its two open edges and gives the same answer', async () => {
    const cold = await withClosedDayCache('k', window30(), run, (r) => r.day, { now: NOW })
    reads = []
    const warm = await withClosedDayCache('k', window30(), run, (r) => r.day, { now: NOW })

    expect(total(warm)).toBe(total(cold))
    expect(reads).toEqual([
      // The partial first day of the rolling window…
      { from: '2026-11-11T12:00:00.000Z', to: '2026-11-12T00:00:00.000Z' },
      // …and today.
      { from: '2026-12-11T00:00:00.000Z', to: '2026-12-11T12:00:00.000Z' },
    ])
  })

  test('the next day only the day that settled overnight is read, besides the edges', async () => {
    await withClosedDayCache('k', window30(), run, (r) => r.day, { now: NOW })
    const tomorrow = new Date(NOW.getTime() + DAY)
    for (let t = NOW.getTime(); t < tomorrow.getTime(); t += 60 * 60 * 1000) events.push(t)
    reads = []

    const rows = await withClosedDayCache('k', window30(tomorrow), run, (r) => r.day, { now: tomorrow })

    expect(total(rows)).toBe(30 * 24)
    expect(reads).toContainEqual({ from: '2026-12-11T00:00:00.000Z', to: '2026-12-12T00:00:00.000Z' })
    expect(reads).toHaveLength(3)
    events.splice(events.length - 24, 24)
  })

  test('a day that ended less than the settle time ago is read live, not stored', async () => {
    const justAfterMidnight = new Date(Date.parse('2026-12-11T00:00:00Z') + DAY_CACHE_SETTLE_MS - 60_000)
    await withClosedDayCache('k', window30(justAfterMidnight), run, (r) => r.day, { now: justAfterMidnight })

    expect(store.rows.has('k|2026-12-10')).toBe(false)
    expect(store.rows.has('k|2026-12-09')).toBe(true)
  })

  test('different keys never share days', async () => {
    await withClosedDayCache(dayCacheKey('q:v1', { workspaceId: 'a' }), window30(), run, (r) => r.day, { now: NOW })
    reads = []
    await withClosedDayCache(dayCacheKey('q:v1', { workspaceId: 'b' }), window30(), run, (r) => r.day, { now: NOW })

    expect(reads).toHaveLength(1)
    expect(dayCacheKey('q:v1', { a: 1, b: 2 })).toBe(dayCacheKey('q:v1', { b: 2, a: 1 }))
  })

  test('without the table it is one live read', async () => {
    _setDayCacheStoreForTests(null)
    const rows = await withClosedDayCache('k', window30(), run, (r) => r.day, { now: NOW })

    expect(reads).toHaveLength(1)
    expect(total(rows)).toBe(30 * 24)
  })

  test('a failing table read falls back to one live read', async () => {
    _setDayCacheStoreForTests({
      ...store,
      findMany: async () => {
        throw new Error('relation "analytics_day_cache" does not exist')
      },
    })
    const rows = await withClosedDayCache('k', window30(), run, (r) => r.day, { now: NOW })

    expect(reads).toHaveLength(1)
    expect(total(rows)).toBe(30 * 24)
  })

  test('a window shorter than a whole settled day is read live', async () => {
    const rows = await withClosedDayCache(
      'k',
      { from: new Date(NOW.getTime() - 6 * 60 * 60 * 1000), to: NOW },
      run,
      (r) => r.day,
      { now: NOW },
    )

    expect(reads).toHaveLength(1)
    expect(store.rows.size).toBe(0)
    expect(total(rows)).toBe(6)
  })
})
