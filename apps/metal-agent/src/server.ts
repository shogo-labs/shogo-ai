// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Node-agent HTTP API. Runs on each bare-metal host and fronts the local
 * MetalWarmPool so the shogo control plane (apps/api, over the mesh) can:
 *
 *   GET  /healthz                      liveness
 *   GET  /version                      running code identity (agent + rootfs)
 *   GET  /vms                          pool status
 *   POST /assign      {projectId,env}  claim+assign OR resume-if-suspended;
 *                                      returns the in-guest agent URL
 *   POST /suspend     {projectId}      snapshot-on-idle (free host RAM)
 *   POST /resume      {projectId}      restore-from-snapshot (the "wake")
 *   POST /touch       {projectId}      keep-alive (defers idle auto-suspend)
 *
 * Suspend-on-idle runs automatically via a reaper loop (METAL_IDLE_SUSPEND_MS);
 * snapshots optionally persist to a durable store for cross-host mobility.
 *
 * This is the server behind the `metal` pod-mode added to resolveProjectPodUrl
 * in Phase 4. Every route above except /healthz requires the control-plane
 * bearer, gated by METAL_AUTH_MODE — see auth.ts for the decision table and why
 * it ships defaulting to observe rather than enforcing on arrival.
 */

import { assignResponseBody } from './assign-response'
import { type AuthMode, bucketPath, decideControlAuth, parseAuthMode } from './auth'
import { assertHostId, config } from './config'
import { injectE2eFault } from './e2e-faults'
import { ControlFirewall } from './control-firewall'
import { headroomPctFor } from './gc-policy'
import { GuestIsolation } from './guest-isolation'
import { type GuardedInterval, guardedInterval } from './guarded-interval'
import { HYDRATE_STREAM_PREFIX } from './hydrate-proxy'
import { currentIdleWindow } from './idle-policy'
import { memProbe } from './mem-probe'
import { M, metrics } from './metrics'
import {
  ForeignMemberError,
  MetalWarmPool,
  StagedRootfsUnavailableError,
  isVmCause,
  type SuspendOutcome,
  type VmCause,
} from './pool'
import { PortForward } from './port-forward'
import { settleForward, settleForwards } from './forward-lifecycle'
import { announceRestarting, reportPlacement, startRegistration } from './register'
import { RequestDrain, restartingResponse } from './request-drain'
import { StartupGate } from './startup-gate'
import {
  getRejectedRootfs,
  getRootfsFailed,
  getRootfsPrev,
  getRootfsRevision,
  getRootfsSha,
  getRootfsWatch,
  getStagedRootfs,
  imagesToKeep,
  keptRootfsImage,
  maybeImageGc,
  restartAgent,
  rollbackRootfs,
  setPrevRootfsKeepGuard,
  type KeptImageName,
} from './self-update'
import { SerialWatcher } from './serial-watcher'

// Refuse to boot without a stable host id, before anything registers or holds a
// TAP: a host that cannot name itself must not guess (see config.readHostId).
assertHostId()

const pool = new MetalWarmPool()
// Pre-mesh data path: DNAT a public host port to each assigned guest and hand
// back http://{publicHost}:{port}. No-op (returns the private guest URL) unless
// METAL_PUBLIC_HOST is set.
const fwd = new PortForward()
// An on-demand eviction (SHO-444) suspends a warm VM to make room for another
// project's assign. The project is no longer resident here, so drop its DNAT
// forward and tell the control plane now rather than at the next heartbeat.
pool.onEvicted = (projectId) => {
  // Settle from what the pool says AFTER the eviction: an eviction that raced a
  // resume leaves the VM assigned, and then its forward must survive (SHO-699).
  void settleForward(fwd, pool, projectId).catch((err) =>
    console.error('[metal-agent] eviction forward settle failed:', err?.message ?? err),
  )
  reportPlacement('suspended', projectId)
}
if (fwd.enabled) console.log(`[metal-agent] public port-forward on: ${config.publicHost}:${config.fwdPortBase}-${config.fwdPortBase + config.fwdPortSpan - 1} allow=${config.fwdAllowCidr || 'any'}`)

// Packet filter on our own control port, under the METAL_AUTH_MODE bearer.
// Applied before the pool starts so there is no window where the port is open
// wider than intended, and never fatal: a host that cannot run iptables should
// still serve its projects rather than fail to boot.
const ctrlFirewall = new ControlFirewall()
try {
  ctrlFirewall.apply()
  console.log(`[metal-agent] control firewall: ${ctrlFirewall.describe()}`)
} catch (err: any) {
  console.error(`[metal-agent] control firewall FAILED to apply (port stays open): ${err?.message ?? err}`)
}

// SEC-31: no guest may open a connection to another guest on this host.
try {
  new GuestIsolation().apply()
  console.log('[metal-agent] guest isolation: tap-to-tap forwarding dropped')
} catch (err: any) {
  console.error(`[metal-agent] guest isolation FAILED to apply (guests can reach each other): ${err?.message ?? err}`)
}

async function json(req: Request): Promise<any> {
  try {
    return await req.json()
  } catch {
    return {}
  }
}

const authMode: AuthMode = parseAuthMode(process.env.METAL_AUTH_MODE)

/**
 * Where a discarded copy's unique work may be parked. `/stop {discard:true,
 * harvestTo}` is the split-brain repair's only write path (SHO-666), so it is
 * fenced to the quarantine keyspace: a harvest can never overwrite a live
 * project object, whatever the control plane asks for.
 */
const HARVEST_PREFIX = /^quarantine\/[A-Za-z0-9._:@/-]+$/

/**
 * Throttle for the uncredentialed-request log line, keyed by path+reason.
 *
 * :9900 faces the internet, so this line is reachable by anyone with a port
 * scanner. Unthrottled it is a way to fill the host's disk through journald,
 * and it would bury the message that matters — the control plane call that is
 * still missing its token during a rollout. The counter is exact; the log only
 * needs to be legible.
 */
