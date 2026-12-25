// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * A metal host's capacity as the hosted-e2e capacity probe needs it (SHO-743).
 *
 * The e2e classifier (SHO-136, SHO-742) can only call a red run `environment:`
 * when a probe proves the platform was degraded. Its k8s probe sees node disk,
 * the warm pool and the api health — none of which describes the METAL fleet.
 * Staging's host ran 45 runtimes assigned against a warm pool of 6 with 336
 * suspended snapshots and 1.13 TB of cache on a 77 % disk, so every
 * project-boot spec timed out while the cluster looked healthy and the run was
 * filed as `product:`.
 *
 * The field names here are the contract handed to SHO-742:
 *
 *   hosts         live metal hosts this control plane can see
 *   poolSize      the host's configured warm pool (max across hosts)
 *   assigned      microVMs currently running
 *   suspended     suspended (snapshotted) runtimes cached on the host
 *   cacheBytes    bytes those snapshots occupy
 *   diskUsedPct   worst host's cache-disk usage
 *   saturated     true when the fleet could not carry a boot
 *   reasons       one human-readable line per breach, for the annotation
 *
 * `saturated` is deliberately narrow: more runtimes assigned than the warm pool
 * was sized for, or a cache disk at the GC watermark. An empty fleet reports
 * `hosts: 0` and `saturated: false` — "no evidence" is the caller's to interpret,
 * never silently "healthy" and never a false `environment:` on a deployment that
 * has no metal fleet at all.
 */

export interface MetalCapacityHostInput {
  capacity?: { poolSize?: number }
  load?: { assigned?: number; suspended?: number; active?: number }
  disk?: { usedPct?: number; cacheBytes?: number; localCount?: number }
}

export interface MetalCapacityProbe {
  hosts: number
  poolSize: number
  assigned: number
  suspended: number
  cacheBytes: number
  diskUsedPct: number
  saturated: boolean
  reasons: string[]
}

/**
 * Cache-disk usage at which a metal host is shedding. The host's own GC starts
 * at METAL_DISK_HIGH_PCT (85) — a lower threshold here would call a working
 * host degraded.
 */
export const METAL_PROBE_DISK_PCT = Math.max(
  1,
  parseInt(process.env.METAL_PROBE_DISK_PCT || '85', 10) || 85,
)

function total(hosts: MetalCapacityHostInput[], pick: (h: MetalCapacityHostInput) => number | undefined): number {
  return hosts.reduce((sum, h) => sum + (pick(h) ?? 0), 0)
}

/** Summarise the live fleet's capacity. Pure. */
export function summariseMetalCapacity(hosts: MetalCapacityHostInput[] | undefined): MetalCapacityProbe {
  const live = hosts ?? []
  const poolSize = live.reduce((max, h) => Math.max(max, h.capacity?.poolSize ?? 0), 0)
  const assigned = total(live, (h) => h.load?.assigned)
  const suspended = total(live, (h) => h.load?.suspended)
  const cacheBytes = total(live, (h) => h.disk?.cacheBytes)
  const diskUsedPct = live.reduce((max, h) => Math.max(max, h.disk?.usedPct ?? 0), 0)

  const reasons: string[] = []
  const poolCapacity = poolSize * live.length
  if (poolCapacity > 0 && assigned > poolCapacity) {
    reasons.push(
      `${assigned} runtimes assigned against a warm pool of ${poolSize} on ${live.length} host(s) — ` +
        'every boot queues behind a pool that was sized for a fraction of them',
    )
  }
  if (diskUsedPct >= METAL_PROBE_DISK_PCT) {
    reasons.push(`metal cache disk at ${diskUsedPct}% (>= ${METAL_PROBE_DISK_PCT}%)`)
  }

  return {
    hosts: live.length,
    poolSize,
    assigned,
    suspended,
    cacheBytes,
    diskUsedPct,
    saturated: reasons.length > 0,
    reasons,
  }
}

/** `GET /api/internal/metal/fleet` — `hosts` is the live host list itself. */
export function metalCapacityFromFleet(fleet: { hosts?: MetalCapacityHostInput[] } | undefined): MetalCapacityProbe {
  return summariseMetalCapacity(fleet?.hosts)
}

/** `GET /api/internal/metal/status` — this replica's view, under `hosts.detail`. */
export function metalCapacityFromStatus(status: {
  hosts?: { detail?: MetalCapacityHostInput[] }
} | undefined): MetalCapacityProbe {
  return summariseMetalCapacity(status?.hosts?.detail)
}
