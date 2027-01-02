// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Metal Warm Pool Controller — the control-plane (apps/api) side of the
 * cloud-agnostic Firecracker substrate (see the Cloud Firecracker snapshots
 * plan). It is the `metal` analog of warm-pool-controller.ts (Knative pods).
 *
 * Unlike those two, the pool lives OFF-cluster on bare-metal hosts (Latitude.sh
 * pilot) reached over the WireGuard mesh. Each host runs apps/metal-agent, which:
 *   - announces itself here on a heartbeat (POST /api/internal/metal/register),
 *   - owns its local Firecracker warm pool + per-project suspend/restore,
 *   - resolves POST {meshIp}:{agentPort}/assign to a mesh-routable runtime URL
 *     (resume-from-snapshot on a hit, else claim+assign a warm microVM).
 *
 * So this controller does NOT boot or snapshot anything itself — it is a router:
 * pick a live host with capacity (sticky per project so a project keeps hitting
 * the host that holds its hot/durable snapshot), call /assign, surface the URL,
 * and record snapshot hit-rate / wake-latency metrics mirroring `warm_pool.*`.
 *
 * getMetalProjectUrl throws on any miss/host failure; resolveProjectPodUrl
 * treats metal as best-effort and falls back to the Knative path, so this is
 * safe to roll out behind the per-project flag.
 */

import { trace, SpanStatusCode, metrics } from '@opentelemetry/api'
import { buildProjectEnv, buildPublishedProjectEnv } from './runtime/build-project-env'
import { buildWorkspaceEnv } from './runtime/build-workspace-env'
import { workspaceRuntimeKey, publishedRuntimeKey } from './runtime-key'
import { workspaceRuntimeMembers } from './runtime/workspace-runtime-members'
import {
  getMetalPlacementRegistry,
  type HostScalars,
  type MetalPlacementRegistry,
  type RootDiskScalars,
  type RootfsRejectedReport,
  type StagedRootfsReport,
} from './metal-placement-registry'
import type { ResizeOutcome } from './substrate/types'
import { idleDirective, idlePolicyConfig, type IdleDirective, type IdleTier } from './metal-idle-policy'
import { reportWake } from './wake-capture'
import {
  admitWorkspaceRuntime,
  isWorkspaceBudgetEnabled,
  loadWorkspaceBudgetMiB,
  runtimeKeyProjectId,
  type BudgetNotice,
} from './workspace-compute-budget'

/**
 * The controller keys every runtime by an opaque string — see `runtime-key.ts`,
 * which is the single source of the convention (the API's proxied calls name
 * runtimes with the same keys, SHO-699). Re-exported so every existing importer
 * keeps working.
 */
export { workspaceRuntimeKey, publishedRuntimeKey }

/**
 * Parse a Kubernetes-style storage quantity into MiB, for the workspace-drive
 * size sent to a host (SHO-349). Accepts `40Gi`/`40G`/`40960Mi`/bare numbers
 * (MiB). `undefined` for anything unparseable so the host keeps its own size
 * rather than being handed a garbage number.
 */
export function diskStringToMiB(disk: string | undefined): number | undefined {
  if (!disk) return undefined
  const m = /^\s*(\d+(?:\.\d+)?)\s*([KMGTPE]i?)?\s*$/i.exec(disk)
  if (!m) return undefined
  const value = Number(m[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = (m[2] ?? 'Mi').toLowerCase()
  const factors: Record<string, number> = {
    '': 1, mi: 1, ki: 1 / 1024, gi: 1024, ti: 1024 ** 2, pi: 1024 ** 3,
    k: 1000 / (1024 * 1024), m: 1e6 / (1024 * 1024), g: 1e9 / (1024 * 1024),
    t: 1e12 / (1024 * 1024),
  }
  const factor = factors[unit]
  if (factor === undefined) return undefined
  return Math.round(value * factor)
}

const tracer = trace.getTracer('shogo-metal-pool')
const meter = metrics.getMeter('shogo-metal-pool')

const assignmentsCounter = meter.createCounter('metal.assignments', {
  description: 'Metal /assign resolutions, labelled by mode (assigned|resumed) and source (local|store|none)',
})
const coldMissCounter = meter.createCounter('metal.cold_miss', {
  description: 'Metal assigns that were a fresh claim (no snapshot to resume) — the cold-start denominator for hit-rate',
})
const reusedCounter = meter.createCounter('metal.reused', {
  description: 'Metal /assign resolutions that re-attached an ALREADY-RUNNING VM (no boot, no resume) — a warm hit, NOT a cold miss',
})
const urlCacheHitCounter = meter.createCounter('metal.url_cache_hit', {
  description: 'getMetalProjectUrl calls served from the short-TTL resolved-URL cache without calling the host /assign',
})
const hostErrorCounter = meter.createCounter('metal.host_errors', {
  description: 'Metal host /assign call failures (network/5xx), labelled by reason',
})
const agentRetryCounter = meter.createCounter('metal.agent_restart_retry', {
  description: 'Control calls retried across a node-agent restart (retry / recovered / gave_up)',
})
const noHostCounter = meter.createCounter('metal.no_host', {
  description: 'getMetalProjectUrl calls with no live host available (falls back to Knative)',
})
const destroyFailureCounter = meter.createCounter('metal.runtime.destroy_failures', {
  description:
    'Teardowns a host did not confirm, labelled by phase (project|published|workspace). The delete still ' +
    'answers success, so this climbing while nothing else does is the leak SHO-743 traced: a microVM left ' +
    'assigned to a workspace or project that no longer exists.',
})
const hostIdCollisionCounter = meter.createCounter('metal.host.id_collisions', {
  description:
    'Host heartbeats rejected because the hostId is already held by a DIFFERENT meshIp — two ' +
    'node-agents sharing one METAL_HOST_ID, which would otherwise merge two hosts into one series',
})
const wakeLatency = meter.createHistogram('metal.wake_latency_ms', {
  description: 'Host-reported restore→ready latency for a resumed project (VM restore + /health only; see metal.wake_total_ms)',
  unit: 'ms',
})
const wakeTotal = meter.createHistogram('metal.wake_total_ms', {
  description:
    'Wall time the API spent resolving a non-cached runtime (lease, placement, env, budget, host /assign), labelled by mode (reused|resumed|assigned|assign_timeout|failed), source and stale_reason',
  unit: 'ms',
})
const wakePhase = meter.createHistogram('metal.wake_phase_ms', {
  description: 'Per-phase wall time of a runtime wake; api.* phases run in the API, host.* phases on the metal host',
  unit: 'ms',
})
const timeToReady = meter.createHistogram('metal.time_to_ready_ms', {
  description:
    'What the user waited: first resolve attempt to a usable runtime URL, across the 30s /assign retries. ' +
    'Labelled by path (resumed|assigned|reused|after_timeout), host_id and region',
  unit: 'ms',
})
const repoHydrateCounter = meter.createCounter('metal.repo_hydrate', {
  description:
    'Assign-time git history restores by mode: foreground (open waited), deferred (open returned on the ' +
    "source's .git, history swapped in later), none (no durable repo), failed",
})
const repoHydrateBytes = meter.createHistogram('metal.repo_hydrate_bytes', {
  description: 'Bytes of git history a fresh assign had to download',
  unit: 'By',
})

// --- Per-host fleet gauges (SigNoz) ------------------------------------------
// The counters above cover the ROUTER path (assign/wake/errors). These observable
// gauges surface the live STATE of each metal host from its heartbeat — warm-pool
// depth, in-use VMs, disk pressure, and (critically) the live firecracker-process
// count so a recurrence of the churn leak is caught fleet-wide instead of by SSH.
// Every gauge is labelled by {host_id, region, arch}. Heartbeats round-robin
// across API replicas, so a host may be observed by more than one replica within
// its TTL — dashboards/alerts should aggregate with `max by (host_id)`.
const hostUpGauge = meter.createObservableGauge('metal.host.up', {
  description: '1 while a metal host has heartbeat within TTL (absent series = host gone)',
})
const hostAvailableGauge = meter.createObservableGauge('metal.host.available', {
  description: 'Warm (idle, ready) microVMs on a metal host',
})
const hostAssignedGauge = meter.createObservableGauge('metal.host.assigned', {
  description: 'Assigned (in-use) microVMs on a metal host',
})
const hostSuspendedGauge = meter.createObservableGauge('metal.host.suspended', {
  description: 'Suspended (snapshotted) projects cached on a metal host',
})
const hostFcProcsGauge = meter.createObservableGauge('metal.host.fc_procs', {
  description: 'Live firecracker processes on a metal host — should track available+assigned; a growing gap is the churn process-leak fingerprint',
})
const hostPoolSizeGauge = meter.createObservableGauge('metal.host.pool_size', {
  description: 'Configured WARM-POOL target on a metal host (idle pre-booted VMs; NOT total capacity)',
})
const hostUtilGauge = meter.createObservableGauge('metal.host.util_pct', {
  description: 'assigned/MAX_VMS_PER_HOST utilization percent on a metal host (burst scale-up trigger basis)',
})
const hostDiskUsedGauge = meter.createObservableGauge('metal.host.disk_used_pct', {
  description: 'NVMe cache disk used percent on a metal host',
})
const hostDiskFreeGauge = meter.createObservableGauge('metal.host.disk_free_bytes', {
  description: 'NVMe free bytes on a metal host',
  unit: 'By',
})
const hostCacheCountGauge = meter.createObservableGauge('metal.host.cache_local_count', {
  description: 'Locally cached suspended-project snapshots on a metal host',
})
// The BYTES behind that count. The count cannot be turned into disk pressure —
// snapshot footprint drifts with guest RAM sizing and balloon reclaim — so
// headroom could only be fitted from a free-bytes slope, which decays the
// moment evictions pick up. This is the exact evictable figure per host, and
// absent on agents that do not report it (a zero would read as "empty cache").
const hostCacheBytesGauge = meter.createObservableGauge('metal.host.cache_local_bytes', {
  description: 'NVMe bytes held by the local cache of suspended-project snapshots on a metal host',
  unit: 'By',
})
// ROOT filesystem, where the docker runtime images pile up. The NVMe gauges
// above never described it, so a host could sit at 100% and fail every update
// with nobody paged (dal-2, 2026-10-31). Absent for agents that do not report it.
const hostRootDiskUsedGauge = meter.createObservableGauge('metal.host.root_disk_used_pct', {
  description: 'ROOT filesystem used percent on a metal host (docker runtime images live here)',
})
const hostRootDiskFreeGauge = meter.createObservableGauge('metal.host.root_disk_free_bytes', {
  description: 'ROOT filesystem free bytes on a metal host',
  unit: 'By',
})
// Per-VM /30 consumption. A host has 16384 tap slots and nothing degrades as they
// fill — until the last one goes and every /assign there fails, which is how the
// July US-region outage started. The node-agent GC reclaims leaked devices, so
// this only climbs if the leak outruns it: the one leading indicator for that
// failure, and it exists nowhere else (the agent's local /metrics needs SSH).
const hostTapsInUseGauge = meter.createObservableGauge('metal.host.taps_in_use', {
  description: 'Tap devices (one /30 each) occupied on a metal host',
})
const hostTapUsedPctGauge = meter.createObservableGauge('metal.host.tap_used_pct', {
  description: 'Percent of a metal host tap/address-space capacity in use (100% = no new VMs)',
})
// Assigned-set decomposition by liveness class (see MetalHostRegistration.load.
// liveness). These sum to metal.host.assigned and answer "of the N running VMs,
// how many have real users vs an agent turn vs are just in the idle tail" — the
// signal that separates true demand from open-tab churn. Absent on old agents /
// pre-rootfs-rebuild guests, so a missing series means "not reporting yet".
const hostAppActiveGauge = meter.createObservableGauge('metal.host.app_active', {
  description: 'Assigned microVMs serving end-user APP traffic (/api/*) within the activity window',
})
const hostAgentActiveGauge = meter.createObservableGauge('metal.host.agent_active', {
  description: 'Assigned microVMs with an AGENT chat turn in flight at the last activity poll',
})
const hostIdleTailGauge = meter.createObservableGauge('metal.host.idle_tail', {
  description: 'Assigned microVMs that are running but neither used nor mid-turn — the idle-suspend tail',
})
const hostUnhealthyGauge = meter.createObservableGauge('metal.host.assigned_unhealthy', {
  description: 'Assigned microVMs whose guest HTTP is mute (process alive, health fails)',
})
const hostHealthGateDiscardGauge = meter.createObservableGauge('metal.host.health_gate_discard_total', {
  description: 'Cumulative health-gate discards reported by a metal host (mute guests torn down on open)',
})
// Every node-agent counter from the heartbeat (resume hits/misses, stale-snapshot
// skips by reason, drift repairs, backup conflicts, ...), as one series per
// {host_id, counter, <labels>}. More than one API replica observes each host, so
// take `max by (host_id)` of the rate rather than summing replicas.
const fleetUtilGauge = meter.createObservableGauge('metal.fleet_utilization_pct', {
  description: 'Region utilization: assigned microVMs ÷ (live hosts × MAX_VMS_PER_HOST); picks the idle-suspend tier',
})
// The same ratio over ACTIVE VMs only (SHO-444). This is the one that decides
// the idle tier and the burst scaler: an idle-resident VM is evictable, so it is
// free capacity, and counting it is what bought hosts to hold VMs nobody used.
// Kept beside the assigned-based gauge so the gap between them IS the bucket.
const regionActiveUtilGauge = meter.createObservableGauge('metal.region.active_util_pct', {
  description: 'Region utilization over ACTIVE microVMs only: active ÷ (live hosts × MAX_VMS_PER_HOST)',
})
// The assigned set split by residency (SHO-444): `active` holds a slot someone
// needs, `evictable` is warm but free. Disjoint, sum to metal.host.assigned.
const hostActiveGauge = meter.createObservableGauge('metal.host.active', {
  description: 'Assigned microVMs holding a slot someone needs (not idle, not busy-idle, not always-on)',
})
const hostEvictableGauge = meter.createObservableGauge('metal.host.evictable', {
  description: 'Assigned microVMs that are warm but evictable — suspended early only when an assign here needs the room',
})
const hostIdleTierGauge = meter.createObservableGauge('metal.idle_tier', {
  description: 'Idle-suspend tier a metal host is applying: 0 relaxed, 1 aggressive (label `reason`: directive|stale|host_guard|static)',
})
const hostIdleWindowGauge = meter.createObservableGauge('metal.host.idle_window_ms', {
  description: 'Idle-suspend window a metal host is applying',
  unit: 'ms',
})
const hostCounter = meter.createObservableCounter('metal.host.counter', {
  description: 'Cumulative node-agent counter reported on the metal host heartbeat; `counter` is the agent metric name',
})
// Node-agent GAUGES (live state). Separate from `metal.host.counter` because a
// gauge is not a total: summing or rate-ing it is meaningless, and the
// durability gauges are the only signal that a VM cannot save its work
// (SHO-442). `counter` is the agent metric name, same convention as above.
const hostGauge = meter.createObservableGauge('metal.host.gauge', {
  description: 'Node-agent gauge reported on the metal host heartbeat (live state, not a total); `counter` is the agent metric name',
})

/** `metal_x_total{reason="repo"}` → `{ counter: 'metal_x_total', reason: 'repo' }`. */
export function parseHostCounterName(key: string): Record<string, string> {
  const brace = key.indexOf('{')
  if (brace < 0 || !key.endsWith('}')) return { counter: key }
  const attrs: Record<string, string> = { counter: key.slice(0, brace) }
  for (const m of key.slice(brace + 1, -1).matchAll(/(\w+)="([^"]*)"/g)) {
    if (m[1] !== 'counter' && m[1] !== 'host_id') attrs[m[1]] = m[2]
  }
  return attrs
}

let fleetGaugesRegistered = false

/**
 * Register the batch callback that feeds the per-host fleet gauges from the
 * live heartbeat view. Idempotent (guarded) and lazy — called from
 * registerMetalHost so it only wires up in a process that actually receives
 * heartbeats (never during unit tests that new-up their own controller). The
 * callback reads the CURRENT singleton each collection, so it tracks whatever
 * controller is live.
 */
function ensureFleetGauges(): void {
  if (fleetGaugesRegistered) return
  fleetGaugesRegistered = true
  meter.addBatchObservableCallback(
    (obs) => {
      const c = getMetalWarmPoolController()
      const byRegion = new Map<string, { hosts: number; assigned: number; active: number }>()
      for (const h of c.liveHosts()) {
        const r = byRegion.get(h.region) ?? { hosts: 0, assigned: 0, active: 0 }
        r.hosts++
        r.assigned += h.load?.assigned ?? 0
        r.active += activeLoad(h)
        byRegion.set(h.region, r)
      }
      for (const [region, r] of byRegion) {
        obs.observe(fleetUtilGauge, Math.round((r.assigned / (r.hosts * MAX_VMS_PER_HOST)) * 100), { region })
        obs.observe(regionActiveUtilGauge, Math.round((r.active / (r.hosts * MAX_VMS_PER_HOST)) * 100), { region })
      }
      for (const h of c.liveHosts()) {
        const attrs = { host_id: h.hostId, region: h.region, arch: h.arch }
        if (h.idle) {
          obs.observe(hostIdleTierGauge, h.idle.tier === 'aggressive' ? 1 : 0, { ...attrs, reason: h.idle.reason })
          obs.observe(hostIdleWindowGauge, h.idle.idleMs, attrs)
        }
        obs.observe(hostUpGauge, 1, attrs)
        obs.observe(hostAvailableGauge, h.load?.available ?? 0, attrs)
        obs.observe(hostAssignedGauge, h.load?.assigned ?? 0, attrs)
        obs.observe(hostSuspendedGauge, h.load?.suspended ?? 0, attrs)
        if (typeof h.load?.fcProcs === 'number') obs.observe(hostFcProcsGauge, h.load.fcProcs, attrs)
        obs.observe(hostPoolSizeGauge, h.capacity?.poolSize ?? 0, attrs)
        obs.observe(hostUtilGauge, utilizationPct(h), attrs)
        // Only when the host reports the residency split: a zero would read as
        // "nothing evictable" on an old agent that simply cannot say.
        if (typeof h.load?.active === 'number') obs.observe(hostActiveGauge, h.load.active, attrs)
        if (typeof h.load?.evictable === 'number') obs.observe(hostEvictableGauge, h.load.evictable, attrs)
        if (h.disk) {
          obs.observe(hostDiskUsedGauge, h.disk.usedPct, attrs)
          obs.observe(hostDiskFreeGauge, h.disk.freeBytes, attrs)
          obs.observe(hostCacheCountGauge, h.disk.localCount, attrs)
          if (typeof h.disk.cacheBytes === 'number') obs.observe(hostCacheBytesGauge, h.disk.cacheBytes, attrs)
        }
        // Only when the agent reports it: a zero would read as an empty root disk.
        if (h.rootDisk) {
          obs.observe(hostRootDiskUsedGauge, h.rootDisk.usedPct, attrs)
          obs.observe(hostRootDiskFreeGauge, h.rootDisk.freeBytes, attrs)
        }
        // Absent on agents predating tap reporting; a zero would read as a
        // pristine host rather than "no data", which is the wrong way to be
        // wrong about an address space filling up.
        if (h.load?.taps && h.load.taps.capacity > 0) {
          obs.observe(hostTapsInUseGauge, h.load.taps.inUse, attrs)
          obs.observe(hostTapUsedPctGauge, (h.load.taps.inUse / h.load.taps.capacity) * 100, attrs)
        }
        // Only emit the liveness decomposition when the host actually reported
        // it — a zero would otherwise be indistinguishable from "old agent not
        // reporting", masking rollout progress on the dashboard.
        if (h.load?.liveness) {
          obs.observe(hostAppActiveGauge, h.load.liveness.appActive, attrs)
          obs.observe(hostAgentActiveGauge, h.load.liveness.agentActive, attrs)
          obs.observe(hostIdleTailGauge, h.load.liveness.idleTail, attrs)
          if (typeof h.load.liveness.unhealthy === 'number') {
            obs.observe(hostUnhealthyGauge, h.load.liveness.unhealthy, attrs)
          }
        }
        const discards = h.metrics?.metal_health_gate_discard_total
        if (typeof discards === 'number') {
          obs.observe(hostHealthGateDiscardGauge, discards, attrs)
        }
        for (const [key, value] of Object.entries(h.metrics ?? {})) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            obs.observe(hostCounter, value, { ...parseHostCounterName(key), ...attrs })
          }
        }
        for (const [key, value] of Object.entries(h.gauges ?? {})) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            obs.observe(hostGauge, value, { ...parseHostCounterName(key), ...attrs })
          }
        }
      }
    },
    [
      hostUpGauge,
      hostAvailableGauge,
      hostAssignedGauge,
      hostSuspendedGauge,
      hostFcProcsGauge,
      hostPoolSizeGauge,
      hostUtilGauge,
      hostDiskUsedGauge,
      hostDiskFreeGauge,
      hostCacheCountGauge,
      hostCacheBytesGauge,
      hostRootDiskUsedGauge,
      hostRootDiskFreeGauge,
      hostTapsInUseGauge,
      hostTapUsedPctGauge,
      hostAppActiveGauge,
      hostAgentActiveGauge,
      hostIdleTailGauge,
      hostUnhealthyGauge,
      hostHealthGateDiscardGauge,
      hostCounter,
      hostGauge,
      fleetUtilGauge,
      regionActiveUtilGauge,
      hostActiveGauge,
      hostEvictableGauge,
      hostIdleTierGauge,
      hostIdleWindowGauge,
    ],
  )
}

