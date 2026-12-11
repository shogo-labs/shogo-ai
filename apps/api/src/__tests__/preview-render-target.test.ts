// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The preview render proxy resolves a project's target once per TTL, not per
 * request (PERF-22). A published app polled every few seconds re-ran the
 * project lookup, home-region pin and runtime resolve — about 11 queries — on
 * every call.
 *
 * Run: bun test apps/api/src/__tests__/preview-render-target.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { createRenderTargetResolver } from '../lib/preview-render-target'
import { TtlCache } from '../lib/ttl-cache'

function harness(over: Partial<{ exists: boolean; k8s: boolean; resolveFails: boolean }> = {}) {
  const calls = { exists: 0, pin: 0, resolve: 0 }
  let clock = 1_000
  let url = 'http://runtime-a:8080'
  const resolver = createRenderTargetResolver<string>(
    {
      projectExists: async () => { calls.exists++; return over.exists ?? true },
      isKubernetes: () => over.k8s ?? true,
      resolveUrl: async () => {
        calls.resolve++
        if (over.resolveFails) throw new Error('booting')
        return url
      },
      notFound: () => 'not_found',
      notSupportedLocally: () => 'not_supported_locally',
      starting: () => 'pod_starting',
    },
    { ttlMs: 15_000, now: () => clock },
  )
  const pin = (answer: string | null = null) => async () => { calls.pin++; return answer }
  return {
    resolver, calls, pin,
    advance: (ms: number) => { clock += ms },
    moveRuntime: (next: string) => { url = next },
  }
}

describe('preview render target (PERF-22)', () => {
  test('a poller hitting the same app every 2 s resolves once per 15 s, not per request', async () => {
    const h = harness()
    for (let i = 0; i < 7; i++) {
      expect(await h.resolver.resolve('p1', h.pin())).toEqual({ kind: 'target', url: 'http://runtime-a:8080' })
      h.advance(2_000)
    }
    expect(h.calls).toEqual({ exists: 1, pin: 1, resolve: 1 })
    h.advance(2_000) // 16 s after the first resolve: expired
    await h.resolver.resolve('p1', h.pin())
    expect(h.calls).toEqual({ exists: 2, pin: 2, resolve: 2 })
  })

  test('invalidate re-resolves on the next request, so a moved runtime is followed', async () => {
    const h = harness()
    await h.resolver.resolve('p1', h.pin())
    h.moveRuntime('http://runtime-b:8080')
    h.resolver.invalidate('p1')
    expect(await h.resolver.resolve('p1', h.pin())).toEqual({ kind: 'target', url: 'http://runtime-b:8080' })
    expect(h.calls.resolve).toBe(2)
  })

  test('nothing but a full success is cached', async () => {
    const missing = harness({ exists: false })
    expect(await missing.resolver.resolve('p1', missing.pin())).toEqual({ kind: 'response', response: 'not_found' })
    await missing.resolver.resolve('p1', missing.pin())
    expect(missing.calls.exists).toBe(2)

    const local = harness({ k8s: false })
    expect(await local.resolver.resolve('p1', local.pin())).toEqual({ kind: 'response', response: 'not_supported_locally' })

    const foreign = harness()
    expect(await foreign.resolver.resolve('p1', foreign.pin('proxied-to-eu'))).toEqual({ kind: 'response', response: 'proxied-to-eu' })
    await foreign.resolver.resolve('p1', foreign.pin('proxied-to-eu'))
    expect(foreign.calls.pin).toBe(2)
    expect(foreign.calls.resolve).toBe(0)

    const booting = harness({ resolveFails: true })
    expect(await booting.resolver.resolve('p1', booting.pin())).toEqual({ kind: 'response', response: 'pod_starting' })
    await booting.resolver.resolve('p1', booting.pin())
    expect(booting.calls.resolve).toBe(2)
  })

  test('projects are cached independently', async () => {
    const h = harness()
    await h.resolver.resolve('p1', h.pin())
    await h.resolver.resolve('p2', h.pin())
    await h.resolver.resolve('p1', h.pin())
    expect(h.calls.resolve).toBe(2)
  })
})

describe('TtlCache', () => {
  test('evicts the oldest entry at capacity', () => {
    const cache = new TtlCache<number>(60_000, 2, () => 0)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('c', 3)
    expect([cache.get('a'), cache.get('b'), cache.get('c'), cache.size]).toEqual([undefined, 2, 3, 2])
  })
})
