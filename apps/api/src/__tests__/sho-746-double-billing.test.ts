// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-746 — a chat turn was billed twice when the runtime's proxy calls
 * carried no real project id.
 *
 * `recordUsage` resolved the turn's billing session from the credential's own
 * `projectId`, so a `'workspace'` sentinel token (a workspace runtime minted
 * before any project was attached), another attached project's token, or a
 * `ws_<workspaceId>` key never found the session that `workspace-chat` opened
 * on the turn's anchor project. Those calls debited per call, and the close
 * then billed the same tokens again from the stream's own usage, because the
 * accumulator it read was empty.
 *
 * The fix resolves the session by `(workspaceId, chatSessionId)` as well as
 * `(projectId, chatSessionId)`. These tests pin each acceptance criterion,
 * driving `recordUsage` / `isTurnInFlight` against the real billing-session
 * module (only the ledger and analytics writers are mocked) so the whole path
 * — proxy call, accumulate, close — is exercised end to end.
 *
 *   bun test apps/api/src/__tests__/sho-746-double-billing.test.ts
 */

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

// Cloud mode: the runtime seam must load the real cloud billing-session module
// so these tests exercise the accumulator the proxy actually writes through.
delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY

const consumeUsageCalls: any[] = []

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    usageEvent: {
      create: async (args: any) => args.data,
    },
  },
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

mock.module('../services/cost-analytics.service', () => ({
  recordAgentCostMetric: async () => {},
}))

mock.module('../lib/project-user-context', () => ({
  getProjectUser: () => undefined,
}))

const { recordUsage, isTurnInFlight } = await import('../routes/ai-proxy')
const { openSession, closeSession, accumulateUsage, hasActiveSession, getPendingBilledUsd } =
  await import('../lib/proxy-billing-session')
const { calculateUsageCost } = await import('../lib/usage-cost')

const ANCHOR_PROJECT = 'proj-anchor-746'
const WORKSPACE = 'ws-746'
const USER = 'user-746'
const MODEL = 'claude-haiku-4-5'

/** A workspace runtime's fallback token: no real Project row behind it. */
function sentinelPayload(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'workspace',
    workspaceId: WORKSPACE,
    userId: USER,
    type: 'ai-proxy' as const,
    authKind: 'proxy-jwt' as const,
    iat: 0,
    exp: 0,
    ...overrides,
  }
}

/** Minimal Hono-context stand-in for the header reads the gate does. */
function ctx(headers: Record<string, string> = {}) {
  const lowered: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v
  return { req: { header: (name: string) => lowered[name.toLowerCase()] ?? null } }
}

beforeEach(() => {
  consumeUsageCalls.length = 0
})

