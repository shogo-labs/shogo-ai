// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shared Runtime Server Framework
 *
 * Provides createRuntimeApp() — a factory that builds a Hono server with all
 * the boilerplate shared between agent-runtime and runtime:
 *
 *   - OpenTelemetry instrumentation
 *   - Structured logger + startup timing
 *   - CORS middleware
 *   - Runtime auth middleware (RUNTIME_AUTH_SECRET)
 *   - /health, /ready, /pool/activity, /pool/assign endpoints
 *   - Warm pool mode detection + self-assign
 *   - AI proxy configuration + reconfiguration on assign
 *   - External-request activity tracking for idle detection
 *
 * Each runtime calls createRuntimeApp() and then registers its own
 * feature-specific routes on the returned Hono app.
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { timingSafeEqual } from 'crypto'
import { initInstrumentation, traceOperation } from './instrumentation'
import { createLogger } from './logger'
import { configureAIProxy } from './ai-proxy'
import { checkSelfAssign, POOL_ASSIGNMENT_MARKER } from './self-assign'
import { resolveApiUrl, isStandalone } from './standalone'
import { startTokenRefreshLoop, type TokenRefreshHandle } from './token-refresh'
import {
  RUNTIME_FOR_HEADER,
  RUNTIME_MISROUTED_CODE,
  RUNTIME_MISROUTED_STATUS,
  isRuntimeIdentity,
  responseRuntimeKey,
} from './runtime-identity'

export interface RuntimeAppConfig {
  /** Display name used in logs (e.g. 'agent-runtime', 'runtime') */
  name: string
  /** Workspace directory (WORKSPACE_DIR) */
  workDir: string
  /** Runtime type identifier */
  runtimeType: string
  /** Paths excluded from external activity tracking (health probes, etc.) */
  internalPaths?: string[]
  /** Auth-protected path prefixes (e.g. ['/agent', '/pool']) */
  authPrefixes?: string[]
  /**
   * Accepts a token other than RUNTIME_AUTH_SECRET for one request. Workspace
   * runtimes use it to let each app server reach `/agent/tools/*` with its
   * own project token.
   */
  acceptsScopedToken?: (path: string, token: string) => boolean
  /**
   * Called when a warm pool pod is assigned to a project.
   * The framework handles env injection, project identity update, and AI proxy
   * reconfiguration. This callback runs the runtime-specific init (e.g. S3 sync,
   * gateway start, workspace seeding).
   */
  onAssign: (projectId: string, env: Record<string, string>) => Promise<void>
  /**
   * Returns activity stats for the /pool/activity endpoint.
   * If not provided, only HTTP request tracking is used.
   */
  getActivityStats?: () => {
    activeSessions: number
    lastActivityAt: number | null
    activeStreams?: number
    /**
     * Registered streams that are still real work (holding their session's turn
     * lock, or having written buffer progress inside the orphan TTL). Falls back
     * to `activeStreams` for runtimes that don't report it.
     */
    liveStreams?: number
    /**
     * Whether this runtime is doing real work right now. When present, hosts gate
     * idle-suspend / recycle on this instead of the raw `activeStreams` counter —
     * a leaked counter must never pin a guest busy forever (SHO-348).
     */
    busy?: boolean
    /** Agent turns running now, including ones not started over HTTP (heartbeat, channels). */
    activeTurns?: number
    /** Tasks still running in the registry, whether or not they will notify. */
    activeTasks?: number
    /** Live child processes of those tasks. */
    activeChildren?: number
    /** Current git HEAD; metal host uses a change to trigger repo.git.tar.gz export. */
    repoHeadSha?: string | null
    /**
     * Whether the runtime's root actually holds a git repo. A workspace runtime
     * keeps its projects' repos in subfolders and reports `false`, so a host can
     * stop asking for a HEAD it can never export (SHO-540).
     */
    repoPresent?: boolean
    /** Per-project API sidecar state; the metal host recycles a runtime stuck unhealthy. */
    previewHealth?: Array<{ projectId: string; apiPhase: string; apiReady: boolean }>
  }
  /**
   * Extra data to include in the /health response.
   */
  getHealthExtra?: () => Record<string, unknown>
  /**
   * Optional hook invoked after the token-refresh loop has rotated
   * `AI_PROXY_TOKEN` (and any other short-lived credential the API returns).
   * Use this to rebuild model clients that captured the old token at
   * construction time. Errors thrown here are caught and logged — they
   * never abort the refresh loop. Most LLM SDKs read `ANTHROPIC_API_KEY` /
   * `OPENAI_API_KEY` from `process.env` at request time when constructed
   * without an explicit key, so this hook is optional belt-and-suspenders.
   */
  onTokenRotate?: (env: Record<string, string>) => void | Promise<void>
  /**
   * Optional hook invoked by `POST /pool/refresh-env` when a resume re-applies
   * the injected env and one or more values actually CHANGED. Use it to bounce
   * runtime-owned child processes that captured env at spawn time (e.g. the
   * project's API sidecar `server.tsx`) so they pick up the new values. Not
   * called when the refreshed env is identical to the running env (the common
   * case), so an unchanged resume never pays a restart. Errors are caught and
   * logged; they never fail the refresh.
   */
  onRefreshEnv?: (
    projectId: string,
    changedKeys: string[],
    env: Record<string, string>,
  ) => void | Promise<void>
}

export interface RuntimeState {
  /** Current project ID (changes on pool assignment) */
  currentProjectId: string | undefined
  /** Whether this pod is in warm pool mode */
  isPoolMode: boolean
  /** Whether a pool assignment has completed */
  poolAssigned: boolean
  /** Timestamp of pool assignment completion */
  poolAssignedAt: number | null
  /** Timestamp of last external HTTP request (any class — the legacy idle signal) */
  lastRequestAt: number
  /**
   * Timestamp of the last request classified as *app usage* — an end-user
   * hitting the built app's `server.tsx` sidecar (`/api/*`, `/p/:id/api/*`).
   * 0 = never. Distinct from editing: this is "someone is USING what was built".
   */
  lastAppRequestAt: number
  /** Monotonic count of app-usage requests since server start. */
  appRequestCount: number
  /**
   * Timestamp of the last request classified as *agent chat* — someone talking
   * to the Shogo agent (`POST /agent/chat`). 0 = never. The in-flight count for
   * this class is `activeStreams` (from getActivityStats).
   */
  lastAgentRequestAt: number
  /** AI proxy configuration (reconfigured on assign) */
  aiProxy: ReturnType<typeof configureAIProxy>
  /**
   * Handle to the token-refresh loop, when one is running. Null before a
   * project assignment has happened, set once self-assign or /pool/assign
   * promotes the pod. Exposed on state so tests and graceful-shutdown
   * paths can stop the loop deterministically.
   */
  tokenRefresh: TokenRefreshHandle | null
  /** Server start time */
  serverStartTime: number
  /** Entrypoint start time (from STARTUP_TIME env) */
  entrypointStartTime: number
}

