// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Proxy Billing Sessions
 *
 * Accumulates token usage across multiple AI proxy calls within a single
 * user-message turn, then charges once when the session closes.
 *
 * Problem: An agentic loop (user message → tool calls → more tool calls → final
 * response) makes N separate API calls through the AI proxy. Charging per-call
 * inflates cost because of per-call minimums and rounding.
 *
 * Solution: The caller (project-chat, /api/chat, agent-runtime) opens a billing
 * session before proxying. The AI proxy accumulates tokens against the session.
 * When the caller closes the session, we charge once based on the total.
 *
 * Keyed by `(projectId, chatSessionId)` so concurrent chat sessions on the
 * same project (multiple chat panels, multiple workspace members) bill
 * independently. When no chatSessionId is supplied (legacy callers, first
 * turn of a brand-new chat session before the id is known), the key falls
 * back to `projectId` alone for backwards compatibility.
 *
 * ── Cross-pod state (Redis) ─────────────────────────────────────────────────
 *
 * The cloud API tier runs multiple replicas behind a `Service` with NO
 * session affinity (see `k8s/base/api.yaml`), and long chat turns can need a
 * server-side stream resume (Knative's ~5 min idle/request timeout cuts the
 * SSE connection — see `project-chat.ts`'s `trackUsageFromStream` docstring).
 * A resumed leg is served by a random sibling pod. Before this module wrote
 * through to Redis, session state lived in a plain in-process `Map`, so:
 *
 *   pod A: openSession + accumulateUsage (leg 1)          → tokens land here
 *   pod B: leg 2 resumes, closeSession() on THIS pod       → sees 0 tokens
 *
 * pod B's `closeSession` found no local session and recorded a false
 * "zero-token / earlyFailure" row — even though the turn was still running
 * and real tokens had accumulated on pod A. Net effect: usage undercounting
 * (revenue leak) and a wildly overstated failure rate in `agent_cost_metrics`
 * (reproduced live 2026-09-13: a single turn split xvvwd→mxdjj→xvvwd→mxdjj,
 * two of its four legs closing "zero-token" while the turn kept succeeding).
 *
 * Fix: every mutating op writes through to the shared `ioredis` client from
 * `tunnel-redis.ts` (same client already used for cross-pod tunnel routing
 * and, via `pending-login-store.ts`, cross-pod CLI-login state — this module
 * follows that exact precedent). Redis is the source of truth in cloud mode:
 * no L1 caching, because pod B's close must see pod A's accumulated tokens
 * without delay. Numeric fields use atomic `HINCRBY`/`HINCRBYFLOAT` (guarded
 * by an existence check via a small Lua script) so concurrent legs on
 * different pods can never lose an update to a read-modify-write race.
 *
 * Modes:
 *   - `SHOGO_LOCAL_MODE=true` (single-process / Electron-bundled API): every
 *     op routes to the in-memory `sessions` Map. No Redis.
 *   - Cloud mode, Redis healthy: every op goes through Redis.
 *   - Cloud mode, Redis degraded/unreachable: ops fall back to the in-memory
 *     Map and log a loud warning. This is a correctness downgrade (the
 *     cross-pod bug above comes back until Redis recovers) but keeps a
 *     Redis blip from becoming a total billing outage — same tradeoff
 *     `pending-login-store.ts` makes for CLI login.
 *
 * ── Stream-usage fallback (defense in depth) ────────────────────────────────
 *
 * `closeSession`'s `fallbackUsage` option lets a caller pass the token
 * counts it parsed directly off the SSE stream's own `data-usage`/`finish`
 * event. If the session accumulator (Redis or local) comes up with zero
 * tokens but the stream itself reported real usage, we bill/record on the
 * stream's numbers instead of firing a false zero-token failure. This stays
 * in place permanently, even after the Redis fix above, as a safety net for
 * a Redis outage (which degrades back to the per-pod Map) and as a
 * continuous canary: any future regression that fragments a turn again will
 * show up as `usageSource: 'stream-fallback'` rows in `agent_cost_metrics`
 * instead of silently undercounting again.
 *
 * ── Resolving the session by workspace, not only by project ─────────────────
 *
 * A call does not always carry the project its turn's session was opened on.
 * A workspace runtime minted before any project was attached keeps sending the
 * `'workspace'` sentinel token, a multi-project runtime sends whichever
 * attached project's token a tool happened to use, and `tools-proxy` sends
 * `ws_<workspaceId>` — while the turn's session is opened and closed on the
 * turn's anchor project. Keying the lookup on the credential's project alone
 * made those calls miss the session: they debited per call, and the close then
 * billed the same tokens a second time from the stream's own usage, because
 * the accumulator it read was empty (SHO-746). So every lookup tries the
 * project keys first (unchanged, and one round-trip on the hot path), then the
 * session the same workspace opened for the same chat session.
 *
 * The workspace hop always requires the chat session to match, so a call that
 * carries no chat session id only ever finds a session opened without one —
 * a direct SDK call is never folded into an unrelated turn. With the session
 * found, `fallbackUsage` is never consulted for it (it only runs on a
 * zero-token session), so the close bills the accumulated tokens exactly once.
 */

import { getSharedRedis } from './tunnel-redis'
import { calculateUsageCost, proxyModelToBillingModel } from './usage-cost'
import * as billingService from '../services/billing.service'
import { recordAgentCostMetric } from '../services/cost-analytics.service'

const SESSION_TIMEOUT_MS = 10 * 60 * 1000 // 10 min safety net (app-level staleness threshold)
// Redis-side hard TTL is longer than the app-level staleness threshold above
// so the periodic sweep (which flushes+bills stale sessions) gets a chance to
// run before Redis silently drops the key out from under it.
const REDIS_TTL_MS = SESSION_TIMEOUT_MS * 2

const isLocalMode = process.env.SHOGO_LOCAL_MODE === 'true'

// Every Redis op below is raced against this timeout. `tunnel-redis.ts`'s
// shared client retries connection failures FOREVER by design (a past
// incident: giving up on a redis-master reschedule latched every pod into a
// degraded state — see its `retryStrategy` comment), which is the right
// call for that module's long-lived pub/sub connection, but means a command
// queued against a client that is mid-reconnect can sit unresolved far
// longer than any chat request should ever wait on a billing side-channel.
// Without this bound, a Redis outage wouldn't just degrade to the local-map
// fallback (the intended behavior) — it would hang the request pipeline
// itself, which is strictly worse than the bug this module exists to fix.
const REDIS_OP_TIMEOUT_MS = 750

function withRedisTimeout<T>(promise: Promise<T>, ms: number = REDIS_OP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Redis op timed out after ${ms}ms`)), ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/**
 * `agentType` for turns that died before the LLM produced any tokens.
 *
 * Kept distinct from `main-chat` on purpose: these rows exist to make silent
 * dropped turns countable, and folding them into `main-chat` would charge a
 * model's measured quality (and any active A/B experiment) for failures the
 * model was never involved in.
 */
export const FAILED_TURN_AGENT_TYPE = 'main-chat-failed'

export interface BillingSessionQualitySignals {
  success?: boolean
  hitMaxTurns?: boolean
  loopDetected?: boolean
  escalated?: boolean
  responseEmpty?: boolean
}

/**
 * Usage a caller parsed directly off the SSE stream's own `data-usage` /
 * `finish` event (see `trackUsageFromStream` in `project-chat.ts`). Used by
 * `closeSession` as a fallback ONLY when the session's own accumulator has
 * zero tokens — see the module docstring's "stream-usage fallback" section.
 */
export interface BillingSessionFallbackUsage {
  model?: string
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheWriteTokens?: number
}

interface BillingSession {
  projectId: string
  chatSessionId: string | null
  workspaceId: string
  userId: string
  model: string
  /**
   * The model the user *asked* for, before any public alias (Hoshi) was
   * swapped for the id that actually runs. Shogo credit is gated on this
   * name — see `shogoCreditModel` at charge time (SHO-572). Null for a
   * session whose callers never answered the question.
   */
  requestedModel: string | null
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  requestCount: number
  imageRawUsd: number
  imageBilledUsd: number
  imageGenerationCount: number
  imageModels: string[]
  videoModels: string[]
  threeDModels: string[]
  musicModels: string[]
  videoRawUsd: number
  videoBilledUsd: number
  videoGenerationCount: number
  videoSeconds: number
  threeDRawUsd: number
  threeDBilledUsd: number
  threeDGenerationCount: number
  musicRawUsd: number
  musicBilledUsd: number
  musicGenerationCount: number
  quality: BillingSessionQualitySignals
  openedAt: number
  lastActivityAt: number
}

// In-memory fallback. The source of truth in local mode (and during Redis
// outages in cloud mode) — see module docstring.
const sessions = new Map<string, BillingSession>()

/**
 * Compose the map/Redis key from project + chat session. Falls back to
 * projectId alone when no chatSessionId is available so legacy callers
 * (and the first turn of a brand-new chat) continue to bill correctly.
 */
function sessionKey(projectId: string, chatSessionId?: string | null): string {
  return chatSessionId ? `${projectId}:${chatSessionId}` : projectId
}

function redisOrNull() {
  if (isLocalMode) return null
  return getSharedRedis()
}

function redisHashKey(key: string): string {
  return `billing-session:${key}`
}
function redisModelsKey(key: string, kind: 'image' | 'video' | '3d' | 'music' = 'image'): string {
  return `billing-session-models:${key}:${kind}`
}
/** Per-project index of open composite keys — lets `hasActiveSession` avoid a
 * cluster-wide SCAN on the hot per-call path (every AI proxy request). */
function redisIndexKey(projectId: string): string {
  return `billing-session-index:${projectId}`
}

/**
 * Per-workspace index of open composite keys — the same idea as
 * `redisIndexKey`, for a call that cannot name the project its turn's session
 * was opened on (see the module docstring).
 */
function redisWorkspaceIndexKey(workspaceId: string): string {
  return `billing-ws:${workspaceId}`
}

/**
 * The project-keyed candidates for a call, in the order the pre-SHO-746 code
 * tried them: the composite `(projectId, chatSessionId)` key, then the legacy
 * projectId-only key.
 */
function projectSessionKeys(projectId: string | null, chatSessionId?: string | null): string[] {
  if (!projectId) return []
  return chatSessionId ? [sessionKey(projectId, chatSessionId), projectId] : [projectId]
}

function emptySession(projectId: string, chatSessionId: string | null, workspaceId: string, userId: string): BillingSession {
  return {
    projectId,
    chatSessionId,
    workspaceId,
    userId,
    model: 'sonnet',
    requestedModel: null,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    requestCount: 0,
    imageRawUsd: 0,
    imageBilledUsd: 0,
    imageGenerationCount: 0,
    imageModels: [],
    videoModels: [],
    threeDModels: [],
    musicModels: [],
    videoRawUsd: 0,
    videoBilledUsd: 0,
    videoGenerationCount: 0,
    videoSeconds: 0,
    threeDRawUsd: 0,
    threeDBilledUsd: 0,
    threeDGenerationCount: 0,
    musicRawUsd: 0,
    musicBilledUsd: 0,
    musicGenerationCount: 0,
    quality: {},
    openedAt: Date.now(),
    lastActivityAt: Date.now(),
  }
}

function parseSessionHash(
  hash: Record<string, string>,
  models: { image: string[]; video: string[]; threeD: string[]; music: string[] },
): BillingSession | null {
  if (!hash || Object.keys(hash).length === 0) return null
  return {
    projectId: hash.projectId,
    chatSessionId: hash.chatSessionId || null,
    workspaceId: hash.workspaceId,
    userId: hash.userId,
    model: hash.model || 'sonnet',
    requestedModel: hash.requestedModel || null,
    inputTokens: Number(hash.inputTokens || 0),
    cachedInputTokens: Number(hash.cachedInputTokens || 0),
    cacheWriteTokens: Number(hash.cacheWriteTokens || 0),
    outputTokens: Number(hash.outputTokens || 0),
    reasoningTokens: Number(hash.reasoningTokens || 0),
    requestCount: Number(hash.requestCount || 0),
    imageRawUsd: Number(hash.imageRawUsd || 0),
    imageBilledUsd: Number(hash.imageBilledUsd || 0),
    imageGenerationCount: Number(hash.imageGenerationCount || 0),
    imageModels: models.image,
    videoModels: models.video,
    threeDModels: models.threeD,
    musicModels: models.music,
    videoRawUsd: Number(hash.videoRawUsd || 0),
    videoBilledUsd: Number(hash.videoBilledUsd || 0),
    videoGenerationCount: Number(hash.videoGenerationCount || 0),
    videoSeconds: Number(hash.videoSeconds || 0),
    threeDRawUsd: Number(hash.threeDRawUsd || 0),
    threeDBilledUsd: Number(hash.threeDBilledUsd || 0),
    threeDGenerationCount: Number(hash.threeDGenerationCount || 0),
    musicRawUsd: Number(hash.musicRawUsd || 0),
    musicBilledUsd: Number(hash.musicBilledUsd || 0),
    musicGenerationCount: Number(hash.musicGenerationCount || 0),
    quality: {
      success: hash['quality:success'] === undefined ? undefined : hash['quality:success'] === '1',
      hitMaxTurns: hash['quality:hitMaxTurns'] === '1',
      loopDetected: hash['quality:loopDetected'] === '1',
      escalated: hash['quality:escalated'] === '1',
      responseEmpty: hash['quality:responseEmpty'] === '1',
    },
    openedAt: Number(hash.openedAt || Date.now()),
    lastActivityAt: Number(hash.lastActivityAt || Date.now()),
  }
}

// Lua script: atomically bump numeric fields ONLY if the hash already
// exists. Guards against `HINCRBY` auto-vivifying a hash for a session that
// was never opened (or was already closed by a sibling pod) — without this
// check, an accumulate call landing just after a close would silently
// fabricate a phantom session. Returns 0 (no-op) or 1 (accumulated).
const ACCUMULATE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('HSET', KEYS[1], 'model', ARGV[1])
if ARGV[9] ~= '' then
  redis.call('HSET', KEYS[1], 'requestedModel', ARGV[9])
end
redis.call('HINCRBY', KEYS[1], 'inputTokens', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'outputTokens', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'cachedInputTokens', ARGV[4])
redis.call('HINCRBY', KEYS[1], 'cacheWriteTokens', ARGV[5])
redis.call('HINCRBY', KEYS[1], 'reasoningTokens', ARGV[6])
redis.call('HINCRBY', KEYS[1], 'requestCount', 1)
redis.call('HSET', KEYS[1], 'lastActivityAt', ARGV[7])
redis.call('PEXPIRE', KEYS[1], ARGV[8])
return 1
`

const ACCUMULATE_IMAGE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('HINCRBYFLOAT', KEYS[1], 'imageRawUsd', ARGV[1])
redis.call('HINCRBYFLOAT', KEYS[1], 'imageBilledUsd', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'imageGenerationCount', 1)
redis.call('SADD', KEYS[2], ARGV[3])
redis.call('HSET', KEYS[1], 'lastActivityAt', ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
redis.call('PEXPIRE', KEYS[2], ARGV[5])
return 1
`

const ACCUMULATE_VIDEO_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('HINCRBYFLOAT', KEYS[1], 'videoRawUsd', ARGV[1])
redis.call('HINCRBYFLOAT', KEYS[1], 'videoBilledUsd', ARGV[2])
redis.call('HINCRBYFLOAT', KEYS[1], 'videoSeconds', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'videoGenerationCount', 1)
if ARGV[4] ~= '' then
  redis.call('SADD', KEYS[2], ARGV[4])
  redis.call('PEXPIRE', KEYS[2], ARGV[6])
end
redis.call('HSET', KEYS[1], 'lastActivityAt', ARGV[5])
redis.call('PEXPIRE', KEYS[1], ARGV[6])
return 1
`

const ACCUMULATE_3D_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('HINCRBYFLOAT', KEYS[1], 'threeDRawUsd', ARGV[1])
redis.call('HINCRBYFLOAT', KEYS[1], 'threeDBilledUsd', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'threeDGenerationCount', 1)
if ARGV[3] ~= '' then
  redis.call('SADD', KEYS[2], ARGV[3])
  redis.call('PEXPIRE', KEYS[2], ARGV[5])
end
redis.call('HSET', KEYS[1], 'lastActivityAt', ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`

const ACCUMULATE_MUSIC_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('HINCRBYFLOAT', KEYS[1], 'musicRawUsd', ARGV[1])
redis.call('HINCRBYFLOAT', KEYS[1], 'musicBilledUsd', ARGV[2])
redis.call('HINCRBY', KEYS[1], 'musicGenerationCount', 1)
if ARGV[3] ~= '' then
  redis.call('SADD', KEYS[2], ARGV[3])
  redis.call('PEXPIRE', KEYS[2], ARGV[5])
end
redis.call('HSET', KEYS[1], 'lastActivityAt', ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`

const SET_QUALITY_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
for i = 1, #ARGV - 2, 2 do
  redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('HSET', KEYS[1], 'lastActivityAt', ARGV[#ARGV - 1])
redis.call('PEXPIRE', KEYS[1], ARGV[#ARGV])
return 1
`

// ─── Local (in-process Map) implementation — source of truth in local mode
// and the fallback path during a Redis outage. Semantics are byte-for-byte
// the same as the pre-Redis version of this module. ──────────────────────────

function hasSessionLocal(projectId: string, chatSessionId?: string | null): boolean {
  return sessions.has(sessionKey(projectId, chatSessionId))
}

function hasActiveSessionLocal(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): boolean {
  if (findSessionKeyLocal(projectId, chatSessionId)) return true
  for (const s of sessions.values()) {
    if (projectId && s.projectId === projectId) return true
    // A sentinel-token / other-project-token call names no project the session
    // was opened on, so "this workspace has a turn open" is all we can know.
    if (workspaceId && s.workspaceId === workspaceId) return true
  }
  return false
}

/**
 * The key of the open session a call belongs to, or null — project keys first,
 * then the session this workspace opened for the same chat session. See the
 * module docstring for why the second hop exists.
 */
function findSessionKeyLocal(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): string | null {
  for (const key of projectSessionKeys(projectId, chatSessionId)) {
    if (sessions.has(key)) return key
  }
  if (!workspaceId) return null
  return findWorkspaceSessionKeyLocal(workspaceId, chatSessionId)
}

/**
 * The key of the session `workspaceId` has open for `chatSessionId`.
 *
 * Requires the chat session to match: with an id, only that turn's session is
 * a candidate; without one, only a session that was itself opened without one.
 * Folding a header-less call into whichever turn happens to be running would
 * bill one turn's tokens to another.
 */
function findWorkspaceSessionKeyLocal(workspaceId: string, chatSessionId?: string | null): string | null {
  for (const [key, s] of sessions) {
    if (s.workspaceId !== workspaceId) continue
    if ((s.chatSessionId ?? null) === (chatSessionId ?? null)) return key
  }
  return null
}

function lookupSessionLocal(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): BillingSession | undefined {
  const key = findSessionKeyLocal(projectId, chatSessionId, workspaceId)
  return key ? sessions.get(key) : undefined
}

function accumulateUsageLocal(
  projectId: string | null,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number,
  cacheWriteTokens: number,
  reasoningTokens: number,
  chatSessionId?: string | null,
  requestedModel?: string | null,
  workspaceId?: string | null,
): boolean {
  const session = lookupSessionLocal(projectId, chatSessionId, workspaceId)
  if (!session) return false
  session.inputTokens += inputTokens
  session.cachedInputTokens += cachedInputTokens
  session.cacheWriteTokens += cacheWriteTokens
  session.outputTokens += outputTokens
  session.reasoningTokens += reasoningTokens
  session.requestCount += 1
  session.model = model
  if (requestedModel) session.requestedModel = requestedModel
  session.lastActivityAt = Date.now()
  return true
}

function accumulateImageUsageLocal(
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): boolean {
  const session = lookupSessionLocal(projectId, chatSessionId, workspaceId)
  if (!session) return false
  session.imageRawUsd += rawUsd
  session.imageBilledUsd += billedUsd
  session.imageGenerationCount += 1
  if (!session.imageModels.includes(model)) session.imageModels.push(model)
  session.lastActivityAt = Date.now()
  return true
}

function accumulateVideoUsageLocal(
  projectId: string | null,
  model: string,
  seconds: number,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): boolean {
  const session = lookupSessionLocal(projectId, chatSessionId, workspaceId)
  if (!session) return false
  session.videoRawUsd += rawUsd
  session.videoBilledUsd += billedUsd
  session.videoSeconds += seconds
  session.videoGenerationCount += 1
  if (model && !session.videoModels.includes(model)) session.videoModels.push(model)
  session.lastActivityAt = Date.now()
  return true
}

function accumulateMusicUsageLocal(
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): boolean {
  const session = lookupSessionLocal(projectId, chatSessionId, workspaceId)
  if (!session) return false
  session.musicRawUsd += rawUsd
  session.musicBilledUsd += billedUsd
  session.musicGenerationCount += 1
  if (model && !session.musicModels.includes(model)) session.musicModels.push(model)
  session.lastActivityAt = Date.now()
  return true
}

function accumulate3dUsageLocal(
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): boolean {
  const session = lookupSessionLocal(projectId, chatSessionId, workspaceId)
  if (!session) return false
  session.threeDRawUsd += rawUsd
  session.threeDBilledUsd += billedUsd
  session.threeDGenerationCount += 1
  if (model && !session.threeDModels.includes(model)) session.threeDModels.push(model)
  session.lastActivityAt = Date.now()
  return true
}

/** Billed USD a session has accumulated but not yet charged at close. */
function sessionBilledUsd(session: BillingSession): number {
  const token = calculateUsageCost(
    session.inputTokens,
    session.outputTokens,
    session.model,
    session.cachedInputTokens,
    session.cacheWriteTokens,
  )
  return token.billedUsd
    + session.imageBilledUsd
    + session.videoBilledUsd
    + session.threeDBilledUsd
    + session.musicBilledUsd
}

function getPendingBilledUsdLocal(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): number {
  const session = lookupSessionLocal(projectId, chatSessionId, workspaceId)
  return session ? sessionBilledUsd(session) : 0
}

async function getPendingBilledUsdRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<number> {
  let session: BillingSession | null = null
  await atSessionKeyRedis(r, projectId, chatSessionId, workspaceId, async (key) => {
    const hash = await r.hgetall(redisHashKey(key))
    if (!hash || Object.keys(hash).length === 0) return false
    session = parseSessionHash(hash, { image: [], video: [], threeD: [], music: [] })
    return session !== null
  })
  return session ? sessionBilledUsd(session) : 0
}

function setQualitySignalsLocal(
  projectId: string,
  quality: BillingSessionQualitySignals,
  chatSessionId?: string | null,
): boolean {
  const session = lookupSessionLocal(projectId, chatSessionId)
  if (!session) return false
  session.quality = { ...session.quality, ...quality }
  session.lastActivityAt = Date.now()
  return true
}

/** Drains and returns the local session for (projectId, chatSessionId), or null. */
function popSessionLocal(projectId: string, chatSessionId?: string | null): BillingSession | null {
  let key = sessionKey(projectId, chatSessionId)
  let session = sessions.get(key)
  if (!session && chatSessionId) {
    key = projectId
    session = sessions.get(key)
  }
  if (!session) return null
  sessions.delete(key)
  return session
}

function openSessionLocal(
  projectId: string,
  workspaceId: string,
  userId: string,
  chatSessionId?: string | null,
): void {
  const key = sessionKey(projectId, chatSessionId)
  const existing = sessions.get(key)
  if (existing) {
    const log = chatSessionId ? console.error : console.warn
    log(`[BillingSession] Overwriting existing session for ${key} (${existing.requestCount} requests buffered)`)
    closeSession(projectId, { chatSessionId: chatSessionId ?? undefined, bookkeeping: true }).catch(() => {})
  }
  sessions.set(key, emptySession(projectId, chatSessionId ?? null, workspaceId, userId))
}

// ─── Redis implementation ───────────────────────────────────────────────────

async function hasSessionRedis(r: NonNullable<ReturnType<typeof redisOrNull>>, projectId: string, chatSessionId?: string | null): Promise<boolean> {
  const key = redisHashKey(sessionKey(projectId, chatSessionId))
  return (await r.exists(key)) === 1
}

async function hasActiveSessionRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  for (const key of projectSessionKeys(projectId, chatSessionId)) {
    if ((await r.exists(redisHashKey(key))) === 1) return true
  }
  // Sentinel/header-less callers: any open session for this project at all.
  if (projectId && (await r.scard(redisIndexKey(projectId))) > 0) return true
  // …or any open session in this workspace, when the call names no project the
  // turn's session could have been opened on.
  if (workspaceId && (await r.scard(redisWorkspaceIndexKey(workspaceId))) > 0) return true
  return false
}

/**
 * The key of the session `workspaceId` has open for `chatSessionId`, from the
 * per-workspace index. Mirrors `findWorkspaceSessionKeyLocal`, including the
 * chat-session requirement (see there).
 */
async function findWorkspaceSessionKeyRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  workspaceId: string,
  chatSessionId?: string | null,
): Promise<string | null> {
  const keys = await r.smembers(redisWorkspaceIndexKey(workspaceId))
  for (const key of keys) {
    const hash = await r.hgetall(redisHashKey(key))
    // A member whose hash already expired (or was popped without the index
    // update landing) is not a session.
    if (!hash || Object.keys(hash).length === 0) continue
    if ((hash.chatSessionId || null) === (chatSessionId || null)) return key
  }
  return null
}

/**
 * Run `attempt` against the project keys first — one round-trip on the hot
 * path, exactly as before — and, only if all of them miss, against the session
 * this workspace opened for the same chat session. `attempt` must be a no-op
 * when the key holds no session (every Lua script here is guarded by `EXISTS`,
 * and the readers check the hash).
 */
async function atSessionKeyRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  chatSessionId: string | null | undefined,
  workspaceId: string | null | undefined,
  attempt: (key: string) => Promise<boolean>,
): Promise<boolean> {
  const projectKeys = projectSessionKeys(projectId, chatSessionId)
  for (const key of projectKeys) {
    if (await attempt(key)) return true
  }
  if (!workspaceId) return false
  const workspaceKey = await findWorkspaceSessionKeyRedis(r, workspaceId, chatSessionId)
  if (!workspaceKey || projectKeys.includes(workspaceKey)) return false
  return attempt(workspaceKey)
}

async function accumulateUsageRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number,
  cacheWriteTokens: number,
  reasoningTokens: number,
  chatSessionId?: string | null,
  requestedModel?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const now = Date.now()
  return atSessionKeyRedis(r, projectId, chatSessionId, workspaceId, async (key) =>
    (await r.eval(
      ACCUMULATE_SCRIPT, 1, redisHashKey(key),
      model, String(inputTokens), String(outputTokens), String(cachedInputTokens), String(cacheWriteTokens),
      String(reasoningTokens), String(now), String(REDIS_TTL_MS), requestedModel ?? '',
    )) === 1)
}

async function accumulateImageUsageRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const now = Date.now()
  return atSessionKeyRedis(r, projectId, chatSessionId, workspaceId, async (key) =>
    (await r.eval(
      ACCUMULATE_IMAGE_SCRIPT, 2, redisHashKey(key), redisModelsKey(key),
      String(rawUsd), String(billedUsd), model, String(now), String(REDIS_TTL_MS),
    )) === 1)
}

async function accumulateVideoUsageRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  model: string,
  seconds: number,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const now = Date.now()
  return atSessionKeyRedis(r, projectId, chatSessionId, workspaceId, async (key) =>
    (await r.eval(
      ACCUMULATE_VIDEO_SCRIPT, 2, redisHashKey(key), redisModelsKey(key, 'video'),
      String(rawUsd), String(billedUsd), String(seconds), model ?? '', String(now), String(REDIS_TTL_MS),
    )) === 1)
}

async function accumulate3dUsageRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const now = Date.now()
  return atSessionKeyRedis(r, projectId, chatSessionId, workspaceId, async (key) =>
    (await r.eval(
      ACCUMULATE_3D_SCRIPT, 2, redisHashKey(key), redisModelsKey(key, '3d'),
      String(rawUsd), String(billedUsd), model ?? '', String(now), String(REDIS_TTL_MS),
    )) === 1)
}

async function accumulateMusicUsageRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const now = Date.now()
  return atSessionKeyRedis(r, projectId, chatSessionId, workspaceId, async (key) =>
    (await r.eval(
      ACCUMULATE_MUSIC_SCRIPT, 2, redisHashKey(key), redisModelsKey(key, 'music'),
      String(rawUsd), String(billedUsd), model ?? '', String(now), String(REDIS_TTL_MS),
    )) === 1)
}

async function setQualitySignalsRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string,
  quality: BillingSessionQualitySignals,
  chatSessionId?: string | null,
): Promise<boolean> {
  const fields: string[] = []
  for (const [k, v] of Object.entries(quality)) {
    if (v === undefined) continue
    fields.push(`quality:${k}`, v ? '1' : '0')
  }
  const now = Date.now()
  const composite = chatSessionId ? sessionKey(projectId, chatSessionId) : null
  const legacy = projectId
  for (const key of composite ? [composite, legacy] : [legacy]) {
    const result = await r.eval(SET_QUALITY_SCRIPT, 1, redisHashKey(key), ...fields, String(now), String(REDIS_TTL_MS))
    if (result === 1) return true
  }
  return false
}

async function openSessionRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string,
  workspaceId: string,
  userId: string,
  chatSessionId?: string | null,
): Promise<void> {
  const key = sessionKey(projectId, chatSessionId)
  const existing = await r.exists(redisHashKey(key))
  if (existing === 1) {
    const log = chatSessionId ? console.error : console.warn
    log(`[BillingSession] Overwriting existing Redis session for ${key}`)
    await closeSession(projectId, { chatSessionId: chatSessionId ?? undefined, bookkeeping: true }).catch(() => {})
  }
  const fresh = emptySession(projectId, chatSessionId ?? null, workspaceId, userId)
  await r
    .multi()
    .del(redisModelsKey(key, 'image'), redisModelsKey(key, 'video'), redisModelsKey(key, '3d'), redisModelsKey(key, 'music'))
    .hset(redisHashKey(key), {
      projectId: fresh.projectId,
      chatSessionId: fresh.chatSessionId ?? '',
      workspaceId: fresh.workspaceId,
      userId: fresh.userId,
      model: fresh.model,
      inputTokens: '0',
      cachedInputTokens: '0',
      cacheWriteTokens: '0',
      outputTokens: '0',
      requestCount: '0',
      imageRawUsd: '0',
      imageBilledUsd: '0',
      imageGenerationCount: '0',
      videoRawUsd: '0',
      videoBilledUsd: '0',
      videoGenerationCount: '0',
      videoSeconds: '0',
      threeDRawUsd: '0',
      threeDBilledUsd: '0',
      threeDGenerationCount: '0',
      openedAt: String(fresh.openedAt),
      lastActivityAt: String(fresh.lastActivityAt),
    })
    .pexpire(redisHashKey(key), REDIS_TTL_MS)
    .sadd(redisIndexKey(projectId), key)
    .pexpire(redisIndexKey(projectId), REDIS_TTL_MS)
    .sadd(redisWorkspaceIndexKey(workspaceId), key)
    .pexpire(redisWorkspaceIndexKey(workspaceId), REDIS_TTL_MS)
    .exec()
}

/** Atomically read-and-delete a Redis-backed session (composite key only). */
async function popSessionRedisAtKey(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string,
  key: string,
): Promise<BillingSession | null> {
  const results = await r
    .multi()
    .hgetall(redisHashKey(key))
    .smembers(redisModelsKey(key, 'image'))
    .smembers(redisModelsKey(key, 'video'))
    .smembers(redisModelsKey(key, '3d'))
    .smembers(redisModelsKey(key, 'music'))
    .del(redisHashKey(key))
    .del(redisModelsKey(key, 'image'), redisModelsKey(key, 'video'), redisModelsKey(key, '3d'), redisModelsKey(key, 'music'))
    .srem(redisIndexKey(projectId), key)
    .exec()
  if (!results) return null
  const [, hashRes] = results[0] as [Error | null, Record<string, string>]
  const [, imageRes] = results[1] as [Error | null, string[]]
  const [, videoRes] = results[2] as [Error | null, string[]]
  const [, threeDRes] = results[3] as [Error | null, string[]]
  const [, musicRes] = results[4] as [Error | null, string[]]
  const session = parseSessionHash(hashRes, {
    image: imageRes || [],
    video: videoRes || [],
    threeD: threeDRes || [],
    music: musicRes || [],
  })
  // The workspace index cannot be cleared inside the MULTI above (its member is
  // the workspace the hash names, which is only known after reading it). The
  // index is validated against the hash on every read and expires on its own,
  // so a best-effort srem is enough.
  if (session?.workspaceId) {
    await r.srem(redisWorkspaceIndexKey(session.workspaceId), key).catch(() => {})
  }
  return session
}

async function popSessionRedis(
  r: NonNullable<ReturnType<typeof redisOrNull>>,
  projectId: string,
  chatSessionId?: string | null,
): Promise<BillingSession | null> {
  const key = sessionKey(projectId, chatSessionId)
  const found = await popSessionRedisAtKey(r, projectId, key)
  if (found) return found
  if (chatSessionId) {
    return popSessionRedisAtKey(r, projectId, projectId)
  }
  return null
}

// ─── Periodic orphan sweep (crash recovery) ────────────────────────────────
// Runs on every pod. The atomic pop inside `closeSession` (Redis MULTI, or
// the local Map's single-threaded delete) means a stale session can only
// ever be flushed once even if several pods' sweeps race on the same key —
// every loser simply finds nothing to close.

setInterval(() => {
  const now = Date.now()
  for (const [key, session] of sessions) {
    if (now - session.lastActivityAt > SESSION_TIMEOUT_MS) {
      console.warn(`[BillingSession] Flushing orphaned session for ${key} (${session.requestCount} requests, ${session.inputTokens + session.outputTokens} tokens, ${session.imageGenerationCount} images $${session.imageBilledUsd.toFixed(4)}, ${session.videoGenerationCount} videos $${session.videoBilledUsd.toFixed(4)})`)
      closeSession(session.projectId, { chatSessionId: session.chatSessionId ?? undefined }).catch(err =>
        console.error(`[BillingSession] Failed to flush orphaned session ${key}:`, err)
      )
    }
  }

  const r = redisOrNull()
  if (!r) return
  void withRedisTimeout(
    (async () => {
      let cursor = '0'
      do {
        const [next, keys]: [string, string[]] = await r.scan(cursor, 'MATCH', 'billing-session:*', 'COUNT', 200) as any
        cursor = next
        for (const fullKey of keys) {
          const lastActivityAtRaw = await r.hget(fullKey, 'lastActivityAt')
          if (!lastActivityAtRaw) continue
          if (now - Number(lastActivityAtRaw) <= SESSION_TIMEOUT_MS) continue
          const projectId = await r.hget(fullKey, 'projectId')
          if (!projectId) continue
          const chatSessionId = (await r.hget(fullKey, 'chatSessionId')) || undefined
          console.warn(`[BillingSession] Flushing orphaned Redis session ${fullKey}`)
          await closeSession(projectId, { chatSessionId }).catch(err =>
            console.error(`[BillingSession] Failed to flush orphaned Redis session ${fullKey}:`, err)
          )
        }
      } while (cursor !== '0')
    })(),
    // Background loop doing many round-trips against a potentially large
    // keyspace — give it a much longer budget than the per-request ops
    // above, but still bounded so a wedged client can't leak an
    // ever-growing pile of stuck sweep promises, one per tick forever.
    30_000,
  ).catch((err) => {
    console.warn('[BillingSession] Redis orphan sweep failed (will retry next tick):', (err as Error).message)
  })
}, 60_000)

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Open a billing session for a (project, chatSession) tuple. Subsequent AI
 * proxy calls for the same tuple will accumulate tokens here instead of
 * charging per-call.
 *
 * `chatSessionId` is optional for backwards compatibility — when omitted
 * the session is keyed by `projectId` alone and concurrent turns on the
 * same project will collide as before. Always pass it from new code paths.
 */
export async function openSession(
  projectId: string,
  workspaceId: string,
  userId: string,
  chatSessionId?: string | null,
): Promise<void> {
  const r = redisOrNull()
  if (r) {
    try {
      await withRedisTimeout(openSessionRedis(r, projectId, workspaceId, userId, chatSessionId))
      return
    } catch (err) {
      console.warn(`[BillingSession] Redis openSession failed, falling back to local map (cross-pod billing will break until Redis recovers):`, (err as Error).message)
    }
  }
  openSessionLocal(projectId, workspaceId, userId, chatSessionId)
}

/** Check if there's an active billing session for a (project, chatSession) tuple. */
export async function hasSession(projectId: string, chatSessionId?: string | null): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(hasSessionRedis(r, projectId, chatSessionId))
    } catch (err) {
      console.warn(`[BillingSession] Redis hasSession failed, checking local map:`, (err as Error).message)
    }
  }
  return hasSessionLocal(projectId, chatSessionId)
}

/**
 * Check whether a turn is currently in flight for `projectId` — i.e. a billing
 * session was opened for it and hasn't been closed yet.
 *
 * Used by the AI proxy's per-call usage pre-flight to avoid killing an
 * already-admitted message mid-generation: a chat turn is gated for usage once
 * at turn start (project-chat / workspace-chat), then makes up to
 * AGENT_MAX_ITERATIONS proxied LLM/image calls. Re-running the 402 pre-flight
 * on those intermediate calls would drop the run halfway. If a session is
 * open, the turn already passed the start gate, so we let it finish.
 *
 * Resolution order:
 *   1. The project keys (composite `(projectId, chatSessionId)`, then the
 *      legacy projectId-only key).
 *   2. Any open session belonging to `projectId` (Redis: an index Set kept
 *      for O(1) lookup; local: a scan). Covers header-less/sentinel callers
 *      where the runtime dropped the `x-chat-session-id` header (gateway
 *      `isRealChatSession === false`), so the keyed lookups miss even though
 *      a turn is genuinely in flight.
 *   3. Any open session belonging to `workspaceId` — a call whose token names
 *      no project (`'workspace'` / `ws_<id>` / another attached project's
 *      token) still runs inside the workspace's turn, and would otherwise be
 *      cut by the mid-turn 402 the moment the window ran out (SHO-746).
 */
export async function hasActiveSession(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(hasActiveSessionRedis(r, projectId, chatSessionId, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis hasActiveSession failed, checking local map:`, (err as Error).message)
    }
  }
  return hasActiveSessionLocal(projectId, chatSessionId, workspaceId)
}

/**
 * Accumulate token usage from an AI proxy call. Returns true if tokens were
 * accumulated against an active session, false if no session exists (caller
 * should charge per-call).
 *
 * Looks up the session via the composite `(projectId, chatSessionId)` key
 * when chatSessionId is supplied, falling back to the legacy projectId-only
 * key if the composite lookup misses (covers calls from older runtimes that
 * don't yet forward the chat-session header), and finally to the session
 * `workspaceId` opened for that chat session — the credential's project is not
 * always the project the turn anchored on (SHO-746). `projectId` may be null
 * for a sentinel-token call; the workspace hop is then the only lookup.
 */
export async function accumulateUsage(
  projectId: string | null,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number = 0,
  cacheWriteTokens: number = 0,
  chatSessionId?: string | null,
  reasoningTokens: number = 0,
  requestedModel?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(accumulateUsageRedis(r, projectId, model, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens, chatSessionId, requestedModel, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis accumulateUsage failed, falling back to local map:`, (err as Error).message)
    }
  }
  return accumulateUsageLocal(projectId, model, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens, chatSessionId, requestedModel, workspaceId)
}

/**
 * Accumulate image-generation USD from an AI proxy image call. Returns true
 * if accumulated against an active session, false if no session exists
 * (caller should charge per-call).
 */
export async function accumulateImageUsage(
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(accumulateImageUsageRedis(r, projectId, model, rawUsd, billedUsd, chatSessionId, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis accumulateImageUsage failed, falling back to local map:`, (err as Error).message)
    }
  }
  return accumulateImageUsageLocal(projectId, model, rawUsd, billedUsd, chatSessionId, workspaceId)
}

/**
 * Accumulate video-generation USD (charged when a job completes). Returns
 * true if accumulated against an active session, false if no session exists
 * (caller should charge per-call).
 */
export async function accumulateVideoUsage(
  projectId: string | null,
  model: string,
  seconds: number,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(accumulateVideoUsageRedis(r, projectId, model, seconds, rawUsd, billedUsd, chatSessionId, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis accumulateVideoUsage failed, falling back to local map:`, (err as Error).message)
    }
  }
  return accumulateVideoUsageLocal(projectId, model, seconds, rawUsd, billedUsd, chatSessionId, workspaceId)
}

/**
 * Accumulate music-generation USD (charged when a Lyria song comes back).
 * Returns true if accumulated against an active session, false if no session
 * exists (caller should charge per-call).
 */
export async function accumulateMusicUsage(
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(accumulateMusicUsageRedis(r, projectId, model, rawUsd, billedUsd, chatSessionId, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis accumulateMusicUsage failed, falling back to local map:`, (err as Error).message)
    }
  }
  return accumulateMusicUsageLocal(projectId, model, rawUsd, billedUsd, chatSessionId, workspaceId)
}

/**
 * Accumulate 3D-generation USD (charged when a Tripo task succeeds). Returns
 * true if accumulated against an active session, false if no session exists
 * (caller should charge per-call).
 */
export async function accumulate3dUsage(
  projectId: string | null,
  model: string,
  rawUsd: number,
  billedUsd: number,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(accumulate3dUsageRedis(r, projectId, model, rawUsd, billedUsd, chatSessionId, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis accumulate3dUsage failed, falling back to local map:`, (err as Error).message)
    }
  }
  return accumulate3dUsageLocal(projectId, model, rawUsd, billedUsd, chatSessionId, workspaceId)
}

/**
 * Billed USD an open turn has accumulated but not yet charged. 0 when no
 * session is open for the tuple.
 *
 * The AI proxy's media pre-flight adds this to a job's price: media generated
 * inside a chat turn is folded into the session and charged at close, so the
 * turn's own accumulated spend is already spoken for and must not be counted
 * as available balance for the next job.
 *
 * Resolved like `accumulateUsage` — the project keys, then the session the
 * workspace opened for the same chat session — so a media call inside a
 * sentinel-token turn sees the turn's pending spend instead of refusing
 * mid-build (SHO-746).
 */
export async function getPendingBilledUsd(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): Promise<number> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(getPendingBilledUsdRedis(r, projectId, chatSessionId, workspaceId))
    } catch (err) {
      console.warn(`[BillingSession] Redis getPendingBilledUsd failed, reading the local map:`, (err as Error).message)
    }
  }
  return getPendingBilledUsdLocal(projectId, chatSessionId, workspaceId)
}

export async function setQualitySignals(
  projectId: string,
  quality: BillingSessionQualitySignals,
  chatSessionId?: string | null,
): Promise<boolean> {
  const r = redisOrNull()
  if (r) {
    try {
      return await withRedisTimeout(setQualitySignalsRedis(r, projectId, quality, chatSessionId))
    } catch (err) {
      console.warn(`[BillingSession] Redis setQualitySignals failed, falling back to local map:`, (err as Error).message)
    }
  }
  return setQualitySignalsLocal(projectId, quality, chatSessionId)
}

/**
 * Close a billing session and charge USD based on total accumulated tokens.
 * Returns the marked-up USD charged (0 if no tokens or session not found).
 *
 * When `discardPartial: true`, the session is dropped WITHOUT charging the
 * user — but the provider spend is still recorded (a `refused`-source row with
 * `billedUsd` 0 and the real `rawUsd`, see `recordUnbilledUsageEvent`).
 * Callers use it on a stream that EOF'd before the runtime emitted its
 * terminal `data-turn-complete` marker where the auto-resuming-fetch client
 * reconnects and finishes the turn. Closing pops the session either way, so a
 * resumed leg accumulates into a fresh one and cannot double-count; chat paths
 * that own the whole turn therefore charge the partial instead of discarding
 * it (SHO-599).
 *
 * When `bookkeeping: true`, the close is internal session-map maintenance
 * rather than a turn ending, so a zero-token close does not emit a
 * failed-turn metric row.
 *
 * `fallbackUsage` — see the module docstring's "stream-usage fallback"
 * section. Only consulted when the accumulated session has zero tokens AND
 * zero image USD, and is ignored for `discardPartial`/`bookkeeping` closes
 * (a discarded partial must stay unbilled; the client will retry and finish
 * the turn, and double-counting it later would overcharge).
 */
export async function closeSession(
  projectId: string,
  options: {
    discardPartial?: boolean
    chatSessionId?: string | null
    bookkeeping?: boolean
    fallbackUsage?: BillingSessionFallbackUsage
  } = {},
): Promise<{ billedUsd: number; rawUsd: number; totalTokens: number }> {
  const key = sessionKey(projectId, options.chatSessionId)

  let session: BillingSession | null = null
  const r = redisOrNull()
  if (r) {
    try {
      session = await withRedisTimeout(popSessionRedis(r, projectId, options.chatSessionId))
    } catch (err) {
      console.warn(`[BillingSession] Redis closeSession failed, falling back to local map:`, (err as Error).message)
    }
  }
  if (!session) {
    session = popSessionLocal(projectId, options.chatSessionId)
  }

  if (!session) {
    return { billedUsd: 0, rawUsd: 0, totalTokens: 0 }
  }

  let totalTokens = session.inputTokens + session.cachedInputTokens + session.cacheWriteTokens + session.outputTokens
  let usedStreamFallback = false

  if (
    totalTokens === 0 &&
    session.imageBilledUsd === 0 &&
    session.videoBilledUsd === 0 &&
    session.threeDBilledUsd === 0 &&
    session.musicBilledUsd === 0 &&
    options.fallbackUsage &&
    !options.discardPartial &&
    !options.bookkeeping
  ) {
    const fb = options.fallbackUsage
    const fbInput = fb.inputTokens || 0
    const fbOutput = fb.outputTokens || 0
    const fbCachedInput = fb.cachedInputTokens || 0
    const fbCacheWrite = fb.cacheWriteTokens || 0
    const fbTotal = fbInput + fbOutput + fbCachedInput + fbCacheWrite
    if (fbTotal > 0) {
      session.inputTokens = fbInput
      session.outputTokens = fbOutput
      session.cachedInputTokens = fbCachedInput
      session.cacheWriteTokens = fbCacheWrite
      if (fb.model) session.model = fb.model
      totalTokens = fbTotal
      usedStreamFallback = true
      console.warn(
        `[BillingSession] Zero accumulated tokens for ${key} but the stream reported ${fbTotal} — ` +
        `using stream-reported usage instead of a false zero-token failure (likely cross-pod ` +
        `fragmentation during a Redis outage, or another accumulation gap; this is a canary — ` +
        `investigate if it fires often).`
      )
    }
  }

  if (totalTokens === 0 && session.imageBilledUsd === 0 && session.videoBilledUsd === 0 && session.threeDBilledUsd === 0 && session.musicBilledUsd === 0) {
    // Do not bill, but still record a metrics row so turns that die before
    // the LLM (pod unreachable, 402, stream abort with no tokens) are
    // countable. Skipping this made silent dropped turns invisible in
    // agent_cost_metrics.
    //
    // Two closes are deliberately silent:
    //   - `discardPartial` — the stream EOF'd before turn-complete, but the
    //     client reconnects and the turn finishes on a later request.
    //   - `bookkeeping` — session-map maintenance (an overwrite in
    //     `openSession`), not a turn ending at all.
    if (!options.discardPartial && !options.bookkeeping) {
      const durationMs = Date.now() - session.openedAt
      console.warn(
        `[BillingSession] Zero-token close for ${key} (turn died before LLM)` +
          `${session.chatSessionId ? ` chatSessionId=${session.chatSessionId}` : ''}`,
      )
      void recordAgentCostMetric({
        workspaceId: session.workspaceId,
        projectId: session.projectId,
        // NOT `main-chat`: the model never ran, so this must not land in the
        // per-model quality windows the recommendation gate reads, and must
        // not be attributed to an active A/B experiment for `main-chat`
        // (`maybeRecordExperimentRun` matches on agentType + model). A
        // distinct type keeps the failure countable without blaming a model
        // for an infrastructure fault. `session.model` is still recorded for
        // triage — it defaults to `sonnet` when the turn died pre-LLM.
        agentType: FAILED_TURN_AGENT_TYPE,
        model: session.model,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        toolCalls: 0,
        creditCost: 0,
        wallTimeMs: durationMs,
        success: false,
        hitMaxTurns: false,
        loopDetected: false,
        escalated: false,
        responseEmpty: true,
        metadata: {
          ...(session.chatSessionId ? { chatSessionId: session.chatSessionId } : {}),
          earlyFailure: true,
          reason: 'zero_tokens',
        },
      }).catch((err) => {
        console.warn('[BillingSession] Failed to record zero-token cost metric:', err?.message ?? err)
      })
    }
    return { billedUsd: 0, rawUsd: 0, totalTokens: 0 }
  }

  if (options.discardPartial) {
    console.log(
      `[BillingSession] Discarded partial session for ${key} ` +
      `(stream EOF'd before turn-complete) — ${session.inputTokens} in, ${session.outputTokens} out, ` +
      `${session.requestCount} request(s), ${session.imageGenerationCount} image(s) NOT charged.`
    )
    // Not charging the turn must not make the provider's spend invisible: the
    // tokens were really billed to us, so the turn gets a `refused`-source row
    // with `billedUsd` 0 and the real cost (SHO-599).
    const discardedTokenCost = calculateUsageCost(
      session.inputTokens, session.outputTokens, session.model,
      session.cachedInputTokens, session.cacheWriteTokens,
    )
    // A video that was actually billed is charged in its own
    // `ai_video_generation` row just below, so counting it here too would put
    // the same provider cost on two rows for one render. Only the video the
    // separate charge skips stays in this row (SHO-599 QA round 1).
    const videoChargedSeparately = session.videoBilledUsd > 0
    const discardedRawUsd = discardedTokenCost.rawUsd + session.imageRawUsd
      + (videoChargedSeparately ? 0 : session.videoRawUsd)
      + session.threeDRawUsd + session.musicRawUsd
    const discardedBilledUsd = discardedTokenCost.billedUsd + session.imageBilledUsd
      + (videoChargedSeparately ? 0 : session.videoBilledUsd)
      + session.threeDBilledUsd + session.musicBilledUsd
    if (discardedRawUsd > 0) {
      await billingService.recordUnbilledUsageEvent({
        workspaceId: session.workspaceId,
        projectId: session.projectId,
        memberId: session.userId,
        actionType: 'chat_message',
        rawUsd: discardedRawUsd,
        billedUsd: 0,
        actionMetadata: {
          model: session.model,
          inputTokens: session.inputTokens,
          outputTokens: session.outputTokens,
          cachedInputTokens: session.cachedInputTokens,
          cacheWriteTokens: session.cacheWriteTokens,
          requestCount: session.requestCount,
          discardedBilledUsd,
          ...(session.chatSessionId ? { chatSessionId: session.chatSessionId } : {}),
        },
      }, 'discarded_partial', { discardedPartialTurn: true })
    }
    // A finished video is not regenerated when the client retries the turn,
    // and it is too expensive to drop with the partial tokens.
    if (session.videoBilledUsd > 0) {
      await billingService.consumeUsage({
        workspaceId: session.workspaceId,
        projectId: session.projectId,
        memberId: session.userId,
        actionType: 'ai_video_generation',
        rawUsd: session.videoRawUsd,
        billedUsd: session.videoBilledUsd,
        actionMetadata: {
          videoGenerationCount: session.videoGenerationCount,
          videoSeconds: session.videoSeconds,
          rawUsd: session.videoRawUsd,
          discardedPartialTurn: true,
          ...(session.chatSessionId ? { chatSessionId: session.chatSessionId } : {}),
        },
      }).catch((err) => console.error(`[BillingSession] Failed to charge video usage for discarded ${key}:`, err))
      return { billedUsd: session.videoBilledUsd, rawUsd: session.videoRawUsd, totalTokens }
    }
    return { billedUsd: 0, rawUsd: 0, totalTokens }
  }

  // Bill on the *real* model id, not the collapsed `billingModel` bucket.
  // `calculateUsageCost` prefers a DB-defined model's own per-token pricing
  // (custom providers, admin-added models like "Hoshi 1.0" / mimo-v2.5) and
  // only falls back to the static family bucket for catalog models. Passing
  // `billingModel` here defeated that lookup and billed every DB model at the
  // `sonnet` bucket (the `getModelBillingModel` default for unknown ids).
  const tokenCost = calculateUsageCost(
    session.inputTokens, session.outputTokens, session.model,
    session.cachedInputTokens, session.cacheWriteTokens,
  )
  // Record the model the cost was actually priced as (the real id for a
  // DB-priced model), not the collapsed bucket — Hoshi is not Haiku.
  const billingModel = tokenCost.pricedAs ?? proxyModelToBillingModel(session.model)
  const rawUsd = tokenCost.rawUsd + session.imageRawUsd + session.videoRawUsd + session.threeDRawUsd + session.musicRawUsd
  const billedUsd = tokenCost.billedUsd + session.imageBilledUsd + session.videoBilledUsd + session.threeDBilledUsd + session.musicBilledUsd
  const durationMs = Date.now() - session.openedAt
  const finalQuality = session.quality

  // Always record cost metrics, even if billing fails (e.g. no subscription/credits).
  // Fire-and-forget so a slow analytics DB does not tax the chat close path.
  //
  // Pass `creditCost: 0` and let `recordAgentCostMetric` recompute from tokens
  // server-side. We could pass `billedUsd` here, but this path runs before any
  // markup adjustment is finalized — using the canonical token→cost catalog
  // keeps analytics consistent with the catalog displayed in the UI.
  void recordAgentCostMetric({
    workspaceId: session.workspaceId,
    projectId: session.projectId,
    agentType: 'main-chat',
    // Record the real model id so the analytics recompute path
    // (`calculateUsageCost`) honors DB-defined per-token pricing too,
    // keeping cost analytics consistent with the wallet debit above.
    model: session.model,
    inputTokens: session.inputTokens,
    outputTokens: session.outputTokens,
    cachedInputTokens: session.cachedInputTokens,
    cacheWriteTokens: session.cacheWriteTokens,
    toolCalls: session.requestCount,
    creditCost: 0,
    wallTimeMs: durationMs,
    success: finalQuality.success === true,
    hitMaxTurns: finalQuality.hitMaxTurns ?? false,
    loopDetected: finalQuality.loopDetected ?? false,
    escalated: finalQuality.escalated ?? false,
    responseEmpty: finalQuality.responseEmpty ?? false,
    metadata: (session.chatSessionId || usedStreamFallback)
      ? {
          ...(session.chatSessionId ? { chatSessionId: session.chatSessionId } : {}),
          ...(usedStreamFallback ? { usageSource: 'stream-fallback' } : {}),
        }
      : undefined,
  }).catch((err) => {
    console.warn('[BillingSession] Failed to record main-chat cost metric:', err?.message ?? err)
  })

  try {
    const result = await billingService.consumeUsage({
      workspaceId: session.workspaceId,
      projectId: session.projectId,
      memberId: session.userId,
      actionType: 'chat_message',
      rawUsd,
      billedUsd,
      // Shogo credit may pay for the model tokens of this turn, and only those:
      // the cap keeps it off any image/video/3D/music the turn generated, whose
      // own debits never opt in (SHO-572). The gate is the model the user
      // asked for — `requestedModel` — never the id a public alias (Hoshi)
      // resolved to; `session.model` is only the fallback for a caller whose
      // requests already carried the public name.
      shogoCreditModel: session.requestedModel ?? session.model,
      shogoCreditMaxUsd: tokenCost.billedUsd,
      actionMetadata: {
        inputTokens: session.inputTokens,
        cachedInputTokens: session.cachedInputTokens,
        cacheWriteTokens: session.cacheWriteTokens,
        outputTokens: session.outputTokens,
        reasoningTokens: session.reasoningTokens,
        totalTokens,
        model: session.model,
        billingModel,
        rawUsd,
        tokenRawUsd: tokenCost.rawUsd,
        tokenBilledUsd: tokenCost.billedUsd,
        requestCount: session.requestCount,
        imageGenerationCount: session.imageGenerationCount,
        imageRawUsd: session.imageRawUsd,
        imageBilledUsd: session.imageBilledUsd,
        imageModels: session.imageModels,
        // The first model of each kind is also recorded as a single field: the
        // Usage dashboard's grouped scan can only carry one model per group, and
        // an array cannot be summed (SHO-355).
        ...(session.imageModels[0] ? { imageModel: session.imageModels[0] } : {}),
        ...(session.videoGenerationCount > 0
          ? {
              videoGenerationCount: session.videoGenerationCount,
              videoSeconds: session.videoSeconds,
              videoRawUsd: session.videoRawUsd,
              videoBilledUsd: session.videoBilledUsd,
              videoModels: session.videoModels,
              ...(session.videoModels[0] ? { videoModel: session.videoModels[0] } : {}),
            }
          : {}),
        ...(session.threeDGenerationCount > 0
          ? {
              threeDGenerationCount: session.threeDGenerationCount,
              threeDRawUsd: session.threeDRawUsd,
              threeDBilledUsd: session.threeDBilledUsd,
              threeDModels: session.threeDModels,
              ...(session.threeDModels[0] ? { threeDModel: session.threeDModels[0] } : {}),
            }
          : {}),
        ...(session.musicGenerationCount > 0
          ? {
              musicGenerationCount: session.musicGenerationCount,
              musicRawUsd: session.musicRawUsd,
              musicBilledUsd: session.musicBilledUsd,
              musicModels: session.musicModels,
              ...(session.musicModels[0] ? { musicModel: session.musicModels[0] } : {}),
            }
          : {}),
        durationMs,
        ...(session.chatSessionId ? { chatSessionId: session.chatSessionId } : {}),
        ...(usedStreamFallback ? { usageSource: 'stream-fallback' } : {}),
      },
    })

    if (result.success) {
      console.log(
        `[BillingSession] Charged $${billedUsd.toFixed(4)} (raw $${rawUsd.toFixed(4)}) — ${session.inputTokens} in, ${session.cacheWriteTokens} cache-write, ${session.cachedInputTokens} cache-read, ${session.outputTokens} out (${totalTokens} total across ${session.requestCount} requests, model: ${billingModel}), ${session.imageGenerationCount} images $${session.imageBilledUsd.toFixed(4)}, ${session.videoGenerationCount} videos $${session.videoBilledUsd.toFixed(4)}, ${session.threeDGenerationCount} 3D models $${session.threeDBilledUsd.toFixed(4)}, ${session.musicGenerationCount} songs $${session.musicBilledUsd.toFixed(4)} — remaining included: $${result.remainingIncludedUsd?.toFixed(4)}`
      )
    } else {
      console.warn(`[BillingSession] Could not charge usage: ${result.error}`)
    }
  } catch (err) {
    // P2003 = FK violation on the UsageEvent insert, which here means the
    // project (or workspace) was deleted before the session closed. There is
    // nothing to charge and nothing to fix, so don't log it as an error with a
    // full Prisma stack — that noise is what a single project delete produced.
    if ((err as any)?.code === 'P2003') {
      console.warn(`[BillingSession] Skipping usage charge for ${key}: project/workspace no longer exists`)
    } else {
      console.error(`[BillingSession] Failed to charge usage for ${key}:`, err)
    }
  }

  return { billedUsd, rawUsd, totalTokens }
}
