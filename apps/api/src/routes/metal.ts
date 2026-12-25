// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Internal metal-substrate routes (mounted at /api/internal/metal).
 *
 * The bare-metal Firecracker node-agents (apps/metal-agent) heartbeat here over
 * the WireGuard mesh so the control plane's MetalWarmPoolController knows which
 * hosts are live and can route eligible projects to them. See register.ts on the
 * node-agent side and lib/metal-warm-pool-controller.ts here.
 *
 * Auth: a shared bearer token (METAL_REGISTER_TOKEN, falling back to
 * SHOGO_INTERNAL_SECRET). /api/internal/* skips the session auth middleware
 * (server.ts), so this in-route check is the only gate — it MUST reject when no
 * token is configured. Reachable only over the private mesh in production.
 */

import { Hono } from 'hono'
import { resolveDesiredForHost, setFleetChannelRelease, type AgentRelease } from '../lib/metal-agent-release'
import { ingestMetalMeters } from '../lib/vm-metering/ingest'
import {
  getMetalPlacementRegistry,
  type RootfsRejectedReport,
  type StagedRootfsReport,
} from '../lib/metal-placement-registry'
import { activateRootfsFor, enqueueRefresh } from '../lib/metal-rewarm'
import { metalCapacityFromFleet, metalCapacityFromStatus } from '../lib/metal-capacity'
import {
  registerMetalHost,
  getMetalWarmPoolController,
  metalIdleDirectiveFor,
  workspaceRuntimeKey,
  type MetalHostRegistration,
} from '../lib/metal-warm-pool-controller'

function parseTier(v: unknown): 'relaxed' | 'aggressive' | undefined {
  return v === 'aggressive' || v === 'relaxed' ? v : undefined
}

function parseHostIdle(raw: any): MetalHostRegistration['idle'] {
  if (!raw || typeof raw !== 'object') return undefined
  const tier = parseTier(raw.tier)
  if (!tier) return undefined
  return {
    tier,
    idleMs: Number(raw.idleMs ?? 0),
    reason: String(raw.reason ?? 'unknown'),
    directiveTier: parseTier(raw.directiveTier),
  }
}

function parseStagedRootfs(raw: any): StagedRootfsReport | undefined {
  if (!raw || typeof raw !== 'object' || !raw.version || !raw.identities?.standard) return undefined
  return {
    version: String(raw.version),
    identities: {
      standard: String(raw.identities.standard),
      ...(raw.identities.docker ? { docker: String(raw.identities.docker) } : {}),
    },
    stagedAt: raw.stagedAt != null ? Number(raw.stagedAt) : undefined,
    prewarm: raw.prewarm != null ? Boolean(raw.prewarm) : undefined,
    stagedSnapshots: raw.stagedSnapshots != null ? Number(raw.stagedSnapshots) : undefined,
  }
}

/**
 * The last rootfs generation this host proved unusable (SHO-552). Forwarded as
 * reported — the agent owns the bad list; the control plane only displays it so
 * a host stuck on an older revision can be explained without shelling into it.
 */
function parseRootfsRejected(raw: any): RootfsRejectedReport | undefined {
  if (!raw || typeof raw !== 'object' || !raw.version) return undefined
  return {
    version: String(raw.version),
    revision: raw.revision != null ? String(raw.revision) : null,
    reason: String(raw.reason ?? 'unknown'),
    at: raw.at != null ? Number(raw.at) : 0,
  }
}

function expectedToken(): string | undefined {
  return process.env.METAL_REGISTER_TOKEN || process.env.SHOGO_INTERNAL_SECRET
}

function authOk(authorization: string | undefined): boolean {
  const expected = expectedToken()
  if (!expected) return false // fail closed when unconfigured
  if (!authorization) return false
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
  return token.length > 0 && token === expected
}

