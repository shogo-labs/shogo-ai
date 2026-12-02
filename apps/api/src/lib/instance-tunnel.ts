// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Instance Tunnel Client (desktop adapter)
 *
 * Thin AGPL wrapper around `WorkerTunnel` from `@shogo-ai/worker`
 * (MIT). The transport, framing, heartbeat loop, on-demand WebSocket,
 * and reconnect/backoff logic all live in the worker package as a
 * single canonical implementation; this file only supplies the
 * desktop-specific resolver (per-project agent-runtime + apps/api
 * fallback) and the on-auth-revoked hook (`wipeCloudKey`).
 *
 * The module-level public API (`startInstanceTunnel`,
 * `stopInstanceTunnel`, `isTunnelConnected`, `TUNNEL_PROTOCOL_VERSION`,
 * `TunnelWebSocketHeaderSupportError`, `_testing`) is preserved verbatim
 * so server.ts, local-auth.ts, cloud-key-wipe.ts, and the existing
 * test suite don't need to change.
 *
 * History: this file used to be a 650-line module-global implementation
 * (`apps/api/src/lib/instance-tunnel.ts` pre-2026-05-14). It was lifted
 * into the worker package and re-licensed MIT (sole-corp authorship,
 * verified via git blame) to provide a single canonical home for the
 * tunnel; the desktop is now one of two consumers, the cli-worker is
 * the other. Behaviour is unchanged — only the call site moved.
 */

import { hostname as osHostname, platform, arch as osArch } from 'os'
import {
  WorkerTunnel,
  TunnelWebSocketHeaderSupportError as _TunnelWebSocketHeaderSupportError,
  TUNNEL_PROTOCOL_VERSION as _TUNNEL_PROTOCOL_VERSION,
  type RuntimeResolver,
} from '@shogo-ai/worker/tunnel'
import { startTunnelInWorker } from '@shogo-ai/worker/tunnel-host'
import { getRuntimeManager } from './runtime'
import { collectMachineSnapshot } from './machine-snapshot'
import { wipeCloudKey } from './cloud-key-wipe'
import { deriveProjectRuntimeToken } from './project-runtime-token'
import { deriveWorkspaceRuntimeToken as mintWorkspaceRuntimeToken } from './workspace-runtime-token'
import { getShogoCloudUrl } from './cloud-urls'
import { resolveLocalApiPort } from './local-api-port'
import { registerInstanceIdSource } from './tunnel-instance-id'
import { tunnelAuthHeaders } from './tunnel-auth-secret'

// Re-export the worker's symbols so existing callers keep working.
export const TUNNEL_PROTOCOL_VERSION = _TUNNEL_PROTOCOL_VERSION
export const TunnelWebSocketHeaderSupportError = _TunnelWebSocketHeaderSupportError
export type TunnelWebSocketHeaderSupportError = _TunnelWebSocketHeaderSupportError

// ─── Desktop-specific resolver ──────────────────────────────────────────────

function splitPathAndQuery(pathWithQuery: string): { pathname: string; search: string } {
  const q = pathWithQuery.indexOf('?')
  if (q === -1) return { pathname: pathWithQuery, search: '' }
  return { pathname: pathWithQuery.slice(0, q), search: pathWithQuery.slice(q) }
}

/**
 * Desktop resolver:
 *
 *   - `/agent/*` → ensures the per-project agent-runtime is running
 *     via the desktop's existing `RuntimeManager`, then proxies to
 *     `http://localhost:${runtime.agentPort}`. Cold-start latency
 *     surfaces as request latency (matches the same RuntimeManager
 *     behaviour exposed at `/api/projects/:id/agent-proxy/*`).
 *   - Anything else → forwards to the local apps/api on `resolveLocalApiPort()`,
 *     which is what the desktop already serves.
 *
 * `deriveRuntimeToken` replaces the cloud's `x-runtime-token` with one this
 * desktop minted: the local runtime serving a project is a workspace runtime,
 * so its RUNTIME_AUTH_SECRET is the locally signed workspace token.
 */
const SNAPSHOT_TTL_MS = 20_000
let snapshotCache: { at: number; value: Record<string, unknown> } | null = null

/**
 * Projects whose runtime this tunnel asked to start in the background, and when.
 * An `/agent/*` request for one of them is answered with `RUNTIME_STARTING` so
 * the client retries instead of showing an error.
 *
 * Time-based, not cleared when the start settles: the rejection is described on
 * a later tick than the request, so a start that settles quickly (or fails) would
 * otherwise be reported as NO_LOCAL_RUNTIME and the client would stop retrying.
 */
