// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The API half of the identity guard (SHO-699): two fake runtimes that swap
 * behind one URL.
 *
 * The contract under test: the caller gets bytes from the runtime it addressed,
 * or a retryable failure — never the foreign runtime's body. A misroute drops
 * the body, invalidates the cached URL, re-resolves once and retries once for an
 * idempotent method.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import {
  RUNTIME_FOR_HEADER,
  RUNTIME_MISROUTED_CODE,
  RUNTIME_MISROUTED_STATUS,
} from '@shogo/shared-runtime/runtime-identity'
import {
  RuntimeMisroutedError,
  isRuntimeMisrouteRefusal,
  isRuntimeMisroutedError,
  judgeRuntimeResponse,
  runtimeFetch,
  setRuntimeUrlInvalidator,
} from '../runtime-fetch'

interface FakeRuntime {
  key: string
  body: string
  /** Answer 421 to every request, like an image that carries the guard. */
  refuse?: boolean
  /** Stamp this key on the response instead of the one asked for. */
  stampAs?: string
  /** Omit the stamp entirely (an image older than the guard). */
  unstamped?: boolean
}

let urls: string[] = []
let calls: Array<{ url: string; header: string | null }> = []
let invalidated: string[] = []
let runtimes = new Map<string, FakeRuntime>()
const originalFetch = global.fetch

/** Serve each URL from whichever fake runtime currently "owns" it. */
function installFakeNetwork(): void {
  global.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const header = new Headers(init?.headers).get(RUNTIME_FOR_HEADER)
    calls.push({ url, header })
    const rt = runtimes.get(url)
    if (!rt) return new Response('no such runtime', { status: 502 })
    if (rt.refuse) {
      return new Response(JSON.stringify({ error: { code: RUNTIME_MISROUTED_CODE } }), {
        status: RUNTIME_MISROUTED_STATUS,
        headers: { 'content-type': 'application/json', [RUNTIME_FOR_HEADER]: rt.key },
      })
    }
    const headers: Record<string, string> = {}
    if (!rt.unstamped) headers[RUNTIME_FOR_HEADER] = rt.stampAs ?? rt.key
    return new Response(rt.body, { status: 200, headers })
  }) as any
}

beforeEach(() => {
  urls = []
  calls = []
  invalidated = []
  runtimes = new Map()
  setRuntimeUrlInvalidator((key) => {
    invalidated.push(key)
  })
  installFakeNetwork()
})

afterEach(() => {
  global.fetch = originalFetch
  setRuntimeUrlInvalidator(null)
})

describe('judgeRuntimeResponse', () => {
  test('accepts a response stamped with the key we asked for', async () => {
    const res = new Response('ok', { headers: { [RUNTIME_FOR_HEADER]: 'ws:proj:a' } })
    expect(await judgeRuntimeResponse(res, 'ws:proj:a')).toEqual({ misrouted: false })
  })

  test('accepts a response with no stamp (pre-guard runtime image)', async () => {
    const res = new Response('ok')
    expect(await judgeRuntimeResponse(res, 'ws:proj:a')).toEqual({ misrouted: false })
  })

  test('flags a 421 runtime_misrouted', async () => {
    const res = new Response(JSON.stringify({ error: { code: RUNTIME_MISROUTED_CODE } }), {
      status: RUNTIME_MISROUTED_STATUS,
      headers: { [RUNTIME_FOR_HEADER]: 'ws:proj:b' },
    })
    expect(await judgeRuntimeResponse(res, 'ws:proj:a')).toEqual({
      misrouted: true,
      servedKey: 'ws:proj:b',
      reason: 'status',
    })
  })

  test('flags a 200 answered by a different runtime', async () => {
    const res = new Response('<html>someone else</html>', {
      headers: { [RUNTIME_FOR_HEADER]: 'ws:proj:b' },
    })
    expect(await judgeRuntimeResponse(res, 'ws:proj:a')).toEqual({
      misrouted: true,
      servedKey: 'ws:proj:b',
      reason: 'stamp',
    })
  })
})

