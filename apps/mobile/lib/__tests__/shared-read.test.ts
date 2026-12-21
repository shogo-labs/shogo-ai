// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `sharedRead` collapses concurrent duplicate reads onto one request (SHO-705).
 *
 * At 6× CPU + Slow 4G, two hooks that ask for the same boot resource mount far
 * enough apart that the SDK client's 100 ms window misses the second, so each
 * paid its own round trip. The shared layer keeps one in-flight promise for the
 * request's whole duration — but never serves a resolved answer unless a TTL is
 * asked for, so a mutation is never shadowed by a stale cache.
 *
 * Run: cd apps/mobile && bun test lib/__tests__/shared-read.test.ts
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  _resetSharedReadForTests,
  invalidateSharedRead,
  invalidateSharedReadPrefix,
  sharedRead,
} from '../shared-read'

beforeEach(() => _resetSharedReadForTests())

describe('sharedRead', () => {
  test('two concurrent callers share one in-flight request', async () => {
    let calls = 0
    let settle: (v: string) => void = () => {}
    const load = () => {
      calls += 1
      return new Promise<string>((resolve) => (settle = resolve))
    }

    const a = sharedRead('k', load)
    const b = sharedRead('k', load)
    expect(calls).toBe(1)

    settle('answer')
    expect(await a).toBe('answer')
    expect(await b).toBe('answer')
    expect(calls).toBe(1)
  })

  test('different keys are independent', async () => {
    let calls = 0
    const load = (v: string) => async () => {
      calls += 1
      return v
    }
    await Promise.all([sharedRead('a', load('a')), sharedRead('b', load('b'))])
    expect(calls).toBe(2)
  })

  test('without a TTL a resolved answer is not served — a later read refetches', async () => {
    let calls = 0
    const load = async () => {
      calls += 1
      return calls
    }
    expect(await sharedRead('k', load)).toBe(1)
    expect(await sharedRead('k', load)).toBe(2)
    expect(calls).toBe(2)
  })

  test('with a TTL a resolved answer serves until it expires', async () => {
    let calls = 0
    const load = async () => {
      calls += 1
      return calls
    }
    expect(await sharedRead('k', load, 1_000)).toBe(1)
    expect(await sharedRead('k', load, 1_000)).toBe(1)
    expect(calls).toBe(1)
    invalidateSharedRead('k')
    expect(await sharedRead('k', load, 1_000)).toBe(2)
  })

  test('a failed request clears the in-flight slot so a retry can run', async () => {
    let calls = 0
    const load = async () => {
      calls += 1
      if (calls === 1) throw new Error('boom')
      return 'ok'
    }
    await expect(sharedRead('k', load)).rejects.toThrow('boom')
    expect(await sharedRead('k', load)).toBe('ok')
    expect(calls).toBe(2)
  })

  test('invalidateSharedReadPrefix forgets every key under it', async () => {
    let savedCalls = 0
    const loadSaved = async () => {
      savedCalls += 1
      return savedCalls
    }
    expect(await sharedRead('saved:ws-1', loadSaved, 1_000)).toBe(1)
    expect(await sharedRead('saved:ws-2', loadSaved, 1_000)).toBe(2)
    invalidateSharedReadPrefix('saved:')
    expect(await sharedRead('saved:ws-1', loadSaved, 1_000)).toBe(3)
  })
})
