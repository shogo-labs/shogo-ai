// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Tunnel Redis Layer
 *
 * Provides cross-pod tunnel routing using Redis. In a multi-pod K8s
 * deployment, the WebSocket for a given instance lands on one pod but
 * HTTP proxy requests can arrive at any pod. This module:
 *
 * 1. Registers tunnel ownership (instanceId → podId) in Redis
 * 2. Relays proxy requests to the owning pod via Redis pub/sub
 * 3. Stores activeViewers and activeControllers in Redis for cross-pod visibility
 */

import type Redis from 'ioredis'
import { TRANSFER_MAX_ARCHIVE_BASE64_CHARS } from '@shogo/shared-runtime/project-transfer-limits'
import { RELAY_TIMEOUT_MS } from './tunnel-timeouts'
import { isAgentStreamTunnelPath } from './agent-stream-paths'
import { tunnelRequestRefusal } from './remote-access'

const isLocalMode = process.env.SHOGO_LOCAL_MODE === 'true'
const REDIS_URL = process.env.REDIS_URL || 'redis://redis-master:6379'
const POD_ID = process.env.HOSTNAME || crypto.randomUUID()

const TUNNEL_OWNERSHIP_TTL = 600 // 10 min, refreshed by heartbeat
const VIEWER_TTL = 120 // 2 min
const CONTROLLER_TTL = 60 // 1 min
const STREAM_RELAY_TIMEOUT_MS = 600_000 // 10 min max for streaming
/**
 * How long an *agent turn* relay may go without a chunk before it is killed
 * (SHO-546). A turn is not bounded by a wall clock — the runtime streams a
 * `data-turn-seq` heartbeat every 250 ms while it works — so the relay's job is
 * only to notice a silent peer. This resets on every chunk.
 */
const STREAM_RELAY_IDLE_TIMEOUT_MS = 600_000

/** Relay windows, read per relay so a test can shrink them (SHO-546). */
function relayTimeoutMs(kind: 'max' | 'idle'): number {
  const name = kind === 'idle' ? 'SHOGO_TUNNEL_STREAM_RELAY_IDLE_TIMEOUT_MS' : 'SHOGO_TUNNEL_STREAM_RELAY_TIMEOUT_MS'
  const value = Number(process.env[name])
  if (Number.isFinite(value) && value > 0) return value
  return kind === 'idle' ? STREAM_RELAY_IDLE_TIMEOUT_MS : STREAM_RELAY_TIMEOUT_MS
}
// One bounded re-read in getTunnelOwner to absorb the cold-start gap on
// sibling pods. Keep it small — this delays 503s, not real traffic.
const GET_TUNNEL_OWNER_RETRY_MS = 100
// Delay between background re-init attempts after a cold-start connect
// failure (pod booted while Redis was unreachable). Overridable for tests.
const REINIT_DELAY_MS = Number(process.env.TUNNEL_REDIS_REINIT_MS) || 5000
/** Upper bound on the health probe's Redis PING (see `checkRedisHealth`). */
const REDIS_PING_TIMEOUT_MS = 1_000

// Shared ioredis options for both the publisher and subscriber. Centralized
// so the publisher and subscriber can never drift apart on reconnect policy.
const REDIS_OPTS = {
  maxRetriesPerRequest: 3,
  connectTimeout: 5000,
  lazyConnect: true,
  // NEVER return null here. A null return makes ioredis emit 'end' and
  // permanently stop reconnecting, which latches the pod into a degraded
  // state with no recovery path. That was the production incident: a brief
  // redis-master reschedule dropped every long-lived API pod's connection,
  // ioredis gave up after 5 tries, and cross-pod tunnel routing stayed
  // broken (health 503s) until each pod was manually restarted. Cap the
  // backoff and retry forever instead — ioredis auto-resubscribes channels
  // on reconnect, so the subscriber heals itself once the link is back.
  retryStrategy(times: number) {
    return Math.min(times * 500, 5000)
  },
  // After a primary failover the old node can briefly answer READONLY;
  // force a reconnect so we re-resolve to the new primary instead of
  // wedging on a read-only handle.
  reconnectOnError(err: Error) {
    return err.message.includes('READONLY')
  },
}