export function metalRoutes(): Hono {
  const app = new Hono()

  // POST /api/internal/metal/register — node-agent heartbeat.
  app.post('/register', async (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }
    let body: Partial<MetalHostRegistration> & { load?: any; capacity?: any; meter?: unknown }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: 'invalid_json' }, 400)
    }
    if (!body?.hostId || !body?.meshIp || !body?.agentPort) {
      return c.json({ ok: false, error: 'hostId, meshIp and agentPort are required' }, 400)
    }

    const reg = registerMetalHost({
      hostId: String(body.hostId),
      meshIp: String(body.meshIp),
      agentPort: Number(body.agentPort),
      region: String(body.region ?? 'unknown'),
      arch: String(body.arch ?? 'unknown'),
      // Absent (not '') on older agents, so the fleet view can distinguish
      // "never reported" from an empty string rather than showing a blank.
      agentVersion: body.agentVersion ? String(body.agentVersion) : undefined,
      rootfsSha: body.rootfsSha ? String(body.rootfsSha) : undefined,
      rootfsRevision: body.rootfsRevision ? String(body.rootfsRevision) : undefined,
      capacity: {
        poolSize: Number(body.capacity?.poolSize ?? 0),
        memMiB: Number(body.capacity?.memMiB ?? 0),
        vcpus: Number(body.capacity?.vcpus ?? 0),
      },
      // Per-VM-class capacity (Phase 1 docker project class). Absent on older
      // agents — candidates() then treats the host as standard-only, which is
      // the correct fail-closed default (never route docker there).
      classes: Array.isArray(body.classes)
        ? body.classes.map((c: any) => ({
            vmClass: String(c?.vmClass ?? 'standard'),
            supported: Boolean(c?.supported),
            poolSize: Number(c?.poolSize ?? 0),
            available: Number(c?.available ?? 0),
          }))
        : undefined,
      load: {
        available: Number(body.load?.available ?? 0),
        assigned: Number(body.load?.assigned ?? 0),
        suspended: Number(body.load?.suspended ?? 0),
        fcProcs: body.load?.fcProcs != null ? Number(body.load.fcProcs) : undefined,
        // Per-class liveness decomposition (app-users / agent-turns / idle-tail).
        // Only forwarded when the agent actually reported it, so a missing value
        // stays absent (an old agent) rather than becoming a misleading 0.
        liveness:
          body.load?.liveness && typeof body.load.liveness === 'object'
            ? {
                appActive: Number(body.load.liveness.appActive ?? 0),
                agentActive: Number(body.load.liveness.agentActive ?? 0),
                idleTail: Number(body.load.liveness.idleTail ?? 0),
              }
            : undefined,
        // Tap/address-space occupancy. Same treatment as liveness: forwarded only
        // when reported, since a 0 here would read as a pristine host rather than
        // an agent too old to know, and this gauge exists to show a host filling
        // up before it can no longer start VMs at all.
        taps:
          body.load?.taps && typeof body.load.taps === 'object'
            ? { inUse: Number(body.load.taps.inUse ?? 0), capacity: Number(body.load.taps.capacity ?? 0) }
            : undefined,
        mem:
          body.load?.mem && typeof body.load.mem === 'object' && Number(body.load.mem.totalMiB) > 0
            ? { totalMiB: Number(body.load.mem.totalMiB), availableMiB: Number(body.load.mem.availableMiB ?? 0) }
            : undefined,
      },
      disk: body.disk
        ? {
            totalBytes: Number(body.disk.totalBytes ?? 0),
            freeBytes: Number(body.disk.freeBytes ?? 0),
            usedPct: Number(body.disk.usedPct ?? 0),
            cacheBytes: Number(body.disk.cacheBytes ?? 0),
            localCount: Number(body.disk.localCount ?? 0),
          }
        : undefined,
      metrics: body.metrics && typeof body.metrics === 'object' ? body.metrics : undefined,
      // The GAUGE half of the node-agent snapshot. Separate channel from
      // `metrics` because a gauge is live state, not a total: the durability
      // gauges and `metal_cache_local_bytes` only reach SigNoz through
      // `metal.host.gauge`, and dropping this field left that whole series
      // empty — `metal.host.gauge has never been received` — while the counters
      // arrived fine.
      gauges: body.gauges && typeof body.gauges === 'object' ? body.gauges : undefined,
      idle: parseHostIdle(body.idle),
      stagedRootfs: parseStagedRootfs(body.stagedRootfs),
      rootfsRejected: parseRootfsRejected(body.rootfsRejected),
      restarting: body.restarting === true ? true : undefined,
    })

    // VM compute metering (SHO-424): the host's cumulative per-VM counters become
    // `VmUsageHour` rows. Deliberately NOT awaited before the register bookkeeping
    // above and never allowed to fail the heartbeat — liveness is what keeps this
    // host's projects routable, and a metering bug must not take a fleet down.
    // `meterAck` tells the host it may forget the closed VMs it re-sends.
    let meterAck: number | undefined
    if (body.meter) {
      try {
        const ingested = await ingestMetalMeters({ hostId: String(body.hostId), payload: body.meter })
        meterAck = ingested.ack
        if (ingested.invalid > 0) {
          console.warn(`[metal/meter] ${body.hostId}: ${ingested.invalid} unusable meter row(s) ignored`)
        }
      } catch (err: any) {
        console.warn(`[metal/meter] ingest failed for ${body.hostId}:`, err?.message ?? err)
      }
    }

    // Idle-suspend window for this host, from its region's utilization. Absent on
    // a registry/compute failure, which the host treats like a stale directive.
    let idleSuspend = null
    try {
      // Hysteresis keys off the last tier WE handed out, not the host's effective
      // one: a host forced aggressive by its own guard must not hold the region there.
      idleSuspend = await metalIdleDirectiveFor(String(body.region ?? 'unknown'), parseHostIdle(body.idle)?.directiveTier)
    } catch (err) {
      console.warn(`[metal] idle directive failed for ${body.hostId}:`, (err as any)?.message ?? err)
    }

    // Pull-based deploy: tell the host which agent version it should be running.
    // Best-effort — a DB blip must never break the liveness heartbeat, so the
    // host just keeps its current version until the next successful resolve.
    let desired = null
    try {
      desired = await resolveDesiredForHost(String(body.hostId), String(body.region ?? 'unknown'))
    } catch (err) {
      console.warn(`[metal] resolveDesiredForHost failed for ${body.hostId}:`, (err as any)?.message ?? err)
    }

    // Switch-over: once the region's pre-warm finishes, a host holding that
    // staged rootfs is told to activate it.
    let activateRootfs: string | undefined
    try {
      activateRootfs = await activateRootfsFor(String(body.region ?? 'unknown'), parseStagedRootfs(body.stagedRootfs)?.version)
    } catch (err) {
      console.warn(`[metal] activateRootfsFor failed for ${body.hostId}:`, (err as any)?.message ?? err)
    }

    return c.json({
      ok: true,
      desired,
      idleSuspend,
      ...(activateRootfs ? { activateRootfs } : {}),
      ...(meterAck !== undefined ? { meterAck } : {}),
      // Two agents under one METAL_HOST_ID: the incumbent was kept. Still a 200
      // (liveness and directives must reach this host), but say so, so a
      // misprovisioned box is visible in its own heartbeat instead of silently
      // merged into another host's series.
      ...(reg.hostIdCollision ? { warning: 'host_id_collision', hostId: String(body.hostId) } : {}),
    })
  })

  // POST /api/internal/metal/release — publish a node-agent release to a
  // region/channel pointer. Called by the metal-agent-deploy CI after it has
  // built + uploaded the immutable bundle; hosts converge on their next
  // heartbeat. Body: { region, channel, release: { version, bundleUrl, sha256,
  // rebuildRootfs?, runtimeImage?, runtimeRevision? } }.
  app.post('/release', async (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }
    let body: { region?: string; channel?: string; release?: AgentRelease }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: 'invalid_json' }, 400)
    }
    if (!body?.region || !body?.channel || !body?.release) {
      return c.json({ ok: false, error: 'region, channel and release are required' }, 400)
    }
    try {
      const channels = await setFleetChannelRelease(String(body.region), String(body.channel), body.release, 'metal-agent-deploy')
      return c.json({ ok: true, channels })
    } catch (err) {
      return c.json({ ok: false, error: (err as any)?.message ?? 'failed' }, 400)
    }
  })

  // POST /api/internal/metal/placement — node-agent placement events, so the
  // shared registry reflects host-side suspend/evict without a fat heartbeat.
  //   suspended → project still cached locally on this host (prefer it on wake)
  //   evicted   → local copy dropped (durable/S3 or cold); clear host affinity
  app.post('/placement', async (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }
    let body: { hostId?: string; projectId?: string; event?: string; refresh?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: 'invalid_json' }, 400)
    }
    if (!body?.projectId || !body?.event) {
      return c.json({ ok: false, error: 'projectId and event are required' }, 400)
    }
    const registry = getMetalPlacementRegistry()
    if (body.event === 'suspended' && body.hostId) {
      const kept = await registry
        .setPlacementUnlessOtherHost(String(body.projectId), String(body.hostId), 'local')
        .catch(() => true)
      if (!kept) {
        console.warn(
          `[metal/placement] ${body.hostId} suspended ${body.projectId}, which is placed on another host — leaving placement`,
        )
      }
    } else if (body.event === 'evicted' || body.event === 'cold') {
      await registry
        .clearPlacement(String(body.projectId), body.hostId ? String(body.hostId) : undefined)
        .catch(() => {})
      // A VM retired off a superseded rootfs: re-warm it on the current one
      // (an always-on one is booted again right away and left running).
      const refresh = body.refresh === 'stale-rootfs' || body.refresh === 'stale-rootfs-always-on' ? body.refresh : null
      if (refresh && String(body.projectId).startsWith('ws:')) {
        await enqueueRefresh(String(body.projectId), {
          hostId: body.hostId ? String(body.hostId) : undefined,
          reason: refresh,
        }).catch((err) => console.warn(`[metal/placement] enqueueRefresh ${body.projectId} failed:`, err?.message ?? err))
      }
    }
    return c.json({ ok: true })
  })

  // GET /api/internal/metal/status — fleet + snapshot hit-rate/wake metrics.
  app.get('/status', (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }
    const status = getMetalWarmPoolController().getStatus()
    // `capacity` is the hosted-e2e probe's view (SHO-743): a saturated host must
    // classify a red project-boot run `environment:`, not `product:`.
    return c.json({ ok: true, ...status, capacity: metalCapacityFromStatus(status) })
  })

  // GET /api/internal/metal/fleet — every live host any replica has heard from,
  // with the guest revision baked into its rootfs. /status is only this
  // replica's view, so a host heartbeating to a sibling pod would be missing.
  // The rootfs release gate (scripts/ci/metal-rootfs-gate.sh) reads this.
  app.get('/fleet', async (c) => {
    if (!authOk(c.req.header('authorization'))) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }
    const fleet = await getMetalWarmPoolController().getFleetStatus()
    // Fleet-wide capacity for the e2e probe (SHO-743): /status only sees the
    // hosts that heartbeat to THIS replica, which is not the fleet.
    return c.json({ ok: true, ...fleet, capacity: metalCapacityFromFleet(fleet) })
  })

  return app
}