describe('runtimeFetch', () => {
  test('sends the identity header and returns our own runtime body', async () => {
    runtimes.set('http://runtime-a/', { key: 'ws:proj:a', body: 'A' })
    const res = await runtimeFetch({
      runtimeKey: 'ws:proj:a',
      resolve: async () => 'http://runtime-a/',
    })
    expect(await res.text()).toBe('A')
    expect(calls[0].header).toBe('ws:proj:a')
    expect(invalidated).toEqual([])
  })

  test('two runtimes swap behind one URL: the caller gets its own, after one re-resolve', async () => {
    // The URL the API holds was re-used by project B (the incident's shape).
    runtimes.set('http://shared/', { key: 'ws:proj:b', body: 'B', refuse: true })
    runtimes.set('http://runtime-a/', { key: 'ws:proj:a', body: 'A' })
    let resolved = 0
    const res = await runtimeFetch({
      runtimeKey: 'ws:proj:a',
      resolve: async () => {
        resolved++
        // The second resolution finds A's real runtime.
        return resolved === 1 ? 'http://shared/' : 'http://runtime-a/'
      },
    })
    expect(await res.text()).toBe('A')
    expect(resolved).toBe(2)
    expect(invalidated).toEqual(['ws:proj:a'])
  })

  test('a 200 stamped by a different runtime is refused, never returned', async () => {
    runtimes.set('http://shared/', { key: 'ws:proj:b', body: 'B' })
    runtimes.set('http://runtime-a/', { key: 'ws:proj:a', body: 'A' })
    let resolved = 0
    const res = await runtimeFetch({
      runtimeKey: 'ws:proj:a',
      resolve: async () => (++resolved === 1 ? 'http://shared/' : 'http://runtime-a/'),
    })
    expect(await res.text()).toBe('A')
    expect(invalidated).toEqual(['ws:proj:a'])
  })

  test('still misrouted after the re-resolve → throws, and the foreign body is dropped', async () => {
    runtimes.set('http://shared/', { key: 'ws:proj:b', body: 'B' })
    await expect(
      runtimeFetch({ runtimeKey: 'ws:proj:a', resolve: async () => 'http://shared/' }),
    ).rejects.toBeInstanceOf(RuntimeMisroutedError)
    // Two attempts (first + one retry after invalidation), then it gives up.
    expect(calls.length).toBe(2)
    expect(invalidated).toEqual(['ws:proj:a', 'ws:proj:a'])
  })

  test('a non-idempotent method is not retried: the caller gets the refusal', async () => {
    runtimes.set('http://shared/', { key: 'ws:proj:b', body: 'B', refuse: true })
    await expect(
      runtimeFetch({
        runtimeKey: 'ws:proj:a',
        init: { method: 'POST', body: '{}' },
        resolve: async () => 'http://shared/',
      }),
    ).rejects.toBeInstanceOf(RuntimeMisroutedError)
    expect(calls.length).toBe(1)
  })

  test('an unstamped answer is accepted (older runtime images)', async () => {
    runtimes.set('http://runtime-a/', { key: 'ws:proj:a', body: 'A', unstamped: true })
    const res = await runtimeFetch({
      runtimeKey: 'ws:proj:a',
      resolve: async () => 'http://runtime-a/',
    })
    expect(await res.text()).toBe('A')
  })

  test('a target that names its runtime is guarded, and corrected on a swap', async () => {
    runtimes.set('http://shared/', { key: 'ws:proj:b', body: 'B' })
    runtimes.set('http://runtime-a/', { key: 'ws:proj:a', body: 'A' })
    let resolved = 0
    const res = await runtimeFetch({
      // The key comes from the same resolution that produced the URL.
      resolve: async () => {
        resolved++
        return resolved === 1
          ? { url: 'http://shared/', runtimeKey: 'ws:proj:a' }
          : { url: 'http://runtime-a/', runtimeKey: 'ws:proj:a' }
      },
    })
    expect(await res.text()).toBe('A')
    expect(calls[0].header).toBe('ws:proj:a')
  })

  test('with an explicit null key it sends no header and returns what answers (pre-guard target)', async () => {
    // A desktop-hosted runtime the API did not boot, or a resolver that only
    // knows a URL: the caller says so with `runtimeKey: null` and the call must
    // behave exactly as it did before the guard.
    runtimes.set('http://unknown/', { key: 'ws:proj:b', body: 'B' })
    const res = await runtimeFetch({ runtimeKey: null, resolve: async () => 'http://unknown/' })
    expect(await res.text()).toBe('B')
    expect(calls[0].header).toBeNull()
    expect(invalidated).toEqual([])
  })

  test('a call that names no runtime at all is refused before it goes out', async () => {
    // The one thing that must never happen silently: an unguarded runtime call
    // nobody declared. TypeScript catches it; this is the JS/cast path.
    runtimes.set('http://unknown/', { key: 'ws:proj:b', body: 'B' })
    await expect(
      runtimeFetch({ resolve: async () => 'http://unknown/' } as any),
    ).rejects.toThrow(/needs a runtimeKey/)
    expect(calls.length).toBe(0)
  })

  test('a caller-supplied header cannot override the identity we send', async () => {
    runtimes.set('http://runtime-a/', { key: 'ws:proj:a', body: 'A' })
    await runtimeFetch({
      runtimeKey: 'ws:proj:a',
      init: { headers: { [RUNTIME_FOR_HEADER]: 'ws:proj:b' } },
      resolve: async () => 'http://runtime-a/',
    })
    expect(calls[0].header).toBe('ws:proj:a')
  })
})