let pub: Redis | null = null
let sub: Redis | null = null
type RedisConstructor = new (url: string, options: typeof REDIS_OPTS) => Redis
let redisConstructor: RedisConstructor | null = null
let initialized = false
// `degraded` is true when init completed but the Redis client could not
// be established (non-local mode only). /health uses this to fail the
// readiness probe so misrouted pods drain out of the LB rotation.
let degraded = false
// Memoized init promise. Callers that need Redis to be ready (e.g.
// registerTunnelOwnership when a WS auths) can `await whenReady()` to
// avoid the classic race where ownership is written into a null publisher
// and silently dropped — which made other pods return 503 until the next
// WS reconnect.
let initPromise: Promise<void> | null = null
// Pending background re-init timer for the cold-start failure mode (see
// scheduleReconnect). Tracked so it can be cancelled on shutdown and never
// double-scheduled.
let reconnectTimer: ReturnType<typeof setTimeout> | null = null

// ─── Initialization ─────────────────────────────────────────────────────────

export function getPodId(): string {
  return POD_ID
}

export function whenReady(): Promise<void> {
  if (initialized) return Promise.resolve()
  return initPromise ?? initTunnelRedis()
}

export async function initTunnelRedis(): Promise<void> {
  if (initialized) return
  if (initPromise) return initPromise
  initPromise = _doInit()
  try {
    await initPromise
  } catch (err) {
    // Only clear the memo on failure so a later call can retry. On success
    // the `initialized` flag takes over and initPromise can stay in place
    // (cheap, and avoids a retry race if someone calls init twice in
    // quick succession).
    initPromise = null
    throw err
  }
}

async function loadRedisConstructor(): Promise<RedisConstructor> {
  if (redisConstructor) return redisConstructor
  // Keep the Redis client out of the desktop bundle. Local mode never calls
  // this path, while cloud builds resolve the package at runtime.
  const moduleName = ['iore', 'dis'].join('')
  const module = await import(moduleName)
  redisConstructor = module.default as unknown as RedisConstructor
  return redisConstructor
}

/**
 * True when init ran but we have no Redis client (non-local mode),
 * OR we had a client but it has since disconnected and failed to
 * recover. Used by /health to mark the pod not-ready so the LB drains
 * it instead of letting it serve silent 503s on cross-pod relays.
 */
export function isTunnelRedisDegraded(): boolean {
  if (isLocalMode) return false
  if (degraded) return true
  // Post-init disconnect detection. ioredis's `.status` is the authoritative
  // view of whether the connection is usable — a non-ready publisher or
  // subscriber means cross-pod routing is broken on this pod.
  if (initialized) {
    if (!pub || !sub) return true
    if (pub.status !== 'ready' || sub.status !== 'ready') return true
  }
  return false
}

// ─── Connection lifecycle ───────────────────────────────────────────────────
//
// ioredis will reconnect automatically up to the `retryStrategy` ceiling,
// but once it gives up (or mid-retry) every command is rejected while
// `initialized` stays true. Without these listeners the pod would happily
// report /health=200 and serve silent 503s on every relay. The handlers
// flip `degraded` so /health fails readiness until the client reports
// 'ready' again.

function attachLifecycleListeners(client: Redis, label: 'publisher' | 'subscriber'): void {
  client.on('error', (err) => {
    console.error(`[TunnelRedis] ${label} error:`, err.message)
  })
  client.on('end', () => {
    // 'end' fires when the client has given up reconnecting. This is the
    // state we most care about — cross-pod tunnel routing is dead on this
    // pod until we restart or the client manages to reconnect.
    degraded = true
    console.error(
      `[TunnelRedis] ❌ ${label} connection ended — marking pod degraded. ` +
      `/health will return 503 to drain this pod from the LB rotation.`,
    )
  })
  client.on('close', () => {
    degraded = true
    console.warn(`[TunnelRedis] ${label} connection closed — pod degraded until reconnect`)
  })
  client.on('reconnecting', (delay: number) => {
    degraded = true
    console.warn(`[TunnelRedis] ${label} reconnecting in ${delay}ms`)
  })
  client.on('ready', () => {
    // Only clear `degraded` when both clients are actually ready.
    if (pub?.status === 'ready' && sub?.status === 'ready') {
      if (degraded) {
        console.log('[TunnelRedis] ✅ Both pub/sub ready — clearing degraded flag')
      }
      degraded = false
    }
  })
}

async function _doInit(): Promise<void> {
  if (isLocalMode) {
    initialized = true
    console.log('[TunnelRedis] Skipped — local mode (single process, no cross-pod relay needed)')
    return
  }

  // connectClients resolves on both success and handled failure (it never
  // rethrows), so `initialized` is only set once the connect attempt has
  // fully settled. This preserves the cold-start invariant that whenReady()
  // does not resolve until pub/sub are connected on the happy path.
  await connectClients()
  initialized = true
}

