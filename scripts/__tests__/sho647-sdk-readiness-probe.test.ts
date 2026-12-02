// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Readiness probe for a release SDK pin (SHO-647).
 *
 * On v2.7.0 the probe said "published" the moment `@shogo-ai/sdk/2.7.0`'s
 * version document answered 200, while `sdk-2.7.0.tgz` still 404'd and
 * `@shogo-ai/{cli,agent,voice}@2.7.0` did not exist. The image build's
 * `bun install` then failed and every prod job after it was skipped.
 *
 * So "ready" has to mean installable:
 *   1. the version document is 200,
 *   2. its `dist.tarball` downloads (200),
 *   3. every exactly-pinned `@shogo-ai/*` dependency is ready by the same rule.
 *
 * A fake `fetchFn` drives the real rule; nothing here touches the network.
 *
 *   bun test scripts/__tests__/sho647-sdk-readiness-probe.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { registryReadiness, waitForPublishedVersion, type RegistryFetch } from '../materialize-runtime-template.ts'

const REG = 'https://registry.npmjs.org'

interface StubOptions {
  /** `pkg@version` -> what the version document answers. */
  docs?: Record<string, 'ok' | 'missing' | 'no-tarball'>
  /** `pkg@version` -> the tarball's status. */
  tarballs?: Record<string, number>
  /** `pkg@version` -> the tarball URL to name (defaults to the real npm shape). */
  tarballUrls?: Record<string, string>
  /** `pkg@version` -> exact `@shogo-ai/*` deps the document declares. */
  deps?: Record<string, Record<string, string>>
  /** HEAD answers this instead of the tarball status (a CDN that refuses HEAD). */
  headStatus?: number
}

/** A fake registry. Returns the fetch and a log of `<METHOD> <url>`. */
function stubFetch(opts: StubOptions = {}): { fetchFn: RegistryFetch; calls: string[] } {
  const calls: string[] = []
  const fetchFn: RegistryFetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const path = decodeURIComponent(new URL(url).pathname)
    calls.push(`${method} ${path}`)
    const tarball = path.match(/^\/(@[^/]+)\/([^/]+)\/-\/(.+)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/)
    if (tarball) {
      const key = `${tarball[1]}/${tarball[2]}@${tarball[4]}`
      const status = method === 'HEAD' && opts.headStatus ? opts.headStatus : (opts.tarballs?.[key] ?? 200)
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => ({}),
      }
    }
    const doc = path.match(/^\/(@[^/]+)\/([^/]+)\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/?$/)
    if (!doc) return { ok: false, status: 404, json: async () => ({}) }
    const name = `${doc[1]}/${doc[2]}`
    const version = doc[3]
    const key = `${name}@${version}`
    const shape = opts.docs?.[key] ?? 'missing'
    if (shape === 'missing') return { ok: false, status: 404, json: async () => ({}) }
    const body: Record<string, unknown> = { name, version }
    if (shape === 'ok') {
      body.dist = {
        tarball: opts.tarballUrls?.[key] ?? `${REG}/${name}/-/${doc[2]}-${version}.tgz`,
      }
    }
    if (opts.deps?.[key]) body.dependencies = opts.deps[key]
    return { ok: true, status: 200, json: async () => body }
  }
  return { fetchFn, calls }
}

const instantSleep = () => Promise.resolve()

