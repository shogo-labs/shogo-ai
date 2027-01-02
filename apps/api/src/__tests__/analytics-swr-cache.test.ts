// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The platform admin analytics answer from a stale-while-revalidate cache that
 * every API pod shares through Redis.
 *
 * Production runs two API pods and a cold admin panel scans tens of GB, so the
 * properties that matter are: a second pod reuses the first pod's answer, a
 * stale answer comes back at once while exactly one background refresh runs,
 * only a missing or too-old answer makes the caller wait, and a failed load is
 * never stored (nor does it throw away the last good answer).
 *
 *   bun test apps/api/src/__tests__/analytics-swr-cache.test.ts
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  _setAnalyticsSwrRedisForTests,
  clearAnalyticsCache,
  withStaleWhileRevalidate,
  type SwrRedis,
} from '../lib/analytics-cache'

const T0 = new Date('2026-12-11T12:00:00Z').getTime()
const MIN = 60_000
const opts = { freshMs: 5 * MIN, maxStaleMs: 60 * MIN }

/** Enough of Redis for GET / SET [PX] [NX] / DEL, with expiry on the pinned clock. */
function fakeRedis(): SwrRedis & { store: Map<string, { value: string; expiresAt: number }> } {
  const store = new Map<string, { value: string; expiresAt: number }>()
  const live = (key: string) => {
    const hit = store.get(key)
    if (hit && hit.expiresAt <= Date.now()) store.delete(key)
    return store.get(key)
  }
  return {
    store,
    async get(key) {
      return live(key)?.value ?? null
    },
    async set(key, value, _px, ttlMs, nx) {
      if (nx && live(key)) return null
      store.set(key, { value, expiresAt: Date.now() + ttlMs })
      return 'OK'
    },
    async del(key) {
      store.delete(key)
      return 1
    },
  }
}

/** Let background promises (refresh + Redis writes) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

let redis: ReturnType<typeof fakeRedis>

beforeEach(() => {
  setSystemTime(new Date(T0))
  redis = fakeRedis()
  _setAnalyticsSwrRedisForTests(redis)
  clearAnalyticsCache()
})

afterEach(() => {
  setSystemTime()
  _setAnalyticsSwrRedisForTests(undefined)
  clearAnalyticsCache()
})

describe('withStaleWhileRevalidate', () => {
  test('another pod reuses the answer through Redis instead of scanning again', async () => {
    let runs = 0
    const load = async () => ({ answer: ++runs })

    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    await settle()

    // A second pod: same Redis, empty process memory.
    clearAnalyticsCache()
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    expect(runs).toBe(1)
  })

  test('a stale answer is returned at once and one background refresh replaces it', async () => {
    let runs = 0
    let release: () => void = () => {}
    const load = async () => {
      runs += 1
      if (runs > 1) await new Promise<void>((resolve) => { release = resolve })
      return { answer: runs }
    }

    await withStaleWhileRevalidate('k', opts, load)
    await settle()
    setSystemTime(new Date(T0 + 10 * MIN))

    // Stale: both callers get the old answer without waiting on the slow refresh.
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    await settle()
    expect(runs).toBe(2)

    release()
    await settle()
    await settle()
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 2 })
    expect(runs).toBe(2)
  })

  test('a refresh another pod holds the lock for is not started twice', async () => {
    let runs = 0
    const load = async () => ({ answer: ++runs })

    await withStaleWhileRevalidate('k', opts, load)
    await settle()
    setSystemTime(new Date(T0 + 10 * MIN))
    await redis.set('analytics:swr-lock:k', '1', 'PX', 5 * MIN)

    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    await settle()
    expect(runs).toBe(1)
  })

  test('an answer older than maxStale makes the caller wait for a fresh one', async () => {
    let runs = 0
    const load = async () => ({ answer: ++runs })

    await withStaleWhileRevalidate('k', opts, load)
    await settle()
    setSystemTime(new Date(T0 + 61 * MIN))

    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 2 })
  })

  test('a failed first load is not stored, so the next request retries', async () => {
    let runs = 0
    const load = async () => {
      runs += 1
      if (runs === 1) throw new Error('boom')
      return { answer: runs }
    }

    await expect(withStaleWhileRevalidate('k', opts, load)).rejects.toThrow('boom')
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 2 })
  })

  test('a failed background refresh keeps serving the last good answer', async () => {
    let runs = 0
    const load = async () => {
      runs += 1
      if (runs === 2) throw new Error('boom')
      return { answer: runs }
    }

    await withStaleWhileRevalidate('k', opts, load)
    await settle()
    setSystemTime(new Date(T0 + 10 * MIN))

    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    await settle()
    await settle()
    expect(runs).toBe(2)
    // The lock was released, so the next stale read tries again and succeeds.
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    await settle()
    await settle()
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 3 })
  })

  test('without Redis the same rules run per process', async () => {
    _setAnalyticsSwrRedisForTests(null)
    let runs = 0
    const load = async () => ({ answer: ++runs })

    await withStaleWhileRevalidate('k', opts, load)
    expect(await withStaleWhileRevalidate('k', opts, load)).toEqual({ answer: 1 })
    expect(runs).toBe(1)
  })
})