/**
 * Establish (or re-establish) the publisher + subscriber pair and wire up
 * channel subscriptions. On success clears `degraded`. On failure it does
 * NOT rethrow: it logs, tears the half-open clients down, marks the pod
 * degraded, and schedules a background retry so the pod self-heals once
 * Redis becomes reachable again (the original incident left this path with
 * no recovery — a pod that booted during a Redis blip stayed publisher=null
 * forever).
 */
async function connectClients(): Promise<void> {
  try {
    const Redis = await loadRedisConstructor()
    pub = new Redis(REDIS_URL, REDIS_OPTS)
    attachLifecycleListeners(pub, 'publisher')

    sub = new Redis(REDIS_URL, REDIS_OPTS)
    attachLifecycleListeners(sub, 'subscriber')

    await Promise.all([pub.connect(), sub.connect()])

    await sub.subscribe(`tunnel:pod:${POD_ID}:request`)
    await sub.subscribe(`tunnel:pod:${POD_ID}:stream-request`)

    sub.on('message', handleSubMessage)

    degraded = false
    console.log(`[TunnelRedis] Initialized (pod=${POD_ID})`)
  } catch (err) {
    // In multi-pod deployments this is a correctness bug, not a warning:
    // cross-pod tunnel routing is silently disabled. Log loudly so it
    // surfaces in dashboards, and flip `degraded` so /health fails the
    // readiness probe and Knative/K8s drains the pod instead of quietly
    // serving 503s.
    console.error(
      `[TunnelRedis] ❌ CRITICAL: Redis unreachable at ${REDIS_URL} — ` +
      `cross-pod tunnel routing is DISABLED. Remote control will return ` +
      `503 on pods that do not own the desktop WS. ` +
      `Retrying in ${REINIT_DELAY_MS}ms. ` +
      `Underlying error: ${(err as Error).message}`,
    )
    try { pub?.disconnect() } catch {}
    try { sub?.disconnect() } catch {}
    pub = null
    sub = null
    degraded = true
    scheduleReconnect()
  }
}

/**
 * Background re-init for the cold-start failure mode where the very first
 * connect() throws (pod started while Redis was unreachable). We can't rely
 * on ioredis's own auto-reconnect here because the clients never finished
 * their initial connect + channel subscribe, so we retry the full
 * connect+subscribe routine until it succeeds. The timer is unref'd so it
 * never keeps the process alive on its own.
 */
function scheduleReconnect(): void {
  if (isLocalMode) return
  if (reconnectTimer) return // already scheduled
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (!degraded) return // recovered some other way; nothing to do
    console.warn('[TunnelRedis] Attempting background reconnect after degraded state…')
    void connectClients()
  }, REINIT_DELAY_MS)
  // Don't let the retry timer alone hold the event loop open.
  ;(reconnectTimer as { unref?: () => void }).unref?.()
}

export async function shutdownTunnelRedis(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  if (!initialized) return
  try {
    if (sub) {
      await sub.unsubscribe()
      sub.disconnect()
    }
    if (pub) {
      pub.disconnect()
    }
  } catch {}
  initialized = false
}

function getPublisher(): Redis | null {
  return pub
}

/**
 * Public accessor for the shared ioredis client that this module
 * already maintains for cross-pod tunnel routing. Exposed so other
 * modules can reuse the same connection (and the same lifecycle /
 * degraded-mode handling) instead of opening their own ioredis
 * client per feature.
 *
 * First caller outside of tunneling: `lib/pending-login-store.ts`,
 * which moved the cli-auth pending-states map from per-process memory
 * to Redis so the device-code login flow works across the two-replica
 * API tier. See `k8s/base/api.yaml` (`replicas: 2`).
 *
 * Returns null when in local mode or when Redis init failed —
 * callers must fall back to a per-process store in that case.
 */
export function getSharedRedis(): Redis | null {
  return pub
}

// ─── Health Check ────────────────────────────────────────────────────────────