/** Registration payload a node-agent POSTs on its heartbeat (see register.ts). */
export interface MetalHostRegistration {
  hostId: string
  meshIp: string
  agentPort: number
  region: string
  arch: string
  /** Node-agent code version (DEPLOYED_SHA). Absent on agents predating this field. */
  agentVersion?: string
  /** Release whose runtime image this host's golden rootfs was last rebuilt
   * from (ROOTFS_SHA) — independent of `agentVersion`, see self-update.ts on
   * the node-agent. Absent on a host that has never rebuilt, or an agent
   * predating this field. */
  rootfsSha?: string
  /** Commit stamped inside the host's golden rootfs (/etc/shogo-runtime-revision),
   * i.e. what the image pull actually returned. The rootfs release gate reads
   * this. Absent for images built before the stamp existed. */
  rootfsRevision?: string
  capacity: { poolSize: number; memMiB: number; vcpus: number }
  /**
   * Per-VM-class capacity (Phase 1 docker project class). Absent on older
   * agents — treated as "standard only" (the historical, only class). This is
   * the ONLY place a host declares it can run a non-standard class; candidate
   * selection in `candidates()` uses it to prefer (never hard-require, since a
   * host that lacks a class still fails closed to 'standard' rather than
   * erroring) hosts that actually support the class a project's env requests.
   */
  classes?: Array<{ vmClass: string; supported: boolean; poolSize: number; available: number }>
  load: {
    available: number
    assigned: number
    suspended: number
    /**
     * The assigned set split by residency (SHO-444): `active` VMs hold a slot
     * someone needs, `evictable` ones are warm but free capacity (suspended
     * early only when an assign on that host needs the room). Disjoint, and they
     * sum to `assigned`. Absent on older agents — then every resident VM counts
     * as load, which is today's behaviour and the safe direction.
     */
    active?: number
    evictable?: number
    /** Live firecracker processes on the host. Absent on older agents. A gap
     * above available+assigned is the churn process-leak fingerprint. */
    fcProcs?: number
    /**
     * Assigned (running) set decomposed by WHY each VM is live, so a raw
     * `assigned` count can be read as app-users + agent-turns + idle-tail:
     *   appActive   — served end-user app traffic (/api/*) recently
     *   agentActive — an agent chat turn was in flight at the last poll
     *   idleTail    — running but neither used nor mid-turn (idle-suspend tail)
     * The three buckets are disjoint and sum to `assigned`. Absent on older
     * agents (pre this build) and on guests still running the old rootfs (they
     * report no per-class activity, so the agent buckets them as idleTail).
     */
    liveness?: { appActive: number; agentActive: number; idleTail: number; unhealthy?: number }
    /**
     * Per-VM /30 consumption: `inUse` tap devices out of `capacity` (16384 on the
     * standard 172.16.0.0/16 base). Absent on agents predating tap reporting.
     * Watch the ratio — a host at 100% cannot start another VM, and it gets there
     * silently unless leaked devices are being reclaimed faster than they appear.
     */
    taps?: { inUse: number; capacity: number }
    /** Host RAM from /proc/meminfo. Absent on older agents. */
    mem?: { totalMiB: number; availableMiB: number }
  }
  /** NVMe cache scalars (Phase 5). Absent on older agents → treated as headroom. */
  disk?: { totalBytes: number; freeBytes: number; usedPct: number; cacheBytes: number; localCount: number }
  /**
   * ROOT filesystem usage (docker images live there). Absent on agents predating
   * the field — then no series is emitted, so an old host reads as "no data"
   * rather than "empty disk".
   */
  rootDisk?: RootDiskScalars
  /** Compact node-agent counters (gc/resume) for fleet observability. */
  metrics?: Record<string, number>
  /**
   * Compact node-agent GAUGES — live state, not totals. The durability gauges
   * (`metal_repo_untrusted_vms`, `metal_repo_untrusted_oldest_seconds`,
   * `metal_repo_unsaved_seconds`) only exist here: nothing else the control
   * plane receives can tell it that a VM cannot save, or how long its work has
   * been unsaved (SHO-442). Absent on agents predating the field.
   */
  gauges?: Record<string, number>
  /**
   * Idle-suspend window the host is applying right now and why: `directive`
   * (the tier from the last /register response), `stale` (no fresh directive,
   * failing safe to aggressive), `host_guard` (this host is near its VM cap).
   * Absent on agents predating the two-tier policy.
   */
  idle?: { tier: IdleTier; idleMs: number; reason: string; directiveTier?: IdleTier }
  /** See HostScalars.stagedRootfs. */
  stagedRootfs?: StagedRootfsReport
  /** See HostScalars.rootfsRejected. */
  rootfsRejected?: RootfsRejectedReport
  /** See HostScalars.restarting. */
  restarting?: boolean
}

interface HostEntry extends MetalHostRegistration {
  registeredAt: number
  lastSeenAt: number
}

/**
 * Outcome of a host heartbeat. `hostIdCollision` means another agent already
 * holds this hostId from a different meshIp and the incumbent was kept — the
 * heartbeat is still acknowledged, so the second agent keeps receiving directives.
 */
export interface HostRegistrationResult {
  hostIdCollision: boolean
}

/** A host is considered live if it heartbeat within this window. */
const HOST_TTL_MS = parseInt(process.env.METAL_HOST_TTL_MS || '90000', 10)
const ASSIGN_TIMEOUT_MS = parseInt(process.env.METAL_ASSIGN_TIMEOUT_MS || '30000', 10)
/**
 * How long a host that dropped out of the live set still owns its placements
 * (SHO-666). An agent restart, a self-update or a rootfs rebuild takes the
 * control port down for minutes while every microVM keeps running — far longer
 * than HOST_TTL_MS, which is why a released fleet used to re-place every
 * project on a second host and leave the first host's live VM running beside
 * it. Only after this window (or an explicit cordon/drain/removal) may a
 * project be re-placed.
 */
const METAL_HOST_DEAD_MS = parseInt(process.env.METAL_HOST_DEAD_MS || '600000', 10)

/** Each recent cold open on a host counts as this many assigned VMs when placing new projects. */
const COLD_OPEN_WEIGHT = Math.max(0, parseFloat(process.env.METAL_PLACEMENT_COLD_OPEN_WEIGHT || '2'))
const COLD_OPEN_WINDOW_MS = parseInt(process.env.METAL_PLACEMENT_COLD_OPEN_WINDOW_MS || '600000', 10)

/** Resolve outcomes the caller retries into the same placement: the user is still waiting. */
const RETRIED_WAKE_MODES = new Set([
  'assign_timeout',
  'owner_unreachable',
  'assign_failed_owner',
  'agent_restarting',
  'all_hosts_failed',
])
/**
 * Upper bound on a host's /stop reply, which includes the durable snapshot
 * upload. Kept under the ~100s edge proxy limit because the user stop route
 * waits on it.
 */
const STOP_TIMEOUT_MS = parseInt(process.env.METAL_STOP_TIMEOUT_MS || '90000', 10)

/**
 * Did this assign fail because we stopped waiting, rather than because the host
 * refused us?
 *
 * The distinction decides whether the project may be placed elsewhere. An HTTP
 * refusal (5xx) means this host does not have the project and another one
 * should take it. A timeout means we do not know — and since the agent carries
 * on booting regardless, assuming failure is how duplicates get created. An
 * unreachable agent (see MetalHostUnreachableError) is unknown too when the
 * host is the project's owner: microVMs outlive an agent restart.
 *
 * `AbortSignal.timeout()` rejects with a DOMException named `TimeoutError`;
 * an aborted fetch surfaces as `AbortError`; undici/node socket timeouts use
 * the `ETIMEDOUT`/`UND_ERR_*` codes. Match on all of them rather than on
 * message text, which varies by runtime.
 */
export function isAssignTimeout(err: unknown): boolean {
  const e = err as { name?: string; code?: string; cause?: { name?: string; code?: string } } | null
  if (!e) return false
  const name = e.name ?? e.cause?.name
  const code = e.code ?? e.cause?.code
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    name === 'HeadersTimeoutError' ||
    name === 'BodyTimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  )
}

/** The agent never answered /assign (connection refused/reset, DNS, TLS). */
export class MetalHostUnreachableError extends Error {
  constructor(
    readonly hostId: string,
    readonly cause: unknown,
  ) {
    super(`metal host ${hostId} unreachable: ${(cause as any)?.message ?? cause}`)
    this.name = 'MetalHostUnreachableError'
  }
}

/**
 * The owner host answered `/assign` with the startup gate's 503
 * (`x-metal-restarting`): it is still re-adopting the microVMs that survived
 * its restart, so it will not place anything yet.
 *
 * This is NOT a host failure. The VMs the project runs on are alive there and
 * the next attempt re-attaches them, so the placement is kept and the caller
 * retries into the SAME host. Failing over here is precisely how a project ends
 * up with two VMs and loses the unsaved one (SHO-720).
 */
export class MetalAgentRestartingError extends Error {
  readonly code = 'METAL_AGENT_RESTARTING'
  constructor(
    readonly hostId: string,
    detail?: string,
  ) {
    super(
      detail ??
        `metal host ${hostId} is still adopting its live VMs after a restart — keeping the placement instead of failing over`,
    )
    this.name = 'MetalAgentRestartingError'
  }
}

/**
 * The placement owner is out of the live set but still inside the restart grace
 * window (SHO-666): its microVMs are presumed to be running, so the project is
 * NOT failed over — the caller retries into the same host instead. Retriable,
 * exactly like the "runtime still starting" answer a caller already handles.
 */
export class MetalPlacementParkedError extends Error {
  readonly code = 'METAL_OWNER_GRACE'
  constructor(
    readonly hostId: string,
    readonly graceRemainingMs: number,
    detail?: string,
  ) {
    super(
      detail ??
        `metal host ${hostId} is out of the live set but within its restart grace window ` +
          `(${Math.round(graceRemainingMs / 1000)}s left) — keeping the placement instead of failing over`,
    )
    this.name = 'MetalPlacementParkedError'
  }
}

/**
 * A staged pre-warm (`rootfs: 'staged'`) found the host already holds a
 * snapshot on the staged rootfs for this key: nothing was booted.
 */
export class RuntimePrewarmedError extends Error {
  readonly code = 'prewarmed'
  constructor(
    readonly runtimeKey: string,
    readonly stagedSnapshotIdentity?: string,
  ) {
    super(`${runtimeKey} is already pre-warmed on the staged rootfs`)
    this.name = 'RuntimePrewarmedError'
  }
}

/** Options for one host /assign. */
interface AssignOpts {
  /** Boot on the host's staged rootfs (switch-over pre-warm). */
  rootfs?: 'staged'
  /**
   * Resolve ONLY on the host the placement names — never pick a candidate.
   * Used by the caller that lost the cross-replica spawn lease: it must join the
   * placement the winner is making, not boot a copy of its own (SHO-666).
   */
  onlyPlacement?: boolean
}

/**
 * How long a control call rides out an agent restart (see agentFetch): the
 * normal window, and the longer one once the host announced the restart.
 */
const agentRestartRetry = { shortMs: 20_000, longMs: 60_000 }

/** Test-only: shrink the restart retry window (0 = no retry). */
export function _setAgentRestartRetry(v: { shortMs: number; longMs: number } | null): void {
  Object.assign(agentRestartRetry, v ?? { shortMs: 20_000, longMs: 60_000 })
}

/** The agent's port refused or dropped the connection: what a restarting agent looks like. */
export function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null
  const code = e?.code ?? e?.cause?.code
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ConnectionRefused' || code === 'EPIPE'
}

const OWNER_PROBE_TIMEOUT_MS = parseInt(process.env.METAL_OWNER_PROBE_TIMEOUT_MS || '1500', 10)
/** Hosts at/above this used% are de-prioritized for NEW cold placements (GC pressure). */
const DISK_HIGH_PCT = parseInt(process.env.METAL_DISK_HIGH_PCT || '85', 10)
/**
 * Schedulable microVM slots per metal host — the REAL capacity denominator for
 * utilization. An s3-large-x86 box (24c / 512 GB) comfortably runs ~80
 * concurrent ~1 GB microVMs.
 *
 * This is deliberately NOT `capacity.poolSize`, which is only the WARM-POOL
 * target (the agent's METAL_POOL_SIZE, default 1 — how many idle VMs it keeps
 * pre-booted). Dividing the count of LIVE `assigned` projects by the warm-pool
 * size made a host running a dozen projects report >100% "utilization" and
 * falsely trip burst scale-up (e.g. 13 assigned / poolSize 4 = 325%). Utilization
 * is `assigned / MAX_VMS_PER_HOST`. Override with METAL_MAX_VMS_PER_HOST.
 */
export const MAX_VMS_PER_HOST = Math.max(1, parseInt(process.env.METAL_MAX_VMS_PER_HOST || '80', 10))
/**
 * How long a resolved (projectId → runtime URL) mapping stays cached before the
 * next resolve re-hits the host's /assign. A project's URL is stable while it's
 * running (mesh IP + persisted DNAT port survive even an agent rolling restart,
 * which re-adopts the VM), so serving repeat proxy/preview/chat requests from
 * this cache eliminates the churn of re-`/assign`-ing an already-running VM on
 * every request (the source of the inflated cold-miss metric and needless
 * agent/Redis load). Kept short so a suspend/migrate is picked up quickly; a
 * stale hit just fails the proxy once and re-resolves. `<= 0` disables caching.
 *
 * SAFE vs idle-suspend: the host tracks idleness from REAL guest traffic (the
 * activity poll over DNAT), NOT from control-plane /assign calls — so skipping
 * /assign here never causes an actively-served project to be suspended.
 */
