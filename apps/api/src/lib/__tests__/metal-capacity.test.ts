// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-743 §C — the metal capacity numbers the hosted-e2e probe reads.
 *
 * Staging's one metal host carried 45 assigned runtimes against a warm pool of
 * 6, 336 suspended snapshots and 1.13 TB of cache on a 77 % disk. Every
 * project-boot spec reded while the k8s probe (node disk, warm pool, api
 * health) saw nothing wrong, so the run was filed `product:`. These are the
 * figures that let the classifier say `environment:` instead.
 */

import { describe, expect, it } from 'bun:test'
import {
  METAL_PROBE_DISK_PCT,
  metalCapacityFromFleet,
  metalCapacityFromStatus,
  summariseMetalCapacity,
} from '../metal-capacity'

/** The staging host from the card, 2026-12-25 08:45Z. */
const STAGING_HOST = {
  capacity: { poolSize: 6 },
  load: { available: 7, assigned: 45, suspended: 336 },
  disk: { usedPct: 76.76, cacheBytes: 1.13 * 1e12, localCount: 336 },
}

describe('summariseMetalCapacity', () => {
  it('calls a host with more runtimes than its warm pool saturated, and says why', () => {
    const probe = summariseMetalCapacity([STAGING_HOST])
    expect(probe).toMatchObject({
      hosts: 1,
      poolSize: 6,
      assigned: 45,
      suspended: 336,
      saturated: true,
    })
    expect(probe.cacheBytes).toBe(1.13 * 1e12)
    expect(probe.diskUsedPct).toBe(76.76)
    expect(probe.reasons).toHaveLength(1)
    expect(probe.reasons[0]).toContain('45 runtimes assigned against a warm pool of 6 on 1 host')
  })

  it('calls a host at the GC disk watermark saturated', () => {
    const probe = summariseMetalCapacity([
      { capacity: { poolSize: 6 }, load: { assigned: 3 }, disk: { usedPct: METAL_PROBE_DISK_PCT } },
    ])
    expect(probe.saturated).toBe(true)
    expect(probe.reasons.join(' ')).toContain(`cache disk at ${METAL_PROBE_DISK_PCT}%`)
  })

  it('leaves a host inside its pool and under the disk watermark alone', () => {
    const probe = summariseMetalCapacity([
      { capacity: { poolSize: 6 }, load: { assigned: 4, suspended: 12 }, disk: { usedPct: 40 } },
      { capacity: { poolSize: 6 }, load: { assigned: 2, suspended: 3 }, disk: { usedPct: 61 } },
    ])
    expect(probe).toMatchObject({ hosts: 2, poolSize: 6, assigned: 6, suspended: 15, diskUsedPct: 61 })
    expect(probe.saturated).toBe(false)
    expect(probe.reasons).toEqual([])
  })

  it('reports an empty fleet as no evidence, never as saturated', () => {
    // A knative-only deployment has no metal fleet; calling that `environment:`
    // would hide real product reds.
    expect(summariseMetalCapacity([])).toMatchObject({ hosts: 0, saturated: false, reasons: [] })
    expect(summariseMetalCapacity(undefined)).toMatchObject({ hosts: 0, saturated: false })
  })

  it('reads the two route shapes the probe can hit', () => {
    expect(metalCapacityFromFleet({ hosts: [STAGING_HOST] }).assigned).toBe(45)
    expect(metalCapacityFromStatus({ hosts: { detail: [STAGING_HOST] } }).assigned).toBe(45)
    expect(metalCapacityFromFleet(undefined).hosts).toBe(0)
    expect(metalCapacityFromStatus({}).hosts).toBe(0)
  })
})