export async function checkRedisHealth(): Promise<{ healthy: boolean; latencyMs?: number; error?: string }> {
  if (isLocalMode) return { healthy: true, latencyMs: 0 }
  const r = getPublisher()
  if (!r) return { healthy: false, error: 'Redis publisher not initialized' }
  // The subscriber connection is what receives cross-pod relay requests,
  // so we must verify it too — a dead subscriber with a live publisher
  // would still silently drop every sibling-pod request while /health
  // reported green.
  if (!sub || sub.status !== 'ready') {
    return { healthy: false, error: `Redis subscriber not ready (status=${sub?.status ?? 'null'})` }
  }
  // Bounded: this publisher also carries every relayed tunnel body, so a busy
  // or reconnecting connection can leave a PING queued behind megabytes of
  // payload. Awaiting it unbounded made /health hang exactly when the API was
  // busiest, and the probe then failed every pod (SHO-185).
  const start = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pong = await Promise.race([
      r.ping(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Redis ping timed out after ${REDIS_PING_TIMEOUT_MS}ms`)),
          REDIS_PING_TIMEOUT_MS,
        )
      }),
    ])
    return { healthy: pong === 'PONG', latencyMs: Date.now() - start }
  } catch (err) {
    return { healthy: false, latencyMs: Date.now() - start, error: (err as Error).message }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ─── Tunnel Ownership ───────────────────────────────────────────────────────

export async function registerTunnelOwnership(instanceId: string): Promise<void> {
  // Wait for Redis init to complete before writing ownership. Without this,
  // a desktop WS that auths during the first ~500ms of pod startup would
  // silently skip registration (pub=null) and other pods would 503 on
  // remote-control requests until the desktop reconnected.
  await whenReady()
  const r = getPublisher()
  if (!r) return
  await r.set(`tunnel:${instanceId}:pod`, POD_ID, 'EX', TUNNEL_OWNERSHIP_TTL)
}

/**
 * Drop this pod's ownership of a tunnel, if it still holds it.
 *
 * Returns whether this pod was the owner. That answer is what tells a closing
 * socket apart from a *rotated* one (SHO-565): when a desktop opens a
 * replacement on another pod and then closes this socket, the key already names
 * that pod, so this returns false and the caller must not mark the machine
 * offline — the tunnel is alive, just not here.
 *
 * No Redis at all (local mode, a single-process API) counts as ownership: there
 * is no other pod that could own the machine, so the caller's cleanup is right.
 */
export async function unregisterTunnelOwnership(instanceId: string): Promise<boolean> {
  await whenReady()
  const r = getPublisher()
  if (!r) return true
  const owner = await r.get(`tunnel:${instanceId}:pod`)
  if (owner && owner !== POD_ID) return false
  await r.del(`tunnel:${instanceId}:pod`)
  return true
}

/**
 * Force-evict tunnel ownership regardless of which pod owns it.
 * Used when a relay to the owning pod times out, indicating the owner is dead.
 */
export async function evictTunnelOwnership(instanceId: string): Promise<void> {
  await whenReady()
  const r = getPublisher()
  if (!r) return
  await r.del(`tunnel:${instanceId}:pod`)
}

export async function refreshTunnelOwnership(instanceId: string): Promise<void> {
  await whenReady()
  const r = getPublisher()
  if (!r) return
  // Re-assert, don't just extend: the heartbeat is the only thing that can
  // repair a wrong eviction, and `EXPIRE` on a key somebody deleted is a
  // no-op — which is how a single slow relay used to take a live tunnel out of
  // cross-pod routing for the life of the socket (SHO-185).
  await r.set(`tunnel:${instanceId}:pod`, POD_ID, 'EX', TUNNEL_OWNERSHIP_TTL)
}

/**
 * Look up the pod currently owning a tunnel, with a single bounded retry.
 *
 * The retry absorbs the narrow window where a desktop has just connected
 * on another pod and its `registerTunnelOwnership` write hasn't yet landed
 * in Redis. Without it, a sibling pod hitting that 5–50ms gap would see
 * null and return 503 even though the tunnel is healthy.
 *
 * Keep the default (`retry: true`) when the caller is about to route a
 * request through the tunnel. Pass `{ retry: false }` for plain status reads
 * (heartbeat, machine/instance lists): a miss there is the normal "no tunnel"
 * state, and the retry would add a 100ms sleep to every such check.
 */
export async function getTunnelOwner(
  instanceId: string,
  opts: { retry?: boolean } = {},
): Promise<string | null> {
  await whenReady()
  const r = getPublisher()
  if (!r) return null

  const read = async (): Promise<string | null> => {
    try {
      return await r.get(`tunnel:${instanceId}:pod`)
    } catch (err) {
      console.warn(`[TunnelRedis] getTunnelOwner failed for ${instanceId}:`, (err as Error).message)
      return null
    }
  }

  const first = await read()
  if (first || opts.retry === false) return first
  // Bounded retry: one re-read after GET_TUNNEL_OWNER_RETRY_MS to absorb
  // the sub-100ms cold-start gap on a sibling pod.
  await new Promise((r) => setTimeout(r, GET_TUNNEL_OWNER_RETRY_MS))
  return read()
}

/**
 * Verify that a tunnel-owning pod is actually alive by publishing a ping
 * and waiting for a pong response within a short timeout. Returns true if
 * the pod responds, false otherwise.
 */
export async function verifyPodAlive(podId: string, timeoutMs = 3000): Promise<boolean> {
  const r = getPublisher()
  if (!r) return false
  if (podId === POD_ID) return true

  const probeId = `probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pendingRelayResponses.delete(probeId)
      resolve(false)
    }, timeoutMs)

    pendingRelayResponses.set(probeId, {
      resolve: () => {
        clearTimeout(timer)
        pendingRelayResponses.delete(probeId)
        resolve(true)
      },
      reject: () => {
        clearTimeout(timer)
        pendingRelayResponses.delete(probeId)
        resolve(false)
      },
      timeout: timer,
    })

    const msg: RelayRequest = {
      relayId: probeId,
      instanceId: '__probe__',
      replyPod: POD_ID,
      request: { type: 'request', requestId: probeId, method: 'GET', path: '/__probe__' },
    }
    publishFrame(`tunnel:pod:${podId}:request`, msg).catch(() => {
      clearTimeout(timer)
      pendingRelayResponses.delete(probeId)
      resolve(false)
    })
  })
}