const URL_CACHE_TTL_MS = parseInt(process.env.METAL_URL_CACHE_TTL_MS || '15000', 10)

/** Minimum gap between attempts to hand one published site off to its home region. */
const FOREIGN_PUBLISHED_RELEASE_INTERVAL_MS = parseInt(
  process.env.METAL_FOREIGN_PUBLISHED_RELEASE_INTERVAL_MS || '300000',
  10,
)

export class NoMetalHostError extends Error {
  readonly code = 'NO_METAL_HOST'
  constructor(msg = 'no live metal host available') {
    super(msg)
    this.name = 'NoMetalHostError'
  }
}

/** A live mount of a project into a runtime other than its own `ws:proj:<id>`. */
export class ForeignMemberMountError extends Error {
  readonly code = 'mounting_removed'
  constructor(readonly runtimeKey: string, readonly projectId: string) {
    super(`refusing to mount project ${projectId} into ${runtimeKey}: projects are only online in their own runtime`)
    this.name = 'ForeignMemberMountError'
  }
}

export interface MetalHostDrainReport {
  hostId: string
  ok: boolean
  results?: Array<{ runtimeKey: string; projectId: string; outcome: string; detail?: string }>
  error?: string
}

interface AssignResult {
  url: string
  /**
   * The identity the URL serves, echoed by an agent on the SHO-699 release. A
   * key that differs from the one we asked for is a misroute: the URL is refused
   * and never cached.
   */
  runtimeKey?: string
  mode?: 'assigned' | 'resumed' | 'prewarmed'
  /** Set with `mode:'prewarmed'`: the staged snapshot already held for this runtime. */
  stagedSnapshotIdentity?: string
  source?: 'local' | 'store'
  readyMs?: number
  /**
   * True when `mode:'assigned'` re-attached a VM that was ALREADY RUNNING on the
   * host (the agent's `live` fast-path) rather than a fresh cold claim. Lets the
   * controller record a warm hit instead of a cold miss for repeat resolves.
   */
  reused?: boolean
  /** Host-side wall ms per open phase (absent on older agents). */
  phases?: Record<string, number>
  /** Host-side wall ms for the whole open. */
  totalMs?: number
  /** Cold boot only: why the host did not resume a snapshot. */
  staleReason?: string
  /**
   * Resume only: why the snapshot being restored was taken — the idle window
   * (`idle`) or an on-demand eviction (`evicted`). Labels the wake metric so the
   * cost of the "ready to suspend" bucket is measurable (absent on older agents).
   */
  suspendReason?: string
  /** Fresh assign only: how the git history restore went (absent on older agents). */
  repo?: RepoRestoreReport
  /**
   * `reused` only: the open that brought this VM up, when the request that
   * started it timed out before it could report (absent on older agents).
   */
  lateWake?: {
    mode: 'assigned' | 'resumed'
    source?: string
    staleReason?: string
    suspendReason?: string
    phases?: Record<string, number>
    totalMs?: number
    repo?: RepoRestoreReport
  }
}

interface RepoRestoreReport {
  mode: 'foreground' | 'deferred' | 'none' | 'failed'
  bytes: number
  bundles: number
  foregroundMs: number
}

/** A cached resolution of a project to its runtime URL (see URL_CACHE_TTL_MS). */
interface UrlCacheEntry {
  url: string
  hostId: string
  expiresAt: number
}

/** Outcome of a stop (suspend-to-snapshot) request. */
export interface StopResult {
  /** The project was actually suspended (or was already stopped). */
  suspended: boolean
  /** The node-agent refused because the project has an active agent message. */
  busy: boolean
  /** Size of the memory snapshot a fresh suspend wrote (absent otherwise). */
  memBytes?: number
  /** Booted from a superseded rootfs: backed up and stopped without a snapshot (cold here now). */
  retired?: boolean
  /** The snapshot went to the host's staged slot (switch-over pre-warm). */
  staged?: boolean
  /** Rootfs identity the snapshot was taken on. */
  snapshotRootfsIdentity?: string
  /**
   * The node-agent refused to stop: the VM's current HEAD is not in the durable
   * repo, so a cold boot would discard it. The VM is still running; retry later
   * (SHO-442).
   */
  refused?: boolean
  /** Why the stop was refused, when `refused`. */
  reason?: string
}

/**
 * What a teardown actually did: the hosts it reached, and the ones that still
 * hold the runtime. `destroyProject` never throws — one delete must try every
 * host — so this is how a caller learns the VM survived (SHO-743). Empty
 * `failures` means every host confirmed.
 */
export interface DestroyReport {
  key: string
  hosts: string[]
  failures: Array<{ hostId: string; error: string }>
}

/** What a whole workspace's metal teardown targeted, and what survived it. */
export interface WorkspaceDestroyReport {
  keys: string[]
  hosts: string[]
  failures: Array<{ key: string; hostId: string; error: string }>
}

/** A runtime's state on the host that holds it (the node-agent `/status` body). */
export interface RuntimeHostStatus {
  hostId: string
  region: string
  state: 'assigned' | 'suspended' | 'none'
  /** Running guest / local snapshot is on the host's current rootfs. Absent on older agents. */
  rootfsFresh?: boolean
  assignedAt?: number
  lastRealActivityAt?: number
  realIdleMs?: number
  activeStreams?: number
  /** Rootfs the running guest booted from, or the local snapshot was taken on. */
  snapshotRootfsIdentity?: string
  /** A pre-warmed snapshot on the host's staged rootfs is held for this key. */
  stagedSnapshotIdentity?: string
}

export interface RecycleResult {
  /** A host holds (or last held) this runtime. */
  found: boolean
  /** Backed up and stopped without a snapshot; the next open cold-boots. */
  ok: boolean
  hostId?: string
  /** The host's per-step report (see metal-agent `RecycleReport`). */
  report?: {
    aborted?: boolean
    forced?: boolean
    resumed?: boolean
    state?: string
    steps?: Array<{ step: string; ok: boolean; detail?: string }>
  }
  error?: string
}

type EnvBuilder = (
  projectId: string,
  opts?: { logPrefix?: string; forMetal?: boolean },
) => Promise<Record<string, string>>
type PublishedEnvBuilder = (
  projectId: string,
  subdomain: string,
  opts?: { alwaysOn?: boolean; commitSha?: string },
) => Promise<Record<string, string>>
type FetchImpl = typeof fetch
interface BudgetDeps {
  isEnabled?: () => boolean
  loadBudgetMiB?: (workspaceId: string) => Promise<number>
}

export class MetalWarmPoolController {
  private hosts = new Map<string, HostEntry>()
  /** projectId → hostId. Sticky so a project returns to the host holding its snapshot. */
  private projectHost = new Map<string, string>()
  private pending = new Map<string, Promise<string>>()
  /** projectId → resolved runtime URL, short-lived (URL_CACHE_TTL_MS). Skips the
   * host /assign for repeat requests to an already-running project. */
  private urlCache = new Map<string, UrlCacheEntry>()
  private foreignPublishedReleaseAt = new Map<string, number>()
  private stats = { assigned: 0, resumed: 0, reused: 0, coldMiss: 0, cacheHit: 0, hostErrors: 0, noHost: 0 }
  /** Per host: when this replica last sent it a cold open (see coldOpenPenalty). */
  private recentColdOpens = new Map<string, number[]>()
  /** Cordoned hostIds (admin drain) — excluded from NEW placements. Synced from
   * the shared registry on each resolve so every API replica honors a cordon. */
  private cordoned = new Set<string>()

  /** Stable per-process lease holder token (distinct per API replica). */
  private holderId = `metal-cp-${process.env.HOSTNAME || crypto.randomUUID()}`

  constructor(
    private envBuilder: EnvBuilder = buildProjectEnv,
    private fetchImpl: FetchImpl = fetch,
    private now: () => number = Date.now,
    private registry: MetalPlacementRegistry = getMetalPlacementRegistry(),
    private publishedEnvBuilder: PublishedEnvBuilder = buildPublishedProjectEnv,
    private budgetDeps: BudgetDeps = {},
  ) {}

