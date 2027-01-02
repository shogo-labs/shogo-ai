// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-746 — the workspace hop through a **real Redis**, which is the only place
 * production resolves a turn's billing session from.
 *
 * `sho-746-double-billing.test.ts` exercises the in-process map. Production runs
 * the Redis branch instead: `openSession` writes a `billing-ws:<workspaceId>`
 * index set, `popSessionRedisAtKey` clears it, and every lookup tries the
 * project keys first and only then walks that index (matching on
 * `chatSessionId` so a header-less call is never folded into an unrelated
 * turn). None of that code runs without a server, so this file is opt-in
 * locally and required in CI (the workflow sets `CI_REQUIRE_REDIS=1` plus a
 * Redis service):
 *
 *   TEST_REDIS_URL=redis://localhost:6379 bun test proxy-billing-session-workspace-index.redis
 *
 * Keys are scoped to ids generated per run and removed in `afterAll` — this
 * shares one Redis with the placement-registry suites, so nothing here may
 * FLUSHDB.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import Redis from 'ioredis'

const url = process.env.TEST_REDIS_URL
if (!url && process.env.CI_REQUIRE_REDIS === '1') {
  throw new Error(
    'CI_REQUIRE_REDIS=1 but TEST_REDIS_URL is not set: the billing session workspace index would go untested. ' +
      'Add a redis service to the test job.',
  )
}
if (url) process.env.REDIS_URL = url
delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY

const WS = `ws-sho746-${crypto.randomUUID().slice(0, 8)}`
const OTHER_WS = `ws-sho746-other-${crypto.randomUUID().slice(0, 8)}`
const ANCHOR = `proj-sho746-anchor-${crypto.randomUUID().slice(0, 8)}`
const USER = `user-sho746-${crypto.randomUUID().slice(0, 8)}`
const MODEL = 'claude-haiku-4-5'

const consumeUsageCalls: any[] = []

const { withPrismaExports } = await import('./helpers/prisma-mock-exports')
const { mock } = await import('bun:test')

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: { usageEvent: { create: async (args: any) => args.data } },
}))
mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  hasAdvancedModelAccess: async () => true,
  consumeUsage: async (params: any) => {
    consumeUsageCalls.push(params)
    return { success: true, remainingIncludedUsd: 100 }
  },
  recordUnbilledUsageEvent: async () => {},
  resolveBillingWorkspaceId: async (workspaceId: string) => workspaceId,
  getSubscription: async () => null,
  getUsageWallet: async () => null,
  syncFromStripe: async () => ({}),
  allocateMonthlyIncluded: async () => ({}),
}))
mock.module('../services/cost-analytics.service', () => ({ recordAgentCostMetric: async () => {} }))
mock.module('../lib/project-user-context', () => ({ getProjectUser: () => undefined }))

const { recordUsage, isTurnInFlight } = await import('../routes/ai-proxy')
const { openSession, closeSession, accumulateUsage, hasActiveSession, getPendingBilledUsd } =
  await import('../lib/proxy-billing-session')
const { getSharedRedis, initTunnelRedis, shutdownTunnelRedis } = await import('../lib/tunnel-redis')
const { calculateUsageCost } = await import('../lib/usage-cost')

const raw = url ? new Redis(url) : null
if (url) await initTunnelRedis()
const r = getSharedRedis()

const hashKey = (key: string) => `billing-session:${key}`
const projectIndex = (projectId: string) => `billing-session-index:${projectId}`
const workspaceIndex = (workspaceId: string) => `billing-ws:${workspaceId}`

/** A workspace runtime's fallback token: no real Project row behind it. */
function sentinelPayload(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'workspace',
    workspaceId: WS,
    userId: USER,
    type: 'ai-proxy' as const,
    authKind: 'proxy-jwt' as const,
    iat: 0,
    exp: 0,
    ...overrides,
  } as any
}

function ctx(headers: Record<string, string> = {}) {
  const lowered: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v
  return { req: { header: (name: string) => lowered[name.toLowerCase()] ?? null } } as any
}

afterAll(async () => {
  if (r) {
    const keys = [
      ...(await raw!.keys(`billing-session:*${ANCHOR}*`)),
      ...(await raw!.keys(`billing-session-models:*${ANCHOR}*`)),
      ...(await raw!.keys(`billing-session:*${WS}*`)),
      projectIndex(ANCHOR),
      workspaceIndex(WS),
      workspaceIndex(OTHER_WS),
    ]
    if (keys.length) await raw!.del(...keys)
  }
  raw?.disconnect()
  await shutdownTunnelRedis().catch(() => {})
})