// ─── Cross-Pod Request Relay ────────────────────────────────────────────────

interface RelayRequest {
  relayId: string
  instanceId: string
  replyPod: string
  request: {
    type: 'request'
    requestId: string
    method: string
    path: string
    headers?: Record<string, string>
    body?: string
    /** Workspace target, for a chat with no project of its own (SHO-526). */
    workspaceId?: string
    /** Body encodings the receiving pod's cloud can decode. */
    acceptBodyEncoding?: string[]
  }
}

interface RelayResponse {
  relayId: string
  response?: {
    type: 'response'
    requestId: string
    status: number
    headers?: Record<string, string>
    body?: string
    /** Set when `body` is base64-encoded bytes rather than text. */
    bodyEncoding?: 'base64'
  }
  error?: string
}

interface StreamRelayRequest {
  relayId: string
  instanceId: string
  replyPod: string
  request: {
    type: 'request'
    requestId: string
    method: string
    path: string
    headers?: Record<string, string>
    body?: string
    /** Workspace target, for a chat with no project of its own (SHO-526). */
    workspaceId?: string
    /** Body encodings the receiving pod's cloud can decode. */
    acceptBodyEncoding?: string[]
  }
}

interface StreamRelayChunk {
  relayId: string
  chunk: {
    type: 'stream-chunk' | 'stream-end' | 'stream-error'
    requestId: string
    data?: string
    error?: string
  }
}

type LocalTunnelSendFn = (
  instanceId: string,
  req: RelayRequest['request'],
) => Promise<RelayResponse['response']>

type LocalTunnelStreamFn = (
  instanceId: string,
  req: StreamRelayRequest['request'],
  onChunk: (chunk: StreamRelayChunk['chunk']) => void,
) => { cancel: () => void }

let localSendFn: LocalTunnelSendFn | null = null
let localStreamFn: LocalTunnelStreamFn | null = null

export function setLocalTunnelHandlers(
  send: LocalTunnelSendFn,
  stream: LocalTunnelStreamFn,
): void {
  localSendFn = send
  localStreamFn = stream
}

const pendingRelayResponses = new Map<string, {
  resolve: (value: RelayResponse) => void
  reject: (reason: Error) => void
  timeout: ReturnType<typeof setTimeout>
}>()

const pendingStreamRelays = new Map<string, {
  onChunk: (chunk: StreamRelayChunk['chunk']) => void
  timeout: ReturnType<typeof setTimeout>
}>()

// ─── Chunked publish ────────────────────────────────────────────────────────

/**
 * A relayed request/response body larger than this is published in parts.
 *
 * One multi-megabyte PUBLISH on the connection that also carries liveness probes
 * and every other relay delays all of them: Redis writes the frame before it will
 * read the next command, so a PING queued behind a 4 MB body is what made
 * `/api/health` time out under load (SHO-185). Size is the message body, not the
 * number of messages, so a big payload waits behind small ones.
 */
let relayChunkBytes = Number(process.env.TUNNEL_RELAY_CHUNK_BYTES) || 256 * 1024

/** Test hook: shrink the chunk size instead of building megabyte bodies. */
export function __setRelayChunkBytesForTests(bytes: number): void {
  relayChunkBytes = bytes
}

/** Frames waiting for their remaining parts, keyed by channel + chunk id. */
const pendingRelayChunks = new Map<
  string,
  { parts: string[]; received: number; total: number; bytes: number; startedAt: number }
>()