export interface RuntimeApp {
  app: Hono
  state: RuntimeState
  logTiming: (message: string) => void
}

const POOL_PROJECT_ID = '__POOL__'

/**
 * Liveness class for an inbound request. A project can be "live" for very
 * different reasons and we want to tell them apart instead of collapsing
 * everything into one idle timestamp:
 *   - `app`    — an end-user hitting the built app's `server.tsx` sidecar
 *                (`/api/*`, `/p/:id/api/*`). "Someone is USING what was built."
 *   - `agent`  — a chat turn against the Shogo agent (`POST /agent/chat`).
 *                "Someone is TALKING to the agent." (in-flight → activeStreams)
 *   - `editor` — everything else non-internal (file ops, terminal, saves,
 *                preview polling, HMR). Kept as the generic `lastRequestAt`
 *                signal so idle/reaper behaviour is unchanged by this split.
 */
export type ActivityClass = 'app' | 'agent' | 'editor'

const WORKSPACE_API_RE = /^\/p\/[^/]+\/api(\/|$)/

export function classifyActivity(path: string): ActivityClass {
  // End-user traffic to the user app's Hono sidecar — the unambiguous
  // "the app is being used" signal (root mount + workspace-runtime mux).
  if (path === '/api' || path.startsWith('/api/') || WORKSPACE_API_RE.test(path)) {
    return 'app'
  }
  // A chat turn against the agent. `/agent/chat/*` sub-routes (history,
  // processes) are control/polling, not turns, so match the turn path exactly.
  if (path === '/agent/chat') return 'agent'
  return 'editor'
}

/**
 * Is this request the host agent talking to the guest, rather than a user?
 *
 * Everything under `/pool` is the agent's control channel — assign, hydrate,
 * env refresh, the activity poll itself, and the periodic writable-state
 * export. None of it is a person using the project, and counting it as such
 * makes the guest look permanently busy: the agent reads `lastRequestAt` back
 * and will not idle-suspend a VM it believes is in use.
 *
 * This was a list of exact paths, which held only until an endpoint was added
 * without being added here too. `/pool/export-data` arrived with the
 * writable-state backups and runs against every guest every 120 seconds, so
 * from then on no VM on the fleet could go idle: projects untouched for weeks
 * stayed resident and hosts filled with guests nobody had asked for. A prefix
 * cannot be forgotten by the next endpoint.
 */
export const POOL_BOOTSTRAP_HEADER = 'x-pool-bootstrap-secret'

/**
 * Which /pool/* calls an unassigned warm runtime serves (SEC-30). Returns the
 * refusal, or null to let the request through.
 */
export function checkUnassignedPoolAccess(
  path: string,
  presented: string | undefined,
  bootstrapSecret: string,
): { status: 401 | 403; error: string } | null {
  if (path === '/pool/activity') return null
  if (path !== '/pool/assign') {
    return { status: 403, error: 'Runtime is not assigned' }
  }
  if (!bootstrapSecret) return null
  const given = Buffer.from(presented ?? '')
  const want = Buffer.from(bootstrapSecret)
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return { status: 401, error: 'Missing or invalid pool bootstrap secret' }
  }
  return null
}

export function isInternalRuntimePath(path: string, extra?: ReadonlySet<string>): boolean {
  if (extra?.has(path)) return true
  if (path === '/health' || path === '/ready') return true
  return path === '/pool' || path.startsWith('/pool/')
}