const startRequestedAt = new Map<string, number>()
const STARTING_WINDOW_MS = 60_000

const desktopResolver: RuntimeResolver = {
  async resolveLocalUrl(pathWithQuery, projectId, workspaceId) {
    const { pathname, search } = splitPathAndQuery(pathWithQuery)
    const path = pathname || '/'

    if (path.startsWith('/agent/') || path === '/agent') {
      try {
        const manager = getRuntimeManager()
        // Never start a runtime from here, and never fan out over every project.
        // `manager.start()` runs `lsof`/`ps` and can take seconds; awaiting it
        // inside a tunnel request froze the local API's event loop, which is in
        // the same process as this tunnel, so `/health` stopped answering and the
        // desktop supervisor killed the API mid-request (SHO-185).
        if (workspaceId && !projectId) {
          // A workspace chat names no project of its own. The workspace's
          // runtime may live in the `ws:<id>` slot or in the anchored
          // `ws:proj:<anchor>` one, so ask for both — and never fall through to
          // "whichever runtime is up": another workspace's runtime has no token
          // for this one and answers 401 (SHO-526).
          const runtime = manager.runningWorkspaceRuntime(workspaceId)
          if (runtime?.agentPort) {
            return `http://localhost:${runtime.agentPort}${path}${search}`
          }
          const key = `ws:${workspaceId}`
          const requestedAt = startRequestedAt.get(key)
          if (requestedAt === undefined || Date.now() - requestedAt >= STARTING_WINDOW_MS) {
            startRequestedAt.set(key, Date.now())
            // Same resolve the local `/api/workspaces/:id/agent-proxy` route
            // uses, so the spawn (and its SHO-107 dedupe) is identical. Not
            // awaited: the cloud answers `runtime_starting` and retries.
            void import('./resolve-workspace-runtime-url')
              .then(({ resolveWorkspaceRuntimeUrl }) =>
                resolveWorkspaceRuntimeUrl(workspaceId, {
                  attachedProjectIds: [],
                  logTag: 'InstanceTunnel',
                }),
              )
              .catch((err: any) => {
                console.warn(`[InstanceTunnel] Background start failed for ${key}: ${err?.message ?? err}`)
              })
          }
          return null
        }

        if (projectId) {
          const runtime = manager.status(projectId)
          if (runtime?.agentPort && runtime.status === 'running') {
            return `http://localhost:${runtime.agentPort}${path}${search}`
          }
          // Kick the start off and let the caller retry: the cloud answers
          // `runtime_starting`, the client retries with Retry-After.
          if (!runtime || runtime.status !== 'starting') {
            startRequestedAt.set(projectId, Date.now())
            void manager
              .start(projectId)
              .catch((err: any) => {
                console.warn(`[InstanceTunnel] Background start failed for ${projectId}: ${err?.message ?? err}`)
              })
          }
          return null
        }

        // No target named (an older cloud): use whichever runtime is already up
        // rather than starting all of them to find out.
        for (const pid of manager.getActiveProjects()) {
          const runtime = manager.status(pid)
          if (runtime?.agentPort && runtime.status === 'running') {
            return `http://localhost:${runtime.agentPort}${path}${search}`
          }
        }
      } catch (err: any) {
        console.warn(`[InstanceTunnel] resolveLocalUrl: ${err?.message ?? err}`)
      }
    }

    // Non-agent paths (and /agent/* fall-through when no runtime is
    // available) default to the local apps/api server. The historical
    // contract was "anything I receive on the tunnel I forward locally" —
    // this preserves that.
    return `http://localhost:${resolveLocalApiPort()}${path}${search}`
  },

  async deriveRuntimeToken(projectId) {
    try {
      return await deriveProjectRuntimeToken(projectId)
    } catch (err: any) {
      console.warn(`[InstanceTunnel] runtime token for ${projectId} unavailable: ${err?.message ?? err}`)
      return null
    }
  },

  /**
   * The token a workspace runtime accepts — the same one the local
   * `/api/workspaces/:id/agent-proxy` route derives. Without it the runtime
   * cannot tell a cloud-forwarded request from an anonymous one and answers
   * 401 (SHO-526).
   */
  async deriveWorkspaceRuntimeToken(workspaceId) {
    try {
      return mintWorkspaceRuntimeToken(workspaceId)
    } catch (err: any) {
      console.warn(`[InstanceTunnel] workspace runtime token for ${workspaceId} unavailable: ${err?.message ?? err}`)
      return null
    }
  },

  getActiveProjects() {
    try {
      return getRuntimeManager().getActiveProjects()
    } catch {
      return []
    }
  },

  /**
   * Why `resolveLocalUrl` returned null. A project whose runtime this tunnel is
   * starting gets `RUNTIME_STARTING` (retryable) instead of the generic
   * `NO_LOCAL_RUNTIME`, so Studio can say "starting…" rather than show an error
   * while a cold runtime comes up (SHO-185).
   */
  describeRejection(pathWithQuery: string, projectId?: string, workspaceId?: string) {
    const { pathname } = splitPathAndQuery(pathWithQuery)
    const path = pathname || '/'
    const key = workspaceId && !projectId ? `ws:${workspaceId}` : projectId
    const requestedAt = key ? startRequestedAt.get(key) : undefined
    const starting = requestedAt !== undefined && Date.now() - requestedAt < STARTING_WINDOW_MS
    if (key && starting && (path.startsWith('/agent/') || path === '/agent')) {
      return {
        code: 'RUNTIME_STARTING',
        message: `runtime for ${workspaceId && !projectId ? 'workspace' : 'project'} ${key.replace(/^ws:/, '')} is starting`,
      }
    }
    return { code: 'NO_LOCAL_RUNTIME', message: `no local runtime available for path: ${path}` }
  },

  /**
   * Heartbeat metadata: the workspaces this machine owns, so the cloud can
   * list them (and keep showing the last-known list while offline) without
   * mirroring any of the machine's data.
   */
  async machineSnapshot() {
    // One read per cycle, not one per tunnel: the snapshot walks SQLite for
    // workspaces and activity, and a fan-out has several tunnels heartbeating.
    const now = Date.now()
    if (snapshotCache && now - snapshotCache.at < SNAPSHOT_TTL_MS) return snapshotCache.value
    try {
      const value = (await collectMachineSnapshot()) as unknown as Record<string, unknown>
      snapshotCache = { at: now, value }
      return value
    } catch (err: any) {
      console.warn(`[InstanceTunnel] machine snapshot unavailable: ${err?.message ?? err}`)
      return null
    }
  },

  status(projectId) {
    try {
      const s = getRuntimeManager().status(projectId)
      if (!s) return null
      return { status: s.status, agentPort: s.agentPort }
    } catch {
      return null
    }
  },
}