  /** Overridable in tests. */
  protected sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }

  /**
   * The workspace budget this assignment draws from, or null when the budget
   * is off or doesn't apply. Published sites are left out: a visitor waking
   * one must never be refused, or suspend the owner's dev projects.
   */
  private budgetFor(
    runtimeKey: string,
    env: Record<string, string>,
    bind?: { workspaceId?: string },
  ): { workspaceId: string; memMiB: number } | null {
    const enabled = this.budgetDeps.isEnabled ?? isWorkspaceBudgetEnabled
    if (!enabled() || runtimeKey.startsWith('published:')) return null
    const workspaceId = env.WORKSPACE_ID || bind?.workspaceId
    const memMiB = parseInt(env.SHOGO_VM_MEM_MIB || '', 10)
    if (!workspaceId || !(memMiB > 0)) return null
    return { workspaceId, memMiB }
  }

  private async admitToBudget(workspaceId: string, runtimeKey: string, memMiB: number): Promise<void> {
    const loadBudget = this.budgetDeps.loadBudgetMiB ?? loadWorkspaceBudgetMiB
    const budgetMiB = await loadBudget(workspaceId)
    const res = await admitWorkspaceRuntime(workspaceId, runtimeKey, memMiB, {
      registry: this.registry,
      status: (key) => this.getRuntimeHostStatus(key),
      stop: (key) => this.stopProject(key),
      budgetMiB,
      now: this.now,
    })
    if (res.suspended.length > 0) {
      const notice: BudgetNotice = {
        workspaceId,
        suspendedProjectIds: res.suspended.map(runtimeKeyProjectId),
        runningCount: res.runningCount,
        budgetMiB,
      }
      await this.registry.setBudgetNotice(runtimeKey, notice, this.now()).catch(() => {})
    }
  }

  /**
   * Upsert a host from its heartbeat, mirroring scalars to the shared registry.
   *
   * A hostId is supposed to identify ONE box. When a second agent registers with
   * the same id from a different meshIp, adopting its values would overwrite the
   * incumbent's load/disk/capacity on every heartbeat and merge two hosts into
   * one fleet entry (a 76%-full host and a 12%-full host read as one series).
   * The incumbent is kept and the collision is counted instead. The heartbeat is
   * still acknowledged by the route — liveness and directives must not break for
   * the second agent — and nothing is published to the registry, so the shared
   * row keeps the incumbent's numbers.
   *
   * The guard holds only while the incumbent is actually alive: once its entry is
   * older than HOST_TTL_MS the newcomer is adopted. Without that, a host whose
   * meshIp legitimately changed (re-address, rebuilt host) would be frozen out of
   * its own fleet entry forever.
   */
  registerHost(reg: MetalHostRegistration): HostRegistrationResult {
    const existing = this.hosts.get(reg.hostId)
    if (existing && existing.meshIp !== reg.meshIp && this.now() - existing.lastSeenAt < HOST_TTL_MS) {
      hostIdCollisionCounter.add(1, { region: reg.region })
      console.warn(
        `[MetalPool] hostId collision: ${reg.hostId} already registered from ${existing.meshIp}, ignoring ${reg.meshIp}`,
      )
      return { hostIdCollision: true }
    }
    const entry: HostEntry = {
      ...reg,
      registeredAt: existing?.registeredAt ?? this.now(),
      lastSeenAt: this.now(),
    }
    this.hosts.set(reg.hostId, entry)
    // Publish scalars so sibling API replicas see this host (best-effort).
    const scalars: HostScalars = {
      hostId: reg.hostId,
      meshIp: reg.meshIp,
      agentPort: reg.agentPort,
      region: reg.region,
      arch: reg.arch,
      agentVersion: reg.agentVersion,
      rootfsSha: reg.rootfsSha,
      rootfsRevision: reg.rootfsRevision,
      capacity: reg.capacity,
      load: reg.load,
      disk: reg.disk,
      rootDisk: reg.rootDisk,
      stagedRootfs: reg.stagedRootfs,
      rootfsRejected: reg.rootfsRejected,
      restarting: reg.restarting,
      lastSeenAt: entry.lastSeenAt,
    }
    void this.registry.upsertHost(scalars).catch(() => {})
    return { hostIdCollision: false }
  }

  /**
   * Idle-suspend window for a host in `region`, from the region's utilization
   * across the whole fleet (shared registry, not just this replica's
   * heartbeats). `prevTier` is the tier the host reports applying, which is
   * what carries the hysteresis between heartbeats.
   */
  async idleDirectiveFor(region: string, prevTier: IdleTier | undefined): Promise<IdleDirective> {
    const live = (await this.liveHostsShared()).filter((h) => h.region === region)
    // ACTIVE VMs only (SHO-444): an idle-resident VM is evictable, so it is free
    // capacity and must not push the region into the aggressive window. Counting
    // it is what made the burst scaler buy hosts to hold VMs nobody was using.
    const active = live.reduce((n, h) => n + activeLoad(h), 0)
    const utilPct = live.length ? Math.round((active / (live.length * MAX_VMS_PER_HOST)) * 100) : 0
    return idleDirective(utilPct, prevTier, idlePolicyConfig(), this.now())
  }

  /** Hosts this replica has heard heartbeat from within HOST_TTL_MS. */
  liveHosts(): HostEntry[] {
    const cutoff = this.now() - HOST_TTL_MS
    return [...this.hosts.values()].filter((h) => h.lastSeenAt >= cutoff)
  }

  /**
   * Live hosts across the WHOLE fleet, merging this replica's in-memory view
   * with the shared registry (Redis). This is essential in multi-replica
   * deployments: a node-agent's heartbeat lands on ONE api pod per interval
   * (LB round-robin), so a pod that hasn't personally received a heartbeat
   * within HOST_TTL_MS would otherwise see zero hosts and — in metal-only mode
   * — 503 every project. The registry TTL (also HOST_TTL_MS) keeps the shared
   * view fresh; on a Redis blip we degrade to the in-memory view. Local entries
   * win on conflict (they carry the freshest load numbers this pod has seen).
   */
  async liveHostsShared(): Promise<HostEntry[]> {
    const local = this.liveHosts()
    let shared: HostScalars[] = []
    try {
      shared = await this.registry.listHosts()
    } catch {
      return local
    }
    const byId = new Map<string, HostEntry>()
    for (const s of shared) {
      // The registry prunes on ITS OWN clock (a Redis TTL). Holding the same
      // window on this replica's clock keeps one definition of "live" — the
      // controller's — so placement decisions (and a frozen clock in tests)
      // never see a host this replica considers gone (SHO-666).
      if (s.lastSeenAt < this.now() - HOST_TTL_MS) continue
      byId.set(s.hostId, { ...s, registeredAt: s.lastSeenAt })
    }
    // Local view overrides (fresher load/disk from this pod's own heartbeats).
    for (const h of local) byId.set(h.hostId, h)
    // Refresh the cordon set (best-effort) so candidate selection below and any
    // sibling replica's admin cordon are honored without a restart.
    try {
      this.cordoned = new Set(await this.registry.listCordoned())
    } catch {
      /* keep last-known cordon set on a registry blip */
    }
    return [...byId.values()]
  }

  /** Fleet-wide live host count (registry-aware) for readiness checks. */
  async liveHostCount(): Promise<number> {
    return (await this.liveHostsShared()).length
  }

  /**
   * Candidate hosts for a project, best-first:
   *   1. the host that holds the project locally (cache hit) — from the shared
   *      registry placement if provided, else local stickiness; a local resume
   *      is sub-second vs a cross-host S3 pull or a cold boot;
   *   2. remaining live hosts UNDER the disk high-watermark, lightest-load first,
   *      where load also counts the cold opens this replica sent there recently
   *      (see coldOpenPenalty);
   *   3. hosts AT/OVER the high-watermark last (they're shedding via GC, so
   *      placing a new cold project there just fights the sweep).
   */
  private candidates(projectId: string, placedHostId: string | undefined, live: HostEntry[]): HostEntry[] {
    // Cordoned hosts drain: they keep serving live projects but take no NEW
    // placements, so a project on a cordoned host re-places elsewhere on wake.
    const eligible = live.filter((h) => !this.cordoned.has(h.hostId))
    const preferId = placedHostId ?? this.projectHost.get(projectId)
    const preferred = preferId ? eligible.find((h) => h.hostId === preferId) : undefined
    const rest = eligible
      .filter((h) => h.hostId !== preferred?.hostId)
      .sort((a, b) => {
        // Under-watermark hosts always sort ahead of over-watermark ones.
        const ap = overWatermark(a) ? 1 : 0
        const bp = overWatermark(b) ? 1 : 0
        if (ap !== bp) return ap - bp
        return loadRatio(a) + this.coldOpenPenalty(a) - (loadRatio(b) + this.coldOpenPenalty(b))
      })
    return preferred ? [preferred, ...rest] : rest
  }

  /**
   * Load-ratio surcharge for cold opens recently sent to `host`.
   *
   * `assigned` alone balances how many VMs each host RUNS, not how many it is
   * BOOTING. Two hosts can sit at 47 and 50 VMs while one takes every new
   * project: on 2026-10-22..25 latitude-dal-1 took 1,601 fresh assigns to
   * dal-2's 45, and its concurrent hydrates fought over one uplink (p50 open
   * 16s vs 4s). Each recent cold open counts as COLD_OPEN_WEIGHT VMs for
   * COLD_OPEN_WINDOW_MS, so new placements alternate instead of piling up.
   */
  private coldOpenPenalty(host: HostEntry): number {
    const opens = this.recentColdOpens.get(host.hostId)
    if (!opens?.length) return 0
    const cutoff = this.now() - COLD_OPEN_WINDOW_MS
    while (opens.length && opens[0] < cutoff) opens.shift()
    return (opens.length * COLD_OPEN_WEIGHT) / MAX_VMS_PER_HOST
  }

  private noteColdOpen(hostId: string): void {
    if (COLD_OPEN_WEIGHT <= 0) return
    const opens = this.recentColdOpens.get(hostId) ?? []
    opens.push(this.now())
    if (opens.length > 500) opens.splice(0, opens.length - 500)
    this.recentColdOpens.set(hostId, opens)
  }

  /**
   * Resolve a project to a mesh-routable runtime URL by calling a host's
   * /assign (which resumes-from-snapshot on a hit, else claims a warm microVM).
   * Deduplicates concurrent callers for the same project. Throws when no host is
   * live or every candidate fails — the caller (resolveProjectPodUrl) then falls
   * back to the Knative path.
   */
  async getMetalProjectUrl(projectId: string): Promise<string> {
    return this.resolveRuntime(projectId, () => this.envBuilder(projectId, { forMetal: true }))
  }

  /**
   * The project's runtime URL **only if it is already up right now** — no
   * assign, no resume, no lease (SHO-349). A settings read must never cold-boot
   * a microVM just to display a number, so callers that only want a passive
   * measurement (GET /disk) use this and treat `undefined` as "not running".
   *
   * Reads the same URL cache `resolveRuntime` populates, for both keys a
   * project can live under: its anchored workspace runtime (`ws:proj:<id>`,
   * what Studio opens) and its bare/legacy project key.
   */
  peekCachedUrl(projectId: string): string | undefined {
    return this.getCachedUrl(workspaceRuntimeKey('', projectId)) ?? this.getCachedUrl(projectId)
  }

  /** Resolve a merged-root workspace microVM on Metal. */
  async getMetalWorkspaceUrl(
    workspaceId: string,
    attachedProjectIds: string[],
    opts: { anchorProjectId?: string; readonlyProjectIds?: string[]; rootfs?: 'staged' } = {},
  ): Promise<string> {
    // Project canvases are anchored workspace runtimes. Their merged roots
    // differ even when the projects share a workspace, so they must never
    // share the workspace-session VM/cache/placement key.
    const key = workspaceRuntimeKey(workspaceId, opts.anchorProjectId)
    // A project is online only in its own runtime: the member set is the
    // anchor alone (or nothing for a workspace-session runtime). Shared with the
    // `/pod-config` token refresh so both agree (SHO-560).
    const members = workspaceRuntimeMembers({
      anchorProjectId: opts.anchorProjectId,
      forMetal: true,
    })
    if (attachedProjectIds.some((id) => !members.includes(id))) {
      console.warn(`[MetalPool] ${key}: ignoring foreign members ${attachedProjectIds.filter((id) => !members.includes(id)).join(',')}`)
    }
    return this.resolveRuntime(key, () =>
      buildWorkspaceEnv(workspaceId, members, {
        forMetal: true,
        anchorProjectId: opts.anchorProjectId,
        readonlyProjectIds: [],
      }),
      { workspaceId, attachedProjectIds: members, anchorProjectId: opts.anchorProjectId },
      opts.rootfs ? { rootfs: opts.rootfs } : {},
    )
  }

  /**
   * Resolve a merged-root workspace runtime ONLY on the host its placement
   * already names (SHO-666). See `_resolveOnPlacement`: this is what a caller
   * that lost the cross-replica spawn lease runs instead of picking its own
   * host.
   */
  async getMetalWorkspaceUrlOnPlacement(
    workspaceId: string,
    attachedProjectIds: string[],
    opts: { anchorProjectId?: string; readonlyProjectIds?: string[]; rootfs?: 'staged' } = {},
  ): Promise<string> {
    const key = workspaceRuntimeKey(workspaceId, opts.anchorProjectId)
    const members = workspaceRuntimeMembers({ anchorProjectId: opts.anchorProjectId, forMetal: true })
    if (attachedProjectIds.some((id) => !members.includes(id))) {
      console.warn(`[MetalPool] ${key}: ignoring foreign members ${attachedProjectIds.filter((id) => !members.includes(id)).join(',')}`)
    }
    return this.resolveRuntime(
      key,
      () =>
        buildWorkspaceEnv(workspaceId, members, {
          forMetal: true,
          anchorProjectId: opts.anchorProjectId,
          readonlyProjectIds: [],
        }),
      { workspaceId, attachedProjectIds: members, anchorProjectId: opts.anchorProjectId },
      { onlyPlacement: true, ...(opts.rootfs ? { rootfs: opts.rootfs } : {}) },
    )
  }

  /**
   * Proxy a live workspace member operation through the metal host. The API
   * pod can reach the host control port over the mesh, while the guest URL is
   * intentionally only used for normal runtime traffic.
   */
  async workspaceMember(
    workspaceId: string,
    action: 'mount' | 'unmount',
    projectId: string,
    destDir: string,
  ): Promise<Record<string, unknown>> {
    const runtimeKey = `ws:${workspaceId}`
    if (action === 'mount') {
      // `ws:<workspaceId>` owns no project, so every mount into it is foreign.
      throw new ForeignMemberMountError(runtimeKey, projectId)
    }
    const hostId = this.projectHost.get(runtimeKey)
    const host = hostId ? this.hosts.get(hostId) : undefined
    if (!host) throw new Error(`No Metal host placement for workspace ${workspaceId}`)
    const path = `/runtimes/${encodeURIComponent(runtimeKey)}/members/${encodeURIComponent(projectId)}`
    const response = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}${path}`, {
      method: 'DELETE',
      headers: this.agentHeaders(),
      body: JSON.stringify({ projectId, destDir }),
      signal: AbortSignal.timeout(10 * 60_000),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new Error(body?.error || `metal workspace member HTTP ${response.status}`)
    }
    return body
  }

  /**
   * Resolve ANY runtime key (a bare projectId for dev/preview, or
   * `published:{id}` for a live site) to a mesh-routable URL. Shares the whole
   * hot path — URL cache, singleflight, lease, placement, sticky candidate
   * ordering — so a published microVM gets the same anti-split-brain + cache-
   * aware routing as a preview VM. `buildEnv` supplies the assign env lazily
   * (only built once the lease is held / a host is available).
   */
  private async resolveRuntime(
    runtimeKey: string,
    buildEnv: () => Promise<Record<string, string>>,
    bind?: { workspaceId?: string; attachedProjectIds?: string[]; anchorProjectId?: string },
    opts: AssignOpts = {},
  ): Promise<string> {
    // Fast path: an already-resolved, still-running runtime returns its cached
    // URL without touching the host — killing the per-request /assign churn that
    // a client polling loop (e.g. a stuck preview iframe) would otherwise create.
    // A staged pre-warm always asks the host: it must learn what is running.
    const cached = opts.rootfs ? undefined : this.getCachedUrl(runtimeKey)
    if (cached) {
      this.stats.cacheHit++
      urlCacheHitCounter.add(1)
      reportWake({ mode: 'cached' })
      return cached
    }
    const inflight = this.pending.get(runtimeKey)
    if (inflight) {
      reportWake({ mode: 'joined' })
      return inflight
    }
    const p = (opts.onlyPlacement
      ? this._resolveOnPlacement(runtimeKey, buildEnv, bind, opts)
      : this._resolve(runtimeKey, buildEnv, bind, opts)
    ).finally(() => this.pending.delete(runtimeKey))
    this.pending.set(runtimeKey, p)
    return p
  }

  /**
   * Resolve a key ONLY on the host its placement already names (SHO-666).
   *
   * The caller that timed out on the cross-replica spawn lease lost the race to
   * decide WHERE the runtime goes. Going ahead without the lease and picking a
   * candidate of its own is how the same project got assigned on two hosts
   * (2026-11-23, dal-1 + dal-2). So this path joins: it reads the placement,
   * assigns on that host only, and throws the retriable parked error when that
   * host is not answering yet. It never consults `candidates()`.
   */
  private async _resolveOnPlacement(
    runtimeKey: string,
    buildEnv: () => Promise<Record<string, string>>,
    bind?: { workspaceId?: string; attachedProjectIds?: string[]; anchorProjectId?: string },
    opts: AssignOpts = {},
  ): Promise<string> {
    const placed = await this.registry.getPlacement(runtimeKey).catch(() => null)
    if (!placed) {
      throw new MetalPlacementParkedError(
        'none',
        METAL_HOST_DEAD_MS,
        `no placement for ${runtimeKey} yet — the spawn lease winner has not published one`,
      )
    }
    const live = await this.liveHostsShared()
    const host = live.find((h) => h.hostId === placed.hostId)
    if (!host) {
      const grace = await this.departedHostGraceRemainingMs(placed.hostId)
      throw new MetalPlacementParkedError(placed.hostId, Math.max(0, grace))
    }
    const env = await buildEnv()
    // The same admission `_resolve` runs (:1390-1399). A lease loser resuming a
    // suspended copy allocates host memory exactly like the winner does, so
    // without this the join path is a way around the workspace budget.
    const budget = this.budgetFor(runtimeKey, env, bind)
    if (budget) await this.admitToBudget(budget.workspaceId, runtimeKey, budget.memMiB)
    const res = await this.assignOnHost(host, runtimeKey, env, bind, opts)
    this.projectHost.set(runtimeKey, host.hostId)
    assignmentsCounter.add(1, { mode: res.mode ?? 'assigned', source: res.source ?? 'none' })
    if (URL_CACHE_TTL_MS > 0) {
      this.urlCache.set(runtimeKey, { url: res.url, hostId: host.hostId, expiresAt: this.now() + URL_CACHE_TTL_MS })
    }
    console.log(`[MetalPool] ${runtimeKey}: joined existing placement on ${host.hostId} (spawn lease was held elsewhere)`)
    return res.url
  }

  /** Live cached URL for a project, or undefined if absent/expired/disabled. */
  private getCachedUrl(projectId: string): string | undefined {
    if (URL_CACHE_TTL_MS <= 0) return undefined
    const e = this.urlCache.get(projectId)
    if (!e) return undefined
    if (this.now() >= e.expiresAt) {
      this.urlCache.delete(projectId)
      return undefined
    }
    return e.url
  }

  /**
   * Drop a project's cached URL so the next resolve re-hits the host. Call
   * whenever the runtime may have moved or gone away: assign failure, suspend
   * (/stop), or destroy. Public so routes that knowingly change a project's
   * placement (e.g. an admin move) can force a fresh resolve.
   */
  invalidateUrlCache(projectId: string): void {
    this.urlCache.delete(projectId)
  }

  private async _resolve(
    projectId: string,
    buildEnv: () => Promise<Record<string, string>>,
    bind?: { workspaceId?: string; attachedProjectIds?: string[]; anchorProjectId?: string },
    opts: AssignOpts = {},
  ): Promise<string> {
    return tracer.startActiveSpan('metal.get_pod_url', { attributes: { 'project.id': projectId } }, async (span) => {
      const resolveStartedAt = this.now()
      const wake = new WakeTiming()
      let wakeMode = 'failed'
      let wakeHost: AssignResult | undefined
      let wakeHostEntry: HostEntry | undefined
      try {
        // Anti split brain: acquire a short-TTL lease before resuming. The
        // winner runs the project; a loser converges on the winner's host (from
        // the placement it publishes) so two hosts never run the same project
        // and write the same S3 workspace keys. Fails open on a Redis blip.
        const gotLease = await wake.time('lease', () => this.registry.acquireLease(projectId, this.holderId).catch(() => true))
        let placedHostId: string | undefined
        if (!gotLease) {
          placedHostId = (await wake.time('placement_wait', () => this.waitForPlacement(projectId)))?.hostId
          span.setAttribute('resolve.lease', 'joined')
        } else {
          placedHostId = (await wake.time('placement', () => this.registry.getPlacement(projectId).catch(() => null)))?.hostId
          span.setAttribute('resolve.lease', 'acquired')
        }

        const live = await wake.time('live_hosts', () => this.liveHostsShared())
        // This replica's memory of a host is only a fallback: the copy may have
        // been evicted there and moved since, so without a placement ask the
        // hosts before trusting it.
        let ownerHostId = placedHostId
        if (live.length > 1 && !live.some((h) => h.hostId === ownerHostId)) {
          const probed = await wake.time('probe_owner', () => this.probeOwner(projectId, live))
          if (probed) {
            ownerHostId = probed
            span.setAttribute('resolve.owner_probe', probed)
          }
        }
        ownerHostId ??= this.projectHost.get(projectId)

        // The placed host dropping out of the live set is NOT the same as it
        // being dead. A restart, a self-update or a rootfs rebuild takes the
        // agent's control port down for minutes while every microVM on the host
        // keeps running — longer than HOST_TTL_MS. Failing over inside that
        // window is what put a second copy beside the first on 2026-12-02
        // (SHO-666): keep the placement and let the caller retry.
        if (placedHostId && ownerHostId === placedHostId && !live.some((h) => h.hostId === placedHostId)) {
          const grace = await wake.time('owner_grace', () => this.departedHostGraceRemainingMs(placedHostId!))
          if (grace > 0) {
            if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
            wakeMode = 'owner_unreachable'
            span.setAttribute('resolve.method', 'owner_unreachable')
            span.setAttribute('resolve.owner_grace_ms', Math.round(grace))
            span.setStatus({ code: SpanStatusCode.ERROR, message: 'owner host inside its restart grace window' })
            console.warn(
              `[MetalPool] owner host ${placedHostId} for ${projectId} is out of the live set — keeping the placement ` +
                `(${Math.round(grace / 1000)}s of grace left, METAL_HOST_DEAD_MS=${METAL_HOST_DEAD_MS})`,
            )
            throw new MetalPlacementParkedError(placedHostId, grace)
          }
          console.warn(
            `[MetalPool] owner host ${placedHostId} for ${projectId} has been out of the live set past the ` +
              `${Math.round(METAL_HOST_DEAD_MS / 1000)}s grace window — re-placing`,
          )
        }

        const cands = this.candidates(projectId, ownerHostId, live)
        if (cands.length === 0) {
          if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
          this.stats.noHost++
          noHostCounter.add(1)
          span.setAttribute('resolve.method', 'no_host')
          throw new NoMetalHostError()
        }

        // forMetal: the guest runs outside OKE and must reach the AI proxy /
        // Shogo API over the PUBLIC URL (in-cluster DNS is unresolvable there).
        const env = await wake.time('build_env', buildEnv)
        let lastErr: unknown

        const budget = this.budgetFor(projectId, env, bind)
        if (budget) {
          try {
            await wake.time('budget', () => this.admitToBudget(budget.workspaceId, projectId, budget.memMiB))
          } catch (err) {
            if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
            span.setAttribute('resolve.method', 'workspace_over_budget')
            throw err
          }
        }

        // Class-aware placement (Phase 1 docker project class): a docker-class
        // assign (env.SHOGO_RUNTIME_CLASS === 'docker') should land on a host
        // that actually advertises docker support, not on whichever standard
        // host sorted first by load. This is a PREFERENCE, not a requirement —
        // if no docker-capable host is live at all we still fall through to a
        // standard host, where the agent's own pool.assign() fails closed to
        // 'standard' (loud console.error) rather than erroring the request.
        // That fail-closed behavior is what makes this reorder safe to be
        // best-effort. The one thing this must NEVER do is move the project's
        // sticky host out of first place — it is the one holding the durable
        // snapshot/data drive, and losing stickiness for a class preference
        // is exactly how a project ends up split across two hosts.
        const stickyHostId = ownerHostId
        const wantClass = env.SHOGO_RUNTIME_CLASS === 'docker' ? 'docker' : 'standard'
        const orderedCands =
          wantClass === 'standard'
            ? cands
            : [...cands].sort((a, b) => {
                const aSticky = a.hostId === stickyHostId ? 1 : 0
                const bSticky = b.hostId === stickyHostId ? 1 : 0
                if (aSticky !== bSticky) return bSticky - aSticky
                const supports = (h: HostEntry) => h.classes?.some((c) => c.vmClass === wantClass && c.supported) ?? false
                return (supports(b) ? 1 : 0) - (supports(a) ? 1 : 0)
              })

        for (const host of orderedCands) {
          // Publish the target before assigning. A cold boot outlasts a lease
          // loser's placement wait, and a loser that finds none boots a second
          // copy on its own least-loaded host. Pointed here instead, its
          // /assign joins ours (the agent singleflights per runtime key).
          const provisional = gotLease && placedHostId !== host.hostId
          span.setAttribute('resolve.host', host.hostId)
          span.setAttribute('resolve.region', host.region)
          wakeHostEntry = host
          try {
            if (provisional) await this.registry.setPlacement(projectId, host.hostId, 'local').catch(() => {})
            const res = await wake.time('assign', () => this.assignOnHost(host, projectId, env, bind, opts))
            wakeHost = res
            this.projectHost.set(projectId, host.hostId)
            // Publish placement so sibling replicas route here (cache-aware) and
            // any lease loser converges on this host. The project is now local.
            void this.registry.setPlacement(projectId, host.hostId, 'local').catch(() => {})
            if (gotLease) void this.registry.renewLease(projectId, this.holderId).catch(() => {})
            if (budget) {
              void this.registry
                .recordWorkspaceRun(budget.workspaceId, projectId, budget.memMiB, this.now())
                .catch(() => {})
            }

            const mode = res.mode ?? 'assigned'
            const source = res.source ?? 'none'
            assignmentsCounter.add(1, { mode, source })
            wakeMode = mode === 'resumed' ? 'resumed' : res.reused ? 'reused' : 'assigned'
            span.setAttribute(
              'resolve.method',
              mode === 'resumed' ? `resumed_${source}` : res.reused ? 'reused' : 'assigned',
            )
            if (res.staleReason) span.setAttribute('resolve.stale_reason', res.staleReason)
            if (mode === 'resumed') {
              this.stats.resumed++
              if (typeof res.readyMs === 'number') {
                wakeLatency.record(res.readyMs, { source })
                span.setAttribute('resolve.wake_ms', res.readyMs)
              }
            } else if (res.reused) {
              // Already-running VM re-attached (agent `live` fast-path). Not a
              // cold boot — record a warm hit so it doesn't pollute cold-miss.
              this.stats.reused++
              reusedCounter.add(1)
            } else {
              this.stats.assigned++
              this.stats.coldMiss++
              coldMissCounter.add(1)
              this.noteColdOpen(host.hostId)
            }
            await this.recordTimeToReady(span, projectId, resolveStartedAt, wakeMode, res, host)
            // Cache the resolution so repeat requests skip /assign entirely.
            if (URL_CACHE_TTL_MS > 0) {
              this.urlCache.set(projectId, {
                url: res.url,
                hostId: host.hostId,
                expiresAt: this.now() + URL_CACHE_TTL_MS,
              })
            }
            span.setStatus({ code: SpanStatusCode.OK })
            return res.url
          } catch (err) {
            lastErr = err

            // The owner is mid-restart and holding its live VMs: nothing was
            // placed and nothing was started, so retry into THIS host rather than
            // letting the loop place the project on another one — that is the
            // duplicate VM (and the lost work) this whole guard is for (SHO-720).
            if (err instanceof MetalAgentRestartingError) {
              this.projectHost.set(projectId, host.hostId)
              if (!provisional) void this.registry.setPlacement(projectId, host.hostId, 'local').catch(() => {})
              this.urlCache.delete(projectId)
              if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
              console.warn(
                `[MetalPool] agent on host ${host.hostId} is still adopting its VMs (503 x-metal-restarting) — ` +
                  `keeping the placement for ${projectId} instead of failing over`,
              )
              wakeMode = 'agent_restarting'
              span.setAttribute('resolve.method', 'agent_restarting')
              span.setStatus({ code: SpanStatusCode.ERROR, message: 'agent still adopting' })
              throw err
            }

            // A staged pre-warm targets the host that owns the key and nothing
            // else: no failover, and no placement change beyond undoing ours.
            if (opts.rootfs) {
              // A timed-out boot is still coming up there (see below).
              if (isAssignTimeout(err)) this.projectHost.set(projectId, host.hostId)
              else if (provisional) void this.registry.clearPlacement(projectId, host.hostId).catch(() => {})
              if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
              wakeMode = err instanceof RuntimePrewarmedError ? 'prewarmed' : 'staged_failed'
              span.setAttribute('resolve.method', wakeMode)
              throw err
            }

            this.stats.hostErrors++
            hostErrorCounter.add(1, {
              host: host.hostId,
              reason: isAssignTimeout(err) ? 'timeout' : err instanceof MetalHostUnreachableError ? 'unreachable' : 'error',
            })

            // A timeout is not a failure, it is an unfinished boot.
            //
            // The agent does not abandon the assign when we stop listening — it
            // finishes hydrating and ends up owning a live VM. Treating that as
            // "this host is broken", clearing the placement and assigning the
            // next host is precisely how one project comes to be assigned on
            // two hosts at once, each accumulating a divergent workspace and
            // racing to write the same S3 keys on suspend.
            //
            // It bites hardest exactly when it hurts most: a cold boot after a
            // runtime image change has to pull the archive and rebuild, which
            // routinely outlasts ASSIGN_TIMEOUT_MS, so the slowest projects are
            // the ones that get duplicated. Record this host as the owner —
            // it is the one bringing the project up — and let the caller retry
            // into it rather than scattering the project across the fleet.
            if (isAssignTimeout(err)) {
              this.noteColdOpen(host.hostId)
              this.projectHost.set(projectId, host.hostId)
              void this.registry.setPlacement(projectId, host.hostId, 'local').catch(() => {})
              this.urlCache.delete(projectId)
              if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
              console.warn(
                `[MetalPool] assign on host ${host.hostId} for ${projectId} did not answer within ` +
                  `${ASSIGN_TIMEOUT_MS}ms — still booting there; keeping placement instead of failing over`,
              )
              wakeMode = 'assign_timeout'
              span.setAttribute('resolve.method', 'assign_timeout')
              span.setStatus({ code: SpanStatusCode.ERROR, message: 'assign timed out' })
              throw err
            }

            // The owner's agent not answering is not the owner's VM being gone:
            // microVMs keep running through an agent restart (every release
            // restarts the fleet's agents). Failing over here boots a second
            // copy next to the live one. Keep the placement and let the caller
            // retry; a host that is really dead ages out of the live set and
            // the next resolve places the project elsewhere.
            if (err instanceof MetalHostUnreachableError && host.hostId === stickyHostId) {
              // Keep a placement that existed, not one written above: nothing
              // confirms this host still holds the key.
              if (provisional) void this.registry.clearPlacement(projectId, host.hostId).catch(() => {})
              this.urlCache.delete(projectId)
              if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
              console.warn(
                `[MetalPool] owner host ${host.hostId} for ${projectId} unreachable — keeping placement instead of failing over`,
              )
              wakeMode = 'owner_unreachable'
              span.setAttribute('resolve.method', 'owner_unreachable')
              span.setStatus({ code: SpanStatusCode.ERROR, message: 'owner host unreachable' })
              throw err
            }

            // A host that ANSWERED with an error can still be running the key:
            // on 2026-10-17 latitude-dal-1 replied 500 (Firecracker boot
            // failure) for a runtime it went on to run, and failing over
            // put a second copy on dal-2. Ask before moving on.
            if (!(err instanceof MetalHostUnreachableError) && (await this.hostIsRunning(host, projectId))) {
              this.projectHost.set(projectId, host.hostId)
              void this.registry.setPlacement(projectId, host.hostId, 'local').catch(() => {})
              this.urlCache.delete(projectId)
              if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
              console.warn(
                `[MetalPool] assign on host ${host.hostId} failed for ${projectId} but the host is running it — ` +
                  `keeping placement instead of failing over: ${(err as any)?.message ?? err}`,
              )
              wakeMode = 'assign_failed_owner'
              span.setAttribute('resolve.method', 'assign_failed_owner')
              span.setStatus({ code: SpanStatusCode.ERROR, message: 'assign failed on owner host' })
              throw err
            }

            // Drop stickiness/placement/cache so we don't keep hammering a dead host.
            if (this.projectHost.get(projectId) === host.hostId) this.projectHost.delete(projectId)
            this.urlCache.delete(projectId)
            void this.registry.clearPlacement(projectId, host.hostId).catch(() => {})
            console.warn(`[MetalPool] assign on host ${host.hostId} failed for ${projectId}: ${(err as any)?.message ?? err}`)
          }
        }

        // Nothing succeeded — release the lease we hold so a retry (here or on a
        // sibling replica) isn't blocked waiting for the TTL to expire.
        if (gotLease) void this.registry.releaseLease(projectId, this.holderId).catch(() => {})
        span.setAttribute('resolve.method', 'all_hosts_failed')
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'all metal hosts failed' })
        throw lastErr ?? new NoMetalHostError('all metal hosts failed')
      } catch (err: any) {
        span.recordException(err)
        throw err
      } finally {
        // The caller retries these into the same host, so the user is still
        // waiting: remember when the wait began for metal.time_to_ready_ms.
        if (RETRIED_WAKE_MODES.has(wakeMode)) {
          void this.registry.markWakeStart?.(projectId, resolveStartedAt)?.catch(() => {})
        }
        wake.record(span, wakeMode, wakeHost, wakeHostEntry)
        span.end()
      }
    })
  }

  /**
   * Record what the user waited for this runtime. A slow open spans several
   * resolves (each /assign gives up after ASSIGN_TIMEOUT_MS and the caller
   * retries), so the wait starts at the first attempt, shared across replicas
   * via the registry. The retry that finally succeeds usually re-attaches the
   * VM the timed-out attempt left booting; its host phases arrive as
   * `lateWake` and are recorded here so slow opens are not invisible.
   */
  private async recordTimeToReady(
    span: { setAttribute(k: string, v: string | number): unknown },
    projectId: string,
    resolveStartedAt: number,
    wakeMode: string,
    res: AssignResult,
    host: HostEntry,
  ): Promise<void> {
    const firstAttemptAt = (await this.registry.takeWakeStart?.(projectId)?.catch(() => null)) ?? null
    const waitedMs = Math.max(0, this.now() - (firstAttemptAt ?? resolveStartedAt))
    const path = firstAttemptAt ? 'after_timeout' : wakeMode
    span.setAttribute('wake.time_to_ready_ms', waitedMs)
    span.setAttribute('wake.ready_path', path)
    timeToReady.record(waitedMs, { path, host_id: host.hostId, region: host.region })

    const repo = res.repo ?? (firstAttemptAt ? res.lateWake?.repo : undefined)
    if (repo) {
      span.setAttribute('wake.repo.mode', repo.mode)
      span.setAttribute('wake.repo.bytes', repo.bytes)
      span.setAttribute('wake.repo.bundles', repo.bundles)
      span.setAttribute('wake.repo.foreground_ms', repo.foregroundMs)
      repoHydrateCounter.add(1, { mode: repo.mode, host_id: host.hostId })
      if (repo.bytes > 0) repoHydrateBytes.record(repo.bytes, { host_id: host.hostId })
    }

    const late = firstAttemptAt ? res.lateWake : undefined
    if (late) {
      const mode = `late_${late.mode}`
      span.setAttribute('wake.late.mode', late.mode)
      if (late.staleReason) span.setAttribute('wake.late.stale_reason', late.staleReason)
      if (typeof late.totalMs === 'number') {
        span.setAttribute('wake.late.host.total_ms', late.totalMs)
        wakeTotal.record(late.totalMs, {
          mode,
          source: late.source ?? 'none',
          stale_reason: late.staleReason ?? 'none',
          suspend_reason: late.suspendReason ?? 'unknown',
          host_id: host.hostId,
        })
      }
      for (const [phase, ms] of Object.entries(late.phases ?? {})) {
        if (typeof ms !== 'number') continue
        span.setAttribute(`wake.late.host.${phase}_ms`, ms)
        wakePhase.record(ms, { phase: `host.${phase}`, mode, host_id: host.hostId })
      }
    }
  }

  /** Whether `host` reports a running VM for `projectId`. False when it can't say. */
  private async hostIsRunning(host: HostEntry, projectId: string): Promise<boolean> {
    const state = await this.runtimeStateOnHost(host, projectId)
    // `assigning` is a boot in flight: the host holds the key even though the
    // guest does not answer yet. Reading that as "not running" is how an
    // /assign 500 during a cold boot failed a project over onto a second host
    // (SHO-666).
    return state === 'assigned' || state === 'assigning'
  }

  /** The guest state one host reports for a key, or undefined if it can't say. */
  private async runtimeStateOnHost(host: HostEntry, projectId: string): Promise<string | undefined> {
    try {
      const res = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/status`, {
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId }),
        signal: AbortSignal.timeout(OWNER_PROBE_TIMEOUT_MS),
      })
      if (!res.ok) return undefined
      return ((await res.json()) as { state?: string }).state
    } catch {
      return undefined
    }
  }

  /**
   * How much of a departed host's grace window is left, in ms. 0 means "past
   * it — the project may be re-placed". Also 0 when this control plane knows
   * the host was cordoned (draining), or is gone from the declared fleet: both
   * are decisions to move the project, not an outage to wait out.
   *
   * The window is wider than HOST_TTL_MS on purpose: microVMs outlive an agent
   * restart, a self-update and a rootfs rebuild, while the control port is down
   * for all of them (SHO-666).
   */
  private async departedHostGraceRemainingMs(hostId: string): Promise<number> {
    if (this.cordoned.has(hostId)) return 0
    if (await this.hostIsRetired(hostId)) return 0
    const shared = await this.registry.getHostLastSeen(hostId).catch(() => null)
    const last = Math.max(shared ?? 0, this.hosts.get(hostId)?.lastSeenAt ?? 0)
    // Nothing has ever told us this host existed, so nothing is running there
    // that we could be racing. Re-place.
    if (!last) return 0
    return last + METAL_HOST_DEAD_MS - this.now()
  }

  /**
   * An admin disabled this host in `metal.fleet.hosts`: it is being retired, so
   * its placements must move rather than wait. A host that is merely missing
   * from the DB list or the committed baseline (newly provisioned, staging,
   * burst) is NOT retired — that distinction is what keeps this grace window
   * from turning every unknown host into an instant failover.
   */
  hostIsRetired: (hostId: string) => Promise<boolean> = async (hostId) => {
    try {
      const { getMetalHostRecordMap } = await import('./metal-fleet-hosts')
      return (await getMetalHostRecordMap()).get(hostId)?.enabled === false
    } catch {
      return false
    }
  }

  /**
   * Ask the hosts themselves which one holds a key — running first, then a
   * local snapshot. Used when there's no live placement: one that expired, was
   * cleared, or names a host that isn't live must not lead to a second VM for a
   * key a host is still running.
   */
  private async probeOwner(projectId: string, hosts: HostEntry[]): Promise<string | undefined> {
    const states = await Promise.all(
      hosts.map(async (h) => {
        try {
          const res = await this.fetchImpl(`http://${h.meshIp}:${h.agentPort}/status`, {
            method: 'POST',
            headers: this.agentHeaders(),
            body: JSON.stringify({ projectId }),
            signal: AbortSignal.timeout(OWNER_PROBE_TIMEOUT_MS),
          })
          if (!res.ok) return undefined
          return ((await res.json()) as { state?: string }).state
        } catch {
          return undefined
        }
      }),
    )
    const holding = (state: string) => hosts[states.indexOf(state)]?.hostId
    // `assigning` (a boot in flight) holds the key just as `assigned` does: the
    // host is bringing the project up, so no second copy may be placed
    // elsewhere while it does (SHO-666).
    return holding('assigned') ?? holding('assigning') ?? holding('suspended')
  }

  /**
   * Wait (bounded) for the lease winner to publish a placement, so a lease loser
   * routes to the SAME host instead of racing to a different one. Returns null
   * if none appears in time (caller falls back to normal candidate ordering).
   */
  private async waitForPlacement(projectId: string, timeoutMs = 3000, stepMs = 100): Promise<{ hostId: string } | null> {
    const deadline = this.now() + timeoutMs
    for (;;) {
      const p = await this.registry.getPlacement(projectId).catch(() => null)
      if (p) return p
      if (this.now() >= deadline) return null
      await new Promise((r) => setTimeout(r, stepMs))
    }
  }

  /**
   * Bearer-over-mesh headers for node-agent control calls.
   *
   * The fallback to `SHOGO_INTERNAL_SECRET` is not a convenience: in production
   * `METAL_REGISTER_TOKEN` is unset on the API pods, so reading only that name
   * sent NO Authorization header at all, on every control call, in both regions.
   * The agents never noticed because they did not check — which is exactly why
   * :9900 sat open to the internet. Hosts do set `METAL_REGISTER_TOKEN`, and its
   * value is byte-identical to the API's `SHOGO_INTERNAL_SECRET`, so reading
   * both names here makes the header correct today with no secret to distribute.
   *
   * This mirrors the inbound direction, which has always accepted either name
   * (`expectedToken()` in routes/metal.ts). Keep the two in step: they are the
   * same trust relationship viewed from opposite ends.
   */
  private agentHeaders(): Record<string, string> {
    const token = process.env.METAL_REGISTER_TOKEN || process.env.SHOGO_INTERNAL_SECRET
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
  }

  /**
   * The live host currently holding a project — its sticky placement. Prefers
   * this replica's in-memory stickiness, then the shared placement registry (the
   * project may be placed on a host this replica hasn't personally heard from).
   * Returns undefined when the project isn't placed anywhere live.
   */
  private async hostForProject(projectId: string): Promise<HostEntry | undefined> {
    const localId = this.projectHost.get(projectId)
    if (localId) {
      const h = this.hosts.get(localId)
      if (h && h.lastSeenAt >= this.now() - HOST_TTL_MS) return h
    }
    const placed = await this.registry.getPlacement(projectId).catch(() => null)
    const placedId = placed?.hostId ?? localId
    if (placedId) {
      const live = await this.liveHostsShared()
      const liveHit = live.find((h) => h.hostId === placedId)
      if (liveHit) return liveHit
      // Transiently-stale owner: the host is outside the live TTL window right now
      // (a missed heartbeat under load) but we still know where it lives. Fall back
      // to the last-known in-memory entry so a delete/stop/status racing that lapse
      // still reaches the REAL owner instead of silently treating it as gone — the
      // difference between a clean teardown and a leaked snapshot.
      return this.hosts.get(placedId)
    }
    return undefined
  }

  /**
   * Project-scoped runtime status (exists/ready/replicas) — the metal analog of
   * KnativeProjectManager.getStatus, powering the substrate `getStatus()`. Reads
   * the host holding the project; a project placed nowhere live reports absent.
   */
  async getProjectStatus(projectId: string): Promise<{ exists: boolean; ready: boolean; replicas: number; url?: string }> {
    const host = await this.hostForProject(projectId)
    if (!host) return { exists: false, ready: false, replicas: 0 }
    try {
      const res = await this.agentFetch(host, `http://${host.meshIp}:${host.agentPort}/status`, () => ({
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId }),
        signal: AbortSignal.timeout(5000),
      }))
      if (!res.ok) return { exists: false, ready: false, replicas: 0 }
      const b = (await res.json()) as { exists?: boolean; ready?: boolean; replicas?: number; url?: string }
      return { exists: !!b.exists, ready: !!b.ready, replicas: b.replicas ?? 0, url: b.url }
    } catch {
      return { exists: false, ready: false, replicas: 0 }
    }
  }

  /**
   * Full host-side state of a runtime key, including rootfs freshness and user
   * activity. Null when the key isn't placed on any known host, or the host
   * didn't answer.
   */
  async getRuntimeHostStatus(runtimeKey: string): Promise<RuntimeHostStatus | null> {
    const host = await this.hostForProject(runtimeKey)
    if (!host) return null
    try {
      const res = await this.agentFetch(host, `http://${host.meshIp}:${host.agentPort}/status`, () => ({
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId: runtimeKey }),
        signal: AbortSignal.timeout(5000),
      }))
      if (!res.ok) return null
      const b = (await res.json()) as Partial<RuntimeHostStatus> & { exists?: boolean; ready?: boolean }
      const state = b.state ?? (b.ready ? 'assigned' : b.exists ? 'suspended' : 'none')
      return {
        hostId: host.hostId,
        region: host.region,
        state,
        rootfsFresh: b.rootfsFresh,
        assignedAt: b.assignedAt,
        lastRealActivityAt: b.lastRealActivityAt,
        realIdleMs: b.realIdleMs,
        activeStreams: b.activeStreams,
        snapshotRootfsIdentity: b.snapshotRootfsIdentity,
        stagedSnapshotIdentity: b.stagedSnapshotIdentity,
      }
    } catch {
      return null
    }
  }

  /**
   * Guest status of one runtime key on one specific host (SHO-666). Used by the
   * audit repair, which has to look at BOTH copies of a split before it decides
   * which one is safe to drop. `undefined` when the host can't answer.
   */
  async runtimeStatusOn(hostId: string, runtimeKey: string): Promise<{ state?: string; busy?: boolean; activeStreams?: number; durability?: { state?: string } } | undefined> {
    const host =
      (await this.liveHostsShared()).find((h) => h.hostId === hostId) ?? this.hosts.get(hostId)
    if (!host) return undefined
    try {
      const res = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/status`, {
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId: runtimeKey }),
        signal: AbortSignal.timeout(OWNER_PROBE_TIMEOUT_MS),
      })
      if (!res.ok) return undefined
      return (await res.json()) as { state?: string; busy?: boolean; activeStreams?: number; durability?: { state?: string } }
    } catch {
      return undefined
    }
  }

  /**
   * Drop ONE host's copy of a runtime without writing anything durable (SHO-666).
   *
   * This is the split-brain repair's only mutation: the host stops the VM and
   * forgets it locally, and the durable objects stay exactly as the kept copy
   * wrote them. The agent refuses (409) when the copy holds work durable does
   * not; `harvestTo` parks that work under the quarantine prefix first.
   *
   * The placement owner is normally the copy that must survive, so discarding
   * it is refused unless the caller names the copy to keep with `keepHostId`.
   * That case is real: a re-place can boot the second copy and have *it* write
   * the durable store, leaving the owner empty while the other copy holds the
   * work (SHO-666 evidence, ws:proj:83137f42 and ws:proj:171d5ff4, where the
   * owner had done no work and the non-owner held an hour of it). When the
   * owner is discarded the placement is re-pointed at the kept copy, or the
   * next resolve would assign a third.
   */
  async discardCopy(
    runtimeKey: string,
    hostId: string,
    opts: { harvestTo?: string; keepHostId?: string } = {},
  ): Promise<{
    discarded: boolean
    alreadyStopped?: boolean
    refused?: boolean
    reason?: string
    harvested?: string[]
    placementMoved?: boolean
  }> {
    const placement = await this.registry.getPlacement(runtimeKey).catch(() => null)
    const discardingOwner = placement?.hostId === hostId
    if (discardingOwner) {
      if (!opts.keepHostId) {
        throw new Error(
          `refusing to discard ${runtimeKey} on ${hostId}: it is the placement owner — pass keepHostId to replace it`,
        )
      }
      if (opts.keepHostId === hostId) {
        throw new Error(`refusing to discard ${runtimeKey} on ${hostId}: keepHostId is the host being discarded`)
      }
      const kept = await this.runtimeStatusOn(opts.keepHostId, runtimeKey)
      // `assigning` is a boot in flight with no guest yet. Keeping that copy
      // would remove the only running one if the boot never completes, so the
      // caller is told to retry once it is up instead.
      if (kept?.state === 'assigning') {
        throw new Error(
          `refusing to discard ${runtimeKey} on ${hostId}: the copy to keep (${opts.keepHostId}) is still booting — retry once it reports assigned`,
        )
      }
      if (kept?.state !== 'assigned') {
        throw new Error(
          `refusing to discard ${runtimeKey} on ${hostId}: the copy to keep (${opts.keepHostId}) does not hold it (state=${kept?.state ?? 'unreachable'})`,
        )
      }
    }
    const host = (await this.liveHostsShared()).find((h) => h.hostId === hostId) ?? this.hosts.get(hostId)
    if (!host) return { discarded: false, reason: `host ${hostId} is not known here` }
    try {
      const res = await this.agentFetch(host, `http://${host.meshIp}:${host.agentPort}/stop`, () => ({
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId: runtimeKey, discard: true, ...(opts.harvestTo ? { harvestTo: opts.harvestTo } : {}) }),
        signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
      }))
      const body: any = await res.json().catch(() => ({}))
      if (!res.ok || body?.refused === true) {
        return {
          discarded: false,
          refused: body?.refused === true,
          reason: body?.reason ?? body?.error ?? `host answered ${res.status}`,
        }
      }
      const out = {
        discarded: body?.discarded === true,
        alreadyStopped: body?.alreadyStopped === true,
        ...(Array.isArray(body?.harvested) ? { harvested: body.harvested as string[] } : {}),
        ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
      }
      // The owner's copy is gone: point the placement at the copy we kept, or
      // the next resolve finds no owner and assigns a third. This runs outside
      // the catch below — the VM is already dropped, so reporting
      // `discarded: false` here would tell the operator nothing happened while
      // the placement still named a host that no longer has the key.
      if (out.discarded && discardingOwner && opts.keepHostId) {
        try {
          await this.registry.setPlacement(runtimeKey, opts.keepHostId, placement?.tier ?? 'local')
          this.invalidateUrlCache(runtimeKey)
          console.log(`[metal] split repair moved the placement for ${runtimeKey}: ${hostId} → ${opts.keepHostId}`)
        } catch (err) {
          const reason = `discarded ${hostId} but could NOT move the placement to ${opts.keepHostId}: ${(err as any)?.message ?? err} — re-point it by hand`
          console.error(`[metal] split repair ${runtimeKey}: ${reason}`)
          return { ...out, placementMoved: false, reason }
        }
      }
      return { ...out, ...(discardingOwner && opts.keepHostId ? { placementMoved: true } : {}) }
    } catch (err) {
      return { discarded: false, reason: (err as any)?.message ?? String(err) }
    }
  }

  /**
   * Stop a project (suspend-to-snapshot, freeing host RAM) — the metal analog of
   * scaling a Knative service to zero. Best-effort and idempotent: no live
   * placement, a down host, or an already-stopped project are all no-ops.
   *
   * Returns whether the project was actually suspended. The node-agent refuses
   * to suspend a project mid-generation (an active agent message) and reports
   * `busy` instead; callers (the per-user open-cap enforcer) use this to leave a
   * busy project running and retry later rather than killing its live turn.
   */
  async stopProject(projectId: string): Promise<StopResult> {
    // A stop suspends the VM (URL goes away) — drop the cached URL up front so a
    // racing resolve can't hand back a soon-to-be-dead endpoint.
    this.urlCache.delete(projectId)
    const host = await this.hostForProject(projectId)
    if (!host) return { suspended: false, busy: false }
    // The host replies to /stop only after uploading the durable snapshot, but
    // the runtime is suspended (and reports so on /status) before that upload.
    const pollMs = parseInt(process.env.METAL_STOP_CONFIRM_POLL_MS || '3000', 10)
    return new Promise<StopResult>((resolve) => {
      let done = false
      const finish = (r: StopResult) => {
        if (done) return
        done = true
        resolve(r)
      }
      void this.requestStop(host, projectId).then(finish)
      void (async () => {
        while (!done) {
          await new Promise<void>((r) => setTimeout(r, pollMs).unref?.())
          if (done) return
          const st = await this.getRuntimeHostStatus(projectId)
          if (st?.state === 'suspended') finish({ suspended: true, busy: false })
        }
      })()
    })
  }

  /** `stopProject`, telling "placed nowhere" apart from "the host refused". */
  async stopRuntimeConfirmed(runtimeKey: string): Promise<boolean> {
    // No placement means "nothing to stop" only if this process can see the
    // fleet. With no live host in view (registry down, not connected yet) an
    // empty answer proves nothing.
    if (!(await this.hostForProject(runtimeKey))) return (await this.liveHostsShared()).length > 0
    return (await this.stopProject(runtimeKey)).suspended
  }

  private async requestStop(host: HostEntry, projectId: string): Promise<StopResult> {
    try {
      const res = await this.agentFetch(host, `http://${host.meshIp}:${host.agentPort}/stop`, () => ({
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId }),
        signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
      }))
      const body: any = await res.json().catch(() => ({}))
      const busy = body?.busy === true
      // Only treat it as suspended when the agent confirms it (fresh suspend or
      // already-stopped). A busy/ambiguous reply → not suspended.
      // A retire (stale rootfs) stopped the VM too, just without a snapshot.
      const retired = body?.retired === true
      // The VM kept running because its HEAD is not in the durable repo yet.
      // Stopping it anyway is how unsaved work disappears (SHO-442).
      const refused = body?.refused === true
      const suspended = body?.suspended === true || body?.alreadyStopped === true || retired
      if (busy) {
        console.log(`[MetalPool] stop ${projectId} on ${host.hostId} skipped: busy (active message)`)
      }
      if (refused) {
        console.warn(
          `[MetalPool] stop ${projectId} on ${host.hostId} refused: ${body?.reason ?? 'unsaved repo work'} — still running`,
        )
      }
      const memBytes = typeof body?.memBytes === 'number' ? body.memBytes : undefined
      return {
        suspended,
        busy,
        ...(memBytes !== undefined ? { memBytes } : {}),
        ...(retired ? { retired } : {}),
        ...(refused ? { refused, ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}) } : {}),
        ...(body?.staged === true ? { staged: true } : {}),
        ...(typeof body?.snapshotRootfsIdentity === 'string' ? { snapshotRootfsIdentity: body.snapshotRootfsIdentity } : {}),
      }
    } catch (err) {
      // The host answers /stop only once the snapshot is uploaded, which can
      // outlast the timeout under load; by then the VM is usually suspended.
      const settled = await this.getRuntimeHostStatus(projectId)
      if (settled?.state === 'suspended') {
        console.log(
          `[MetalPool] stop ${projectId} on ${host.hostId}: /stop outlasted ${STOP_TIMEOUT_MS}ms, host reports it suspended`,
        )
        return { suspended: true, busy: false }
      }
      console.warn(
        `[MetalPool] stop ${projectId} on ${host.hostId} failed: ${(err as any)?.message ?? err}` +
          (settled ? ` (host state: ${settled.state})` : ''),
      )
      return { suspended: false, busy: false }
    }
  }

  /**
   * Apply an instance-tier change to a project — the metal analog of
   * KnativeProjectManager.patchProjectResources. Firecracker can't hot-resize
   * vCPU/RAM, so those take effect on the project's next cold boot/resume (the
   * assign env, derived from the tier, is re-read then). What we push LIVE to the
   * owning host is the always-on flag (paid tier ⇄ free) so an upgrade stops the
   * idle reaper immediately and a downgrade re-arms it. Best-effort + idempotent:
   * a project placed nowhere live is a no-op (its next boot picks up the tier).
   */
  async resizeProject(
    projectId: string,
    resources: { cpu?: string; memory?: string; disk?: string; minScale?: number },
  ): Promise<ResizeOutcome[]> {
    const alwaysOn = (resources.minScale ?? 0) >= 1
    const workspaceDriveMiB = diskStringToMiB(resources.disk)
    // Both keys a live runtime can be registered under: Studio opens a project
    // as its anchored workspace runtime (`ws:proj:<id>`), and a bare project id
    // is what an older/plain assign used. Either may be the live one.
    const keys = [...new Set([projectId, workspaceRuntimeKey('', projectId)])]
    return Promise.all(
      keys.map(async (key): Promise<ResizeOutcome> => {
        const host = await this.hostForProject(key)
        // Not live anywhere: nothing to grow now. Say so explicitly rather than
        // returning a bare key that reads as success — the size is saved and the
        // next open applies it (SHO-701).
        if (!host) return { key, pending: 'next_open' }
        try {
          const res = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/resize`, {
            method: 'POST',
            headers: this.agentHeaders(),
            body: JSON.stringify({
              projectId: key,
              alwaysOn,
              ...(workspaceDriveMiB !== undefined ? { workspaceDriveMiB } : {}),
            }),
            signal: AbortSignal.timeout(ASSIGN_TIMEOUT_MS),
          })
          const body: any = await res.json().catch(() => ({}))
          if (!res.ok) {
            return { key, error: body?.error ?? `host answered ${res.status}` }
          }
          // The host reports the drive grow result per key; 'unsupported' means
          // this host cannot grow drives live (drives off, or a guest without
          // the endpoint), and `diskError` is a grow that failed — the guest did
          // not grow, or the drive file was missing (SHO-401, SHO-701).
          return {
            key,
            ...(body?.disk !== undefined ? { disk: body.disk } : {}),
            ...(body?.applied?.diskError ? { error: body.applied.diskError } : {}),
          }
        } catch (err: any) {
          const message = err?.message ?? String(err)
          console.warn(`[MetalPool] resize ${key} on ${host.hostId} failed: ${message}`)
          return { key, error: message }
        }
      }),
    )
  }

  /**
   * Grow a bare `ws:<workspaceId>` workspace runtime's drive live (SHO-401).
   * The workspace runtime is keyed by workspace, not by any project, so
   * `resizeProject` never reaches it. Returns the host's grow result.
   */
  async resizeWorkspaceRuntime(
    workspaceId: string,
    resources: { disk?: string },
  ): Promise<ResizeOutcome[]> {
    const key = workspaceRuntimeKey(workspaceId)
    const workspaceDriveMiB = diskStringToMiB(resources.disk)
    const host = await this.hostForProject(key)
    // Not live: saved, applied on the next open (SHO-701).
    if (!host) return [{ key, pending: 'next_open' }]
    try {
      const res = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/resize`, {
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({
          projectId: key,
          ...(workspaceDriveMiB !== undefined ? { workspaceDriveMiB } : {}),
        }),
        signal: AbortSignal.timeout(ASSIGN_TIMEOUT_MS),
      })
      const body: any = await res.json().catch(() => ({}))
      if (!res.ok) return [{ key, error: body?.error ?? `host answered ${res.status}` }]
      return [
        {
          key,
          ...(body?.disk !== undefined ? { disk: body.disk } : {}),
          ...(body?.applied?.diskError ? { error: body.applied.diskError } : {}),
        },
      ]
    } catch (err: any) {
      const message = err?.message ?? String(err)
      console.warn(`[MetalPool] resize ${key} on ${host.hostId} failed: ${message}`)
      return [{ key, error: message }]
    }
  }

  /**
   * Staging durability e2e only: ask the host holding `runtimeKey` to crash its
   * VM or drop its snapshot (`POST /e2e/fault`, a 404 unless the host runs
   * with METAL_E2E_FAULTS=1).
   */
  async injectE2eFault(runtimeKey: string, action: string): Promise<{ status: number; body: unknown }> {
    this.urlCache.delete(runtimeKey)
    const host = await this.hostForProject(runtimeKey)
    if (!host) return { status: 404, body: { ok: false, error: `no live host holds ${runtimeKey}` } }
    const res = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/e2e/fault`, {
      method: 'POST',
      headers: this.agentHeaders(),
      body: JSON.stringify({ projectId: runtimeKey, action }),
      signal: AbortSignal.timeout(ASSIGN_TIMEOUT_MS),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  /**
   * Permanently destroy a project's runtime everywhere on the fleet — the metal
   * analog of KnativeProjectManager.deleteProject. Fans out to EVERY live host
   * (not just the current placement): after a failover a stale local/durable
   * snapshot can linger on another host, and a project delete must leak nothing.
   *
   * Crucially it ALSO targets the project's own placement host even when that
   * host has briefly dropped out of the live TTL window (via hostForProject's
   * stale fallback). A delete very often races exactly such a lapse — a busy box
   * missing a heartbeat right as its project is deleted — and destroying only the
   * *live* set there silently leaves the snapshot behind forever (observed on
   * staging: the delete ran, but only Knative teardown fired and the metal
   * snapshot leaked until GC). Also clears routing/placement/lease.
   *
   * It reports what each host did (SHO-743): a host that refused or never
   * answered still holds the VM, and swallowing that made a failed teardown
   * indistinguishable from a successful one — the orphan reaper counted a reap
   * that never happened and staging kept 14 runtimes no row owned. Every failure
   * is logged and counted here; `failures` is empty only when every host
   * confirmed.
   */
  async destroyProject(
    projectId: string,
    opts: { hosts?: string[]; phase?: 'project' | 'published' | 'workspace' } = {},
  ): Promise<DestroyReport> {
    const targets = new Map<string, HostEntry>()
    for (const h of await this.liveHostsShared()) targets.set(h.hostId, h)
    const owner = await this.hostForProject(projectId)
    if (owner) targets.set(owner.hostId, owner)
    // Hosts a caller already knows hold this key (the audit's own sighting), for
    // the case where placement was cleared with the owning row — the key is then
    // unplaced, and the live set is the only other way to reach it.
    for (const hostId of opts.hosts ?? []) {
      const known = this.hosts.get(hostId)
      if (known) targets.set(hostId, known)
    }

    const failures: DestroyReport['failures'] = []
    await Promise.all(
      [...targets.values()].map(async (h) => {
        try {
          const res = await this.fetchImpl(`http://${h.meshIp}:${h.agentPort}/destroy`, {
            method: 'POST',
            headers: this.agentHeaders(),
            body: JSON.stringify({ projectId }),
            signal: AbortSignal.timeout(ASSIGN_TIMEOUT_MS),
          })
          if (!res.ok) {
            const body: any = await res.json().catch(() => ({}))
            failures.push({ hostId: h.hostId, error: body?.error ?? `host answered ${res.status}` })
          }
        } catch (err: any) {
          failures.push({ hostId: h.hostId, error: err?.message ?? String(err) })
        }
      }),
    )

    if (failures.length > 0) {
      destroyFailureCounter.add(1, { phase: opts.phase ?? 'project' })
      console.error(
        `[MetalPool] destroy ${projectId} left ${failures.length}/${targets.size} host(s) holding it: ` +
          failures.map((f) => `${f.hostId} (${f.error})`).join(', '),
      )
    }

    this.projectHost.delete(projectId)
    this.urlCache.delete(projectId)
    await this.registry.clearPlacement(projectId).catch(() => {})
    await this.registry.releaseLease(projectId, this.holderId).catch(() => {})
    return { key: projectId, hosts: [...targets.keys()], failures }
  }

  /**
   * Tear down every runtime a WORKSPACE holds (SHO-743): each project's
   * published microVM and the workspace session runtime `ws:<workspaceId>`.
   *
   * A workspace delete cascades its project rows through Prisma, so the project
   * delete hook — the only thing that destroys a project's metal runtime — never
   * runs, and every VM the workspace had assigned survived its own deletion.
   * Staging's host was carrying 14 such runtimes. The per-project dev/preview
   * keys (`ws:proj:<id>`, bare id) are torn down by `destroyWorkspaceRuntimes`,
   * which owns the cross-substrate fan-out.
   */
  async destroyWorkspace(workspaceId: string, projectIds: string[]): Promise<WorkspaceDestroyReport> {
    const keys = [
      ...projectIds.map((projectId) => publishedRuntimeKey(projectId)),
      workspaceRuntimeKey(workspaceId),
    ]
    const failures: WorkspaceDestroyReport['failures'] = []
    const hosts = new Set<string>()
    // Four at a time: a 43-project workspace is 44 teardowns, each fanning out to
    // every live host, and the host agent serialises its own work anyway.
    for (let i = 0; i < keys.length; i += 4) {
      const reports = await Promise.all(
        keys.slice(i, i + 4).map((key) => this.destroyProject(key, { phase: 'workspace' })),
      )
      for (const r of reports) {
        for (const h of r.hosts) hosts.add(h)
        for (const f of r.failures) failures.push({ key: r.key, hostId: f.hostId, error: f.error })
      }
    }
    return { keys, hosts: [...hosts], failures }
  }

  /**
   * Restart a runtime from a clean cold boot WITHOUT losing anything — the fix
   * for a VM whose processes are wedged. A stop would suspend to a snapshot and
   * the next open would resume the same wedged processes; `destroyProject`
   * would drop the snapshot, which may hold the only copy of recent work.
   *
   * The owning host backs up source, git and database from the live guest
   * (resuming it first if only a snapshot exists) and only then stops it
   * without a snapshot. `buildEnv` supplies the same env an open would, for
   * that resume. Without `force`, any failed backup aborts with nothing
   * removed (`ok: false`, the host's report says which step failed).
   */
  async recycleRuntime(
    runtimeKey: string,
    opts: { force?: boolean; reason?: string; buildEnv?: () => Promise<Record<string, string>> } = {},
  ): Promise<RecycleResult> {
    this.urlCache.delete(runtimeKey)
    const host = await this.hostForProject(runtimeKey)
    if (!host) return { found: false, ok: false }
    let env: Record<string, string> = {}
    if (opts.buildEnv) {
      try {
        env = await opts.buildEnv()
      } catch (err) {
        console.warn(`[MetalPool] recycle ${runtimeKey}: env build failed (${(err as any)?.message ?? err}); resuming without env`)
      }
    }
    try {
      const res = await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/recycle`, {
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId: runtimeKey, force: !!opts.force, reason: opts.reason, env }),
        // Backups of a large project can take minutes.
        signal: AbortSignal.timeout(10 * 60_000),
      })
      const report: any = await res.json().catch(() => ({}))
      if (res.status === 404) {
        return { found: true, ok: false, hostId: host.hostId, error: 'host agent predates /recycle' }
      }
      return { found: true, ok: res.ok && report?.aborted === false, hostId: host.hostId, report }
    } catch (err) {
      return { found: true, ok: false, hostId: host.hostId, error: (err as any)?.message ?? String(err) }
    } finally {
      this.urlCache.delete(runtimeKey)
    }
  }

  /**
   * Every project running or cached on the fleet — the metal analog of
   * KnativeProjectManager.listAllServices, for the admin panel + infra metrics.
   * Queries each live host's /vms; a down host is skipped rather than failing.
   */
  async listProjects(): Promise<Array<{ projectId: string; ready: boolean; url?: string; host?: string; region?: string }>> {
    const hosts = await this.liveHostsShared()
    const out: Array<{ projectId: string; ready: boolean; url?: string; host?: string; region?: string }> = []
    await Promise.all(
      hosts.map(async (h) => {
        try {
          const res = await this.fetchImpl(`http://${h.meshIp}:${h.agentPort}/vms`, {
            headers: this.agentHeaders(),
            signal: AbortSignal.timeout(5000),
          })
          if (!res.ok) return
          const b = (await res.json()) as {
            assigned?: Array<{ projectId: string; url?: string }>
            suspended?: Array<{ projectId: string }>
          }
          for (const a of b.assigned ?? []) out.push({ projectId: a.projectId, ready: true, url: a.url, host: h.hostId, region: h.region })
          for (const s of b.suspended ?? []) out.push({ projectId: s.projectId, ready: false, host: h.hostId, region: h.region })
        } catch {
          /* skip a host that didn't answer */
        }
      }),
    )
    return out
  }

  /**
   * Which runtimes on the fleet currently hold `projectId` as a mounted
   * member. A host that does not answer is skipped.
   */
  async memberHolders(projectId: string): Promise<Array<{ hostId: string; runtimeKey: string }>> {
    const hosts = await this.liveHostsShared()
    const out: Array<{ hostId: string; runtimeKey: string }> = []
    await Promise.all(
      hosts.map(async (h) => {
        try {
          const res = await this.fetchImpl(`http://${h.meshIp}:${h.agentPort}/members/holders`, {
            method: 'POST',
            headers: this.agentHeaders(),
            body: JSON.stringify({ projectId }),
            signal: AbortSignal.timeout(5000),
          })
          if (!res.ok) return
          const body = (await res.json()) as { hostId?: string; holders?: string[] }
          for (const runtimeKey of body.holders ?? []) out.push({ hostId: body.hostId ?? h.hostId, runtimeKey })
        } catch {
          /* skip a host that didn't answer */
        }
      }),
    )
    return out
  }

  /**
   * Have every host that runs `projectId` write its source backup now
   * (`{projectId}/project-src.tar.gz`) AND the repo a published pod restores
   * (`{projectId}/repo.git.tar.gz`), before the publish rolls its revision
   * (SHO-736 §A). Without it the archive is only as new as the editing runtime's
   * last suspend, which is how several revisions booted hours-old code.
   * `failed` is a runtime that holds the project and could not write it;
   * `unreachable` is a host that did not answer or predates `/backup-source`,
   * which may or may not hold it. `repos` reports the repo half per runtime,
   * including the sha it was written at — the stamp the published pod verifies.
   */
  async backupProjectSource(
    projectId: string,
    opts: { publishedTag?: string; environment?: 'production' | 'staging' } = {},
  ): Promise<{
    saved: string[]
    failed: Array<{ hostId: string; runtimeKey: string; reason: string }>
    unreachable: Array<{ hostId: string; reason: string }>
    repos: Array<{ hostId: string; runtimeKey: string; written: boolean; etag: string | null; sha: string | null; reason?: string }>
  }> {
    const hosts = await this.liveHostsShared()
    const saved: string[] = []
    const failed: Array<{ hostId: string; runtimeKey: string; reason: string }> = []
    const unreachable: Array<{ hostId: string; reason: string }> = []
    const repos: Array<{ hostId: string; runtimeKey: string; written: boolean; etag: string | null; sha: string | null; reason?: string }> = []
    await Promise.all(
      hosts.map(async (h) => {
        try {
          const res = await this.fetchImpl(`http://${h.meshIp}:${h.agentPort}/backup-source`, {
            method: 'POST',
            headers: this.agentHeaders(),
            body: JSON.stringify({
              projectId,
              ...(opts.publishedTag ? { publishedTag: opts.publishedTag } : {}),
              ...(opts.environment ? { environment: opts.environment } : {}),
            }),
            signal: AbortSignal.timeout(10 * 60_000),
          })
          const body = (await res.json().catch(() => ({}))) as {
            hostId?: string
            saved?: string[]
            failed?: Array<{ runtimeKey: string; reason: string }>
            repos?: Array<{ runtimeKey: string; written: boolean; etag: string | null; sha: string | null; reason?: string }>
            error?: string
          }
          const hostId = body.hostId ?? h.hostId
          if (!res.ok) {
            unreachable.push({ hostId, reason: res.status === 404 ? 'host agent predates /backup-source' : body.error ?? `HTTP ${res.status}` })
            return
          }
          saved.push(...(body.saved ?? []))
          for (const f of body.failed ?? []) failed.push({ hostId, ...f })
          for (const r of body.repos ?? []) repos.push({ hostId, ...r })
        } catch (err) {
          unreachable.push({ hostId: h.hostId, reason: (err as any)?.message ?? String(err) })
        }
      }),
    )
    return { saved, failed, unreachable, repos }
  }

  /**
   * Retire a project's running published microVM so the next resolve
   * cold-boots it from the current source backup. The host exports the site's
   * data before it stops the VM, and keeps the VM when that export fails.
   * A suspended snapshot needs nothing: it is stamped with the source ETag it
   * booted from and is refused once the backup moves on.
   */
  async refreshPublished(projectId: string): Promise<RecycleResult> {
    return this.recycleRuntime(publishedRuntimeKey(projectId), { reason: 'republished' })
  }

  /** Ask every live host to unmount members that are not the runtime's own project. */
  async drainForeignMembers(): Promise<MetalHostDrainReport[]> {
    const hosts = await this.liveHostsShared()
    return Promise.all(
      hosts.map(async (h): Promise<MetalHostDrainReport> => {
        try {
          const res = await this.fetchImpl(`http://${h.meshIp}:${h.agentPort}/drain-foreign-members`, {
            method: 'POST',
            headers: this.agentHeaders(),
            body: '{}',
            signal: AbortSignal.timeout(10 * 60_000),
          })
          const body = (await res.json().catch(() => ({}))) as {
            hostId?: string
            results?: MetalHostDrainReport['results']
            error?: string
          }
          if (!res.ok) return { hostId: body.hostId ?? h.hostId, ok: false, error: body.error ?? `HTTP ${res.status}` }
          return { hostId: body.hostId ?? h.hostId, ok: true, results: body.results ?? [] }
        } catch (err) {
          return { hostId: h.hostId, ok: false, error: (err as any)?.message ?? String(err) }
        }
      }),
    )
  }

  private async assignOnHost(
    host: HostEntry,
    projectId: string,
    env: Record<string, string>,
    bind?: { workspaceId?: string; attachedProjectIds?: string[]; anchorProjectId?: string },
    opts: AssignOpts = {},
  ): Promise<AssignResult> {
    const base = `http://${host.meshIp}:${host.agentPort}`
    let res: Response
    try {
      // /assign is idempotent per runtime key on the agent (singleflight +
      // live hand-back), so riding out an agent restart is safe.
      res = await this.agentFetch(host, `${base}/assign`, () => ({
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({
          projectId,
          env,
          ...(bind?.workspaceId
            ? {
                workspaceId: bind.workspaceId,
                attachedProjectIds: bind.attachedProjectIds ?? [],
                anchorProjectId: bind.anchorProjectId,
              }
            : {}),
          ...(opts.rootfs ? { rootfs: opts.rootfs } : {}),
        }),
        signal: AbortSignal.timeout(ASSIGN_TIMEOUT_MS),
      }))
    } catch (err) {
      if (isAssignTimeout(err)) throw err
      throw new MetalHostUnreachableError(host.hostId, err)
    }
    if (!res.ok) {
      // The startup gate (or the drain) declined because the agent is still
      // adopting / still shutting down, not because the host is broken. Keep the
      // placement and let the caller retry into this host (SHO-720).
      if (res.status === 503 && res.headers.get('x-metal-restarting')) {
        throw new MetalAgentRestartingError(host.hostId, await res.text().catch(() => undefined))
      }
      throw new Error(`metal /assign ${res.status}: ${await res.text().catch(() => '')}`)
    }
    const body = (await res.json()) as AssignResult
    if (body?.mode === 'prewarmed') throw new RuntimePrewarmedError(projectId, body.stagedSnapshotIdentity)
    if (!body?.url) throw new Error('metal /assign returned no url')
    // A host that hands back a URL naming another runtime is misrouting us
    // (SHO-699). Refuse it here, before it can be cached or proxied: older
    // agents send no `runtimeKey`, and the runtime's own 421 is the guard then.
    if (body.runtimeKey && body.runtimeKey !== projectId) {
      throw new Error(
        `metal /assign for ${projectId} returned a URL for ${body.runtimeKey} — refusing the placement`,
      )
    }
    return body
  }

  /**
   * fetch() to a node-agent that rides out the agent's own restart. A
   * self-update or rootfs activation takes the control port down for a few
   * seconds while every microVM keeps running, so a refused/reset connection
   * or the draining agent's 503 (`x-metal-restarting`) is retried with
   * backoff: up to RESTART_RETRY_MS, or RESTART_RETRY_LONG_MS when the host's
   * last heartbeat announced the restart. Callers pass only idempotent calls.
   * `init` is rebuilt per attempt (a fresh timeout signal each time).
   */
  private async agentFetch(host: HostEntry, url: string, init: () => RequestInit): Promise<Response> {
    // Budgeted in time slept, not wall time: deterministic, and independent of
    // how long each refused attempt took to fail.
    let waited = 0
    let delay = 250
    for (let attempt = 1; ; attempt++) {
      const budget = host.restarting ? agentRestartRetry.longMs : agentRestartRetry.shortMs
      const exhausted = waited + delay > budget
      let why: string
      try {
        const res = await this.fetchImpl(url, init())
        if (!(res.status === 503 && res.headers.get('x-metal-restarting'))) {
          if (attempt > 1) agentRetryCounter.add(1, { outcome: 'recovered' })
          return res
        }
        if (exhausted) {
          agentRetryCounter.add(1, { outcome: 'gave_up' })
          return res
        }
        why = 'draining for restart (503)'
      } catch (err) {
        if (!isConnectionError(err) || exhausted) {
          if (attempt > 1) agentRetryCounter.add(1, { outcome: 'gave_up' })
          throw err
        }
        why = (err as any)?.code ?? (err as any)?.message ?? String(err)
      }
      agentRetryCounter.add(1, { outcome: 'retry' })
      if (attempt === 1) console.warn(`[MetalPool] agent ${host.hostId} unavailable (${why}) — retrying`)
      await this.sleep(delay)
      waited += delay
      delay = Math.min(delay * 2, 2_000)
    }
  }

  // --- published site runtime (published:{id} key) -------------------------
  // A server-backed published app runs as its OWN always-on microVM, distinct
  // from the project's editing VM. These wrap the generic runtime lifecycle with
  // the `published:{id}` key + published-mode env, and mirror the subdomain →
  // placement into the registry so the API `/api/published` proxy + wake can
  // route the edge's `/api/*` to the live box.

  /**
   * Resolve (waking/booting if needed) the live published microVM for a project
   * and publish its subdomain placement. Throws (NoMetalHostError / assign
   * failure) exactly like getMetalProjectUrl so the substrate can surface a
   * retryable state.
   */
  async getMetalPublishedUrl(
    projectId: string,
    subdomain: string,
    opts?: { alwaysOn?: boolean; commitSha?: string },
  ): Promise<{ url: string; hostId?: string; region?: string }> {
    const key = publishedRuntimeKey(projectId)
    const url = await this.resolveRuntime(key, () => this.publishedEnvBuilder(projectId, subdomain, opts))
    const hostId = this.projectHost.get(key)
    const host = hostId ? this.hosts.get(hostId) : undefined
    await this.registry
      .setPublishedPlacement(subdomain, {
        projectId,
        hostId: hostId ?? '',
        region: host?.region ?? '',
        alwaysOn: !!opts?.alwaysOn,
      })
      .catch(() => {})
    return { url, hostId, region: host?.region }
  }

  /** Runtime status of a project's published microVM (substrate.getStatus). */
  async getPublishedStatus(projectId: string) {
    return this.getProjectStatus(publishedRuntimeKey(projectId))
  }

  /** Suspend a published microVM (allowed only when not always-on). */
  async stopPublished(projectId: string): Promise<StopResult> {
    return this.stopProject(publishedRuntimeKey(projectId))
  }

  /**
   * Permanently tear down a project's published microVM fleet-wide and clear its
   * subdomain placement. Best-effort + idempotent (used on unpublish/delete).
   */
  async destroyPublished(projectId: string, subdomain?: string): Promise<DestroyReport> {
    const report = await this.destroyProject(publishedRuntimeKey(projectId), { phase: 'published' })
    if (subdomain) await this.registry.clearPublishedPlacement(subdomain).catch(() => {})
    return report
  }

  /**
   * Retire this region's copy of a published site whose workspace lives in
   * another region. Each region keeps its own placements, so a copy here and
   * the home region's copy would both export to the same archive and overwrite
   * each other's writes. Recycling exports this copy's data first; a failed
   * backup leaves it running. Returns null when throttled.
   */
  async releaseForeignPublished(projectId: string, subdomain: string, homeRegion: string): Promise<RecycleResult | null> {
    const key = publishedRuntimeKey(projectId)
    const last = this.foreignPublishedReleaseAt.get(key)
    if (last !== undefined && this.now() - last < FOREIGN_PUBLISHED_RELEASE_INTERVAL_MS) return null
    this.foreignPublishedReleaseAt.set(key, this.now())
    const r = await this.recycleRuntime(key, { reason: `published home region is ${homeRegion}` })
    if (r.ok) {
      this.projectHost.delete(key)
      await this.registry.clearPlacement(key, r.hostId).catch(() => {})
      await this.registry.clearPublishedPlacement(subdomain).catch(() => {})
      console.log(`[MetalPool] released ${key} (${subdomain}) from ${r.hostId}: home region is ${homeRegion}`)
    } else if (r.found) {
      console.warn(`[MetalPool] could not release ${key} (${subdomain}) from ${r.hostId}: ${r.error ?? 'recycle aborted'}`)
    }
    return r
  }

  /**
   * Push the always-on flag to a running published microVM's host (live) so an
   * enable stops the idle reaper immediately and a disable re-arms it. The new
   * flag also lands in the env on the next cold boot/resume. Refreshes the
   * subdomain placement's alwaysOn marker. Best-effort.
   */
  async setPublishedAlwaysOn(projectId: string, subdomain: string, on: boolean): Promise<void> {
    await this.resizeProject(publishedRuntimeKey(projectId), { minScale: on ? 1 : 0 })
    const existing = await this.registry.getPublishedPlacement(subdomain).catch(() => null)
    if (existing) {
      await this.registry
        .setPublishedPlacement(subdomain, {
          projectId: existing.projectId,
          hostId: existing.hostId,
          region: existing.region,
          alwaysOn: on,
        })
        .catch(() => {})
    }
  }

  /** Best-effort keep-alive → defer host-side idle auto-suspend + renew lease. */
  async touch(projectId: string): Promise<void> {
    const hostId = this.projectHost.get(projectId)
    if (!hostId) return
    const host = this.hosts.get(hostId)
    if (!host) return
    // Keep the fencing lease alive while the project is actively used; when the
    // user goes idle and the host suspends, we stop renewing and it expires.
    void this.registry.renewLease(projectId, this.holderId).catch(() => {})
    try {
      await this.fetchImpl(`http://${host.meshIp}:${host.agentPort}/touch`, {
        method: 'POST',
        headers: this.agentHeaders(),
        body: JSON.stringify({ projectId }),
        signal: AbortSignal.timeout(5000),
      })
    } catch {
      /* best-effort */
    }
  }

  getStatus() {
    const live = this.liveHosts()
    const resumedPlusCold = this.stats.resumed + this.stats.coldMiss
    const warmTotal = this.stats.resumed + this.stats.reused + this.stats.cacheHit
    const warmPlusCold = warmTotal + this.stats.coldMiss
    return {
      hosts: {
        total: this.hosts.size,
        live: live.length,
        detail: [...this.hosts.values()].map((h) => ({
          hostId: h.hostId,
          region: h.region,
          arch: h.arch,
          agentVersion: h.agentVersion,
          rootfsSha: h.rootfsSha,
          rootfsRevision: h.rootfsRevision,
          meshIp: h.meshIp,
          agentPort: h.agentPort,
          capacity: h.capacity,
          load: h.load,
          disk: h.disk,
          rootDisk: h.rootDisk,
          stagedRootfs: h.stagedRootfs,
          rootfsRejected: h.rootfsRejected,
          restarting: h.restarting,
          live: h.lastSeenAt >= this.now() - HOST_TTL_MS,
          overWatermark: overWatermark(h),
          cordoned: this.cordoned.has(h.hostId),
          lastSeenMsAgo: this.now() - h.lastSeenAt,
        })),
      },
      projects: this.projectHost.size,
      stats: {
        ...this.stats,
        // Snapshot hit-rate: fraction of resolutions served by a snapshot resume
        // vs a cold claim. The headline "sleep/wake" effectiveness number.
        snapshotHitRate: resumedPlusCold > 0 ? +(this.stats.resumed / resumedPlusCold).toFixed(3) : null,
        // Warm hit-rate: fraction of resolutions that avoided a cold boot
        // altogether — a resume, an already-running reuse, or a URL-cache hit.
        warmHitRate: warmPlusCold > 0 ? +(warmTotal / warmPlusCold).toFixed(3) : null,
      },
      config: { hostTtlMs: HOST_TTL_MS, assignTimeoutMs: ASSIGN_TIMEOUT_MS, urlCacheTtlMs: URL_CACHE_TTL_MS },
    }
  }

  /**
   * Fleet status merged across all API replicas (registry-aware) for the
   * super-admin panel. Unlike getStatus() (this replica's in-memory view only),
   * this reflects every live host any replica has heard from, plus cordon state.
   */
  async getFleetStatus() {
    const live = await this.liveHostsShared() // also refreshes this.cordoned
    const cordoned = this.cordoned
    const resumedPlusCold = this.stats.resumed + this.stats.coldMiss
    const warmTotal = this.stats.resumed + this.stats.reused + this.stats.cacheHit
    const warmPlusCold = warmTotal + this.stats.coldMiss
    return {
      hosts: live
        .map((h) => ({
          hostId: h.hostId,
          region: h.region,
          arch: h.arch,
          agentVersion: h.agentVersion,
          rootfsSha: h.rootfsSha,
          rootfsRevision: h.rootfsRevision,
          meshIp: h.meshIp,
          agentPort: h.agentPort,
          capacity: h.capacity,
          load: h.load,
          disk: h.disk,
          rootDisk: h.rootDisk,
          stagedRootfs: h.stagedRootfs,
          rootfsRejected: h.rootfsRejected,
          restarting: h.restarting,
          live: true,
          overWatermark: overWatermark(h),
          cordoned: cordoned.has(h.hostId),
          utilPct: utilizationPct(h),
          // Residency split (SHO-444): `active` holds a slot someone needs,
          // `evictable` is warm but free. `activeUtilPct` is the number the idle
          // tier and the burst scaler use; `utilPct` above is the same thing.
          active: activeLoad(h),
          evictable: h.load?.evictable ?? 0,
          activeUtilPct: utilizationPct(h),
        }))
        .sort((a, b) => a.region.localeCompare(b.region) || a.hostId.localeCompare(b.hostId)),
      stats: {
        ...this.stats,
        snapshotHitRate: resumedPlusCold > 0 ? +(this.stats.resumed / resumedPlusCold).toFixed(3) : null,
        warmHitRate: warmPlusCold > 0 ? +(warmTotal / warmPlusCold).toFixed(3) : null,
      },
      config: { hostTtlMs: HOST_TTL_MS, assignTimeoutMs: ASSIGN_TIMEOUT_MS, diskHighPct: DISK_HIGH_PCT, urlCacheTtlMs: URL_CACHE_TTL_MS },
    }
  }

  /** Cordon (drain) or uncordon a host. Shared so all replicas honor it. */
  async setHostCordon(hostId: string, cordoned: boolean): Promise<void> {
    if (cordoned) this.cordoned.add(hostId)
    else this.cordoned.delete(hostId)
    await this.registry.setCordon(hostId, cordoned).catch(() => {})
  }
}