describe('SHO-746 — one debit per turn', () => {
  test('AC1: a sentinel-token call accumulates into the turn and the close bills it once', async () => {
    const chat = 'chat-ac1'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    // The runtime's own LLM call, carrying only the 'workspace' sentinel.
    await recordUsage(sentinelPayload(), MODEL, 1000, 200, 0, 0, chat)
    // Nothing was debited per call: the tokens went into the turn's session.
    expect(consumeUsageCalls.length).toBe(0)

    const { billedUsd, totalTokens } = await closeSession(ANCHOR_PROJECT, {
      chatSessionId: chat,
      fallbackUsage: { model: MODEL, inputTokens: 1000, outputTokens: 200 },
    })

    // Exactly one debit, for the accumulated tokens priced once…
    expect(consumeUsageCalls.length).toBe(1)
    expect(totalTokens).toBe(1200)
    const expected = calculateUsageCost(1000, 200, MODEL)
    expect(billedUsd).toBeCloseTo(expected.billedUsd, 10)
    expect(consumeUsageCalls[0].billedUsd).toBeCloseTo(expected.billedUsd, 10)
    expect(consumeUsageCalls[0].actionMetadata.inputTokens).toBe(1000)
    expect(consumeUsageCalls[0].actionMetadata.outputTokens).toBe(200)
    // …and not the stream's fallback numbers on top of it.
    expect(consumeUsageCalls[0].actionMetadata.usageSource).toBeUndefined()
  })

  test('AC1: a call carrying another attached project’s token folds into the same turn', async () => {
    const chat = 'chat-ac1-other-project'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    // A real project token, but not the project the turn anchored on.
    await recordUsage(sentinelPayload({ projectId: 'proj-other-attached' }), MODEL, 1000, 200, 0, 0, chat)
    expect(consumeUsageCalls.length).toBe(0)

    const { billedUsd } = await closeSession(ANCHOR_PROJECT, {
      chatSessionId: chat,
      fallbackUsage: { model: MODEL, inputTokens: 1000, outputTokens: 200 },
    })

    expect(consumeUsageCalls.length).toBe(1)
    expect(billedUsd).toBeCloseTo(calculateUsageCost(1000, 200, MODEL).billedUsd, 10)
    expect(consumeUsageCalls[0].actionMetadata.usageSource).toBeUndefined()
  })

  test('AC2: with no session for the turn the call is still debited per call', async () => {
    // A direct SDK call: no chat turn is open in this workspace at all.
    await recordUsage(sentinelPayload(), MODEL, 500, 100, 0, 0, 'chat-no-session')

    expect(consumeUsageCalls.length).toBe(1)
    expect(consumeUsageCalls[0].actionType).toBe('ai_proxy_completion')
    expect(consumeUsageCalls[0].billedUsd).toBeCloseTo(calculateUsageCost(500, 100, MODEL).billedUsd, 10)
  })

  test('AC2: a call for a different chat session is not folded into the open turn', async () => {
    const chat = 'chat-ac2-open'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    await recordUsage(sentinelPayload(), MODEL, 500, 100, 0, 0, 'chat-ac2-other')

    expect(consumeUsageCalls.length).toBe(1)
    expect(consumeUsageCalls[0].actionType).toBe('ai_proxy_completion')

    // The open turn is untouched and charges nothing.
    const closed = await closeSession(ANCHOR_PROJECT, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(0)
    expect(consumeUsageCalls.length).toBe(1)
  })

  test('AC3: a sentinel-token call inside an open turn is in flight, so no mid-turn 402', async () => {
    const chat = 'chat-ac3'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    expect(await isTurnInFlight(ctx({ 'x-chat-session-id': chat }), sentinelPayload())).toBe(true)
    // The same call with no project id the session could be keyed on, and no
    // header — still in flight, because the workspace has a turn open.
    expect(await isTurnInFlight(ctx(), sentinelPayload())).toBe(true)
    // A different workspace is a different tenant: no turn in flight there.
    expect(await isTurnInFlight(ctx({ 'x-chat-session-id': chat }), sentinelPayload({ workspaceId: 'ws-other' }))).toBe(false)

    await closeSession(ANCHOR_PROJECT, { chatSessionId: chat })
    expect(await isTurnInFlight(ctx({ 'x-chat-session-id': chat }), sentinelPayload())).toBe(false)
  })

  test('AC4: the stream fallback still bills a turn that accumulated nothing', async () => {
    const chat = 'chat-ac4'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    const { billedUsd, totalTokens } = await closeSession(ANCHOR_PROJECT, {
      chatSessionId: chat,
      fallbackUsage: { model: MODEL, inputTokens: 900, outputTokens: 100 },
    })

    expect(totalTokens).toBe(1000)
    expect(consumeUsageCalls.length).toBe(1)
    expect(billedUsd).toBeCloseTo(calculateUsageCost(900, 100, MODEL).billedUsd, 10)
    expect(consumeUsageCalls[0].actionMetadata.usageSource).toBe('stream-fallback')
  })

  test('AC5: the same chat session in another workspace is never folded across tenants', async () => {
    const chat = 'chat-ac5'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    // Same chatSessionId, a different workspace's token.
    await recordUsage(sentinelPayload({ workspaceId: 'ws-someone-else' }), MODEL, 1000, 200, 0, 0, chat)

    // Per-call debit, on its own workspace…
    expect(consumeUsageCalls.length).toBe(1)
    expect(consumeUsageCalls[0].workspaceId).toBe('ws-someone-else')
    expect(consumeUsageCalls[0].actionType).toBe('ai_proxy_completion')

    // …and the other workspace's turn is left exactly as it was.
    const closed = await closeSession(ANCHOR_PROJECT, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(0)
    expect(consumeUsageCalls.length).toBe(1)
  })
})

describe('SHO-746 — the accumulator’s own resolution', () => {
  test('accumulateUsage finds the turn session from the workspace when the project cannot', async () => {
    const chat = 'chat-acc-workspace'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)

    expect(await accumulateUsage(null, MODEL, 100, 50, 0, 0, chat, 0, null, WORKSPACE)).toBe(true)
    expect(await accumulateUsage('proj-other', MODEL, 100, 50, 0, 0, chat, 0, null, WORKSPACE)).toBe(true)
    // Without the workspace there is nothing to resolve — no phantom session.
    expect(await accumulateUsage(null, MODEL, 100, 50, 0, 0, 'chat-unknown', 0, null, WORKSPACE)).toBe(false)

    const closed = await closeSession(ANCHOR_PROJECT, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(300)
  })

  test('hasActiveSession and getPendingBilledUsd resolve the same way', async () => {
    const chat = 'chat-lookups'
    await openSession(ANCHOR_PROJECT, WORKSPACE, USER, chat)
    await accumulateUsage(null, MODEL, 1_000_000, 100_000, 0, 0, chat, 0, null, WORKSPACE)

    expect(await hasActiveSession(null, chat, WORKSPACE)).toBe(true)
    expect(await hasActiveSession(null, chat, 'ws-other')).toBe(false)
    expect(await getPendingBilledUsd(null, chat, WORKSPACE)).toBeGreaterThan(0)
    expect(await getPendingBilledUsd(null, chat, 'ws-other')).toBe(0)

    await closeSession(ANCHOR_PROJECT, { chatSessionId: chat })
  })
})