/**
 * The desktop resolver, exposed for its own tests: it is the half of the tunnel
 * protocol that decides which local runtime serves a request, and the only place
 * that knows a workspace may be served from a project-anchored slot (SHO-107).
 */
export const _desktopResolver = desktopResolver

// ─── Module-level singletons (desktop expects this shape) ───────────────────

/** Key for the tunnel built from `SHOGO_API_KEY` — the one the app signs in with. */
const PRIMARY_TUNNEL = 'primary'

/**
 * One tunnel per **machine**, whichever workspaces it is signed into (SHO-241).
 *
 * This used to be a map with one tunnel per stored device key, so a desktop
 * signed into three workspaces opened three: three `instances` rows, three
 * heartbeats, three sockets, and a `/machines` id that changed every few
 * seconds — which is what told a live Mac it had stopped heartbeating
 * (Russell: "every workspace shouldnt heartbeat"). A machine belongs to a
 * person, and the cloud now files it once, under its owner.
 *
 * The other stored keys are still used for the workspace list and for
 * `syncCloudWorkspaces`; they no longer buy a tunnel.
 */
let activeTunnel: TunnelHandle | null = null

// `getInstanceId()` below is the tunnel's own view; this publishes the same
// answer to `tunnel-instance-id.ts`, so a caller that only needs "which device
// am I" does not have to import this module (and with it the runtime manager).
registerInstanceIdSource(() => activeTunnel?.instanceId ?? null)

/**
 * What the rest of this module needs from a tunnel, whichever thread it runs on.
 */
interface TunnelHandle {
  start(): void
  stop(): void
  isConnected(): boolean
  readonly instanceId: string | null
}

/**
 * Put the tunnel on its own thread (SHO-185 §5).
 *
 * The socket answers the cloud's app-level pings from JavaScript, so while it
 * shared this process's event loop a `lsof`, a migration or a large write meant
 * no pong — and the cloud closed it (1006) with the person told their machine
 * was offline while it sat right there. The socket, its timers and its local
 * `fetch`es now live in a Bun `Worker`; this module keeps the resolvers it cannot
 * have (`desktopResolver`) and answers its questions over messages.
 *
 * If a worker cannot be spawned — a bundle without the entry file, a runtime
 * that refuses one — remote control falls back to the in-process tunnel instead
 * of disappearing.
 */