/**
 * API-side wall time of one runtime resolve, folded together with the host's
 * own phase breakdown from /assign so a slow wake can be attributed (lease
 * wait vs budget shed vs S3 hydrate vs restore) from a single span.
 */
class WakeTiming {
  private readonly startedAt = performance.now()
  private readonly ms: Record<string, number> = {}

  async time<T>(phase: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now()
    try {
      return await fn()
    } finally {
      this.ms[phase] = (this.ms[phase] ?? 0) + (performance.now() - t0)
    }
  }

  record(
    span: { setAttribute(k: string, v: string | number): unknown },
    mode: string,
    host?: AssignResult,
    hostEntry?: HostEntry,
  ): void {
    const total = Math.round(performance.now() - this.startedAt)
    const source = host?.source ?? 'none'
    const staleReason = host?.staleReason ?? 'none'
    // Why the snapshot being restored was taken (SHO-444). `unknown` covers a
    // cold boot, a reused VM, and a snapshot from before the field existed, so
    // the label is always present and the evicted-vs-idle split is a filter.
    const suspendReason = host?.suspendReason ?? 'unknown'
    reportWake({
      mode,
      source,
      staleReason: host?.staleReason,
      totalMs: total,
      hostId: hostEntry?.hostId,
      idleTier: hostEntry?.idle?.tier,
    })
    span.setAttribute('wake.mode', mode)
    span.setAttribute('wake.total_ms', total)
    if (host?.suspendReason) span.setAttribute('wake.suspend_reason', host.suspendReason)
    const hostId = hostEntry?.hostId ?? 'none'
    wakeTotal.record(total, { mode, source, stale_reason: staleReason, suspend_reason: suspendReason, host_id: hostId })
    for (const [phase, ms] of Object.entries(this.ms)) {
      span.setAttribute(`wake.api.${phase}_ms`, Math.round(ms))
      wakePhase.record(ms, { phase: `api.${phase}`, mode, host_id: hostId })
    }
    for (const [phase, ms] of Object.entries(host?.phases ?? {})) {
      if (typeof ms !== 'number') continue
      span.setAttribute(`wake.host.${phase}_ms`, ms)
      wakePhase.record(ms, { phase: `host.${phase}`, mode, host_id: hostId })
    }
    if (typeof host?.totalMs === 'number') span.setAttribute('wake.host.total_ms', host.totalMs)
  }
}

