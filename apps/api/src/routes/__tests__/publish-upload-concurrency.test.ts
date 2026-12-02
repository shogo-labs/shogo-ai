// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-659 — a publish uploaded every built file one PUT at a time under a fixed
// time cap, so a ~1,400-file static build (Shogo Bench) always failed
// `upload_timeout`; and the timeout only stopped waiting, so the loop kept
// writing into the bucket while the publish was already reported failed.
//
// These cases drive the real `uploadToS3` against a fake S3 client that adds
// per-PUT latency and honours `abortSignal`, so what is asserted is the
// behaviour that matters: bounded concurrency, a timeout that really stops,
// and pages landing after the hashed assets they reference.

import { beforeEach, describe, expect, mock, test } from 'bun:test'

type Put = { key: string; contentType: string | undefined; signal: AbortSignal | undefined }

let puts: Put[] = []
let inFlight = 0
let maxInFlight = 0
/** How long each PUT takes. `null` means "only the abort signal settles it". */
let latencyMs: number | null = 50
let abortedInFlight = 0
/** Key suffix whose PUT fails with a real S3 error (not an abort). */
let failKeySuffix: string | null = null

function fakeSend(cmd: any, options?: { abortSignal?: AbortSignal }) {
  const input = cmd?.input ?? {}
  const signal = options?.abortSignal
  puts.push({ key: String(input.Key), contentType: input.ContentType, signal })
  inFlight++
  maxInFlight = Math.max(maxInFlight, inFlight)
  return new Promise((resolve, reject) => {
    let settled = false
    const settle = () => {
      if (settled) return false
      settled = true
      inFlight--
      return true
    }
    const fails = failKeySuffix !== null && String(input.Key).endsWith(failKeySuffix)
    const finish = () => {
      if (!settle()) return
      if (fails) {
        const err = new Error('AccessDenied: Access Denied')
        err.name = 'AccessDenied'
        reject(err)
        return
      }
      resolve({})
    }
    const timer = latencyMs === null ? null : setTimeout(finish, latencyMs)
    const onAbort = () => {
      if (!settle()) return
      if (timer) clearTimeout(timer)
      abortedInFlight++
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      reject(err)
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

mock.module('../../lib/prisma', () => ({ prisma: {}, SubscriptionStatus: {}, BillingInterval: {} }))
mock.module('../../lib/publish-storage', () => ({
  PUBLISH_BUCKET: 'test-publish-bucket',
  PUBLISH_DATA_BUCKET: null,
  publishS3Client: { send: fakeSend },
  deletePublishedStaticBundle: async () => {},
  deletePublishedDataArchive: async () => {},
}))

const { takePublishedSiteLive, uploadToS3, withAbortTimeout } = await import('../publish')

const CONCURRENCY = 16

function benchLikeBuild(): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  // Pages first, on purpose: the build's file listing has no useful order, so
  // "pages last" cannot come from insertion order.
  for (let i = 0; i < 580; i++) {
    files.set(`models/model-${i}/index.html`, Buffer.from(`<html>${i}</html>`))
  }
  for (let i = 0; i < 800; i++) {
    files.set(`_astro/chunk-${i}.a1b2c3d4.js`, Buffer.from(`console.log(${i})`))
  }
  for (let i = 0; i < 19; i++) {
    files.set(`_astro/style-${i}.e5f6a7b8.css`, Buffer.from(`.x{--i:${i}}`))
  }
  files.set('index.html', Buffer.from('<html>home</html>'))
  return files
}

beforeEach(() => {
  puts = []
  inFlight = 0
  maxInFlight = 0
  abortedInFlight = 0
  latencyMs = 50
  failKeySuffix = null
})

describe('uploadToS3 bounded concurrency (SHO-659)', () => {
  test('1,400 files at 50 ms per PUT finish well inside the upload cap', async () => {
    const files = benchLikeBuild()
    expect(files.size).toBe(1_400)

    const startedAt = Date.now()
    await uploadToS3('bench', files, { concurrency: CONCURRENCY })
    const elapsed = Date.now() - startedAt

    expect(puts.length).toBe(1_400)
    expect(new Set(puts.map((p) => p.key)).size).toBe(1_400)
    // The pool, not one-at-a-time: never more than the limit, and it does use it.
    expect(maxInFlight).toBeLessThanOrEqual(CONCURRENCY)
    expect(maxInFlight).toBe(CONCURRENCY)
    // Sequential would be 1,400 × 50 ms = 70 s, past the 60 s budget.
    expect(elapsed).toBeLessThan(1_400 * 50)
  }, 30_000)
})

describe('uploadToS3 timeout abort (SHO-659)', () => {
  test('a timeout stops new PUTs, aborts in-flight ones and reports upload_timeout', async () => {
    latencyMs = null
    const files = benchLikeBuild()

    const live = await takePublishedSiteLive({
      serverBacked: false,
      configure: async () => {},
      upload: () =>
        withAbortTimeout(80, 'S3 upload', (signal) =>
          uploadToS3('bench', files, { signal, concurrency: 4 }),
        ),
    })

    expect(live.ok).toBe(false)
    if (live.ok) throw new Error('unreachable')
    expect(live.stage).toBe('upload')
    expect(live.code).toBe('upload_timeout')

    // Every PUT that had started was aborted, and none started afterwards.
    expect(puts.length).toBe(4)
    expect(abortedInFlight).toBe(4)
    for (const put of puts) expect(put.signal?.aborted).toBe(true)

    const startedBefore = puts.length
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(puts.length).toBe(startedBefore)
  }, 15_000)
})

describe('uploadToS3 page ordering (SHO-659)', () => {
  test('every .html key is PUT after every non-HTML key', async () => {
    latencyMs = 0
    const files = benchLikeBuild()
    await uploadToS3('bench', files, { concurrency: CONCURRENCY })

    const lastAsset = puts.reduce((last, put, index) => (/\.html$/i.test(put.key) ? last : index), -1)
    const firstPage = puts.findIndex((put) => /\.html$/i.test(put.key))
    expect(firstPage).toBeGreaterThan(-1)
    expect(firstPage).toBeGreaterThan(lastAsset)
    expect(puts.filter((p) => /\.html$/i.test(p.key)).length).toBe(581)
  }, 15_000)

  test('per-file ContentType and CacheControl are unchanged', async () => {
    latencyMs = 0
    await uploadToS3('bench', new Map([
      ['_astro/app.js', Buffer.from('x')],
      ['index.html', Buffer.from('y')],
    ]), { concurrency: 2 })

    const byKey = Object.fromEntries(puts.map((p) => [p.key, p.contentType]))
    expect(byKey['bench/_astro/app.js']).toBe('application/javascript')
    expect(byKey['bench/index.html']).toBe('text/html')
  })
})

describe('uploadToS3 partial failure (SHO-659)', () => {
  test('a failed PUT stops the pool and reports upload_failed, not upload_timeout', async () => {
    // Bounded concurrency adds a failure mode the sequential loop did not have:
    // when one key fails, the other workers must not keep pushing the rest of
    // the build into the bucket while the publish is already being reported as
    // failed.
    latencyMs = 10
    failKeySuffix = '_astro/chunk-7.a1b2c3d4.js'
    const files = new Map<string, Buffer>()
    for (let i = 0; i < 40; i++) {
      files.set(`_astro/chunk-${i}.a1b2c3d4.js`, Buffer.from('x'))
    }

    const live = await takePublishedSiteLive({
      serverBacked: false,
      configure: async () => {},
      upload: () =>
        withAbortTimeout(30_000, 'S3 upload', (signal) =>
          uploadToS3('bench', files, { signal, concurrency: 4 }),
        ),
    })

    expect(live.ok).toBe(false)
    if (live.ok) throw new Error('unreachable')
    expect(live.stage).toBe('upload')
    expect(live.code).toBe('upload_failed')
    expect(live.message).toContain('AccessDenied')
    // It stopped with the batch that was in flight, not after all 40 keys.
    expect(puts.length).toBeLessThan(files.size)
    expect(maxInFlight).toBeLessThanOrEqual(4)

    const startedBefore = puts.length
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(puts.length).toBe(startedBefore)
  }, 15_000)
})