/**
 * Test seam: run the live tunnel in-process, the way it used to.
 *
 * The protocol suite drives the tunnel through a fake `WebSocket` and a fake
 * `fetch`, which cannot reach into a worker. Those tests are about the protocol,
 * and the threading has its own test (`tunnel-worker-block.test.ts`), so they
 * ask for the old shape explicitly instead of the product quietly keeping a knob
 * that could turn the fix off in production.
 */
let forceInProcessTunnel = false

class ThreadedTunnel implements TunnelHandle {
  private host: ReturnType<typeof startTunnelInWorker> | null = null
  private fallback: WorkerTunnel | null = null
  private instanceIdValue: string | null = null
  private connected = false
  private stopped = false

  constructor(private readonly options: ConstructorParameters<typeof WorkerTunnel>[0]) {}

  start(): void {
    if (this.stopped || this.host || this.fallback) return
    if (forceInProcessTunnel) {
      this.startInProcess()
      return
    }
    let host: ReturnType<typeof startTunnelInWorker>
    try {
      host = startTunnelInWorker({
        apiKey: this.options.apiKey,
        cloudUrl: this.options.cloudUrl,
        name: this.options.name,
        kind: this.options.kind,
        deviceId: this.options.deviceId,
        wsUrlOverride: this.options.wsUrlOverride,
        localHeaders: this.options.localHeaders,
        resolver: this.options.resolver,
        onAuthRevoked: this.options.onAuthRevoked,
        onInstanceId: (instanceId) => {
          this.instanceIdValue = instanceId
        },
        onConnection: (connected) => {
          this.connected = connected
        },
        onWorkerError: (error) => this.demoteToInProcess(error),
      })
    } catch (err: any) {
      this.demoteToInProcess(err)
      return
    }

    this.host = host
    // Spawning a worker is not proof it came up: a packaging step that forgets
    // the entry file leaves `new Worker()` raising nothing until later, so
    // readiness is what decides the mode. Until then the machine has no tunnel
    // at all, which is exactly what the user saw.
    void host.ready().catch((err: any) => this.demoteToInProcess(err))
  }

  /**
   * Drop the worker and run the tunnel here instead.
   *
   * Remote control is worth losing the thread isolation for; it is not worth
   * losing altogether, so a worker that cannot start (or cannot come up) hands
   * the tunnel back to this process.
   */
  private demoteToInProcess(reason: unknown): void {
    if (this.stopped || this.fallback) return
    const host = this.host
    this.host = null
    this.connected = false
    this.instanceIdValue = null
    try {
      host?.stop()
    } catch {
      // nothing to do
    }
    console.warn(
      `[InstanceTunnel] no worker available (${
        (reason as any)?.message ?? reason
      }); running the tunnel in-process`,
    )
    this.startInProcess()
  }

  private startInProcess(): void {
    if (this.stopped || this.fallback) return
    this.fallback = new WorkerTunnel(this.options)
    this.fallback.start()
  }

  stop(): void {
    this.stopped = true
    try {
      this.host?.stop()
    } catch {
      // nothing to do
    }
    try {
      this.fallback?.stop()
    } catch {
      // nothing to do
    }
    this.host = null
    this.fallback = null
  }

  isConnected(): boolean {
    return this.host ? this.connected : (this.fallback?.isConnected() ?? false)
  }

  get instanceId(): string | null {
    return this.host ? this.instanceIdValue : (this.fallback?.instanceId ?? null)
  }

  /** The in-process tunnel, when that is the mode — so `_testing` can reach it. */
  get inProcess(): WorkerTunnel | null {
    return this.fallback
  }
}

/**
 * A plain in-process tunnel, for the protocol tests only.
 *
 * The live tunnel now runs on its own thread (§5), where `sendHeartbeat`,
 * `buildWsUrl` and the reconnect counters are not reachable — and they are what
 * `_testing` exists to poke. Those tests are about the tunnel's protocol, not
 * about which thread it is on, so they keep a raw `WorkerTunnel`.
 */
