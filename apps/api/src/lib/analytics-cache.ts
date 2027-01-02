// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Short-TTL cache for the Analytics reads (SHO-140).
 *
 * The Usage tab re-derives the same aggregates for every member who opens it
 * and for every param change on screen. Two requests for the same
 * (scope, window, shape) inside the TTL must not scan `usage_events` twice, so
 * this caches the *promise*, not just the value: a second caller arriving while
 * the first scan is still running awaits it instead of starting another one.
 *
 * Per-process is correct here: the API runs as a single deployment and every
 * entry is a pure read of rows that only change through
 * `invalidateAnalyticsCache` (wired to the usage-event insert point), so a
 * stale entry can never be older than the TTL.
 */

import { getSharedRedis } from './tunnel-redis'

const DEFAULT_TTL_MS = 60_000

/**
 * Rolling windows are bucketed to this before they become a cache key.
 *
 * It must never be shorter than the TTL. The key is what a request looks up, so
 * an entry only ever helps requests that land in the same bucket: with a 30 s
 * bucket and a 60 s TTL a second open 31 s later computed a different key and
 * scanned again, i.e. half the TTL was unreachable. At 60 s == TTL the key is
 * stable for exactly as long as an entry can be served, and because a caller
 * always buckets with *its own* clock an entry can never be served outside the
 * bucket it was written in (so a window is never read from the wrong bucket).
 */
export const ANALYTICS_CACHE_BUCKET_MS = 60_000

interface CacheEntry {
  expiresAt: number
  promise: Promise<unknown>
}

const entries = new Map<string, CacheEntry>()

/**
 * Cache key. Every dimension that changes the answer is part of it — in
 * particular the caller's own member id when a non-admin is scoped to
 * themselves, so a member never receives an admin-wide result (or another
 * member's) from the cache.
 *
 * `from`/`to` are the *bucketed* window ends: a rolling "last 30 days" window
 * moves with every request, so the raw timestamps would miss on every call. The
 * query still runs with the exact window; a hit means the caller gets rows read
 * up to one bucket ago, which the insert-time invalidation clears.
 */
export function analyticsCacheKey(parts: {
  workspaceId?: string
  projectId?: string | null
  /** `undefined` = every member (admin / platform scope). */
  userId?: string
  from: Date
  to: Date
  shape: string
}): string {
  const scope = parts.projectId
    ? `project:${parts.projectId}`
    : parts.workspaceId
      ? `workspace:${parts.workspaceId}`
      : 'platform'
  const member = parts.userId ? `member:${parts.userId}` : 'all'
  return `${scope}|${member}|${bucket(parts.from)}|${bucket(parts.to)}|${parts.shape}`
}

/** Floor a timestamp to `ANALYTICS_CACHE_BUCKET_MS` so rolling windows share a key. */
function bucket(date: Date): number {
  return Math.floor(date.getTime() / ANALYTICS_CACHE_BUCKET_MS)
}

/**
 * Run `fn` once per key per TTL. Concurrent callers share the in-flight
 * promise; a rejection is evicted immediately so the next request retries
 * instead of serving the error for a minute.
 */
export function withAnalyticsCache<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const now = Date.now()
  const hit = entries.get(key)
  if (hit && hit.expiresAt > now) return hit.promise as Promise<T>

  const promise = fn()
  const entry: CacheEntry = { expiresAt: now + ttlMs, promise }
  entries.set(key, entry)
  promise.catch(() => {
    if (entries.get(key) === entry) entries.delete(key)
  })
  return promise
}

/**
 * Drop every cached shape for one workspace (or project). Called from the
 * usage-event insert point, so a fresh event is visible on the next open
 * without waiting out the TTL.
 */
export function invalidateAnalyticsCache(scope: {
  workspaceId?: string
  projectId?: string | null
}): void {
  if (scope.workspaceId) expire((key) => key.startsWith(`workspace:${scope.workspaceId}|`))
  if (scope.projectId) expire((key) => key.startsWith(`project:${scope.projectId}|`))
}

/** Test seam: forget everything. */
export function clearAnalyticsCache(): void {
  entries.clear()
  swrLocal.clear()
  swrInflight.clear()
}

// ============================================================================
// Stale-while-revalidate, shared across API pods (platform admin analytics)
// ============================================================================

/**
 * The platform admin panels scan a month of `tool_call_logs`, `usage_events`
 * and `chat_messages` (tens of GB in production), so a cold answer takes 10–50 s.
 * The keyed cache above only helped the pod that computed it: production runs
 * two API pods, and the five-minute bucket rolled the key over, so a repeat
 * request still waited the full scan about half the time.
 *
 * This cache keeps the last answer in Redis (one copy for every pod) and serves
 * it at once. An answer older than `freshMs` is still returned straight away,
 * and one refresh starts in the background (one pod at a time, through a Redis
 * lock); only a key that has never been computed, or is older than
 * `maxStaleMs`, makes the caller wait. Without Redis (desktop, tests) the same
 * rules run per process.
 *
 * Values travel through JSON, so this is for answers that are sent as JSON
 * anyway (a route's response body), not for objects whose Dates or Maps a
 * caller relies on.
 */