/**
 * assigned/capacity load ratio (0 = idle). Used only to order hosts
 * lightest-first for NEW placements; with a flat per-host capacity this ranks by
 * absolute assigned count, so an empty host is preferred.
 *
 * Counts ACTIVE VMs, not resident ones (SHO-444): a host holding 200 warm VMs
 * of which 3 are in use is nearly empty, and placing new work there is exactly
 * what the "ready to suspend" bucket makes safe.
 */
function loadRatio(h: HostEntry): number {
  return activeLoad(h) / MAX_VMS_PER_HOST
}

/**
 * The VMs on a host that are holding a slot someone needs.
 *
 * `load.active` is the host's own residency split (see `vmResidency` in
 * apps/metal-agent). An agent that predates it reports only `assigned`, so it
 * falls back to today's behaviour — every resident VM counts as load. That is
 * the safe direction: an old host is treated as busier than it may be, never
 * as emptier.
 */
export function activeLoad(h: { load?: { assigned?: number; active?: number } }): number {
  return h.load?.active ?? h.load?.assigned ?? 0
}

/** True if the host is at/over the disk high-watermark (GC is shedding). */
function overWatermark(h: HostEntry): boolean {
  return typeof h.disk?.usedPct === 'number' && h.disk.usedPct >= DISK_HIGH_PCT
}