describe.skipIf(!url)('SHO-746 — the billing session workspace index over Redis', () => {
  test('openSession indexes the turn by workspace, and the close clears it', async () => {
    const chat = `chat-r-index-${crypto.randomUUID().slice(0, 6)}`
    await openSession(ANCHOR, WS, USER, chat)

    // Both indexes name the turn's composite key…
    expect(await raw!.smembers(workspaceIndex(WS))).toEqual([`${ANCHOR}:${chat}`])
    expect(await raw!.smembers(projectIndex(ANCHOR))).toEqual([`${ANCHOR}:${chat}`])
    // …and the hash carries the chat session the workspace hop matches on.
    expect(await raw!.hget(hashKey(`${ANCHOR}:${chat}`), 'chatSessionId')).toBe(chat)

    await closeSession(ANCHOR, { chatSessionId: chat })

    expect(await raw!.smembers(workspaceIndex(WS))).toEqual([])
    expect(await raw!.smembers(projectIndex(ANCHOR))).toEqual([])
    expect(await raw!.exists(hashKey(`${ANCHOR}:${chat}`))).toBe(0)
  })

  test('a sentinel-token call accumulates into the turn and the close bills it once', async () => {
    const chat = `chat-r-ac1-${crypto.randomUUID().slice(0, 6)}`
    await openSession(ANCHOR, WS, USER, chat)

    consumeUsageCalls.length = 0
    await recordUsage(sentinelPayload(), MODEL, 1000, 200, 0, 0, chat)
    expect(consumeUsageCalls.length).toBe(0)

    // The mid-turn gate and the media pre-flight see the same session.
    expect(await isTurnInFlight(ctx({ 'x-chat-session-id': chat }), sentinelPayload())).toBe(true)
    expect(await getPendingBilledUsd(null, chat, WS)).toBeGreaterThan(0)

    const { billedUsd, totalTokens } = await closeSession(ANCHOR, {
      chatSessionId: chat,
      fallbackUsage: { model: MODEL, inputTokens: 1000, outputTokens: 200 },
    })

    expect(totalTokens).toBe(1200)
    expect(consumeUsageCalls.length).toBe(1)
    expect(billedUsd).toBeCloseTo(calculateUsageCost(1000, 200, MODEL).billedUsd, 10)
    // Never the stream fallback on top of the accumulated tokens.
    expect(consumeUsageCalls[0].actionMetadata.usageSource).toBeUndefined()
  })

  test('the workspace hop still requires the chat session to match', async () => {
    const chat = `chat-r-match-${crypto.randomUUID().slice(0, 6)}`
    await openSession(ANCHOR, WS, USER, chat)

    // Same workspace, another chat: no fold, and no phantom session.
    expect(await accumulateUsage(null, MODEL, 10, 5, 0, 0, `${chat}-other`, 0, null, WS)).toBe(false)
    // A header-less call only matches a session that itself has no chat id.
    expect(await accumulateUsage(null, MODEL, 10, 5, 0, 0, null, 0, null, WS)).toBe(false)
    // The right chat session does fold.
    expect(await accumulateUsage(null, MODEL, 10, 5, 0, 0, chat, 0, null, WS)).toBe(true)

    const closed = await closeSession(ANCHOR, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(15)
  })

  test('another workspace never folds into this turn', async () => {
    const chat = `chat-r-tenant-${crypto.randomUUID().slice(0, 6)}`
    await openSession(ANCHOR, WS, USER, chat)

    expect(await accumulateUsage(null, MODEL, 10, 5, 0, 0, chat, 0, null, OTHER_WS)).toBe(false)
    expect(await hasActiveSession(null, chat, OTHER_WS)).toBe(false)
    expect(await getPendingBilledUsd(null, chat, OTHER_WS)).toBe(0)

    const closed = await closeSession(ANCHOR, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(0)
  })

  test('the stream fallback still bills a turn that accumulated nothing', async () => {
    const chat = `chat-r-fallback-${crypto.randomUUID().slice(0, 6)}`
    await openSession(ANCHOR, WS, USER, chat)

    consumeUsageCalls.length = 0
    const { totalTokens } = await closeSession(ANCHOR, {
      chatSessionId: chat,
      fallbackUsage: { model: MODEL, inputTokens: 900, outputTokens: 100 },
    })

    expect(totalTokens).toBe(1000)
    expect(consumeUsageCalls.length).toBe(1)
    expect(consumeUsageCalls[0].actionMetadata.usageSource).toBe('stream-fallback')
  })
})
