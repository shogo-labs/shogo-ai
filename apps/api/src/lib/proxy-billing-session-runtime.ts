// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Local-safe billing-session seam for project/workspace chat.
 *
 * Chat still calls the same lifecycle hooks, but desktop has no Redis-backed
 * cloud billing ledger. Cloud mode dynamically loads the full implementation.
 *
 * The local implementation is typed against the real module (type-only
 * import, erased at build time) so its return shapes cannot drift from what
 * callers read. Without a session, the AI proxy records usage per call
 * instead of per turn — local usage is never billed either way.
 *
 * Except with Shogo Cloud forwarding: then the local AI proxy relays every
 * call to cloud and records nothing, so the turn's stream-reported usage
 * (`fallbackUsage` / `recordTurnUsage`) is the only local record of it.
 *
 * Without forwarding, the local AI proxy accumulates each call into the open
 * turn and the close records one `chat_message` usage event plus one
 * `main-chat` cost-analytics row, mirroring the cloud session close.
 */
import type * as CloudBillingSessionModule from './proxy-billing-session'
import type { BillingSessionFallbackUsage, BillingSessionQualitySignals } from './proxy-billing-session'
import { isShogoCloudForwarding } from './cloud-forwarding'
import type { LocalTurnUsage } from './local-turn-usage'

const recordLocalTurnUsage = async (turn: LocalTurnUsage) =>
  (await import('./local-turn-usage')).recordLocalTurnUsage(turn)

type CloudBillingSession = typeof CloudBillingSessionModule
type BillingSessionSeam = Pick<
  CloudBillingSession,
  | 'openSession'
  | 'closeSession'
  | 'hasSession'
  | 'hasActiveSession'
  | 'accumulateUsage'
  | 'accumulateImageUsage'
  | 'accumulateVideoUsage'
  | 'accumulate3dUsage'
  | 'accumulateMusicUsage'
  | 'getPendingBilledUsd'
  | 'setQualitySignals'
>

let cloud: CloudBillingSession | null = null
if (process.env.SHOGO_LOCAL_MODE !== 'true') {
  cloud = await import('./proxy-billing-session')
}

const EMPTY_RESULT = { billedUsd: 0, rawUsd: 0, totalTokens: 0 }

/** Who a local turn belongs to, kept only so its close can attribute stream-reported usage. */
interface LocalTurn {
  workspaceId: string
  userId: string
  chatSessionId: string | null
  openedAt: number
  quality: BillingSessionQualitySignals
  usage: Required<BillingSessionFallbackUsage>
  requestCount: number
}
const localTurns = new Map<string, LocalTurn>()
const turnKey = (projectId: string | null, chatSessionId?: string | null) => `${projectId ?? ''}:${chatSessionId ?? ''}`

/**
 * Composite key first, then the projectId-only key, then — when the call's
 * token names no project the turn was opened on (a sentinel, or another
 * attached project's token) — the turn this workspace opened for the same chat
 * session. Mirrors the cloud module's lookup (SHO-746).
 */
function lookupLocalTurn(
  projectId: string | null,
  chatSessionId?: string | null,
  workspaceId?: string | null,
): LocalTurn | undefined {
  const projectKeys = projectId
    ? (chatSessionId ? [turnKey(projectId, chatSessionId), turnKey(projectId)] : [turnKey(projectId)])
    : []
  for (const key of projectKeys) {
    const turn = localTurns.get(key)
    if (turn) return turn
  }
  if (!workspaceId) return undefined
  for (const turn of localTurns.values()) {
    if (turn.workspaceId !== workspaceId) continue
    if (turn.chatSessionId === (chatSessionId ?? null)) return turn
  }
  return undefined
}