/** active/MAX_VMS_PER_HOST as a whole-number percent. */
function utilizationPct(h: HostEntry): number {
  return Math.round((activeLoad(h) / MAX_VMS_PER_HOST) * 100)
}

// --- singleton ---------------------------------------------------------------

let controller: MetalWarmPoolController | null = null

export function getMetalWarmPoolController(): MetalWarmPoolController {
  if (!controller) controller = new MetalWarmPoolController()
  return controller
}

/** Test-only: replace the singleton with an injected instance. */
export function _setMetalWarmPoolController(c: MetalWarmPoolController | null): void {
  controller = c
}

export function registerMetalHost(reg: MetalHostRegistration): HostRegistrationResult {
  ensureFleetGauges()
  return getMetalWarmPoolController().registerHost(reg)
}

export async function metalIdleDirectiveFor(region: string, prevTier: IdleTier | undefined): Promise<IdleDirective> {
  return getMetalWarmPoolController().idleDirectiveFor(region, prevTier)
}

export async function getMetalProjectUrl(projectId: string): Promise<string> {
  return getMetalWarmPoolController().getMetalProjectUrl(projectId)
}

/**
 * A project's runtime URL only when it is already running — never wakes it
 * (SHO-349). Undefined means "not up", so callers report absence instead of
 * paying for a cold boot.
 */