let testingTunnel: WorkerTunnel | null = null
function getTestingTunnel(): WorkerTunnel {
  // In in-process mode the live tunnel *is* a WorkerTunnel, and `_testing` has to
  // reach that exact object: the protocol tests start the tunnel and then drive
  // its heartbeat, so a second, separate instance would answer nothing.
  if (forceInProcessTunnel && activeTunnel instanceof ThreadedTunnel) {
    const inner = activeTunnel.inProcess
    if (inner) return inner
  }
  if (testingTunnel) return testingTunnel
  testingTunnel = new WorkerTunnel({
    apiKey: process.env.SHOGO_API_KEY ?? '',
    cloudUrl: getShogoCloudUrl(),
    name: process.env.SHOGO_INSTANCE_NAME || osHostname(),
    kind: 'desktop',
    resolver: desktopResolver,
    localHeaders: tunnelAuthHeaders(),
    onAuthRevoked: (reason) => {
      void wipeCloudKey(`instance tunnel ${reason}`)
    },
  })
  return testingTunnel
}

function createTunnel(apiKey: string): TunnelHandle {
  return new ThreadedTunnel({
    apiKey,
    cloudUrl: getShogoCloudUrl(),
    name: process.env.SHOGO_INSTANCE_NAME || osHostname(),
    kind: 'desktop',
    resolver: desktopResolver,
    // The local API only believes the cloud-stamped `x-tunnel-auth-*` identity
    // when the request also carries this process's secret — which is how the
    // tunnel's own hop is told apart from a LAN client writing the headers
    // itself (SHO-654).
    localHeaders: tunnelAuthHeaders(),
    onAuthRevoked: (reason) => {
      void wipeCloudKey(`instance tunnel ${reason}`)
    },
  })
}

function getOrCreateTunnel(): TunnelHandle {
  if (activeTunnel) return activeTunnel
  activeTunnel = createTunnel(process.env.SHOGO_API_KEY ?? '')
  return activeTunnel
}

// ─── Public API (preserved verbatim from the pre-refactor module) ───────────

export function startInstanceTunnel(): void {
  if (!process.env.SHOGO_API_KEY) {
    console.log('[InstanceTunnel] No SHOGO_API_KEY set, skipping tunnel')
    return
  }
  // Force a fresh instance so a previous stop()'d tunnel + a new
  // SHOGO_API_KEY env value are reflected on restart. Matches the
  // legacy module-singleton lifecycle.
  stopQuietly()
  console.log('[InstanceTunnel] Starting heartbeat polling to Shogo Cloud...')
  getOrCreateTunnel().start()
}

export function stopInstanceTunnel(): void {
  if (!activeTunnel) return
  try { activeTunnel.stop() } catch { /* nothing to do */ }
  activeTunnel = null
  console.log('[InstanceTunnel] Tunnel stopped')
}

/** Restart without logging a stop for a tunnel that was never started. */
function stopQuietly(): void {
  if (!activeTunnel) return
  try { activeTunnel.stop() } catch { /* nothing to do */ }
  activeTunnel = null
}

/**
 * The cloud `instances` row id for this machine, from the tunnel's last
 * heartbeat. Null until the cloud has answered one — the machine copy waits for
 * it rather than inventing an identity (SHO-185).
 *
 * One tunnel means one id: the sync pusher, the relay and the heartbeat all
 * speak for the same row (SHO-241).
 */
export function getInstanceId(): string | null {
  return activeTunnel?.instanceId ?? null
}

export function isTunnelConnected(): boolean {
  return activeTunnel?.isConnected() ?? false
}

/**
 * The cloud workspace this machine is registered in, for Settings → Cloud
 * Registration. `connecting` means the tunnel is up or starting but has not
 * completed its first heartbeat yet — never report `connected` before the cloud
 * has acknowledged one.
 *
 * Still a list so the client that read the old fan-out does not have to change
 * shape; it holds one entry, because a machine registers once (SHO-241).
 */
export function getInstanceTunnelStatus(): Array<{
  id: string
  name: string
  state: 'connected' | 'connecting'
}> {
  if (!activeTunnel) return []
  return [
    {
      id: PRIMARY_TUNNEL,
      name: process.env.SHOGO_INSTANCE_NAME || osHostname(),
      state: activeTunnel.isConnected() ? 'connected' : 'connecting',
    },
  ]
}