export const localBillingSession: BillingSessionSeam = {
  openSession: async (projectId, workspaceId, userId, chatSessionId) => {
    localTurns.set(turnKey(projectId, chatSessionId), {
      workspaceId,
      userId,
      chatSessionId: chatSessionId ?? null,
      openedAt: Date.now(),
      quality: {},
      usage: { model: 'sonnet', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
      requestCount: 0,
    })
  },
  closeSession: async (projectId, options = {}) => {
    const key = turnKey(projectId, options.chatSessionId)
    const turn = localTurns.get(key)
    localTurns.delete(key)
    if (!turn) return EMPTY_RESULT
    const { usage, requestCount, ...owner } = turn
    const base = { ...owner, projectId, chatSessionId: options.chatSessionId }
    if (!isShogoCloudForwarding()) {
      // Local usage is never billed, so a discarded partial still records the
      // provider spend it already incurred.
      if (requestCount === 0) return EMPTY_RESULT
      return recordLocalTurnUsage({ ...base, usage, requestCount, usageSource: 'local-proxy' })
    }
    if (!options.fallbackUsage || options.discardPartial || options.bookkeeping) return EMPTY_RESULT
    return recordLocalTurnUsage({ ...base, usage: options.fallbackUsage })
  },
  hasSession: async () => false,
  hasActiveSession: async () => false,
  accumulateUsage: async (projectId, model, inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteTokens = 0, chatSessionId, _reasoningTokens, _requestedModel, workspaceId) => {
    if (isShogoCloudForwarding()) return false
    const turn = lookupLocalTurn(projectId, chatSessionId, workspaceId)
    if (!turn) return false
    turn.usage.model = model
    turn.usage.inputTokens += inputTokens
    turn.usage.outputTokens += outputTokens
    turn.usage.cachedInputTokens += cachedInputTokens
    turn.usage.cacheWriteTokens += cacheWriteTokens
    turn.requestCount += 1
    return true
  },
  accumulateImageUsage: async () => false,
  accumulateVideoUsage: async () => false,
  accumulate3dUsage: async () => false,
  accumulateMusicUsage: async () => false,
  // Desktop has no wallet, so nothing is pending: the media pre-flight's
  // pending-turn term is zero and local media is never billed at all.
  getPendingBilledUsd: async () => 0,
  setQualitySignals: async (projectId, quality, chatSessionId) => {
    const turn = lookupLocalTurn(projectId, chatSessionId)
    if (!turn) return false
    turn.quality = { ...turn.quality, ...quality }
    return true
  },
}

// Looked up per call so tests that `mock.module()` the cloud module still reach the mock.
const session = (): BillingSessionSeam => cloud ?? localBillingSession

export const openSession: BillingSessionSeam['openSession'] = (...args) => session().openSession(...args)
export const closeSession: BillingSessionSeam['closeSession'] = (...args) => session().closeSession(...args)
export const hasSession: BillingSessionSeam['hasSession'] = (...args) => session().hasSession(...args)
export const hasActiveSession: BillingSessionSeam['hasActiveSession'] = (...args) =>
  session().hasActiveSession(...args)
export const accumulateUsage: BillingSessionSeam['accumulateUsage'] = (...args) =>
  session().accumulateUsage(...args)
export const accumulateImageUsage: BillingSessionSeam['accumulateImageUsage'] = (...args) =>
  session().accumulateImageUsage(...args)
// Partial `mock.module()` stubs of the cloud module may predate video billing.
export const accumulateVideoUsage: BillingSessionSeam['accumulateVideoUsage'] = (...args) =>
  (session().accumulateVideoUsage ?? localBillingSession.accumulateVideoUsage)(...args)
// Same for 3D: a stub written before SHO-13 need not carry it.
export const accumulate3dUsage: BillingSessionSeam['accumulate3dUsage'] = (...args) =>
  (session().accumulate3dUsage ?? localBillingSession.accumulate3dUsage)(...args)
// Same for music: a stub written before SHO-216 need not carry it.
export const accumulateMusicUsage: BillingSessionSeam['accumulateMusicUsage'] = (...args) =>
  (session().accumulateMusicUsage ?? localBillingSession.accumulateMusicUsage)(...args)
export const setQualitySignals: BillingSessionSeam['setQualitySignals'] = (...args) =>
  session().setQualitySignals(...args)
export const getPendingBilledUsd: BillingSessionSeam['getPendingBilledUsd'] = (...args) =>
  // A partial `mock.module()` stub of the cloud module need not carry the
  // pending-USD read; treat a missing one as "nothing pending".
  (session().getPendingBilledUsd ?? localBillingSession.getPendingBilledUsd)(...args)

/**
 * Records a turn that had no anchor project (so no billing session) from its
 * stream-reported usage. A no-op in cloud, where the AI proxy already records
 * each call of an unanchored turn, and on desktop unless cloud forwarding is
 * on, where the local AI proxy does the same.
 */
export async function recordTurnUsage(turn: Omit<LocalTurnUsage, 'projectId'>): Promise<typeof EMPTY_RESULT> {
  if (cloud || !isShogoCloudForwarding()) return EMPTY_RESULT
  return recordLocalTurnUsage({ ...turn, projectId: null })
}
