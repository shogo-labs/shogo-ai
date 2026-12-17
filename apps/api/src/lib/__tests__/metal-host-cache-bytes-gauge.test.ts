// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * `metal.host.cache_local_bytes`.
 *
 * The fleet keeps every suspended project's snapshot on local NVMe, and
 * `metal.host.cache_local_count` says how many — not how much disk they hold.
 * A per-snapshot constant does not exist (the mem image is sparse after balloon
 * reclaim, and the data drive is sparse too), so disk headroom had to be
 * *fitted* from a `disk_free_bytes` slope, which decays the moment GC evictions
 * keep pace with new suspends. These bytes are the exact evictable figure per
 * host, so a capacity rule needs no constant at all.
 *
 * The meter provider must be installed BEFORE the controller module loads (OTel
 * meters do not retro-delegate), hence the dynamic import of a distinct module
 * instance in a file of its own — the shared `metal-warm-pool-controller.test.ts`
 * imports the controller statically and therefore cannot observe meters.
 */

import { describe, expect, test } from 'bun:test'
import { metrics } from '@opentelemetry/api'
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
const provider = new MeterProvider({
  readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })],
})
metrics.setGlobalMeterProvider(provider)

const { registerMetalHost } = await import('../metal-warm-pool-controller?cache-bytes-gauge')

interface Point {
  attributes: Record<string, unknown>
  value: number
}

async function points(name: string, hostId: string): Promise<Point[]> {
  await provider.forceFlush()
  const latest = exporter.getMetrics().at(-1)
  if (!latest) return []
  return latest.scopeMetrics
    .flatMap((sm) => sm.metrics)
    .filter((m) => m.descriptor.name === name)
    .flatMap((m) => m.dataPoints as unknown as Point[])
    .filter((p) => p.attributes.host_id === hostId)
}

const GB = 1024 ** 3

function registration(hostId: string, extra: Record<string, unknown> = {}) {
  return {
    hostId,
    meshIp: '10.100.0.9',
    agentPort: 9900,
    region: 'us',
    arch: 'x64',
    capacity: { poolSize: 4, memMiB: 4096, vcpus: 4 },
    load: { available: 1, assigned: 2, suspended: 0 },
    disk: { totalBytes: 7.7e12, freeBytes: 1.4e12, usedPct: 80, cacheBytes: 742 * 3 * GB, localCount: 742 },
    ...extra,
  } as any
}

describe('metal.host.cache_local_bytes gauge', () => {
  test('emits the reported cache bytes per host_id, labelled by region and arch', async () => {
    registerMetalHost(registration('cachebytes-a'))
    const bytes = await points('metal.host.cache_local_bytes', 'cachebytes-a')
    expect(bytes).toHaveLength(1)
    expect(bytes[0].value).toBe(742 * 3 * GB)
    expect(bytes[0].attributes.region).toBe('us')
    expect(bytes[0].attributes.arch).toBe('x64')
    // ...beside the count it belongs to, not instead of it.
    const count = await points('metal.host.cache_local_count', 'cachebytes-a')
    expect(count).toHaveLength(1)
    expect(count[0].value).toBe(742)
  })

  test('a host that reports no disk produces no series and no error', async () => {
    const { disk: _omit, ...noDisk } = registration('cachebytes-nodisk')
    expect(() => registerMetalHost(noDisk)).not.toThrow()
    expect(await points('metal.host.cache_local_bytes', 'cachebytes-nodisk')).toEqual([])
    // ...while the series that host does report is unaffected.
    expect(await points('metal.host.up', 'cachebytes-nodisk')).toHaveLength(1)
  })

  test('an empty cache reads as 0 bytes, not as "no data"', async () => {
    registerMetalHost(
      registration('cachebytes-empty', {
        disk: { totalBytes: 7.7e12, freeBytes: 7.7e12, usedPct: 0, cacheBytes: 0, localCount: 0 },
      }),
    )
    const bytes = await points('metal.host.cache_local_bytes', 'cachebytes-empty')
    expect(bytes).toHaveLength(1)
    expect(bytes[0].value).toBe(0)
  })
})