// ─── Test surface ───────────────────────────────────────────────────────────
/**
 * Preserves the legacy `_testing` shape the existing test suite uses
 * (`sendHeartbeat`, `heartbeatLoop`, `getCloudUrl`, `buildWsUrl`,
 * `getWsBaseUrl`, `supportsWebSocketConstructorHeaders`,
 * `createTunnelWebSocket`, `serverPublishedWsUrl` get/set, etc.).
 *
 * Lazily constructs the underlying WorkerTunnel on first access so
 * tests that mutate `process.env.SHOGO_CLOUD_URL` between imports
 * still see the updated value (the legacy module-global behaviour).
 */
export const _testing = {
  get tunnel(): WorkerTunnel { return getTestingTunnel() },

  // Constants — re-exposed at the same paths the legacy module used.
  get DEFAULT_POLL_INTERVAL_S() { return getTestingTunnel()._testing().DEFAULT_POLL_INTERVAL_S },
  get BACKOFF_BASE_MS() { return getTestingTunnel()._testing().BACKOFF_BASE_MS },
  get BACKOFF_MAX_MS() { return getTestingTunnel()._testing().BACKOFF_MAX_MS },
  get TUNNEL_PROTOCOL_VERSION() { return getTestingTunnel()._testing().TUNNEL_PROTOCOL_VERSION },

  // Methods — bound to the active tunnel. `getCloudUrl()` is the one
  // exception: tests delete SHOGO_CLOUD_URL between imports and expect
  // the next read to default to the studio URL. Routing through the
  // shared `getShogoCloudUrl()` (which re-reads `process.env`) instead
  // of the tunnel's construction-time cached value preserves that
  // contract.
  sendHeartbeat: () => getTestingTunnel()._testing().sendHeartbeat(),
  heartbeatLoop: () => getTestingTunnel()._testing().heartbeatLoop(),
  connectWs: () => getTestingTunnel()._testing().connectWs(),
  cleanupWs: () => getTestingTunnel()._testing().cleanupWs(),
  getCloudUrl: () => getShogoCloudUrl(),
  getWsBaseUrl: () => getTestingTunnel()._testing().getWsBaseUrl(),
  buildWsUrl: () => getTestingTunnel()._testing().buildWsUrl(),
  getReconnectDelay: () => getTestingTunnel()._testing().getReconnectDelayMs(),

  // The two helpers below historically accepted an injected runtime so
  // tests could simulate non-Bun environments. Forward through to the
  // worker tunnel's same-named helpers.
  supportsWebSocketConstructorHeaders: (runtime?: any) =>
    getTestingTunnel()._testing().supportsWebSocketConstructorHeaders(runtime),
  createTunnelWebSocket: (url: string, init: { headers: Record<string, string> }, runtime?: any) =>
    getTestingTunnel()._testing().createTunnelWebSocket(url, init, runtime),

  // Mutable accessors — the legacy module exposed `currentPollInterval`,
  // `wsReconnectAttempt`, `serverPublishedWsUrl` as get/set. Tests use
  // these to inject state. We forward to the underlying tunnel; setters
  // on the WorkerTunnel are intentionally not exposed (the field lifecycle
  // is now manager-internal), so we keep get-only here. The single test
  // that mutates `serverPublishedWsUrl = null` is satisfied by the
  // `resetForTests()` escape hatch below.
  get currentPollInterval() { return getTestingTunnel()._testing().currentPollInterval },
  set currentPollInterval(v: number) { getTestingTunnel()._testing().currentPollInterval = v },
  get wsReconnectAttempt() { return getTestingTunnel()._testing().wsReconnectAttempt },
  set wsReconnectAttempt(v: number) { getTestingTunnel()._testing().wsReconnectAttempt = v },
  get ws() { return getTestingTunnel()._testing().ws },
  get stopped() { return getTestingTunnel()._testing().stopped },
  get serverPublishedWsUrl() { return getTestingTunnel()._testing().serverPublishedWsUrl },
  set serverPublishedWsUrl(v: string | null) { getTestingTunnel()._testing().serverPublishedWsUrl = v },

  /** Run the live tunnel on this thread — see `forceInProcessTunnel`. */
  forceInProcess(): void {
    forceInProcessTunnel = true
  },

  /** Fully discard the underlying tunnel — for tests that want a clean slate. */
  resetForTests(): void {
    if (activeTunnel) {
      try { activeTunnel.stop() } catch { /* nothing */ }
      activeTunnel = null
    }
  },
}

// Suppress unused-import warning for SDKs that exclude osArch / platform
// from this file when they're consumed transitively. They were only
// needed by the legacy module-global implementation; kept available
// here for any AGPL caller that wants to add desktop-only metadata to
// the resolver.
void platform
void osArch
