// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-743 AC4 — the metal fleet's capacity reaches the e2e probe.
 *
 * The classifier (SHO-136, SHO-742) can only call a red project-boot run
 * `environment:` when a probe proves the platform was degraded. Staging's host
 * carried 45 assigned runtimes against a warm pool of 6 with 336 suspended
 * snapshots and 1.13 TB of cache on a 77 % disk, so every project-boot spec
 * timed out while the cluster looked healthy and the run was filed `product:`.
 *
 * The summariser is unit-tested in `lib/__tests__/metal-capacity.test.ts`. This
 * is the WIRING: it hits the two internal routes over HTTP, because a `capacity`
 * block that a route stops returning is exactly the regression the probe cannot
 * see (the summariser would still be green while the endpoint dropped it).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { _setMetalWarmPoolController } from '../lib/metal-warm-pool-controller'
import { metalRoutes } from '../routes/metal'

const TOKEN = 'qa-sho743-internal-token'

/** The host from the card: 45 assigned against a pool of 6, 77 % disk, 1.13 TB cache. */
const SATURATED_HOST = {
  hostId: 'latitude-dal-1',
  region: 'us',
  arch: 'x64',
  capacity: { poolSize: 6, memMiB: 4096, vcpus: 2 },
  load: { available: 7, assigned: 45, suspended: 336, active: 45 },
  disk: { usedPct: 76.76, cacheBytes: 1_130_000_000_000, localCount: 336 },
  live: true,
}

const HEALTHY_HOST = {
  hostId: 'latitude-dal-2',
  region: 'us',
  arch: 'x64',
  capacity: { poolSize: 6, memMiB: 4096, vcpus: 2 },
  load: { available: 3, assigned: 3, suspended: 4, active: 3 },
  disk: { usedPct: 31, cacheBytes: 90_000_000_000, localCount: 4 },
  live: true,
}

/**
 * The controller slice the two routes read. `/status` is this replica's view
 * (`hosts.detail`); `/fleet` is every live host (`hosts`).
 */
function stubController(detail: unknown[], fleet: unknown[]) {
  return {
    getStatus: () => ({
      hosts: { total: detail.length, live: detail.length, detail },
      projects: 43,
      stats: { coldMiss: 27, cacheHit: 574 },
      config: {},
    }),
    getFleetStatus: async () => ({ hosts: fleet, stats: {}, config: {} }),
  } as any
}

const get = async (path: string, token: string | null = TOKEN) => {
  const app = metalRoutes()
  const res = await app.request(path, token ? { headers: { authorization: `Bearer ${token}` } } : undefined)
  return { status: res.status, body: (await res.json()) as any }
}

describe('SHO-743 AC4 — the metal capacity probe fields on the internal routes', () => {
  let prevToken: string | undefined

  beforeEach(() => {
    prevToken = process.env.METAL_REGISTER_TOKEN
    process.env.METAL_REGISTER_TOKEN = TOKEN
    _setMetalWarmPoolController(stubController([SATURATED_HOST], [SATURATED_HOST]))
  })
  afterEach(() => {
    _setMetalWarmPoolController(null)
    if (prevToken === undefined) delete process.env.METAL_REGISTER_TOKEN
    else process.env.METAL_REGISTER_TOKEN = prevToken
  })

  it('/status carries every field the probe reads, and calls the staging host saturated', async () => {
    const { status, body } = await get('/status')
    expect(status).toBe(200)
    expect(body.capacity).toEqual({
      hosts: 1,
      poolSize: 6,
      assigned: 45,
      suspended: 336,
      cacheBytes: 1_130_000_000_000,
      diskUsedPct: 76.76,
      saturated: true,
      reasons: [expect.stringContaining('45 runtimes assigned against a warm pool of 6')],
    })
  })

  it('/fleet carries the same block, from the fleet’s live hosts', async () => {
    const { status, body } = await get('/fleet')
    expect(status).toBe(200)
    expect(body.capacity).toMatchObject({ hosts: 1, poolSize: 6, assigned: 45, saturated: true })
  })

  it('a host inside its pool and under the disk watermark is NOT saturated', async () => {
    // The blind spot must not swallow real reds: a healthy fleet has to read
    // healthy, or `environment:` becomes as meaningless as `product:` was.
    _setMetalWarmPoolController(stubController([HEALTHY_HOST], [HEALTHY_HOST]))
    for (const path of ['/status', '/fleet']) {
      const { body } = await get(path)
      expect(body.capacity).toMatchObject({ hosts: 1, assigned: 3, diskUsedPct: 31, saturated: false, reasons: [] })
    }
  })

  it('no metal fleet reporting is "no data", never a breach', async () => {
    // A knative-only deployment must not be called `environment:`.
    _setMetalWarmPoolController(stubController([], []))
    for (const path of ['/status', '/fleet']) {
      const { body } = await get(path)
      expect(body.capacity).toMatchObject({ hosts: 0, assigned: 0, saturated: false, reasons: [] })
    }
  })

  it('both routes stay behind the internal token', async () => {
    for (const path of ['/status', '/fleet']) {
      expect((await get(path, null)).status).toBe(401)
      expect((await get(path, 'not-the-token')).status).toBe(401)
    }
  })
})

describe('SHO-743 AC3 — the teardown failures the alerts read are still exported', () => {
  // A counter that is renamed or dropped is a teardown that goes invisible
  // again; the ops alert rules key on these names, not on the log text.
  const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8')

  it('the controller counts a destroy a host did not confirm', () => {
    expect(read('lib/metal-warm-pool-controller.ts')).toContain("meter.createCounter('metal.runtime.destroy_failures'")
  })

  it('the reaper counts a reap apart from a reap that failed', () => {
    const audit = read('lib/metal-runtime-audit.ts')
    expect(audit).toContain("meter.createCounter('metal.orphan.reaped'")
    expect(audit).toContain("meter.createCounter('metal.orphan.reap_failed'")
    // The old name is gone: a dashboard reading it would now read a flat zero.
    expect(audit).not.toContain("meter.createCounter('metal.runtime.orphans_destroyed'")
  })
})