/**
 * A partial payload never worth reassembling — drop it rather than grow.
 * Sized from the `copy_to_project` archive cap: the base64 of a full-size
 * archive plus headroom for the JSON envelope and the other request fields, so
 * raising the transfer cap moves the relay with it (SHO-410). `entry.bytes`
 * counts string length, which is the right unit for base64.
 */
const RELAY_CHUNK_TTL_MS = 60_000
const RELAY_ENVELOPE_HEADROOM_BYTES = 20 * 1024 * 1024
export const RELAY_CHUNK_MAX_BYTES = TRANSFER_MAX_ARCHIVE_BASE64_CHARS + RELAY_ENVELOPE_HEADROOM_BYTES

/** Parts a frame may arrive in: enough for the byte cap at the current chunk size. */
function maxRelayChunkParts(): number {
  return Math.ceil(RELAY_CHUNK_MAX_BYTES / relayChunkBytes) + 16
}

interface RelayChunkFrame {
  relayChunk: { id: string; seq: number; total: number; data: string }
}

function pruneRelayChunks(now: number) {
  for (const [key, entry] of pendingRelayChunks) {
    if (now - entry.startedAt > RELAY_CHUNK_TTL_MS) pendingRelayChunks.delete(key)
  }
}

/**
 * Publish one logical frame, splitting it when it is large. The receiver joins
 * the parts and handles the original JSON, so no caller or handler changes shape.
 */
async function publishFrame(channel: string, payload: unknown): Promise<void> {
  const r = getPublisher()
  if (!r) throw new Error('Redis publisher not initialized')
  const json = JSON.stringify(payload)
  if (json.length <= relayChunkBytes) {
    await r.publish(channel, json)
    return
  }

  const id = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const parts: string[] = []
  for (let offset = 0; offset < json.length; offset += relayChunkBytes) {
    parts.push(json.slice(offset, offset + relayChunkBytes))
  }
  for (let seq = 0; seq < parts.length; seq++) {
    const frame: RelayChunkFrame = { relayChunk: { id, seq, total: parts.length, data: parts[seq] } }
    await r.publish(channel, JSON.stringify(frame))
  }
}

/**
 * Join an incoming chunk frame, or return `undefined` while parts are missing.
 * Returns `null` when the frame was rejected (too large, or inconsistent).
 */
function acceptRelayChunk(channel: string, frame: RelayChunkFrame): string | undefined | null {
  const { id, seq, total, data } = frame.relayChunk
  if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(seq) || seq < 0 || seq >= total) return null
  if (typeof data !== 'string') return null

  const key = `${channel}\u0000${id}`
  const now = Date.now()
  pruneRelayChunks(now)

  let entry = pendingRelayChunks.get(key)
  if (!entry) {
    if (total > maxRelayChunkParts()) return null
    entry = { parts: new Array(total).fill(undefined as unknown as string), received: 0, total, bytes: 0, startedAt: now }
    pendingRelayChunks.set(key, entry)
  }
  if (entry.total !== total) {
    pendingRelayChunks.delete(key)
    return null
  }
  if (entry.parts[seq] === undefined) {
    entry.parts[seq] = data
    entry.received++
    entry.bytes += data.length
  }
  if (entry.bytes > RELAY_CHUNK_MAX_BYTES) {
    pendingRelayChunks.delete(key)
    console.warn(`[TunnelRedis] Dropping relay payload over ${RELAY_CHUNK_MAX_BYTES} bytes on ${channel}`)
    return null
  }
  if (entry.received < entry.total) return undefined
  pendingRelayChunks.delete(key)
  return entry.parts.join('')
}

function handleSubMessage(channel: string, message: string) {
  try {
    // A large frame arrives in parts; reassemble before dispatching so the rest
    // of this function (and every handler) sees exactly one logical message.
    if (message.startsWith('{"relayChunk":')) {
      const joined = acceptRelayChunk(channel, JSON.parse(message) as RelayChunkFrame)
      if (joined === undefined || joined === null) return
      return handleSubMessage(channel, joined)
    }

    if (channel === `tunnel:pod:${POD_ID}:request`) {
      const msg = JSON.parse(message) as RelayRequest | RelayResponse

      if ('request' in msg && 'replyPod' in msg) {
        handleIncomingRelayRequest(msg as RelayRequest)
      } else if ('relayId' in msg && ('response' in msg || 'error' in msg)) {
        handleIncomingRelayResponse(msg as RelayResponse)
      }
    } else if (channel === `tunnel:pod:${POD_ID}:stream-request`) {
      const msg = JSON.parse(message) as StreamRelayRequest | StreamRelayChunk

      if ('request' in msg && 'replyPod' in msg) {
        handleIncomingStreamRelayRequest(msg as StreamRelayRequest)
      } else if ('chunk' in msg) {
        handleIncomingStreamRelayChunk(msg as StreamRelayChunk)
      }
    }
  } catch (err) {
    console.error('[TunnelRedis] Error handling message:', (err as Error).message)
  }
}