export function peekMetalProjectUrl(projectId: string): string | undefined {
  return getMetalWarmPoolController().peekCachedUrl(projectId)
}

/** Project-scoped runtime status on metal (substrate.getStatus). */
export async function getMetalProjectStatus(projectId: string) {
  return getMetalWarmPoolController().getProjectStatus(projectId)
}

/** Suspend a project on metal, freeing host RAM (substrate.stop). */
export async function stopMetalProject(projectId: string): Promise<StopResult> {
  return getMetalWarmPoolController().stopProject(projectId)
}

/**
 * Suspend the runtime at an exact key and say whether it is now not running.
 * A key placed on no host has nothing to stop, which counts as stopped as long
 * as the fleet is visible from here.
 */
export async function stopMetalRuntimeConfirmed(runtimeKey: string): Promise<boolean> {
  return getMetalWarmPoolController().stopRuntimeConfirmed(runtimeKey)
}

/** Permanently destroy a project's metal runtime fleet-wide (substrate.destroy). */
export async function destroyMetalProject(projectId: string): Promise<DestroyReport> {
  return getMetalWarmPoolController().destroyProject(projectId)
}

/** Back up and cold-restart a runtime without snapshot (admin recycle). */
export async function recycleMetalRuntime(
  runtimeKey: string,
  opts?: { force?: boolean; reason?: string; buildEnv?: () => Promise<Record<string, string>> },
): Promise<RecycleResult> {
  return getMetalWarmPoolController().recycleRuntime(runtimeKey, opts)
}

/** Every project running/cached on the metal fleet (substrate.listAll). */
export async function listMetalProjects() {
  return getMetalWarmPoolController().listProjects()
}

/** Resolve + wake a project's live published microVM (substrate.publish/wake). */
export async function getMetalPublishedUrl(
  projectId: string,
  subdomain: string,
  opts?: { alwaysOn?: boolean; commitSha?: string },
) {
  return getMetalWarmPoolController().getMetalPublishedUrl(projectId, subdomain, opts)
}

/** Status of a project's published microVM. */
export async function getMetalPublishedStatus(projectId: string) {
  return getMetalWarmPoolController().getPublishedStatus(projectId)
}

/** Tear down a project's published microVM + subdomain placement (unpublish). */
export async function destroyMetalPublished(projectId: string, subdomain?: string): Promise<DestroyReport> {
  return getMetalWarmPoolController().destroyPublished(projectId, subdomain)
}

/** Flip a project's published microVM always-on state. */
export async function setMetalPublishedAlwaysOn(projectId: string, subdomain: string, on: boolean): Promise<void> {
  return getMetalWarmPoolController().setPublishedAlwaysOn(projectId, subdomain, on)
}

/** Registry-aware fleet status for the super-admin panel (all replicas). */
export async function getMetalFleetStatus() {
  return getMetalWarmPoolController().getFleetStatus()
}

/** Cordon (drain) or uncordon a metal host from the super-admin panel. */
export async function setMetalHostCordon(hostId: string, cordoned: boolean): Promise<void> {
  return getMetalWarmPoolController().setHostCordon(hostId, cordoned)
}

// Eligibility gating lives in the dependency-free metal-eligibility module so
// resolveProjectPodUrl can probe it cheaply. Re-exported here for convenience.
export { isMetalEnabled, isMetalEligibleProject } from './metal-eligibility'