export interface SwrRedis {
  get(key: string): Promise<string | null>
  /** `SET key value PX ttlMs [NX]`; resolves `'OK'` when written, `null` when NX lost. */
  set(key: string, value: string, px: 'PX', ttlMs: number, nx?: 'NX'): Promise<unknown>
  del(key: string): Promise<unknown>
}

interface SwrEntry {
  value: unknown
  computedAt: number
}

const swrLocal = new Map<string, SwrEntry>()
const swrInflight = new Map<string, Promise<unknown>>()
const SWR_PREFIX = 'analytics:swr:'
const SWR_LOCK_PREFIX = 'analytics:swr-lock:'
const SWR_LOCK_MS = 5 * 60_000
const SWR_REDIS_TIMEOUT_MS = 500

let swrRedisOverride: SwrRedis | null | undefined

/** Test seam: swap the Redis client (`null` forces per-process). */
export function _setAnalyticsSwrRedisForTests(redis: SwrRedis | null | undefined): void {
  swrRedisOverride = redis
}

function swrRedis(): SwrRedis | null {
  if (swrRedisOverride !== undefined) return swrRedisOverride
  const redis = getSharedRedis()
  if (!redis) return null
  return {
    get: (key) => redis.get(key),
    set: (key, value, px, ttlMs, nx) => (nx ? redis.set(key, value, px, ttlMs, nx) : redis.set(key, value, px, ttlMs)),
    del: (key) => redis.del(key),
  }
}

/** A Redis call that never holds a request up: slow or failing reads count as a miss. */
async function bounded<T>(op: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      op,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SWR_REDIS_TIMEOUT_MS)
      }),
    ])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readSwr(key: string): Promise<SwrEntry | null> {
  const local = swrLocal.get(key) ?? null
  const redis = swrRedis()
  if (!redis) return local
  const raw = await bounded(redis.get(SWR_PREFIX + key))
  if (!raw) return local
  let remote: SwrEntry
  try {
    const parsed = JSON.parse(raw) as { v: unknown; at: number }
    remote = { value: parsed.v, computedAt: parsed.at }
  } catch {
    return local
  }
  if (local && local.computedAt >= remote.computedAt) return local
  swrLocal.set(key, remote)
  return remote
}

function refreshSwr<T>(key: string, maxStaleMs: number, fn: () => Promise<T>): Promise<T> {
  const running = swrInflight.get(key)
  if (running) return running as Promise<T>
  const promise = (async () => {
    const value = await fn()
    // Round-trip through JSON so a local hit and a Redis hit hand back the same shape.
    const json = JSON.stringify(value)
    const entry = { value: JSON.parse(json) as T, computedAt: Date.now() }
    swrLocal.set(key, entry)
    const redis = swrRedis()
    if (redis) {
      await bounded(redis.set(SWR_PREFIX + key, JSON.stringify({ v: entry.value, at: entry.computedAt }), 'PX', maxStaleMs))
    }
    return entry.value
  })()
  swrInflight.set(key, promise)
  promise
    .finally(() => {
      if (swrInflight.get(key) === promise) swrInflight.delete(key)
    })
    .catch(() => {})
  return promise
}

/** Start a background refresh unless another pod (or this one) already is. */
async function revalidateSwr<T>(key: string, maxStaleMs: number, fn: () => Promise<T>): Promise<void> {
  if (swrInflight.has(key)) return
  const redis = swrRedis()
  if (redis) {
    const got = await bounded(redis.set(SWR_LOCK_PREFIX + key, '1', 'PX', SWR_LOCK_MS, 'NX'))
    if (got !== 'OK') return
  }
  refreshSwr(key, maxStaleMs, fn)
    .catch((error) => {
      console.warn(`[analytics-cache] background refresh failed for ${key}:`, error?.message ?? error)
    })
    .finally(() => {
      if (redis) void bounded(redis.del(SWR_LOCK_PREFIX + key))
    })
}

/**
 * Serve `key` from the shared cache, refreshing it in the background once it
 * is older than `freshMs`. A caller only waits when there is no answer at all,
 * or the one there is older than `maxStaleMs`. A failed load is never stored.
 */
export async function withStaleWhileRevalidate<T>(
  key: string,
  options: { freshMs: number; maxStaleMs: number },
  fn: () => Promise<T>,
): Promise<T> {
  const entry = await readSwr(key)
  const age = entry ? Date.now() - entry.computedAt : Infinity
  if (entry && age < options.freshMs) return entry.value as T
  if (entry && age < options.maxStaleMs) {
    void revalidateSwr(key, options.maxStaleMs, fn)
    return entry.value as T
  }
  return refreshSwr(key, options.maxStaleMs, fn)
}

export const ANALYTICS_CACHE_DEFAULT_TTL_MS = DEFAULT_TTL_MS

function expire(match: (key: string) => boolean): void {
  for (const key of [...entries.keys()]) {
    if (match(key)) entries.delete(key)
  }
}