/** Cloud-only hosted E2E fault injection, mounted under /api/internal/e2e. */
export function metalE2eRoutes(): Hono {
  const app = new Hono()

  app.post('/runtime-fault', async (c) => {
    const prod = process.env.NODE_ENV === 'production'
    const enabled = !prod || process.env.SHOGO_E2E_BOOTSTRAP_ENABLED === '1'
    if (!enabled) {
      return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
    }
    const expected = process.env.SHOGO_E2E_BOOTSTRAP_SECRET
    if (!expected || c.req.header('x-e2e-bootstrap-secret') !== expected) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }

    let body: { projectId?: string; action?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ ok: false, error: 'invalid_json' }, 400)
    }
    const projectId = body.projectId?.trim()
    if (!projectId) return c.json({ ok: false, error: 'projectId_required' }, 400)
    if (body.action !== 'crash' && body.action !== 'drop-snapshot' && body.action !== 'evict-local') {
      return c.json({ ok: false, error: 'action must be crash, drop-snapshot or evict-local' }, 400)
    }

    try {
      const result = await getMetalWarmPoolController().injectE2eFault(
        workspaceRuntimeKey('', projectId),
        body.action,
      )
      console.info(
        '[e2e-bootstrap] runtime fault',
        JSON.stringify({ projectId, action: body.action, status: result.status }),
      )
      return c.json(result.body as Record<string, unknown>, result.status as 200)
    } catch (err: any) {
      console.error('[e2e-bootstrap] runtime-fault failed', err)
      return c.json({ ok: false, error: 'fault_failed', message: err?.message ?? 'unknown' }, 500)
    }
  })

  // GET /api/internal/e2e/runtime-holders?projectId= — which runtimes on the
  // fleet currently hold the project as a mounted member.
  app.get('/runtime-holders', async (c) => {
    const prod = process.env.NODE_ENV === 'production'
    const enabled = !prod || process.env.SHOGO_E2E_BOOTSTRAP_ENABLED === '1'
    if (!enabled) {
      return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
    }
    const expected = process.env.SHOGO_E2E_BOOTSTRAP_SECRET
    if (!expected || c.req.header('x-e2e-bootstrap-secret') !== expected) {
      return c.json({ ok: false, error: 'unauthorized' }, 401)
    }
    const projectId = c.req.query('projectId')?.trim()
    if (!projectId) return c.json({ ok: false, error: 'projectId_required' }, 400)
    try {
      const holders = await getMetalWarmPoolController().memberHolders(projectId)
      return c.json({ projectId, holders })
    } catch (err: any) {
      console.error('[e2e-bootstrap] runtime-holders failed', err)
      return c.json({ ok: false, error: 'holders_failed', message: err?.message ?? 'unknown' }, 500)
    }
  })

  return app
}

export default metalRoutes