async function handleIncomingRelayRequest(msg: RelayRequest) {
  // Respond to liveness probes immediately without needing a local tunnel handler
  if (msg.instanceId === '__probe__') {
    const r = getPublisher()
    if (r) {
      const reply: RelayResponse = { relayId: msg.relayId, response: { type: 'response', requestId: msg.request.requestId, status: 200 } }
      await publishFrame(`tunnel:pod:${msg.replyPod}:request`, reply)
    }
    return
  }

  if (!localSendFn) return

  try {
    const response = await localSendFn(msg.instanceId, msg.request)
    const reply: RelayResponse = { relayId: msg.relayId, response: response ?? undefined }
    const r = getPublisher()
    if (r) {
      await publishFrame(`tunnel:pod:${msg.replyPod}:request`, reply)
    }
  } catch (err) {
    const reply: RelayResponse = { relayId: msg.relayId, error: (err as Error).message }
    const r = getPublisher()
    if (r) {
      await publishFrame(`tunnel:pod:${msg.replyPod}:request`, reply)
    }
  }
}

function handleIncomingRelayResponse(msg: RelayResponse) {
  const pending = pendingRelayResponses.get(msg.relayId)
  if (!pending) return

  clearTimeout(pending.timeout)
  pendingRelayResponses.delete(msg.relayId)

  if (msg.error) {
    pending.reject(new Error(msg.error))
  } else {
    pending.resolve(msg)
  }
}

async function handleIncomingStreamRelayRequest(msg: StreamRelayRequest) {
  if (!localStreamFn) return

  localStreamFn(msg.instanceId, msg.request, (chunk) => {
    const reply: StreamRelayChunk = { relayId: msg.relayId, chunk }
    const r = getPublisher()
    if (r) {
      publishFrame(`tunnel:pod:${msg.replyPod}:stream-request`, reply).catch(() => {})
    }
  })
}

function handleIncomingStreamRelayChunk(msg: StreamRelayChunk) {
  const pending = pendingStreamRelays.get(msg.relayId)
  if (!pending) return

  if (msg.chunk.type === 'stream-end' || msg.chunk.type === 'stream-error') {
    clearTimeout(pending.timeout)
    pendingStreamRelays.delete(msg.relayId)
  }

  pending.onChunk(msg.chunk)
}

export async function relayTunnelRequest(
  ownerPod: string,
  instanceId: string,
  request: RelayRequest['request'],
): Promise<RelayResponse['response']> {
  // The cross-pod hop is a chokepoint of its own: a relay that was already
  // handed a request must refuse it too if the switch is off or the path is
  // not on the allow-list (SHO-755).
  const refused = tunnelRequestRefusal(request)
  if (refused) throw refused

  await whenReady()
  const r = getPublisher()
  if (!r) throw new Error('Redis not initialized')

  const relayId = `relay_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRelayResponses.delete(relayId)
      reject(new Error('Cross-pod relay timed out'))
    }, RELAY_TIMEOUT_MS)

    pendingRelayResponses.set(relayId, { resolve, reject, timeout })

    const msg: RelayRequest = { relayId, instanceId, replyPod: POD_ID, request }
    publishFrame(`tunnel:pod:${ownerPod}:request`, msg).catch((err) => {
      clearTimeout(timeout)
      pendingRelayResponses.delete(relayId)
      reject(err)
    })
  }).then((resp) => (resp as RelayResponse).response)
}

export function relayTunnelStreamRequest(
  ownerPod: string,
  instanceId: string,
  request: StreamRelayRequest['request'],
  onChunk: (chunk: StreamRelayChunk['chunk']) => void,
): { cancel: () => void } {
  const refused = tunnelRequestRefusal(request)
  if (refused) {
    onChunk({ type: 'stream-error', requestId: request.requestId, error: refused.message })
    return { cancel: () => {} }
  }

  // Signature is sync for back-compat with callers — but we need init to
  // be done before publishing. Fire the whenReady gate and let the publish
  // happen inside its .then to keep the race closed without changing the
  // return type.
  let cancelled = false
  let activeTimeout: ReturnType<typeof setTimeout> | null = null
  let activeRelayId: string | null = null
  // An agent turn is bounded by silence, not by the clock: the runtime
  // heartbeats every 250 ms for as long as it works, and any chunk proves the
  // peer is alive (SHO-546). Everything else keeps the 10-minute wall clock.
  const agentStream = isAgentStreamTunnelPath(request.method, request.path)
  const armTimeout = () => {
    if (activeTimeout) clearTimeout(activeTimeout)
    const timer = setTimeout(() => {
      if (activeRelayId) pendingStreamRelays.delete(activeRelayId)
      onChunk({ type: 'stream-error', requestId: request.requestId, error: 'Cross-pod stream relay timed out' })
    }, agentStream ? relayTimeoutMs('idle') : relayTimeoutMs('max'))
    activeTimeout = timer
    if (activeRelayId) {
      const entry = pendingStreamRelays.get(activeRelayId)
      if (entry) entry.timeout = timer
    }
  }
  whenReady().then(() => {
    if (cancelled) return
    const r = getPublisher()
    if (!r) {
      onChunk({ type: 'stream-error', requestId: request.requestId, error: 'Redis not initialized' })
      return
    }
    activeRelayId = `relay_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
    armTimeout()
    pendingStreamRelays.set(activeRelayId, {
      onChunk: agentStream ? (chunk) => { if (chunk.type === 'stream-chunk') armTimeout(); onChunk(chunk) } : onChunk,
      timeout: activeTimeout!,
    })
    const msg: StreamRelayRequest = { relayId: activeRelayId, instanceId, replyPod: POD_ID, request }
    publishFrame(`tunnel:pod:${ownerPod}:stream-request`, msg).catch(() => {
      if (activeTimeout) clearTimeout(activeTimeout)
      if (activeRelayId) pendingStreamRelays.delete(activeRelayId)
      onChunk({ type: 'stream-error', requestId: request.requestId, error: 'Failed to publish relay request' })
    })
  })
  return {
    cancel: () => {
      cancelled = true
      if (activeTimeout) clearTimeout(activeTimeout)
      if (activeRelayId) pendingStreamRelays.delete(activeRelayId)
    },
  }
}

