// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'

/**
 * Unit coverage for `recordUsage`'s internal / non-billable branch — the
 * mechanism that lets server-initiated title generation be recorded for ADMIN
 * cost-tracking WITHOUT billing the user or surfacing in the user's usage log.
 *
 *   bun test apps/api/src/__tests__/ai-proxy-internal-usage.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY

const createdEvents: any[] = []
const consumeUsageCalls: any[] = []

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    usageEvent: {
      create: async (args: any) => {
        createdEvents.push(args.data)
        return args.data
      },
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
  getSubscription: async () => null,
  getUsageWallet: async () => null,
  syncFromStripe: async () => ({}),
  allocateMonthlyIncluded: async () => ({}),
}))

// No open billing session — force the immediate-charge path for the billable case.
mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => null,
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => false,
  accumulateImageUsage: () => {},
  setQualitySignals: () => false,
  closeSession: async () => null,
}))

// The metering seat is the person the request acts for (SHO-417), stamped on
// the token payload — not an in-memory "last person who chatted here" guess.

const { recordUsage, resolveInternalUsage } = await import('../routes/ai-proxy')

const PROXY_JWT_PAYLOAD = {
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  userId: 'user-1',
  type: 'ai-proxy' as const,
  authKind: 'proxy-jwt' as const,
  iat: 0,
  exp: 0,
}

beforeEach(() => {
  createdEvents.length = 0
  consumeUsageCalls.length = 0
})

describe('recordUsage — internal (non-billable) title generation', () => {
  test('records a $0 admin event under the given actionType and does NOT bill', async () => {
    await recordUsage(PROXY_JWT_PAYLOAD, 'claude-haiku-4-5', 1000, 200, 0, 0, null, {
      actionType: 'title_generation',
    })

    expect(consumeUsageCalls.length).toBe(0)
    expect(createdEvents.length).toBe(1)
    const ev = createdEvents[0]
    expect(ev.actionType).toBe('title_generation')
    expect(ev.billedUsd).toBe(0)
    expect(ev.workspaceId).toBe('ws-1')
    expect(ev.memberId).toBe('user-1')
    // Real cost is captured for admin tracking even though the user is billed $0.
    expect(typeof ev.rawUsd).toBe('number')
    expect((ev.actionMetadata as any).internal).toBe(true)
    expect((ev.actionMetadata as any).billable).toBe(false)
  })

  test('skips recording entirely when there are zero tokens', async () => {
    await recordUsage(PROXY_JWT_PAYLOAD, 'claude-haiku-4-5', 0, 0, 0, 0, null, {
      actionType: 'title_generation',
    })
    expect(createdEvents.length).toBe(0)
    expect(consumeUsageCalls.length).toBe(0)
  })
})

describe('recordUsage — normal (billable) path is unaffected', () => {
  test('bills via consumeUsage when no internal tag is passed', async () => {
    await recordUsage(PROXY_JWT_PAYLOAD, 'claude-haiku-4-5', 1000, 200, 0, 0, null)
    expect(consumeUsageCalls.length).toBe(1)
    expect(consumeUsageCalls[0].actionType).toBe('ai_proxy_completion')
  })
})

describe("resolveInternalUsage — only the API server's own token may skip billing", () => {
  const tagged = (tag = 'title_generation') => ({
    req: { header: (name: string) => (name.toLowerCase() === 'x-shogo-usage-tag' ? tag : undefined) },
  })
  const SYSTEM_PAYLOAD = { ...PROXY_JWT_PAYLOAD, projectId: 'system', workspaceId: 'system', userId: undefined }

  test('the server token (system/system proxy JWT) with an allow-listed tag is internal', () => {
    expect(resolveInternalUsage(tagged(), SYSTEM_PAYLOAD)).toEqual({ actionType: 'title_generation' })
    expect(resolveInternalUsage(tagged('learn_coach'), SYSTEM_PAYLOAD)).toEqual({ actionType: 'learn_coach' })
  })

  test('a pod / minted project proxy JWT carrying the header is billed, not internal', () => {
    expect(resolveInternalUsage(tagged(), PROXY_JWT_PAYLOAD)).toBeNull()
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, userId: undefined })).toBeNull()
  })

  test('a workspace runtime token (workspace sentinel) carrying the header is billed', () => {
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, projectId: 'workspace' })).toBeNull()
  })

  test('only one of the two sentinels is not enough', () => {
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, projectId: 'system' })).toBeNull()
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, workspaceId: 'system' })).toBeNull()
  })

  test('api-key and runtime auth kinds never qualify, even with system ids', () => {
    expect(resolveInternalUsage(tagged(), { ...SYSTEM_PAYLOAD, authKind: 'api-key' as any })).toBeNull()
    expect(resolveInternalUsage(tagged(), { ...SYSTEM_PAYLOAD, authKind: 'runtime' as any })).toBeNull()
  })

  test('an unknown tag on the server token is ignored', () => {
    expect(resolveInternalUsage(tagged('free_please'), SYSTEM_PAYLOAD)).toBeNull()
  })
})