/**
 * The two shapes a runtime uses to say "this call is not for me" (SHO-699 §D).
 *
 * The chat routes act on this predicate, so it has to be narrow: a 401 that is
 * a genuine auth problem of a correctly-addressed call must NOT be read as a
 * misroute (the chat would re-resolve forever instead of reporting it), and a
 * 200 must never be.
 */
describe('isRuntimeMisrouteRefusal', () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })

  test('reads the guard refusal, with or without a code in the body', async () => {
    expect(
      await isRuntimeMisrouteRefusal(json(RUNTIME_MISROUTED_STATUS, { error: { code: RUNTIME_MISROUTED_CODE } })),
    ).toBe(true)
    expect(await isRuntimeMisrouteRefusal(new Response('', { status: 421 }))).toBe(true)
  })

  test('reads the 401 an older image answers a foreign token with', async () => {
    expect(
      await isRuntimeMisrouteRefusal(
        json(401, {
          error: 'Unauthorized — missing or invalid runtime token',
          code: 'auth_mismatch',
          tokenScope: 'wrt_v1_4c8530e9',
          apiVerdict: 'not_checked',
        }),
      ),
    ).toBe(true)
  })

  test('leaves every other answer alone', async () => {
    // A 401 for another reason is the caller's to report, not a routing fault.
    expect(await isRuntimeMisrouteRefusal(new Response('Unauthorized', { status: 401 }))).toBe(false)
    expect(await isRuntimeMisrouteRefusal(json(401, { error: 'nope' }))).toBe(false)
    expect(await isRuntimeMisrouteRefusal(json(500, { code: 'auth_mismatch' }))).toBe(false)
    expect(await isRuntimeMisrouteRefusal(json(200, { ok: true }))).toBe(false)
  })

  test('does not consume the body it inspects', async () => {
    // The route still reads the refusal for its log line.
    const response = json(401, { code: 'auth_mismatch' })
    await isRuntimeMisrouteRefusal(response)
    expect(await response.text()).toContain('auth_mismatch')
  })

  test('isRuntimeMisroutedError only matches the guard error', () => {
    expect(isRuntimeMisroutedError(new RuntimeMisroutedError('ws:proj:a', 'ws:proj:b', 'test'))).toBe(true)
    expect(isRuntimeMisroutedError(new Error('ECONNRESET'))).toBe(false)
    expect(isRuntimeMisroutedError(undefined)).toBe(false)
  })
})