describe('registryReadiness', () => {
  test('a version document with a downloadable tarball is ready on the first probe', async () => {
    const { fetchFn, calls } = stubFetch({ docs: { '@shogo-ai/sdk@2.7.0': 'ok' } })
    await expect(registryReadiness('@shogo-ai/sdk', '2.7.0', fetchFn)).resolves.toEqual({
      ready: true,
      missing: [],
    })
    // Document, then the tarball, then done — no dependency walk to nowhere.
    expect(calls).toHaveLength(2)
  })

  test('a tarball that 404s is not ready, and says which tarball', async () => {
    const { fetchFn } = stubFetch({
      docs: { '@shogo-ai/sdk@2.7.0': 'ok' },
      tarballs: { '@shogo-ai/sdk@2.7.0': 404 },
    })
    expect(await registryReadiness('@shogo-ai/sdk', '2.7.0', fetchFn)).toEqual({
      ready: false,
      missing: ['@shogo-ai/sdk@2.7.0 tarball 404'],
    })
  })

  test('a CDN that refuses HEAD still resolves via a ranged GET', async () => {
    const { fetchFn, calls } = stubFetch({
      docs: { '@shogo-ai/voice@2.7.0': 'ok' },
      headStatus: 405,
    })
    expect((await registryReadiness('@shogo-ai/voice', '2.7.0', fetchFn)).ready).toBe(true)
    expect(calls.filter((c) => c.includes('.tgz'))).toEqual([
      'HEAD /@shogo-ai/voice/-/voice-2.7.0.tgz',
      'GET /@shogo-ai/voice/-/voice-2.7.0.tgz',
    ])
  })

  test('a document without a tarball URL is not ready', async () => {
    const { fetchFn } = stubFetch({ docs: { '@shogo-ai/sdk@2.7.0': 'no-tarball' } })
    expect(await registryReadiness('@shogo-ai/sdk', '2.7.0', fetchFn)).toEqual({
      ready: false,
      missing: ['@shogo-ai/sdk@2.7.0 has no dist.tarball'],
    })
  })

  test('an exactly-pinned @shogo-ai/* dependency has to be ready too', async () => {
    const { fetchFn } = stubFetch({
      docs: { '@shogo-ai/sdk@2.7.0': 'ok', '@shogo-ai/voice@2.7.0': 'missing' },
      deps: { '@shogo-ai/sdk@2.7.0': { '@shogo-ai/voice': '2.7.0' } },
    })
    const report = await registryReadiness('@shogo-ai/sdk', '2.7.0', fetchFn)
    expect(report.ready).toBe(false)
    expect(report.missing).toContain('@shogo-ai/voice@2.7.0 version document 404')
  })

  test('non-@shogo-ai and ranged deps are not probed, and a cycle terminates', async () => {
    const { fetchFn } = stubFetch({
      docs: { '@shogo-ai/core@2.7.0': 'ok' },
      deps: {
        '@shogo-ai/core@2.7.0': {
          ai: '>=6.0.0',
          // A range is resolved at install time, so there is no exact version
          // to probe — and probing it would be a false negative.
          '@shogo-ai/voice': '^2.7.0',
        },
      },
    })
    expect((await registryReadiness('@shogo-ai/core', '2.7.0', fetchFn)).ready).toBe(true)
  })
})

describe('waitForPublishedVersion readiness (SHO-647 acceptance)', () => {
  test('keeps polling while the version doc is 200 but the tarball is 404', async () => {
    // The v2.7.0 shape: the document is live, the tarball is ~40s behind it.
    let tarballStatus = 404
    let probes = 0
    const { fetchFn } = stubFetch({ docs: { '@shogo-ai/sdk@2.7.0': 'ok' } })
    const flaky: RegistryFetch = async (url, init) => {
      if (url.includes('.tgz')) probes++
      if (url.includes('.tgz') && tarballStatus === 404) {
        return { ok: false, status: 404, json: async () => ({}) }
      }
      return fetchFn(url, init)
    }

    const waiting = waitForPublishedVersion('@shogo-ai/sdk', '2.7.0', {
      fetchFn: flaky,
      sleep: async () => {
        tarballStatus = 200
      },
      pollIntervalMs: 1,
      timeoutMs: 10_000,
    })
    await expect(waiting).resolves.toMatchObject({ name: '@shogo-ai/sdk', version: '2.7.0', attempts: 2 })
    expect(probes).toBeGreaterThanOrEqual(2)
  })

  test('a document + tarball at 200 resolves on the first probe with no extra sleeps', async () => {
    const { fetchFn } = stubFetch({
      docs: {
        '@shogo-ai/sdk@2.7.0': 'ok',
        '@shogo-ai/core@2.7.0': 'ok',
        '@shogo-ai/voice@2.7.0': 'ok',
      },
      deps: {
        '@shogo-ai/sdk@2.7.0': {
          '@shogo-ai/core': '2.7.0',
          '@shogo-ai/voice': '2.7.0',
        },
      },
    })
    let slept = 0
    const res = await waitForPublishedVersion('@shogo-ai/sdk', '2.7.0', {
      fetchFn,
      sleep: async () => {
        slept++
      },
      pollIntervalMs: 1,
      timeoutMs: 10_000,
    })
    expect(res.attempts).toBe(1)
    expect(slept).toBe(0)
  })

  test('on timeout the error names the package that is still missing', async () => {
    // SDK fully installable; its @shogo-ai/voice dependency never published.
    const { fetchFn } = stubFetch({
      docs: { '@shogo-ai/sdk@2.7.0': 'ok' },
      deps: { '@shogo-ai/sdk@2.7.0': { '@shogo-ai/voice': '2.7.0' } },
    })
    await expect(
      waitForPublishedVersion('@shogo-ai/sdk', '2.7.0', {
        fetchFn,
        sleep: instantSleep,
        timeoutMs: 0,
      }),
    ).rejects.toThrow(/never served @shogo-ai\/sdk@2\.7\.0 within 0s[\s\S]*@shogo-ai\/voice@2\.7\.0/)
  })

  test('an injected boolean probe still works (older callers)', async () => {
    let calls = 0
    const res = await waitForPublishedVersion('@shogo-ai/sdk', '2.7.0', {
      probe: async () => ++calls >= 2,
      sleep: instantSleep,
      pollIntervalMs: 1,
    })
    expect(res.attempts).toBe(2)
  })
})