const AUTH_LOG_INTERVAL_MS = 60_000
const authLoggedAt = new Map<string, number>()
function logUnauthenticated(pathLabel: string, reason: string, peerIp: string | null): void {
  const key = `${pathLabel}|${reason}`
  const now = Date.now()
  const last = authLoggedAt.get(key) ?? 0
  if (now - last < AUTH_LOG_INTERVAL_MS) return
  authLoggedAt.set(key, now)
  const verb = authMode === 'enforce' ? 'refused' : 'allowed (observe)'
  console.warn(`[metal-agent] control auth ${verb}: path=${pathLabel} reason=${reason} peer=${peerIp ?? 'unknown'}`)
}

/**
 * Tell the control plane where a stopped project stands, and build the
 * /stop and /suspend reply. A suspend keeps the project cached here; a retire
 * (stale rootfs) leaves nothing local and asks for a re-warm.
 */
function stoppedResponse(projectId: string, outcome: SuspendOutcome) {
  if (outcome.kind === 'retired') {
    reportPlacement('cold', projectId, { refresh: 'stale-rootfs' })
    return { ok: true, suspended: false, retired: true }
  }
  // Refused: the VM's current HEAD is not in the durable repo, so stopping it
  // would cold-start over unsaved work. It is still running — say so, so the
  // control plane retries instead of believing it is stopped (SHO-442).
  if (outcome.kind === 'refused') {
    return { ok: true, suspended: false, refused: true, reason: outcome.reason }
  }
  // A pre-warmed snapshot doesn't change what serves the project's next open.
  if (!outcome.staged) reportPlacement('suspended', projectId)
  return {
    ok: true,
    suspended: true,
    staged: outcome.staged,
    snapshotRootfsIdentity: outcome.s.rootfsIdentity,
    memBytes: outcome.s.snapshot.bytesMem,
  }
}

/** How long a restart waits for in-flight control calls before exiting anyway. */
const DRAIN_TIMEOUT_MS = 10_000
/**
 * How much longer a restart waits for a cold OPEN already hydrating (SHO-584).
 *
 * An `/assign` on a cold host pulls the member, `.git`, data and home and takes
 * about a minute — far past the 10 s above. Cutting one off used to leave a
 * half-hydrated VM the next agent adopted as a normal assigned one, which could
 * never back up (no lineage) and therefore never stop: 10,391 quarantine copies
 * of 525 MB in six days. It is bounded on purpose (the control plane retries a
 * failed open), but generous enough for the archives prod actually has.
 */
const DRAIN_OPEN_TIMEOUT_MS = 180_000
const drain = new RequestDrain()

/**
 * No placement call is served until `pool.start()` has finished `adopt()`.
 *
 * This server starts listening before adoption, and in that window `open()`
 * cannot see the VMs that survived the restart: on the v2.7.6 deploy an /assign
 * cold-booted a second VM for Nada App from a 33-minute-old backup while the
 * real one was adopted and orphaned (SHO-720). The refusal is the drain's own
 * retryable 503, so the control plane retries into this host instead of placing
 * the project elsewhere.
 */
const startupGate = new StartupGate(() => pool.adoptionComplete)

// The image GC must not free the previous golden rootfs out from under a
// snapshot that holds the only copy of unsaved work (SHO-720, path 2): that
// snapshot can only be resumed on the image it was frozen against.
setPrevRootfsKeepGuard((path) => pool.rootfsReferencedByMarkedSnapshot(path))

/** Routes whose normal duration is minutes, not milliseconds (an open). */
function isLongControlCall(path: string, method: string): boolean {
  return method === 'POST' && (path === '/assign' || path === '/resume')
}

const server = Bun.serve({
  hostname: config.listenHost,
  port: config.listenPort,
  fetch(req, srv) {
    const path = new URL(req.url).pathname
    // Refuse placement calls until adopt() has finished, so nothing can start a
    // second VM for a key whose first one is about to be adopted (SHO-720).
    if (startupGate.refuses(path, req.method)) return restartingResponse()
    // Reads stay served while draining, and a guest's hydrate stream must:
    // an /assign still in flight is waiting on it.
    const exempt =
      req.method === 'GET' || path === '/status' || path === '/touch' || path.startsWith(HYDRATE_STREAM_PREFIX)
    const long = isLongControlCall(path, req.method)
    return drain.run(() => handle(req, srv), { exempt, long })
  },
})

type PeerLookup = { requestIP(req: Request): { address: string } | null }