export async function createRuntimeApp(config: RuntimeAppConfig): Promise<RuntimeApp> {
  // ---------------------------------------------------------------------------
  // OpenTelemetry
  // ---------------------------------------------------------------------------
  initInstrumentation({ serviceName: `shogo-${config.name}` })

  const log = createLogger(config.name, {
    projectId: process.env.PROJECT_ID,
    poolMode: process.env.WARM_POOL_MODE === 'true' || process.env.PROJECT_ID === POOL_PROJECT_ID,
  })

  // ---------------------------------------------------------------------------
  // Timing
  // ---------------------------------------------------------------------------
  const SERVER_START_TIME = Date.now()
  const ENTRYPOINT_START_TIME = process.env.STARTUP_TIME
    ? parseInt(process.env.STARTUP_TIME, 10)
    : SERVER_START_TIME

  function logTiming(message: string): void {
    const now = Date.now()
    const fromEntrypoint = ENTRYPOINT_START_TIME ? now - ENTRYPOINT_START_TIME : 0
    const fromServer = now - SERVER_START_TIME
    console.log(
      `[${config.name}] [+${fromEntrypoint}ms total, +${fromServer}ms server] ${message}`
    )
    if (process.env.SHOGO_PERF_LOG === '1') {
      console.log(`[shogo-perf] ${JSON.stringify({
        perf: 'open',
        source: config.name === 'agent-runtime' ? 'agent-runtime' : 'runtime',
        phase: message,
        projectId: process.env.PROJECT_ID,
        openAttemptId: process.env.SHOGO_OPEN_ID,
        elapsedMs: fromEntrypoint,
        serverElapsedMs: fromServer,
      })}`)
    }
  }

  logTiming('Server module loading...')

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------
  let currentProjectId = process.env.PROJECT_ID
  const IS_POOL_MODE = currentProjectId === POOL_PROJECT_ID || process.env.WARM_POOL_MODE === 'true'
  let poolAssigned = false
  let poolAssignedAt: number | null = null
  // `state.poolAssigned` flips true at the start of /pool/assign (it is the
  // assignment lock), so this marks the window before the pod is usable.
  let assignInFlight = false
  let lastRequestAt: number = Date.now()

  const internalPaths = new Set([
    '/health', '/ready',
    ...(config.internalPaths ?? []),
  ])

  const isInternalRequest = (path: string): boolean => isInternalRuntimePath(path, internalPaths)

  // A workspace runtime (WORKSPACE_RUNTIME=true) serves several attached
  // projects mounted as subfolders and is identified by WORKSPACE_ID, not a
  // single PROJECT_ID. Adopt the `ws:<id>` identity — the same convention the
  // /pool/assign workspace-bind path uses — so logging, markers and the token
  // loop have a stable handle instead of crash-looping on the guard below.
  if (!currentProjectId && process.env.WORKSPACE_RUNTIME === 'true' && process.env.WORKSPACE_ID) {
    currentProjectId = `ws:${process.env.WORKSPACE_ID}`
    logTiming(
      `Workspace runtime identity: ${currentProjectId} (projects: ${process.env.WORKSPACE_PROJECT_IDS || 'none'})`,
    )
  }

  if (!currentProjectId) {
    console.error(`[${config.name}] ERROR: PROJECT_ID environment variable is required`)
    process.exit(1)
  }

  // ---------------------------------------------------------------------------
  // Warm Pool Self-Assign
  // ---------------------------------------------------------------------------
  if (IS_POOL_MODE) {
    logTiming('Starting in WARM POOL mode (awaiting project assignment)')

    const selfAssignConfig = await checkSelfAssign(undefined, config.workDir)
    if (selfAssignConfig) {
      logTiming(`[self-assign] Applying config for project ${selfAssignConfig.projectId}`)
      currentProjectId = selfAssignConfig.projectId
      process.env.PROJECT_ID = selfAssignConfig.projectId
      for (const [key, value] of Object.entries(selfAssignConfig.env)) {
        if (typeof value === 'string') process.env[key] = value
      }
      poolAssigned = true
      poolAssignedAt = Date.now()
      logTiming(`[self-assign] Self-assigned to ${selfAssignConfig.projectId}`)
    }
  } else {
    logTiming(`Configuration loaded for ${config.runtimeType}: ${currentProjectId}`)
  }

  console.log(`[${config.name}] Work directory: ${config.workDir}`)

  // ---------------------------------------------------------------------------
  // AI Proxy
  // ---------------------------------------------------------------------------
  let aiProxy: ReturnType<typeof configureAIProxy>
  if (IS_POOL_MODE && !poolAssigned) {
    aiProxy = { useProxy: false, env: {} }
    logTiming('Pool mode: deferring AI proxy configuration until assignment')
  } else {
    try {
      aiProxy = configureAIProxy({ logPrefix: config.name })
    } catch (err: any) {
      console.error(`[${config.name}] FATAL: ${err.message}`)
      process.exit(1)
    }
  }
  if (aiProxy.useProxy) {
    Object.assign(process.env, aiProxy.env)
  }

  // ---------------------------------------------------------------------------
  // Mutable state object shared with the caller
  // ---------------------------------------------------------------------------
  const state: RuntimeState = {
    currentProjectId,
    isPoolMode: IS_POOL_MODE,
    poolAssigned,
    poolAssignedAt,
    lastRequestAt,
    lastAppRequestAt: 0,
    appRequestCount: 0,
    lastAgentRequestAt: 0,
    aiProxy,
    tokenRefresh: null,
    serverStartTime: SERVER_START_TIME,
    entrypointStartTime: ENTRYPOINT_START_TIME,
  }

  // ---------------------------------------------------------------------------
  // Token refresh loop bootstrap
  //
  // Starts the AI_PROXY_TOKEN auto-rotation loop once the pod is bound to a
  // real project. Idempotent — calling this more than once is a no-op after
  // the first successful start. Reads `state.currentProjectId` at refresh
  // time, so a /pool/assign that changes the bound project after start is
  // picked up automatically without restarting the loop.
  //
  // See packages/shared-runtime/src/token-refresh.ts for full rationale.
  // ---------------------------------------------------------------------------
  const ensureTokenRefreshLoop = () => {
    if (state.tokenRefresh) return
    state.tokenRefresh = startTokenRefreshLoop({
      logPrefix: `${config.name}/token-refresh`,
      getProjectId: () => state.currentProjectId ?? null,
      onTokenRotate: config.onTokenRotate,
    })
    logTiming('token refresh loop started')
  }

  // If the pod already has a project at startup — either by booting in
  // non-pool mode with PROJECT_ID set, or by completing self-assign on
  // boot — start the refresh loop immediately. Pure warm-pool pods
  // (still PROJECT_ID=__POOL__) defer this until /pool/assign promotes
  // them; see the /pool/assign handler below.
  if (state.currentProjectId && state.currentProjectId !== '__POOL__') {
    ensureTokenRefreshLoop()
  }

  // ---------------------------------------------------------------------------
  // Graceful Shutdown — drain in-flight requests before exiting
  // ---------------------------------------------------------------------------
  let shuttingDown = false

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return
      shuttingDown = true
      console.log(`[${config.name}] ${signal} received — draining for 5s before exit`)
      // Stop the token-refresh timer so it can't fire a stray fetch during
      // shutdown. The timer is .unref()'d so it shouldn't keep the loop
      // alive either way, but stopping is the explicit contract.
      state.tokenRefresh?.stop()
      setTimeout(() => process.exit(0), 5_000)
    })
  }

  process.on('uncaughtException', (err) => {
    console.error(`[${config.name}] Uncaught exception, draining:`, err)
    if (shuttingDown) return
    shuttingDown = true
    setTimeout(() => process.exit(1), 5_000)
  })

  // ---------------------------------------------------------------------------
  // Hono App
  // ---------------------------------------------------------------------------
  const app = new Hono()

  // Identity guard (SHO-699). Every proxied call names the runtime it is meant
  // for in `x-shogo-runtime-for`; this runtime answers only for itself. It runs
  // before CORS, before the auth middleware and before every route — the
  // static/dist preview, the API sidecar proxy and the websocket upgrades
  // included — so a request that a stale resolution or a reused forwarded port
  // delivered to the wrong guest is refused instead of answered with someone
  // else's app. Every response carries the key this runtime answered for, which
  // is what lets the caller detect a proxy in the middle that swapped the
  // destination on it.
  app.use('*', async (c, next) => {
    const identity = { projectId: process.env.PROJECT_ID, currentProjectId: state.currentProjectId }
    const requested = c.req.header(RUNTIME_FOR_HEADER)
    const ownKey = responseRuntimeKey(requested, identity)

    if (requested && !isRuntimeIdentity(requested, identity)) {
      console.warn(
        `[${config.name}] refused misrouted request: meant for ${requested}, this runtime is ` +
          `${state.currentProjectId ?? 'unbound'} (${c.req.method} ${c.req.path})`,
      )
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=UTF-8' }
      if (ownKey) headers[RUNTIME_FOR_HEADER] = ownKey
      return new Response(
        JSON.stringify({
          error: { code: RUNTIME_MISROUTED_CODE, message: 'request is addressed to another runtime' },
        }),
        { status: RUNTIME_MISROUTED_STATUS, headers },
      )
    }

    await next()

    // A 101 carries no body and its headers are already committed.
    if (c.res.status !== 101 && ownKey) {
      try {
        c.res.headers.set(RUNTIME_FOR_HEADER, ownKey)
      } catch {
        /* immutable/edge response — the caller falls back to the 421 check */
      }
    }
  })

  app.use('*', cors({
    origin: (origin) => {
      const allowed = process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim()) || []
      if (!origin) return '*'
      if (allowed.length > 0 && allowed.includes(origin)) return origin
      if (origin.startsWith('http://localhost:') || origin.startsWith('https://localhost:')) return origin
      if (origin.startsWith('http://127.0.0.1:') || origin.startsWith('https://127.0.0.1:')) return origin
      // The desktop app renders from the custom `shogo://app` origin and fetches
      // workspace assets (e.g. chat image copy/download) directly from this
      // runtime port. Echo it back so those credentialed fetches aren't blocked.
      if (origin.startsWith('shogo://')) return origin
      return allowed[0] || origin
    },
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Runtime-Token', 'X-Session-Id', 'X-User-Id', 'X-Billing-User-Id', 'X-WebChat-Widget-Key', 'X-WebChat-Session-Token', 'X-WebChat-Session'],
    credentials: true,
  }))

  // Track last external HTTP request for idle detection, split by liveness
  // class so the control plane can tell app-usage from agent-chat from generic
  // editor traffic. `lastRequestAt` keeps its any-request semantics (the idle
  // reaper still keys off it) — the per-class timestamps are additive.
  app.use('*', async (c, next) => {
    const path = c.req.path
    if (!isInternalRequest(path)) {
      const now = Date.now()
      state.lastRequestAt = now
      const cls = classifyActivity(path)
      if (cls === 'app') {
        state.lastAppRequestAt = now
        state.appRequestCount++
      } else if (cls === 'agent') {
        state.lastAgentRequestAt = now
      }
    }
    await next()
  })

  // ---------------------------------------------------------------------------
  // Auth Middleware
  // ---------------------------------------------------------------------------
  const previewTokenCache = new Map<string, { valid: boolean; projectId?: string; expiresAt: number }>()
  const runtimeTokenCache = new Map<string, { valid: boolean; projectId?: string; workspaceId?: string; expiresAt: number }>()
  const PREVIEW_CACHE_VALID_MS = 5 * 60 * 1000
  const PREVIEW_CACHE_INVALID_MS = 30 * 1000
  // Runtime tokens are deterministic per (signingSecret, projectId), so a
  // positive cache hit is safe for as long as the signing secret hasn't
  // rotated. 5 minutes matches preview-token caching. Negative results
  // are short-lived so a freshly-rotated token isn't refused for long.
  const RUNTIME_CACHE_VALID_MS = 5 * 60 * 1000
  const RUNTIME_CACHE_INVALID_MS = 30 * 1000
  const K8S_SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token'

  function deriveApiUrl(): string | null {
    return resolveApiUrl()
  }

  function getInternalAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    try {
      if (existsSync(K8S_SA_TOKEN_PATH)) {
        headers['Authorization'] = `Bearer ${readFileSync(K8S_SA_TOKEN_PATH, 'utf-8').trim()}`
      }
    } catch { /* not in K8s */ }
    if (process.env.RUNTIME_AUTH_SECRET) {
      headers['x-runtime-token'] = process.env.RUNTIME_AUTH_SECRET
    }
    return headers
  }

  async function validatePreviewTokenViaApi(token: string): Promise<{ valid: boolean; projectId?: string }> {
    const now = Date.now()
    const cached = previewTokenCache.get(token)
    if (cached && cached.expiresAt > now) {
      return { valid: cached.valid, projectId: cached.projectId }
    }

    const apiUrl = deriveApiUrl()
    if (!apiUrl) return { valid: false }

    try {
      const res = await fetch(`${apiUrl}/api/internal/validate-preview-token`, {
        method: 'POST',
        headers: getInternalAuthHeaders(),
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(5_000),
      })

      if (!res.ok) {
        previewTokenCache.set(token, { valid: false, expiresAt: now + PREVIEW_CACHE_INVALID_MS })
        return { valid: false }
      }

      const data = await res.json() as { valid: boolean; projectId?: string }
      const ttl = data.valid ? PREVIEW_CACHE_VALID_MS : PREVIEW_CACHE_INVALID_MS
      previewTokenCache.set(token, { valid: data.valid, projectId: data.projectId, expiresAt: now + ttl })
      return { valid: data.valid, projectId: data.projectId }
    } catch (err) {
      console.error(`[${config.name}] Preview token validation failed:`, err)
      return { valid: false }
    }
  }

  async function validateRuntimeTokenViaApi(token: string): Promise<{ valid: boolean; projectId?: string; workspaceId?: string }> {
    const now = Date.now()
    const cached = runtimeTokenCache.get(token)
    if (cached && cached.expiresAt > now) {
      return { valid: cached.valid, projectId: cached.projectId, workspaceId: cached.workspaceId }
    }

    const apiUrl = deriveApiUrl()
    if (!apiUrl) return { valid: false }

    try {
      const res = await fetch(`${apiUrl}/api/internal/validate-runtime-token`, {
        method: 'POST',
        headers: getInternalAuthHeaders(),
        body: JSON.stringify({ token, expectedProjectId: state.currentProjectId }),
        signal: AbortSignal.timeout(5_000),
      })

      if (!res.ok) {
        // A 5xx means the API could not answer — not that the token is bad.
        // Caching that as "invalid" used to poison a perfectly good token for
        // 30s across a deploy or an API blip (SHO-125).
        if (res.status >= 500) {
          console.warn(`[${config.name}] Runtime token validation deferred: API HTTP ${res.status}`)
          return { valid: false }
        }
        runtimeTokenCache.set(token, { valid: false, expiresAt: now + RUNTIME_CACHE_INVALID_MS })
        return { valid: false }
      }

      const data = await res.json() as { valid: boolean; projectId?: string; workspaceId?: string }
      const ttl = data.valid ? RUNTIME_CACHE_VALID_MS : RUNTIME_CACHE_INVALID_MS
      runtimeTokenCache.set(token, { valid: data.valid, projectId: data.projectId, workspaceId: data.workspaceId, expiresAt: now + ttl })
      return { valid: data.valid, projectId: data.projectId, workspaceId: data.workspaceId }
    } catch (err) {
      // Timeout / transport failure: the token's validity is unknown, so never
      // remember it as invalid. The next request re-validates.
      console.error(`[${config.name}] Runtime token validation failed:`, err)
      return { valid: false }
    }
  }

  async function checkRuntimeAuth(c: any): Promise<Response | null> {
    const runtimeSecret = process.env.RUNTIME_AUTH_SECRET
    if (!runtimeSecret) {
      if (process.env.NODE_ENV !== 'production') return null
      console.error(`[${config.name}] RUNTIME_AUTH_SECRET not set — rejecting request`)
      return c.json({ error: 'Unauthorized — RUNTIME_AUTH_SECRET not configured' }, 401)
    }
    const auth = c.req.header('authorization') || ''
    const runtimeToken = c.req.header('x-runtime-token') || ''

    // Fast path: incoming token matches one of our env-injected tokens
    // byte-for-byte. This is the common case after a successful /pool/assign
    // and signing-secret stability — no API round-trip needed.
    //
    // A project pod holds TWO tokens: its own project token (`rt_v1_…`, which
    // it also presents *outbound* to the API and which is RUNTIME_AUTH_SECRET),
    // and the workspace token (`wrt_v1_…`, WORKSPACE_RUNTIME_AUTH_SECRET) that
    // the API presents *inbound* — every remote tool call, `project_call` and
    // preview hop. Holding both is what lets the byte-compare hit instead of
    // falling through to the API on every cross-project call, where a single
    // blip was cached as "invalid", refused for 30s and read as a 401 burst
    // (SHO-125).
    const envSecrets = [runtimeSecret, process.env.WORKSPACE_RUNTIME_AUTH_SECRET].filter(
      (secret): secret is string => Boolean(secret),
    )
    if (envSecrets.some((secret) => auth === `Bearer ${secret}` || runtimeToken === secret)) return null

    // Standalone: `RUNTIME_AUTH_SECRET` is the only accepted token. There is no
    // API to validate a scoped/preview token against, so the byte-compare above
    // is the whole check — no slow path, no preview-token callback (SHO-418).
    if (isStandalone()) {
      logRuntimeAuthRejection(runtimeToken || (auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : ''), undefined, 'standalone')
      return c.json(
        {
          error: 'Unauthorized — missing or invalid runtime token',
          code: 'auth_mismatch',
          tokenScope: tokenScopeOf(runtimeToken || (auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '')),
          apiVerdict: 'standalone',
        },
        401,
      )
    }

    if (runtimeToken && config.acceptsScopedToken?.(c.req.path, runtimeToken)) return null

    const candidate = runtimeToken || (auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '')
    // An unassigned (or still-assigning) pool pod has no identity to check a
    // token against. A 401 here reads as terminal to callers, so tell them to
    // retry: the API routes to a pod as soon as it is claimed.
    if (IS_POOL_MODE && (!state.poolAssigned || assignInFlight) && /^w?rt_v1_/.test(candidate)) {
      c.header('Retry-After', '1')
      return c.json(
        { error: { code: 'runtime_not_ready', message: 'Runtime is still being assigned; retry shortly.' } },
        503,
      )
    }

    // Slow path: byte-compare missed. That happens during warm-pool reassign
    // races, signing-secret rotation, or stale-image pods inherited across
    // a deploy. Rather than blanket-refusing — which is what produced the
    // "Could not reach agent pod for workspace files: Agent API 401" warning
    // operators kept seeing (SHOG-592) — delegate validation to the API,
    // which holds the signing secret and can HMAC-verify the token. The
    // recovered projectId must match the pod's currently-assigned project
    // so a token valid for project A can't authenticate calls to a pod
    // bound to project B.
    // Local pre-filter: only proxy plausibly-structured v1 tokens to the
    // API. Without this, an attacker spamming the pod with random bearer
    // garbage would amplify into one API HMAC-verify roundtrip per unique
    // string (negative cache is keyed by token, so each new garbage byte
    // sequence is a fresh miss). Project tokens start `rt_v1_<projectId>_`.
    // Workspace tokens start `wrt_v1_<workspaceId>_`; the API sends one to
    // every agent runtime, keyed by the workspace alone.
    const workspaceId = process.env.WORKSPACE_ID
    const isProjectToken = Boolean(
      candidate &&
      state.currentProjectId &&
      state.currentProjectId !== '__POOL__' &&
      candidate.startsWith(`rt_v1_${state.currentProjectId}_`),
    )
    const isWorkspaceToken = Boolean(
      candidate &&
      workspaceId &&
      candidate.startsWith(`wrt_v1_${workspaceId}_`),
    )
    let apiVerdict: string = 'not_checked'
    if (isProjectToken || isWorkspaceToken) {
      const result = await validateRuntimeTokenViaApi(candidate)
      if (isProjectToken && result.valid && result.projectId === state.currentProjectId) {
        return null
      }
      if (isWorkspaceToken && result.valid && result.workspaceId === workspaceId) {
        return null
      }
      apiVerdict = result.valid ? `valid_for:${result.workspaceId ?? result.projectId}` : 'invalid'
    }

    // Fallback: validate preview JWT via API callback (browser → pod path,
    // unchanged from prior behaviour).
    const previewToken = new URL(c.req.url).searchParams.get('__preview_token')
    if (previewToken) {
      const result = await validatePreviewTokenViaApi(previewToken)
      if (result.valid && result.projectId === state.currentProjectId) {
        return null
      }
    }

    logRuntimeAuthRejection(candidate, workspaceId, apiVerdict)
    return c.json(
      {
        error: 'Unauthorized — missing or invalid runtime token',
        // Identity only (never token material) so the caller can tell "wrong
        // workspace / wrong project" (do NOT retry) from "the API could not
        // answer" (a retry may work). Without this the agent retried 19 times
        // against an auth mismatch it could not see (SHO-125).
        code: 'auth_mismatch',
        tokenScope: tokenScopeOf(candidate),
        apiVerdict,
      },
      401,
    )
  }

  // Identity only, never token material: enough to tell a guest bound to the
  // wrong workspace from a signing-secret mismatch. Throttled because callers
  // retry a refused turn for minutes.
  let lastAuthRejectionLogAt = 0
  function tokenScopeOf(candidate: string): string {
    return candidate.match(/^(w?rt_v1_[^_]+)_/)?.[1] ?? (candidate ? 'unrecognized' : 'none')
  }
  function logRuntimeAuthRejection(candidate: string, workspaceId: string | undefined, apiVerdict: string): void {
    const now = Date.now()
    if (now - lastAuthRejectionLogAt < 60_000) return
    lastAuthRejectionLogAt = now
    console.warn(`[${config.name}] runtime auth rejected ${JSON.stringify({
      tokenScope: tokenScopeOf(candidate),
      workspaceId: workspaceId ?? null,
      currentProjectId: state.currentProjectId,
      poolMode: IS_POOL_MODE,
      poolAssigned: state.poolAssigned,
      apiVerdict,
    })}`)
  }

  const publicPaths = new Set([
    '/agent/channels/webchat/widget.js',
    '/agent/channels/webchat/config',
    '/agent/channels/webchat/health',
    '/agent/channels/webchat/session',
    '/agent/channels/webchat/message',
    '/agent/channels/webhook/incoming',
    '/agent/channels/webhook/health',
  ])

  function isPublicChannelPath(path: string): boolean {
    if (publicPaths.has(path)) return true
    if (path.startsWith('/agent/channels/webchat/events/')) return true
    if (path === '/agent/channels/whatsapp/webhook') return true
    if (path === '/agent/channels/teams/messages') return true
    if (path.startsWith('/agent/canvas/')) return true
    if (path.startsWith('/canvas/') || path === '/canvas') return true
    return false
  }

  // SEC-30: an unassigned warm runtime has no token to check, so it used to
  // pass every /pool/* call through. Any neighbour that could reach it could
  // then hydrate files into, or claim, the VM the next customer is handed.
  // Before assignment only the assign call and the activity poll are served,
  // and assign must carry the pool bootstrap secret when the platform set one.
  const poolBootstrapSecret = process.env.POOL_BOOTSTRAP_SECRET || ''
  const authPrefixes = config.authPrefixes ?? [`/${config.runtimeType === 'project' ? 'preview' : 'agent'}`, '/pool']
  for (const prefix of authPrefixes) {
    if (prefix === '/pool') {
      app.use(`${prefix}/*`, async (c, next) => {
        if (IS_POOL_MODE && !state.poolAssigned) {
          const denied = checkUnassignedPoolAccess(c.req.path, c.req.header(POOL_BOOTSTRAP_HEADER), poolBootstrapSecret)
          if (denied) return c.json({ error: denied.error }, denied.status)
          await next()
          return
        }
        const poolPath = c.req.path
        if (poolPath === '/pool/assign' || poolPath === '/pool/activity') {
          await next()
          return
        }
        const denied = await checkRuntimeAuth(c)
        if (denied) return denied
        await next()
      })
    } else {
      app.use(`${prefix}/*`, async (c, next) => {
        if (isPublicChannelPath(c.req.path)) {
          await next()
          return
        }
        const denied = await checkRuntimeAuth(c)
        if (denied) return denied
        await next()
      })
    }
  }

  // ---------------------------------------------------------------------------
  // Health / Ready / Activity
  // ---------------------------------------------------------------------------
  app.get('/health', (c) => {
    const extra = config.getHealthExtra?.() ?? {}
    return c.json({
      status: 'ok',
      projectId: state.currentProjectId,
      runtimeType: config.runtimeType,
      poolMode: IS_POOL_MODE && !state.poolAssigned,
      uptime: Math.floor((Date.now() - SERVER_START_TIME) / 1000),
      ...extra,
    })
  })

  // /ready is NOT registered here — each runtime provides its own readiness check
  // (e.g. runtime checks build status, agent-runtime checks gateway)

  app.get('/pool/activity', (c) => {
    const activityStats = config.getActivityStats?.() ?? { activeSessions: 0, lastActivityAt: null }
    const now = Date.now()
    const lastSessionActivity = activityStats.lastActivityAt ?? (state.poolAssignedAt ?? SERVER_START_TIME)
    const lastActivity = Math.max(state.lastRequestAt, lastSessionActivity)
    const streams = activityStats.activeStreams ?? 0
    const turns = activityStats.activeTurns ?? 0
    const tasks = activityStats.activeTasks ?? 0
    // Busy = real work. `activeStreams` alone is not enough: a stream whose turn
    // was stopped or frozen can outlive its owner, and a host that trusts the
    // raw counter never idles the guest — so it never resumes, never gets a
    // refreshed AI_PROXY_TOKEN (SHO-348). Runtimes that report `busy` decide it
    // themselves; older ones fall back to the counter.
    const busy = activityStats.busy ?? (turns + tasks + (activityStats.liveStreams ?? streams) > 0)
    return c.json({
      projectId: state.currentProjectId,
      lastActivityAt: lastActivity,
      idleSeconds: busy ? 0 : Math.floor((now - lastActivity) / 1000),
      busy,
      activeStreams: streams,
      activeTurns: turns,
      activeTasks: tasks,
      activeChildren: activityStats.activeChildren ?? 0,
      activeSessions: activityStats.activeSessions,
      lastRequestAt: state.lastRequestAt,
      lastSessionActivityAt: lastSessionActivity,
      // Per-class liveness. `lastAppRequestAt`/`lastAgentRequestAt` are 0 until
      // the first request of that class; the node-agent treats 0 as "never".
      lastAppRequestAt: state.lastAppRequestAt || null,
      appRequestCount: state.appRequestCount,
      appIdleSeconds: state.lastAppRequestAt
        ? Math.floor((now - state.lastAppRequestAt) / 1000)
        : null,
      lastAgentRequestAt: state.lastAgentRequestAt || null,
      poolAssigned: state.poolAssigned,
      repoHeadSha: activityStats.repoHeadSha ?? null,
      ...(activityStats.repoPresent !== undefined ? { repoPresent: activityStats.repoPresent } : {}),
      ...(activityStats.previewHealth ? { previewHealth: activityStats.previewHealth } : {}),
    })
  })

  // ---------------------------------------------------------------------------
  // Pool Assignment
  // ---------------------------------------------------------------------------
  app.post('/pool/assign', async (c) => {
    // A concurrent assign that loses the lock must not clear the winner's flag.
    const otherAssignRunning = assignInFlight
    try {
      return await assignPool(c)
    } finally {
      if (!otherAssignRunning) assignInFlight = false
    }
  })

  const assignPool = async (c: any) => {
    if (!IS_POOL_MODE) {
      return c.json({ error: 'Not in pool mode' }, 400)
    }
    if (state.poolAssigned) {
      return c.json({ error: 'Already assigned', projectId: state.currentProjectId }, 400)
    }

    // Acquire the assignment lock synchronously BEFORE any await to prevent
    // TOCTOU races: two concurrent /pool/assign requests from different API
    // pods could both pass the check above if an await yields the event loop
    // between the check and the state mutation.
    state.poolAssigned = true
    assignInFlight = true

    const startTime = Date.now()
    let body: any
    try {
      body = await c.req.json()
    } catch (parseErr: any) {
      state.poolAssigned = false
      return c.json({ error: 'Invalid request body' }, 400)
    }
    const { projectId: rawProjectId, workspaceId, attachedProjectIds, env: envVars } = body
    const isWorkspaceBind = typeof workspaceId === 'string' && workspaceId.length > 0

    if (isWorkspaceBind) {
      // Workspace bind: a warm pod (booted in merged-root mode) is bound to
      // a workspace's attached project SET rather than a single project.
      if (!Array.isArray(attachedProjectIds)) {
        state.poolAssigned = false
        return c.json({ error: 'attachedProjectIds (array) is required for a workspace bind' }, 400)
      }
    } else if (!rawProjectId || typeof rawProjectId !== 'string') {
      state.poolAssigned = false
      return c.json({ error: 'projectId (string) is required' }, 400)
    }

    // Assignment identity used for runtime state, the persisted marker, and
    // logging. Workspace binds use the `ws:<workspaceId>` key (matching
    // RuntimeManager.workspaceRuntimeKey); single-project binds use the
    // projectId verbatim. The merged-root boot keys off the WORKSPACE_* vars
    // carried in `env` (buildWorkspaceEnv), not this identity string.
    const projectId: string = isWorkspaceBind ? `ws:${workspaceId}` : rawProjectId

    logTiming(`Pool assignment starting for ${projectId}`)

    // Snapshot the env keys we are about to overwrite so any rollback path
    // can restore process.env to its pre-assign state. Without this, a
    // failed /pool/assign that injected (say) AI_PROXY_URL without
    // AI_PROXY_TOKEN poisons the env permanently — every subsequent
    // /pool/assign with a partial env then fails too. The 2026-05-13
    // staging incident's fragility traced back to a non-atomic rollback
    // here.
    const envKeysSet = ['PROJECT_ID', ...Object.keys(envVars ?? {})]
    const envSnapshot: Record<string, string | undefined> = {}
    for (const key of envKeysSet) envSnapshot[key] = process.env[key]

    const rollbackToPool = (): void => {
      state.poolAssigned = false
      state.currentProjectId = POOL_PROJECT_ID
      currentProjectId = POOL_PROJECT_ID
      state.aiProxy = { useProxy: false, env: {} }
      for (const key of envKeysSet) {
        const prior = envSnapshot[key]
        if (prior === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = prior
        }
      }
    }

    // 1. Update project identity. For a workspace bind, PROJECT_ID is kept as
    //    the first attached project for back-compat with code that still
    //    reads it; the merged-root markers (WORKSPACE_RUNTIME / WORKSPACE_ID /
    //    WORKSPACE_PROJECT_IDS) arrive via the injected env below.
    state.currentProjectId = projectId
    currentProjectId = projectId
    process.env.PROJECT_ID = isWorkspaceBind
      ? ((attachedProjectIds as string[])[0] ?? projectId)
      : projectId

    // 2. Inject environment variables from the controller
    if (envVars && typeof envVars === 'object') {
      for (const [key, value] of Object.entries(envVars)) {
        if (typeof value === 'string') {
          process.env[key] = value
        }
      }
    }

    // 3. Reconfigure AI proxy with new env (picks up AI_PROXY_TOKEN).
    //    Historically this called process.exit(1) on failure, which meant a
    //    misformed /pool/assign request (e.g. partial env that omits
    //    AI_PROXY_TOKEN while AI_PROXY_URL is set) crashed the entire pod
    //    and prevented any retry. Now we roll back the partial promotion
    //    in-process and return 400 — the pod stays alive and the caller
    //    can re-issue with a complete env.
    try {
      state.aiProxy = configureAIProxy({ logPrefix: config.name })
    } catch (err: any) {
      console.error(`[${config.name}] Pool assignment reconfigure failed for ${projectId}: ${err.message}`)
      rollbackToPool()
      return c.json({ error: `Reconfigure failed: ${err.message}` }, 400)
    }
    if (state.aiProxy.useProxy) {
      Object.assign(process.env, state.aiProxy.env)
    }

    // 4. Run runtime-specific initialization
    try {
      await config.onAssign(projectId, (envVars ?? {}) as Record<string, string>)
      state.poolAssignedAt = Date.now()
      poolAssigned = true
      poolAssignedAt = state.poolAssignedAt

      // 5. Persist assignment to disk so self-assign works after container restarts
      try {
        writeFileSync(join(config.workDir, POOL_ASSIGNMENT_MARKER), projectId, 'utf-8')
      } catch (writeErr: any) {
        console.warn(`[${config.name}] Could not persist pool assignment marker: ${writeErr.message}`)
      }

      // 6. Start the token-refresh loop. The injected AI_PROXY_TOKEN is a
      //    short-TTL JWT (currently 7 days from build-project-env.ts) and
      //    the pod can outlive it. The loop refreshes well before exp; see
      //    packages/shared-runtime/src/token-refresh.ts for rationale.
      ensureTokenRefreshLoop()

      const duration = Date.now() - startTime
      logTiming(`Pool assignment complete for ${projectId} (${duration}ms)`)
      return c.json({ ok: true, projectId, ...(isWorkspaceBind ? { workspaceId } : {}), durationMs: duration })
    } catch (error: any) {
      rollbackToPool()
      // Clean up marker if it was written before failure
      try { unlinkSync(join(config.workDir, POOL_ASSIGNMENT_MARKER)) } catch {}
      console.error(`[${config.name}] Pool assignment failed for ${projectId}:`, error.message)
      return c.json({ error: `Assignment failed: ${error.message}` }, 500)
    }
  }

  // ---------------------------------------------------------------------------
  // POST /pool/refresh-env
  //
  // Re-apply the injected env to an ALREADY-assigned pod WITHOUT a re-assign.
  //
  // Why: metal resumes a project from a memory snapshot, which restores the
  // process with whatever env was baked at first assign. A change since then to
  // the AI-proxy URL/token, SHOGO_API_URL, or any rotated secret therefore never
  // reaches a resumed guest — it runs with stale config until a cold boot. That
  // is the root cause of the 2026-07 "provider connection errors" incidents
  // (guests pinned to an old, now-unreachable in-cluster proxy URL).
  //
  // The metal host calls this on every resume. We diff the incoming env against
  // the live process env, apply the deltas, reconfigure the AI proxy + token
  // loop in-process (fixes the agent gateway immediately), and only bounce
  // runtime-owned child servers (onRefreshEnv, fire-and-forget) when something
  // actually changed — so the common "unchanged resume" pays no restart.
  app.post('/pool/refresh-env', async (c) => {
    if (!IS_POOL_MODE) return c.json({ error: 'Not in pool mode' }, 400)
    if (!state.poolAssigned) return c.json({ error: 'Not assigned' }, 400)

    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid request body' }, 400)
    }
    const { projectId, env: envVars } = body ?? {}

    // Guard against a misrouted refresh poisoning a different project's env.
    // Workspace binds key off `ws:<id>`; skip the strict identity check there.
    if (
      typeof projectId === 'string' &&
      state.currentProjectId &&
      !state.currentProjectId.startsWith('ws:') &&
      projectId !== state.currentProjectId
    ) {
      return c.json({ error: 'projectId mismatch', assigned: state.currentProjectId }, 409)
    }

    const changed: string[] = []
    if (envVars && typeof envVars === 'object') {
      for (const [key, value] of Object.entries(envVars)) {
        if (typeof value !== 'string') continue
        if (process.env[key] !== value) {
          process.env[key] = value
          changed.push(key)
        }
      }
    }

    // Reconfigure the AI proxy in-process (cheap, idempotent) so the agent
    // gateway picks up a new AI_PROXY_URL/token immediately, and re-arm the
    // token-refresh loop against the (possibly new) API URL. Never fatal.
    try {
      state.aiProxy = configureAIProxy({ logPrefix: config.name })
      if (state.aiProxy.useProxy) Object.assign(process.env, state.aiProxy.env)
      ensureTokenRefreshLoop()
    } catch (err: any) {
      console.error(`[${config.name}] refresh-env AI proxy reconfigure failed: ${err?.message ?? err}`)
    }

    // Activate OpenTelemetry in-process if this resume just delivered the OTEL
    // endpoint to a guest that booted without it. A metal snapshot restore
    // brings the runtime process back with its boot-time env, so a guest that
    // first booted before the control plane injected OTEL started with the SDK
    // DISABLED (initInstrumentation early-returns when the endpoint is unset).
    // Mutating process.env above is not enough — the SDK was never started — so
    // without this the guest would stay dark in SigNoz until a cold boot.
    // initInstrumentation is idempotent (no-op if already running), so this is
    // safe to call on every resume where the endpoint newly appears. Never fatal.
    if (changed.includes('OTEL_EXPORTER_OTLP_ENDPOINT')) {
      try {
        initInstrumentation({ serviceName: `shogo-${config.name}` })
      } catch (err: any) {
        console.error(`[${config.name}] refresh-env OTEL activation failed: ${err?.message ?? err}`)
      }
    }

    // Bounce runtime-owned child servers only when a value actually changed.
    // Fire-and-forget: the in-process reapply above already fixed the gateway,
    // so the sidecar restart must not add wake latency to the resume path.
    if (changed.length > 0 && config.onRefreshEnv) {
      const pid = state.currentProjectId ?? (typeof projectId === 'string' ? projectId : '')
      const hook = config.onRefreshEnv
      // Defer into the microtask queue so a hook that throws *synchronously*
      // can't escape and fail the refresh response.
      void Promise.resolve()
        .then(() => hook(pid, changed, (envVars ?? {}) as Record<string, string>))
        .catch((err: any) => console.error(`[${config.name}] onRefreshEnv failed: ${err?.message ?? err}`))
    }

    logTiming(`Pool env refresh for ${state.currentProjectId} (changed=${changed.length})`)
    return c.json({ ok: true, changed })
  })

  logTiming('Shared framework initialized')

  return { app, state, logTiming }
}