// ─── Viewer Tracking (Redis-backed) ─────────────────────────────────────────

export async function markViewerActiveRedis(workspaceId: string): Promise<void> {
  const r = getPublisher()
  if (!r) return
  await r.set(`viewer:${workspaceId}`, Date.now().toString(), 'EX', VIEWER_TTL)
}

export async function isViewerActiveRedis(workspaceId: string): Promise<boolean> {
  const r = getPublisher()
  if (!r) return false
  try {
    const ts = await r.get(`viewer:${workspaceId}`)
    return ts !== null
  } catch (err) {
    console.warn('[TunnelRedis] isViewerActiveRedis failed:', (err as Error).message)
    return false
  }
}

// ─── Controller Tracking (Redis-backed) ─────────────────────────────────────

interface ActiveControllerData {
  userId: string
  sessionId?: string
  lastSeenAt: number
}

export async function markControllerActiveRedis(
  instanceId: string,
  userId: string,
  sessionId?: string,
): Promise<void> {
  const r = getPublisher()
  if (!r) return
  const key = sessionId || userId
  const data: ActiveControllerData = { userId, sessionId, lastSeenAt: Date.now() }
  await r.hset(`ctrl:${instanceId}`, key, JSON.stringify(data))
  await r.expire(`ctrl:${instanceId}`, CONTROLLER_TTL)
}

export async function getActiveControllersRedis(
  instanceId: string,
): Promise<ActiveControllerData[]> {
  const r = getPublisher()
  if (!r) return []
  try {
    const all = await r.hgetall(`ctrl:${instanceId}`)
    const now = Date.now()
    const result: ActiveControllerData[] = []
    for (const val of Object.values(all)) {
      try {
        const ctrl: ActiveControllerData = JSON.parse(val)
        if (now - ctrl.lastSeenAt < CONTROLLER_TTL * 1000) {
          result.push(ctrl)
        }
      } catch {}
    }
    return result
  } catch (err) {
    console.warn('[TunnelRedis] getActiveControllersRedis failed:', (err as Error).message)
    return []
  }
}

// ─── Tunnel existence check (cross-pod) ─────────────────────────────────────

/**
 * Whether any pod owns a tunnel for this instance. Pass `{ retry: false }` for
 * status reads; keep the default before routing through the tunnel (see
 * {@link getTunnelOwner}).
 */
export async function isTunnelConnectedAnywhere(
  instanceId: string,
  opts: { retry?: boolean } = {},
): Promise<boolean> {
  try {
    const owner = await getTunnelOwner(instanceId, opts)
    return owner !== null
  } catch (err) {
    console.warn('[TunnelRedis] isTunnelConnectedAnywhere failed:', (err as Error).message)
    return false
  }
}