async function handle(req: Request, srv: PeerLookup): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname
    try {
      const peerIp = srv.requestIP(req)?.address ?? null
      const auth = decideControlAuth({
        mode: authMode,
        path,
        authorization: req.headers.get('authorization'),
        expectedToken: config.registerToken,
        peerIp,
      })
      if (auth.suspicious) {
        const pathLabel = bucketPath(path)
        metrics.inc(`${M.controlUnauthenticated}{path="${pathLabel}",reason="${auth.reason}"}`)
        logUnauthenticated(pathLabel, auth.reason, peerIp)
      }
      if (!auth.allow) return Response.json({ error: 'unauthorized' }, { status: 401 })

      if (path === '/healthz') return Response.json({ ok: true })
      // What code this host is actually running, in one curl — the two
      // independent version axes (self-update.ts): the node-agent's own code
      // (DEPLOYED_SHA) and the release the guest rootfs was last rebuilt from
      // (ROOTFS_SHA). Previously this required SSHing in to cat both files (or
      // grep a rebuild log). Same auth tier as /vms — not liveness, so it's
      // gated by the control-plane bearer under METAL_AUTH_MODE.
      if (path === '/version') {
        return Response.json({
          hostId: config.hostId,
          agentVersion: config.agentVersion,
          rootfsSha: getRootfsSha(),
          rootfsRevision: getRootfsRevision(),
          stagedRootfs: getStagedRootfs(),
          // The rollback state (SHO-552): what a rollback would put back, whether
          // the live image is still on probation, and what was rejected last —
          // otherwise none of it is visible without catting the markers.
          rootfsPrevious: getRootfsPrev(),
          rootfsWatch: getRootfsWatch(),
          // The generation a rollback took out of service and kept for inspection
          // (SHO-563): what it was, why, and where its evidence is.
          rootfsFailed: getRootfsFailed(),
          rootfsRejected: getRejectedRootfs(),
        })
      }
      if (path === '/vms') return Response.json(pool.status())


      // Manual rollback (SHO-552): put `<base>.prev` back now, instead of waiting
      // for the watch to decide. The automatic path covers a host whose cold
      // boots fail; this covers the failure a boot cannot see (a bad kernel
      // config, a project that could never boot on the new image) and a
      // watchdog-only host. Same auth tier as /gc.
      if (path === '/admin/rollback-rootfs' && req.method === 'POST') {
        const res = await rollbackRootfs('manual', {
          // Let this response flush before the process goes down: the handler
          // lives in the agent being restarted.
          restart: () => setTimeout(restartAgent, 500),
        })
        return Response.json(res, { status: res.ok ? 200 : 409 })
      }

      // Boot a kept image on demand (SHO-563): `live`, `prev`, `staged` or
      // `failed`. This is how an operator answers "would that image have
      // booted?" without activating it, and how the image a rollback kept is
      // inspected after the fact. It boots real VMs and holds them for `holdMs`
      // (default METAL_ROOTFS_PROBE_HOLD_MS), so it is slow by design; it never
      // touches the live image, the pool or the watch ledger, and a probe VM is
      // never counted as a cold boot of the live image.
      if (path === '/admin/probe-rootfs' && req.method === 'POST') {
        const body = await json(req).catch(() => ({}) as any)
        const name = String(body?.image ?? '').trim() as KeptImageName
        if (!['live', 'prev', 'staged', 'failed'].includes(name)) {
          return Response.json(
            { error: `image must be one of live, prev, staged, failed (got '${body?.image ?? ''}')` },
            { status: 400 },
          )
        }
        const vmClass = body?.vmClass === 'docker' ? 'docker' : 'standard'
        const holdMs = Number.isFinite(body?.holdMs) ? Math.max(0, Math.min(10 * 60_000, Number(body.holdMs))) : undefined
        if (!keptRootfsImage(name, vmClass)) {
          return Response.json({ ok: false, error: `no ${name} image for the ${vmClass} class on this host` }, { status: 404 })
        }
        const res = await pool.probeKeptRootfs(name, vmClass, holdMs)
        return Response.json(res, { status: res.ok ? 200 : 422 })
      }
      if (path === '/metrics') return new Response(metrics.prometheus(), { headers: { 'Content-Type': 'text/plain; version=0.0.4' } })

      // A guest redeeming a hydrate grant. Not part of the control-plane API:
      // the caller is a local guest over its tap, and the bearer token this
      // API is otherwise protected by lives inside the guest we are about to
      // populate. The unguessable single-use token in the path, pinned to the
      // guest it was minted for, is the credential — see `hydrate-proxy`.
      if (path.startsWith(HYDRATE_STREAM_PREFIX) && req.method === 'GET') {
        return pool.hydrateProxy.serve(path, srv.requestIP(req)?.address ?? null)
      }

      if (path === '/assign' && req.method === 'POST') {
        const { projectId, workspaceId, attachedProjectIds, anchorProjectId, env, rootfs, cause } = await json(req)
        if (!projectId && !workspaceId) return Response.json({ error: 'projectId or workspaceId required' }, { status: 400 })
        // An anchored project preview must receive its own merged-root VM.
        // A workspace-only key is reserved for workspace-session runtimes.
        const runtimeKey = workspaceId
          ? (anchorProjectId ? `ws:proj:${anchorProjectId}` : `ws:${workspaceId}`)
          : projectId
        const bind = workspaceId ? { workspaceId, attachedProjectIds } : undefined
        // Resume-or-assign under one singleflight key (no double cold-boot on a
        // concurrent burst). A stale/cold miss falls through to a fresh assign.
        // `rootfs: 'staged'` is the switch-over pre-warm (see pool.openStaged).
        // Why this VM is being started, for billing. An older control plane sends
        // nothing: `user_open` is the safe default (billable), and the agent
        // never trusts the label for anything but the price.
        const vmCause: VmCause = isVmCause(cause) ? cause : 'user_open'
        const r =
          rootfs === 'staged'
            ? await pool.openStaged(runtimeKey, env ?? {}, bind)
            : await pool.open(runtimeKey, env ?? {}, bind, { cause: vmCause })
        if (r.mode === 'prewarmed') return Response.json(r)
        const url = await fwd.ensure(runtimeKey, r.handle.guestIp)
        return Response.json(assignResponseBody(r, url, runtimeKey))
      }

      if (path === '/gc' && req.method === 'POST') {
        const { force } = await json(req)
        const report = await pool.gcSweep({ force: !!force })
        // Tell the control plane which projects lost their local copy so cache-
        // aware routing stops preferring this host for them.
        for (const id of report.evicted) reportPlacement(report.durableRemoved.includes(id) ? 'cold' : 'evicted', id)
        return Response.json(report)
      }

      if (path === '/suspend' && req.method === 'POST') {
        const { projectId } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const outcome = await pool.suspendOrRetire(projectId)
        // Only free the forward if the VM really stopped: a refusal (SHO-442) and
        // a concurrent resume both leave it running, and freeing its forward then
        // is how a live project loses its URL and its port goes to someone else.
        await settleForward(fwd, pool, projectId)
        return Response.json(stoppedResponse(projectId, outcome))
      }

      if (path === '/resume' && req.method === 'POST') {
        const { projectId, env, cause } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        // Same contract as /assign (SHO-533): a resume nobody asked for must not
        // look like a user opening the project, or `userSeenSinceAssign` hands it
        // the relaxed idle window. Absent/unknown `cause` stays `user_open`, so
        // every existing caller behaves exactly as before.
        const r = await pool.resume(projectId, env ?? {}, undefined, isVmCause(cause) ? cause : 'user_open')
        if (!r) return Response.json({ error: 'no restorable snapshot (cold miss)' }, { status: 409 })
        const url = await fwd.ensure(projectId, r.assigned.handle.guestIp)
        return Response.json({
          url,
          // Echoed so the control plane can drop (and not cache) a URL that
          // names another runtime (SHO-699).
          runtimeKey: projectId,
          source: r.source,
          readyMs: r.readyMs,
          suspendReason: r.suspendReason,
        })
      }

      if (path === '/touch' && req.method === 'POST') {
        const { projectId } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        pool.touch(projectId)
        return Response.json({ ok: true })
      }

      if (path.startsWith('/runtimes/') && path.endsWith('/members') && req.method === 'POST') {
        const runtimeKey = decodeURIComponent(path.slice('/runtimes/'.length, -'/members'.length))
        const body = await json(req)
        if (!runtimeKey || typeof body?.projectId !== 'string' || typeof body?.destDir !== 'string') {
          return Response.json({ error: 'runtime key, projectId, and destDir are required' }, { status: 400 })
        }
        try {
          const result = await pool.mountWorkspaceMember(runtimeKey, body.projectId, body.destDir)
          return Response.json({ ok: true, ...result })
        } catch (err) {
          if (err instanceof ForeignMemberError) {
            return Response.json({ error: 'foreign_member', message: err.message }, { status: 409 })
          }
          throw err
        }
      }

      if (path === '/drain-foreign-members' && req.method === 'POST') {
        const results = await pool.drainForeignMembers()
        return Response.json({ hostId: config.hostId, results })
      }

      if (path === '/members/holders' && req.method === 'POST') {
        const { projectId } = await json(req)
        if (typeof projectId !== 'string' || !projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        return Response.json({ hostId: config.hostId, holders: await pool.memberHolders(projectId) })
      }

      if (path === '/backup-source' && req.method === 'POST') {
        const { projectId, publishedTag, environment } = await json(req)
        if (typeof projectId !== 'string' || !projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const opts: { publishedTag?: string; environment?: string } = {}
        if (typeof publishedTag === 'string' && publishedTag) opts.publishedTag = publishedTag
        if (typeof environment === 'string' && environment) opts.environment = environment
        return Response.json({ hostId: config.hostId, ...(await pool.backupSourceNow(projectId, opts)) })
      }

      if (path.startsWith('/runtimes/') && path.includes('/members/') && req.method === 'DELETE') {
        const marker = '/members/'
        const markerIndex = path.indexOf(marker)
        const runtimeKey = decodeURIComponent(path.slice('/runtimes/'.length, markerIndex))
        const projectId = decodeURIComponent(path.slice(markerIndex + marker.length))
        const body = await json(req).catch(() => ({}))
        const destDir = typeof body?.destDir === 'string' ? body.destDir : `/app/workspace/${projectId}`
        if (!runtimeKey || !projectId) return Response.json({ error: 'runtime key and projectId are required' }, { status: 400 })
        const result = await pool.unmountWorkspaceMember(runtimeKey, projectId, destDir)
        return Response.json({ ok: true, ...result })
      }

      if (path === '/status' && req.method === 'POST') {
        const { projectId } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        return Response.json(pool.getProjectStatus(projectId))
      }

      if (path === '/stop' && req.method === 'POST') {
        // "stop" == suspend-to-snapshot: free host RAM but keep the project
        // resumable (parity with Knative scale-to-zero). Idempotent — a project
        // that isn't currently assigned is already stopped.
        //
        // `discard: true` is the split-brain repair (SHO-666): stop the VM and
        // forget it locally, writing NOTHING durable — no snapshot, no state
        // archive. It refuses (409) when the guest holds git history or writable
        // state the durable copies do not, unless `harvestTo` names a quarantine
        // prefix to park that work under first.
        const { projectId, discard, harvestTo } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        if (discard === true) {
          if (harvestTo !== undefined && (typeof harvestTo !== 'string' || !HARVEST_PREFIX.test(harvestTo))) {
            return Response.json(
              { error: 'harvestTo must be a quarantine/ key — a harvest never writes a live object' },
              { status: 400 },
            )
          }
          if (await pool.isBusy(projectId)) {
            return Response.json({ ok: true, busy: true, suspended: false, discarded: false })
          }
          const r = await pool.discardCopy(projectId, typeof harvestTo === 'string' ? { harvestTo } : {})
          if (r.refused) return Response.json({ ok: false, ...r }, { status: 409 })
          await settleForward(fwd, pool, projectId)
          return Response.json({ ok: true, suspended: false, ...r })
        }
        if (!pool.getAssigned(projectId)) return Response.json({ ok: true, alreadyStopped: true, suspended: false })
        // Never suspend a project mid-generation: snapshotting it would kill the
        // active agent message. Report busy so the control plane leaves it in the
        // user's open set and retries the eviction on a later (idle) open.
        if (await pool.isBusy(projectId)) return Response.json({ ok: true, busy: true, suspended: false })
        const outcome = await pool.suspendOrRetire(projectId)
        await settleForward(fwd, pool, projectId)
        return Response.json(stoppedResponse(projectId, outcome))
      }

      if (path === '/destroy' && req.method === 'POST') {
        // Permanent teardown on project delete: stop VM + drop local snapshot +
        // durable copy so nothing leaks. Tell the control plane the project is
        // gone from this host so cache-aware routing stops preferring it.
        const { projectId } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const r = await pool.destroy(projectId)
        await settleForward(fwd, pool, projectId)
        reportPlacement('cold', projectId)
        return Response.json({ ok: true, ...r })
      }

      if (path === '/data-capture' && req.method === 'POST') {
        // Host-side writable-state capture from a VM's disks (SHO-710), for a
        // guest whose own exporter cannot run. Dry run = capture + integrity +
        // row counts, no upload, so the runbook can compare a VM's database
        // against the durable archive before anything is written.
        //
        // Host-agent HTTP only. Deliberately NOT an agent tool: this reads a
        // user's database and, on the non-dry path, writes a backup.
        const { projectId, dryRun } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const a = pool.getAssigned(projectId)
        if (!a) return Response.json({ error: 'not assigned on this host' }, { status: 404 })
        const r = await pool.captureDataFromDisks(a, {
          reason: dryRun === true ? 'dry-run' : 'manual',
          dryRun: dryRun === true,
        })
        return Response.json(r, { status: r.ok || dryRun === true ? 200 : 500 })
      }

      if (path === '/recycle' && req.method === 'POST') {
        // Operator/watchdog restart: back everything up from the live guest,
        // then stop WITHOUT a snapshot so the next open cold-boots clean. An
        // aborted recycle removed nothing and the VM keeps running (409).
        //
        // `acceptStaleDataArchive` names the exact durable archive an operator
        // accepts as stale — the only way past the retention refusal (SHO-710).
        const { projectId, force, reason, env, acceptStaleDataArchive } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const r = await pool.recycle(projectId, {
          force: force === true,
          reason,
          env: env ?? {},
          ...(typeof acceptStaleDataArchive === 'string' ? { acceptStaleDataArchive } : {}),
        })
        if (!r.aborted) {
          await settleForward(fwd, pool, projectId)
          reportPlacement('cold', projectId)
        }
        return Response.json({ ok: !r.aborted, ...r }, { status: r.aborted ? 409 : 200 })
      }

      if (path === '/e2e/fault' && req.method === 'POST') {
        if (!config.e2eFaults) return Response.json({ error: 'e2e faults disabled' }, { status: 404 })
        const { projectId, action } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const r = await injectE2eFault(pool, projectId, action)
        if (r.ok && action === 'drop-snapshot') reportPlacement('cold', projectId)
        return Response.json(r, { status: r.ok ? 200 : 409 })
      }

      if (path === '/resize' && req.method === 'POST') {
        // Instance-tier change. Firecracker can't hot-resize vCPU/RAM, so the
        // size takes effect on the next cold boot/resume (the assign env is
        // re-read then); what we apply LIVE is the always-on flag so a paid
        // upgrade immediately stops the idle reaper (and a downgrade re-arms it),
        // plus the workspace-drive size (SHO-349), which CAN grow live:
        // freeze → ftruncate → PATCH /drives → thaw → resize2fs.
        const { projectId, alwaysOn, workspaceDriveMiB } = await json(req)
        if (!projectId) return Response.json({ error: 'projectId required' }, { status: 400 })
        const applied = await pool.applyResize(projectId, {
          alwaysOn,
          workspaceDriveMiB:
            workspaceDriveMiB === undefined || workspaceDriveMiB === null
              ? undefined
              : Number(workspaceDriveMiB),
        })
        return Response.json({
          ok: true,
          applied: {
            alwaysOn: applied.alwaysOn ?? !!alwaysOn,
            disk: applied.disk,
            ...(applied.diskError ? { diskError: applied.diskError } : {}),
          },
          live: applied.applied,
        })
      }

      return new Response('not found', { status: 404 })
    } catch (err: any) {
      if (err instanceof StagedRootfsUnavailableError) {
        return Response.json({ error: err.code, message: err.message }, { status: 409 })
      }
      return Response.json({ error: err?.message ?? String(err) }, { status: 500 })
    }
}

console.log(`[metal-agent] listening on http://${config.listenHost}:${server.port}`)
console.log(
  `[metal-agent] control auth: ${authMode}` +
    (config.registerToken ? '' : ' (NO TOKEN CONFIGURED — enforce would refuse every non-loopback caller)'),
)
// The agent's own memory, attributed: `[mem]` lines whenever RSS is over
// METAL_MEM_LOG_MIB, plus the metal_agent_* gauges published on every status
// tick (SHO-593).
memProbe.start()
console.log('[metal-agent] warming pool...')
pool.start().then(
  async (adoption) => {
    console.log('[metal-agent] pool ready')
    // Rolling deploy: adopt() re-attached live VMs that survived this restart.
    // Re-assert their (persisted) DNAT rules and tear down forwards for any VM
    // that was NOT re-adopted, so the public data path matches reality.
    try {
      const kept = fwd.retainAndReassert(new Set(adoption.adopted))
      if (adoption.adopted.length || adoption.reaped) {
        console.log(
          `[metal-agent] adopted ${adoption.adopted.length} live VM(s); ${kept} forward(s) retained; reaped ${adoption.reaped} non-adopted FC proc(s)`,
        )
      }
    } catch (err: any) {
      console.error('[metal-agent] forward reassert failed:', err?.message ?? err)
    }
    // Reclaim files left over from a prior run once the suspended index is
    // rehydrated (start() calls rehydrate()), so a deploy doesn't leak disk.
    try {
      const n = await pool.reclaimOrphans()
      if (n) console.log(`[metal-agent] startup reclaimed ${n} orphaned artifact(s)`)
    } catch (err: any) {
      console.error('[metal-agent] startup orphan reclaim failed:', err?.message ?? err)
    }
    // Snapshots promoted at a rootfs activation were never pushed durably
    // while staged; do it now, in the background.
    pool.pushPendingDurable().then(
      (n) => {
        if (n) console.log(`[metal-agent] pushed ${n} promoted snapshot(s) to the durable store`)
      },
      (err) => console.error('[metal-agent] promoted-snapshot push failed:', err?.message ?? err),
    )
  },
  (err) => {
    // Adoption did not finish, so this host does NOT know which microVMs are
    // running. It keeps refusing every placement call (503 x-metal-restarting)
    // rather than let an /assign cold-boot a second VM over one of them — but
    // staying up in that state is worse than going down: it keeps heartbeating
    // as a healthy host that will never take work, so projects are parked on it
    // forever. Exit instead and let the supervisor start us again with a fresh
    // adopt() (the live registry is what makes that restart safe).
    if (!pool.adoptionComplete) {
      console.error(
        '[metal-agent] pool warmup failed before this host finished adopting its live VMs — exiting so the ' +
          'supervisor restarts us and adopt() runs again:',
        err?.message ?? err,
      )
      process.exit(1)
    }
    // Adoption DID finish; this was only the warm-pool fill, which is not worth
    // taking a working host down for.
    console.error('[metal-agent] warm-pool fill failed after adoption:', err?.message ?? err)
  },
)

// Announce this host to the control plane over the mesh (no-op if unconfigured).
// The heartbeat response carries the desired agent version (register.ts calls
// maybeSelfUpdate on it) — this is the SINGLE source of truth for self-update.
//
// A second carrier (polling an S3/https manifest directly) used to run alongside
// this, but the two disagreed whenever CI updated the DB channel pointer without
// also rewriting the manifest: each poller "corrected" the other and the agent
// restart-looped every ~20s (dropping in-flight resumes). Removed — the DB-backed
// desired-version resolver (apps/api metal-agent-release.ts) is the only pointer.
const stopRegistration = startRegistration(pool)
console.log(`[metal-agent] self-update: ${config.selfUpdate ? 'on (heartbeat desired)' : 'off'} version=${config.agentVersion}`)

// Guest serial-log error watcher: tails each live VM's serial console and
// re-emits known in-guest failures (TLS cert-not-yet-valid from resume clock
// skew, provider/connection errors, inference retries) as host-side ERROR/WARN
// logs (-> journald -> otelcol-metal -> SigNoz) + counters. This is the only
// central signal for guests too broken to ship their own telemetry — the exact
// blind spot behind the "provider connection error" incidents. See
// apps/metal-agent/src/serial-watcher.ts.
let serialWatcher: SerialWatcher | null = null
if (config.serialWatch) {
  serialWatcher = new SerialWatcher()
  serialWatcher.start()
  console.log(`[metal-agent] guest serial-log watcher on: interval=${config.serialWatchIntervalMs}ms`)
}

// Idle reaper: fold real guest traffic into idleness (activity poll), then
// quiesce + snapshot assigned VMs that have gone quiet (free host RAM).
let reaper: GuardedInterval | null = null
let lastIdleTier: string | undefined
let lastIdleReason: string | undefined
if (config.idleSuspendMs > 0) {
  console.log(`[metal-agent] idle-suspend on: idleMs=${config.idleSuspendMs} scan=${config.reapIntervalMs}ms store=${config.snapStore}`)
  // Guarded: a pass is sequential and each suspend backs up source + writable
  // state to S3, quiesces, then snapshots, so on a host holding ~130 VMs one pass
  // runs far longer than the 15s scan. See `guardedInterval` for what overlapping
  // passes did to production.
  reaper = guardedInterval('idle reaper', config.reapIntervalMs, () =>
    // Liveness sweep FIRST: clear any assigned VM whose firecracker process has
    // died. A continuously wake-polled dead VM never goes idle (each poll bumps
    // lastTouchedAt), so the idle reaper below can't help — this is the only
    // thing that stops routing from resolving to a dead box (the "Unable to
    // connect" 502 loop). Drop its DNAT forward and tell the control plane the
    // project is gone from here so it re-places / cold-boots on the next open.
    pool
      .reapDeadAssigned()
      .then(async (deadIds) => {
        await settleForwards(fwd, pool, deadIds)
        for (const id of deadIds) {
          reportPlacement('cold', id)
        }
        if (deadIds.length) console.log(`[metal-agent] reaped dead assigned VM(s): ${deadIds.join(', ')}`)
      })
      .catch((err) => console.error('[metal-agent] dead-vm reap error:', err?.message ?? err))
      .then(() => pool.pollActivity().catch(() => {}))
      // After the poll (fresh health), before the reaper: a runtime recycled
      // here is gone, so the reaper must not also try to suspend it.
      .then(() => pool.autoRecycleUnhealthy())
      .then(async (ids) => {
        await settleForwards(fwd, pool, ids)
        for (const id of ids) {
          reportPlacement('cold', id)
        }
        if (ids.length) console.log(`[metal-agent] watchdog recycled: ${ids.join(', ')}`)
      })
      .catch((err) => console.error('[metal-agent] api watchdog error:', err?.message ?? err))
      .then(() => {
        const w = currentIdleWindow(pool.status().liveness.active)
        if (w.tier !== lastIdleTier || w.reason !== lastIdleReason) {
          console.log(`[metal-agent] idle window: ${w.tier} ${w.idleMs}ms (${w.reason})`)
          lastIdleTier = w.tier
          lastIdleReason = w.reason
        }
        metrics.gauge(M.idleWindowMs, w.idleMs)
        // Before the reaper: a VM idle enough to reclaim is idle enough to be
        // about to be suspended, and reclaiming first means the snapshot path
        // finds a balloon already inflated (it tops it up rather than starting
        // from scratch). Always-on VMs are only ever reached by this pass — they
        // are never suspended, so their RAM was never given back at all (SHO-534).
        return pool.reclaimIdleVms().then((reclaimed) => ({ w, reclaimed }))
      })
      .then(({ w, reclaimed }) => {
        if (reclaimed.length) {
          console.log(`[metal-agent] idle-reclaimed (balloon): ${reclaimed.join(', ')}`)
        }
        const retired: string[] = []
        return pool.reapIdle(w.idleMs, { tier: w.tier, retired }).then((ids) => ({ ids, retired }))
      })
      .then(async ({ ids, retired }) => {
        await settleForwards(fwd, pool, ids)
        for (const id of ids) {
          reportPlacement('suspended', id)
        }
        await settleForwards(fwd, pool, retired)
        for (const id of retired) {
          reportPlacement('cold', id, { refresh: 'stale-rootfs' })
        }
        if (ids.length) console.log(`[metal-agent] idle-suspended: ${ids.join(', ')}`)
        if (retired.length) console.log(`[metal-agent] idle-retired (stale rootfs): ${retired.join(', ')}`)
      })
      .catch((err) => console.error('[metal-agent] idle reap error:', err?.message ?? err))
      // Keep a couple of slots free so most assigns never pay for an on-demand
      // eviction (SHO-444). Runs after the idle pass, so a VM the window already
      // suspended is not evicted twice; `onEvicted` handles the forward/placement.
      .then(() => pool.evictForHeadroom())
      .then((ids) => {
        if (ids.length) console.log(`[metal-agent] evicted for headroom: ${ids.join(', ')}`)
      })
      .catch((err) => console.error('[metal-agent] headroom eviction error:', err?.message ?? err))
      .then(() => pool.rotateStale())
      .then(async ({ retired, alwaysOn }) => {
        await settleForwards(fwd, pool, retired)
        for (const id of retired) {
          reportPlacement('cold', id, { refresh: 'stale-rootfs' })
        }
        await settleForwards(fwd, pool, alwaysOn)
        for (const id of alwaysOn) {
          reportPlacement('cold', id, { refresh: 'stale-rootfs-always-on' })
        }
        const all = [...retired, ...alwaysOn]
        if (all.length) console.log(`[metal-agent] rollout-rotated (superseded rootfs): ${all.join(', ')}`)
      })
      .catch((err) => console.error('[metal-agent] rollout rotation error:', err?.message ?? err))
      // Retry warm boots that failed (they often do right after a restart).
      // Not awaited: a fill boots several VMs and must not hold up the sweep.
      .then(() => {
        pool.reconcile().catch((err) => console.error('[metal-agent] warm pool refill error:', err?.message ?? err))
      }),
  )
}

// Forward reconcile (SHO-699). The steady-state invariant of the public data
// path is "every assigned VM has exactly one forward, no two forwards share a
// port, no forward points at a guest that is gone". Every stop path now settles
// its own forward, but a host that restarts, adopts, or loses a VM mid-pass can
// still drift, so the invariant is also checked on a timer — independently of
// the idle reaper, which is disabled on density-soak hosts.
let fwdReconciler: GuardedInterval | null = null
if (fwd.enabled) {
  fwdReconciler = guardedInterval(
    'forward reconcile',
    Math.max(30_000, config.reapIntervalMs),
    () =>
      Promise.resolve().then(() => {
        const r = fwd.reconcile(pool.assignedGuestIps(), { liveGuestIps: pool.runningGuestIps() })
        if (r.removed || r.installed || r.duplicated) {
          metrics.inc('metal_fwd_reconcile_repairs_total', r.removed + r.installed + r.duplicated)
        }
      }),
  )
}

// Stale-backup alert (SHO-720). A running VM whose source/member/data has not
// reached the durable store for longer than METAL_BACKUP_STALE_MS publishes
// `metal_backup_stale_seconds{project=…}` and logs one error per window — the
// signal that was missing while Nada App spent 33 minutes failing every export
// and then lost the work to a deploy. Runs on its own timer so it fires exactly
// when the backup path is NOT running, whatever the reaper is configured to do.
const backupStaleness = guardedInterval(
  'backup staleness',
  Math.max(60_000, config.reapIntervalMs),
  () => Promise.resolve().then(() => void pool.reportBackupStaleness()),
)

// Idle-VM reclaim on a host with no reaper (SHO-534). The reclaim pass is
// normally the step just before `reapIdle` in the tick above, because it needs a
// fresh activity poll to know nobody is using a VM. With idle-suspend disabled —
// an operator's choice, and how the density soak runs — that tick does not exist,
// so reclaim gets its own small loop: poll, then reclaim. Nothing else from the
// reaper runs here.
let reclaimLoop: GuardedInterval | null = null
if (config.idleSuspendMs <= 0 && config.idleReclaim) {
  console.log(
    `[metal-agent] idle reclaim on (no idle-suspend): idleMs=${config.idleReclaimMs} scan=${config.reapIntervalMs}ms`,
  )
  reclaimLoop = guardedInterval('idle reclaim', config.reapIntervalMs, () =>
    pool
      .pollActivity()
      .catch(() => {})
      .then(() => pool.reclaimIdleVms())
      .then((ids) => {
        if (ids.length) console.log(`[metal-agent] idle-reclaimed (balloon): ${ids.join(', ')}`)
      })
      .catch((err) => console.error('[metal-agent] idle reclaim error:', err?.message ?? err)),
  )
}

// GC sweep: reclaim orphans + evict LRU suspended snapshots under disk pressure
// (treats NVMe as a bounded cache backed by the durable store).
let gc: ReturnType<typeof setInterval> | null = null
if (config.gcIntervalMs > 0) {
  console.log(
    `[metal-agent] gc on: interval=${config.gcIntervalMs}ms high=${config.diskHighPct}% low=${config.diskLowPct}% ` +
      `headroom=${headroomPctFor(config) || 'off'}% cacheMax=${config.cacheMaxBytes || 'off'} ` +
      `evictWithoutStore=${config.gcEvictWithoutStore} store=${config.snapStore} rootfsCow=${config.rootfsCow}`,
  )
  // Single-flight: the sweep's teardown calls are child processes now (awaited,
  // so they no longer block the loop and starve a boot's socket waiter), which
  // means one sweep can outlive the interval. Two overlapping sweeps would
  // reconcile the same orphans twice, so a tick that arrives mid-sweep is
  // dropped and the next one picks it up.
  let sweeping = false
  const sweep = async (): Promise<void> => {
    if (sweeping) return
    sweeping = true
    try {
      // Safety net: SIGKILL any firecracker process orphaned by a failure/race
      // path (the churn leak). Normally 0 — every failure path now stops its own
      // VM — but this guarantees the host can't accumulate untracked FC processes.
      try {
        pool.reapOrphanProcs()
      } catch (err: any) {
        console.error('[metal-agent] orphan-proc reap error:', err?.message ?? err)
      }
      // Reclaim leaked tap devices, which each hold a /30 out of a finite space
      // (16384 per host). Runs before the disk GC because exhausting it fails
      // every new VM outright, and it fills silently.
      try {
        await pool.reapOrphanTaps()
      } catch (err: any) {
        console.error('[metal-agent] orphan-tap reap error:', err?.message ?? err)
      }
      // Reclaim leaked dm devices / loops / CoW files from teardown races
      // (bounded per sweep so a large backlog drains gradually without stalling
      // the timer).
      try {
        const n = await pool.reconcileOrphanDevices()
        if (n) console.log(`[metal-agent] reconciled ${n} orphaned dm device(s)/CoW`)
      } catch (err: any) {
        console.error('[metal-agent] orphan-device reconcile error:', err?.message ?? err)
      }
      try {
        const report = await pool.gcSweep()
        for (const id of report.evicted) reportPlacement(report.durableRemoved.includes(id) ? 'cold' : 'evicted', id)
        // Same shape as an LRU eviction from the registry's point of view: the
        // local copy is gone, the durable one is not. Told promptly so routing
        // stops preferring this host for a snapshot it can no longer restore.
        for (const id of report.staleReclaimed) reportPlacement('evicted', id)
      } catch (err: any) {
        console.error('[metal-agent] gc error:', err?.message ?? err)
      }
    } finally {
      sweeping = false
    }
  }
  gc = setInterval(() => {
    void sweep().catch((err: any) => console.error('[metal-agent] gc sweep error:', err?.message ?? err))
  }, config.gcIntervalMs)
}

// Published-data exporter: periodically flush every live SERVER-BACKED published
// microVM's writable state (SQLite DB + uploads) to the published-data bucket.
// Always-on sites may run for weeks without a suspend, so relying on the
// suspend-time export alone would risk losing end-user writes on a host loss.
// Host-side (the guest holds no S3 creds); best-effort.
let pubDataExporter: ReturnType<typeof setInterval> | null = null
if (config.publishDataBucket && config.publishDataExportIntervalMs > 0) {
  console.log(
    `[metal-agent] published-data export on: interval=${config.publishDataExportIntervalMs}ms bucket=${config.publishDataBucket}`,
  )
  pubDataExporter = setInterval(() => {
    pool.exportAllPublishedData().then(
      (n) => {
        if (n) console.log(`[metal-agent] exported published-data for ${n} live site(s)`)
      },
      (err) => console.error('[metal-agent] published-data exporter error:', err?.message ?? err),
    )
  }, config.publishDataExportIntervalMs)
}

// Writable-state exporter: periodically persist EVERY live microVM's database
// and uploads to `{projectId}/project-data.tar.gz`. This is the durability that
// makes a snapshot loss survivable — a golden-rootfs rebuild invalidates every
// snapshot at once, and the cold boot that follows restores source only, so
// without this the user's runtime data is destroyed. Host-side; best-effort;
// unchanged databases are skipped by content hash.
let projectDataExporter: GuardedInterval | null = null
if (config.projectDataExportIntervalMs > 0) {
  console.log(
    `[metal-agent] writable-state export on: interval=${config.projectDataExportIntervalMs}ms`,
  )
  // Guarded: a sweep across every live VM can outlast the interval on a busy
  // host (each project may snapshot a database and upload it).
  projectDataExporter = guardedInterval(
    'writable-state export',
    config.projectDataExportIntervalMs,
    () =>
      Promise.all([
        pool.exportAllProjectData().then((n) => {
          if (n) console.log(`[metal-agent] exported writable state for ${n} project(s)`)
        }),
        pool.exportAllRepos().then((n) => {
          if (n) console.log(`[metal-agent] exported .git for ${n} project(s)`)
        }),
        pool.exportAllHomeState().then((n) => {
          if (n) console.log(`[metal-agent] exported home directory for ${n} project(s)`)
        }),
        pool.exportAllSource().then((n) => {
          if (n) console.log(`[metal-agent] backed up source for ${n} long-resident project(s)`)
        }),
      ]),
  )
}

// Runtime-image GC on a timer. The rootfs rebuild removes its own images on
// success and before a pull when the root disk is tight (self-update.ts), but a
// host that hasn't rebuilt in weeks still carries every image it ever pulled.
// Only runs above METAL_ROOT_DISK_GC_PCT, and skips (never waits) while a
// rebuild or self-update holds the single-flight flag.
let imageGc: GuardedInterval | null = null
if (config.imageGcIntervalMs > 0) {
  console.log(
    `[metal-agent] runtime-image GC on: interval=${config.imageGcIntervalMs}ms threshold=${config.rootDiskGcPct}%`,
  )
  imageGc = guardedInterval('image gc', config.imageGcIntervalMs, () =>
    maybeImageGc('timer', imagesToKeep(null)),
  )
}

// Graceful shutdown for rolling deploys. systemd is configured `KillMode=process`
// so it signals ONLY this agent; the firecracker children keep running. We must
// therefore NOT tear down the live data path: leave assigned VMs and their DNAT
// rules in place (the next instance re-adopts them via pool.adopt()), and only
// release warm/idle pool VMs. A kill of the assigned VMs here would defeat the
// whole point — the user would see a cold resume on every deploy.
//
// Zero downtime for control calls too: tell the control plane we're restarting
// (it then retries instead of failing an open), refuse new mutating calls with
// a retryable 503, and let the in-flight ones finish before exiting.
process.on('SIGTERM', async () => {
  console.log('[metal-agent] SIGTERM: graceful restart — keeping assigned microVMs + forwards alive')
  stopRegistration()
  serialWatcher?.stop()
  reaper?.stop()
  reclaimLoop?.stop()
  if (gc) clearInterval(gc)
  if (pubDataExporter) clearInterval(pubDataExporter)
  projectDataExporter?.stop()
  imageGc?.stop()
  await announceRestarting(pool).catch(() => {})
  const inFlight = drain.active
  const drained = await drain.drain(DRAIN_TIMEOUT_MS, { openTimeoutMs: DRAIN_OPEN_TIMEOUT_MS })
  if (inFlight) {
    console.log(
      `[metal-agent] ${drained ? 'drained' : 'timed out draining'} ${inFlight} in-flight request(s)` +
        (drained ? '' : ` (${drain.active} still running, ${drain.activeLong} open(s))`),
    )
  }
  server.stop(false)
  await pool.prepareForRestart().catch(() => {})
  process.exit(0)
})
