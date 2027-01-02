// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Closed-day cache for the analytics aggregates.
 *
 * Every slow analytics read is a `GROUP BY day, …` over a month of
 * `usage_events`, `tool_call_logs` or `chat_messages`, and a day that has ended
 * never changes. So a query wrapped here is split along UTC day boundaries:
 *
 *   [from ─ head ─┤ day │ day │ … │ day ├─ tail ─ to]
 *                 └──── closed days ───┘
 *
 * Closed days come from `analytics_day_cache` (one row per query key and day).
 * While most of them are missing (a first read), the whole window is read in
 * one statement (the same read as without the cache) and its settled days are
 * stored. After that only the head (the partial first day of a rolling window),
 * the tail (today, and any day not settled yet) and any missing day (yesterday,
 * once it settles) are read. A 30-day panel then scans about two days of rows
 * instead of thirty.
 *
 * The contract for `run`: it returns the rows of `[from, to)` grouped by UTC day
 * (plus whatever else), and `dayOf(row)` names that day. Then concatenating the
 * pieces is exactly the whole-window answer, which is what makes this safe.
 * Rows are stored as JSON: BigInts become numbers, Decimals and Dates become
 * strings, so readers must go through `Number()`/`toNum` and `asDay` (they all
 * do; the drivers already hand back mixed types).
 *
 * A day is "settled" `DAY_CACHE_SETTLE_MS` after it ends, so a write that lands
 * a few minutes late is still counted. Rows older than `DAY_CACHE_PRUNE_MS` are
 * pruned and simply recomputed if asked for again, which bounds the table and
 * picks up anything deleted since (a removed workspace's events).
 *
 * Without the table (a test double for `prisma`, a database not migrated yet)
 * it degrades to one live read of the whole window.
 */

import { createHash } from 'crypto'
import { prisma } from './prisma'

const DAY_MS = 24 * 60 * 60 * 1000
export const DAY_CACHE_SETTLE_MS = 15 * 60 * 1000
export const DAY_CACHE_PRUNE_MS = 90 * DAY_MS

/** The `analytics_day_cache` delegate, as far as this module uses it. */
interface DayCacheStore {
  findMany(args: {
    where: { key: string; day: { in: string[] } }
    select: { day: true; rows: true }
  }): Promise<{ day: string; rows: string }[]>
  upsert(args: {
    where: { key_day: { key: string; day: string } }
    create: { key: string; day: string; rows: string; computedAt: Date }
    update: { rows: string; computedAt: Date }
  }): Promise<unknown>
  deleteMany(args: { where: { computedAt: { lt: Date } } }): Promise<unknown>
}

let storeOverride: DayCacheStore | null | undefined

/** Test seam: swap the store (`null` = no table, always read live). */
export function _setDayCacheStoreForTests(store: DayCacheStore | null | undefined): void {
  storeOverride = store
}

function store(): DayCacheStore | null {
  if (storeOverride !== undefined) return storeOverride
  const delegate = (prisma as unknown as { analyticsDayCache?: DayCacheStore }).analyticsDayCache
  return delegate && typeof delegate.findMany === 'function' ? delegate : null
}

/** A stable, bounded key for a query name and the parameters that change its rows. */
export function dayCacheKey(name: string, params: Record<string, unknown>): string {
  const canonical = JSON.stringify(
    Object.keys(params)
      .sort()
      .map((k) => [k, params[k] instanceof Date ? (params[k] as Date).toISOString() : params[k] ?? null]),
  )
  return `${name}:${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function toJson(rows: unknown[]): string {
  return JSON.stringify(rows, (_key, value) => (typeof value === 'bigint' ? Number(value) : value))
}

/**
 * `run(from, to)` over `window`, with every settled whole UTC day inside it
 * served from (and saved to) `analytics_day_cache` under `key`.
 */
export async function withClosedDayCache<R>(
  key: string,
  window: { from: Date; to: Date },
  run: (from: Date, to: Date) => Promise<R[]>,
  dayOf: (row: R) => string,
  options: { now?: Date } = {},
): Promise<R[]> {
  const now = (options.now ?? new Date()).getTime()
  const from = window.from.getTime()
  const to = window.to.getTime()
  const firstDay = Math.ceil(from / DAY_MS) * DAY_MS
  const closedEnd = Math.min(
    Math.floor(to / DAY_MS) * DAY_MS,
    Math.floor((now - DAY_CACHE_SETTLE_MS) / DAY_MS) * DAY_MS,
  )

  const cache = store()
  if (!cache || closedEnd - firstDay < DAY_MS) return run(window.from, window.to)

  const days: string[] = []
  for (let t = firstDay; t < closedEnd; t += DAY_MS) days.push(isoDay(t))

  let stored: { day: string; rows: string }[]
  try {
    stored = await cache.findMany({ where: { key, day: { in: days } }, select: { day: true, rows: true } })
  } catch (error) {
    console.warn(`[analytics-day-cache] read failed for ${key}, reading live:`, (error as Error)?.message ?? error)
    return run(window.from, window.to)
  }

  const cached = new Map<string, R[]>()
  for (const row of stored) {
    try {
      cached.set(row.day, JSON.parse(row.rows) as R[])
    } catch {
      // A corrupt day is read again below.
    }
  }

  const computedAt = new Date(now)
  const save = async (byDay: Map<string, R[]>) => {
    try {
      for (const [day, dayRows] of byDay) {
        const json = toJson(dayRows)
        await cache.upsert({
          where: { key_day: { key, day } },
          create: { key, day, rows: json, computedAt },
          update: { rows: json, computedAt },
        })
      }
      await cache.deleteMany({ where: { computedAt: { lt: new Date(now - DAY_CACHE_PRUNE_MS) } } })
    } catch (error) {
      console.warn(`[analytics-day-cache] write failed for ${key}:`, (error as Error)?.message ?? error)
    }
  }
  const bucket = (rows: R[], wanted: Iterable<string>) => {
    const byDay = new Map<string, R[]>()
    for (const day of wanted) byDay.set(day, [])
    for (const row of rows) byDay.get(dayOf(row))?.push(row)
    return byDay
  }

  const missing = days.filter((day) => !cached.has(day))

  // Mostly empty (a first read): one statement over the whole window — the same
  // read as without the cache — and its settled days are kept for next time.
  if (missing.length * 2 > days.length) {
    const rows = await run(window.from, window.to)
    await save(bucket(rows, missing))
    return rows
  }

  // Mostly stored (the usual case: yesterday just settled): read the edges and
  // each run of consecutive missing days, nothing else.
  const missingRuns: { start: number; end: number }[] = []
  for (const day of missing) {
    const start = Date.parse(`${day}T00:00:00.000Z`)
    const last = missingRuns[missingRuns.length - 1]
    if (last && last.end === start) last.end = start + DAY_MS
    else missingRuns.push({ start, end: start + DAY_MS })
  }
  const [head, tail, ...filled] = await Promise.all([
    from < firstDay ? run(window.from, new Date(firstDay)) : Promise.resolve([] as R[]),
    closedEnd < to ? run(new Date(closedEnd), window.to) : Promise.resolve([] as R[]),
    ...missingRuns.map(async ({ start, end }) => {
      const runDays: string[] = []
      for (let t = start; t < end; t += DAY_MS) runDays.push(isoDay(t))
      return bucket(await run(new Date(start), new Date(end)), runDays)
    }),
  ])
  const fresh = new Map<string, R[]>()
  for (const byDay of filled) for (const [day, rows] of byDay) fresh.set(day, rows)
  if (fresh.size > 0) await save(fresh)

  const out: R[] = [...head]
  for (const day of days) out.push(...(cached.get(day) ?? fresh.get(day) ?? []))
  out.push(...tail)
  return out
}
