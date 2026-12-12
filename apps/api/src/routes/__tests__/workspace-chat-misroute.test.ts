// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A chat POST that lands on a runtime which is not this chat's must be
 * re-resolved once and retried, and must never reach the browser as an auth
 * failure (SHO-699, §D / AC10).
 *
 * The 2026-12-11 incident: a forward was freed while its VM still ran, the port
 * was handed to another project, and workspace chat spent 41 seconds retrying
 * the SAME resolved URL — 30 × `401 auth_mismatch, apiVerdict: not_checked`. The
 * app showed "Your session has expired" to a person who was signed in fine, and
 * the queue's Send now appeared dead.
 *
 * What these tests pin, on the real route:
 *   - the runtime's own refusal is read as a misroute, not an auth failure;
 *   - the cached address is dropped and a NEW one resolved, once;
 *   - a second refusal answers a retryable `503 runtime_misrouted`, never the
 *     runtime's 401, and never after 30 attempts;
 *   - the identity header names the runtime on every attempt.
 *
 *   bun test apps/api/src/routes/__tests__/workspace-chat-misroute.test.ts
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'

delete process.env.KUBERNETES_SERVICE_HOST
delete process.env.SHOGO_CLOUD_SYNC

const store = {
  userId: 'user-1' as string | null,
  kind: 'team' as 'personal' | 'team',
  /** Every resolve the route made, so a re-resolve is counted, not assumed. */
  resolves: [] as string[],
  /** Every upstream POST the route made, with the identity header it carried. */
  upstream: [] as Array<{ url: string; runtimeFor: string | null }>,
  /** What the next upstream attempts answer, in order (last one repeats). */
  answers: [] as Array<() => Response>,
  invalidated: [] as string[],
  runModelCalls: [] as Array<{ requested: string | null | undefined }>,
  userRows: [] as Array<{ sessionId: string; model?: string | null }>,
  runModelAnswer: (_requested: string | null | undefined) => ({
    model: 'auto',
    downgrade: null,
    autoTiers: null,
  }) as any,
}

mock.module('@shogo/model-catalog', () => ({
  getModelTier: (_modelId: string) => 'economy',
  resolveModelId: (mode: string) => mode || 'claude-haiku-4-5',
  MODEL_CATALOG: {},
  getModelEntry: (_id: string) => null,
  MODEL_DOLLAR_COSTS: {} as Record<string, any>,
  calculateDollarCost: () => 0,
  getModelDollarCosts: (_m: string, _at?: Date) => ({ inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0, cacheWritePerMillion: 0 }),
  getModelBillingModel: (id: string) => id,
  resolveAgentModeDefault: (mode: string) => mode,
  AUTO_MODEL_ID: 'auto',
  isAutoModel: (id: string) => id === 'auto',
  inferProviderFromModel: (_id: string, fallback: string) => fallback,
  getAgentModeOverrides: () => ({}),
  getAutoTierOverrides: () => ({}),
}))

mock.module('../../services/agent-run-model.service', () => ({
  AUTO_MODEL_ID: 'auto',
  resolveAgentRunModelFor: async (
    _projectId: string | null,
    _workspaceId: string | undefined,
    _userId: string | null | undefined,
    requested?: string | null,
  ) => {
    store.runModelCalls.push({ requested })
    return store.runModelAnswer(requested)
  },
  resolveAgentRunModel: async () => 'auto',
  resolveAgentRunModelLabel: async () => ({ id: 'auto', label: 'Auto' }),
}))

// The row writer is asserted directly: the pick is what a user row records.
mock.module('../../services/chat-user-message', () => ({
  persistUserMessageForTurn: async (
    sessionId: string,
    _body: Record<string, unknown>,
    options: { model?: string | null } = {},
  ) => {
    store.userRows.push({ sessionId, model: options.model ?? null })
    return { id: 'u-1', created: true }
  },
}))

mock.module('../../services/cost-analytics.service', () => ({
  recordAgentCostMetric: async () => {},
  getAgentCostBreakdown: async () => [],
  getCostRecommendations: async () => [],
  getBudgetAlerts: async () => [],
  checkBudgetAlerts: async () => [],
  getActiveThrottleModel: async () => null,
  getCostTrends: async () => [],
  deriveActiveThrottleModel: () => null,
  isCostPeriod: () => false,
  isBudgetPeriod: () => false,
  VALID_COST_PERIODS: ['7d', '30d', '90d', '1y'],
  VALID_BUDGET_PERIODS: ['daily', 'weekly', 'monthly'],
}))

mock.module('../../lib/prisma', () => ({
  InstanceKind: { desktop: 'desktop', cli_worker: 'cli_worker' },
  prisma: {
    project: {
      findUnique: async () => ({ id: 'p-1', name: 'Project', workspaceId: 'ws-1', settings: null }),
      update: async () => ({}),
    },
    projectFolder: { findMany: async () => [] },
    chatMessage: {
      create: async (args: any) => ({ id: 'msg-1', ...args.data }),
      findUnique: async () => null,
    },
    chatSession: {
      findUnique: async () => null,
      update: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
    toolCallLog: { createMany: async () => ({ count: 0 }) },
    chatTurnFrame: { create: async () => ({}) },
    member: {
      findFirst: async () => ({ id: 'member-1', role: 'owner' }),
      findMany: async () => [],
    },
    mobilePushSubscription: { findMany: async () => [] },
  },
}))

mock.module('../../services/billing-runtime', () => ({
  SYSTEM_WORKSPACE_ID: 'system',
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: () => ({ code: 'usage_limit_reached', message: 'limit', status: 402 }),
  hasAdvancedModelAccess: async () => true,
  consumeUsage: async () => ({ success: true }),
  hasBalance: async () => true,
  hasPaidSubscription: async () => true,
  getAlwaysOnAllowanceForWorkspace: async () => null,
}))

mock.module('../../lib/proxy-billing-session-runtime', () => ({
  openSession: async () => {},
  closeSession: async () => ({ billedUsd: 0 }),
  setQualitySignals: async () => {},
  hasSession: async () => false,
  hasActiveSession: async () => false,
  accumulateUsage: async () => false,
  accumulateImageUsage: async () => false,
  recordTurnUsage: async () => ({ billedUsd: 0, rawUsd: 0, totalTokens: 0 }),
}))

mock.module('../../services/git.service', () => ({ isGitAvailable: () => false }))

mock.module('../../services/checkpoint.service', () => ({
  createCheckpoint: async () => ({ id: 'ck-1' }),
  createAutoCheckpoint: async () => ({ id: 'ck-1' }),
}))

mock.module('../../services/workspace-checkpoint.service', () => ({
  autoCheckpointWorkspaceProjects: async () => {},
}))

mock.module('../../services/workspace.service', () => ({
  getWorkspaceKind: async () => store.kind,
  loadWorkspaceContext: async () => ({ hasAccess: true, kind: store.kind }),
  normalizeWorkspaceKind: (k?: string) => (k === 'team' ? 'team' : 'personal'),
}))

mock.module('../../lib/resolve-workspace-runtime-url', () => {
  class WorkspaceRuntimeNotEnabledError extends Error {}
  return {
    WorkspaceRuntimeNotEnabledError,
    // The first resolution hands back the address that turns out to be another
    // runtime's; the second (after the cache entry was dropped) is the right
    // one, so a retry that really re-resolved can be told from one that did not.
    resolveWorkspaceRuntimeUrl: async (workspaceId: string) => {
      store.resolves.push(workspaceId)
      const n = store.resolves.length
      return {
        url: n === 1 ? 'http://ws-runtime-wrong.local' : `http://ws-runtime-${n}.local`,
        mode: 'metal',
        runtimeKey: 'ws:ws-1',
      }
    },
  }
})

mock.module('../../lib/workspace-runtime-token', () => ({
  deriveWorkspaceRuntimeToken: () => 'mock-workspace-runtime-token',
}))

mock.module('../../lib/project-user-context', () => ({
  setProjectUser: () => {},
  getProjectUser: () => null,
  getProjectOwnerUserId: async () => 'user-1',
  getWorkspaceOwnerUserId: async () => 'user-1',
}))

class MockWorkspaceSessionError extends Error {
  constructor(public code: string) {
    super(code)
  }
}

mock.module('../../services/workspace-session.service', () => ({
  attachProject: async () => ({ attachMode: 'readwrite' }),
  assertWorkspaceSessionInWorkspace: async () => {},
  assertWorkspaceSessionAccess: async () => {},
  detachProject: async () => true,
  getAttachedProjects: async () => [],
  createWorkspaceSession: async () => ({ id: 's-1' }),
  listWorkspaceSessions: async () => [],
  getOrCreateDefaultWorkspaceSession: async () => ({ id: 's-1' }),
  pinWorkspaceSessionToProject: async () => ({ pinned: false, changed: false }),
  unpinWorkspaceSession: async () => {},
  upgradeProjectSessionToWorkspace: async () => null,
  WorkspaceSessionError: MockWorkspaceSessionError,
}))

mock.module('../../services/project-attachment.service', () => ({
  attachProjectToProject: async () => ({}),
  getAnchorLocalFolders: async () => [] as string[],
  syncPinnedSessionAttachments: async () => {},
}))

/** The runtime's own answer to a call that was addressed to someone else. */
function authMismatch(): Response {
  return new Response(
    JSON.stringify({
      error: 'Unauthorized — missing or invalid runtime token',
      code: 'auth_mismatch',
      tokenScope: 'wrt_v1_4c8530e9',
      apiVerdict: 'not_checked',
    }),
    { status: 401, headers: { 'Content-Type': 'application/json' } },
  )
}

function chatStream(): Response {
  return new Response(
    'data: {"type":"data-turn-complete","data":{"status":"completed"}}\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

const originalFetch = globalThis.fetch
beforeAll(() => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const headers = new Headers(init?.headers as HeadersInit | undefined)
    store.upstream.push({
      url: String(input),
      runtimeFor: headers.get('x-shogo-runtime-for'),
    })
    const answer = store.answers[Math.min(store.upstream.length - 1, store.answers.length - 1)]
    return answer ? answer() : chatStream()
  }) as any
})
afterAll(() => {
  globalThis.fetch = originalFetch
})

beforeEach(() => {
  store.userId = 'user-1'
  store.kind = 'team'
  store.resolves = []
  store.upstream = []
  store.answers = []
  store.invalidated = []
})

const { setRuntimeUrlInvalidator } = await import('../../lib/runtime-fetch')
setRuntimeUrlInvalidator(async (key: string) => {
  store.invalidated.push(key)
})


const { workspaceChatRoutes } = await import('../workspace-chat')

function buildApp() {
  const app = new Hono()
  app.route(
    '/api',
    workspaceChatRoutes({ resolveUserId: async () => store.userId, runtimeManager: {} as any }),
  )
  return app
}

function sendChat(app: Hono) {
  return app.fetch(
    new Request('http://x/api/workspaces/ws-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Chat-Session-Id': 's-1' },
      body: JSON.stringify({ chatSessionId: 's-1', message: 'hi' }),
    }),
  )
}

describe('POST /workspaces/:workspaceId/chat — a misrouted turn (SHO-699)', () => {
  test('AC10: one refusal re-resolves the runtime and the turn lands', async () => {
    store.answers = [authMismatch, chatStream]
    const res = await sendChat(buildApp())

    expect(res.status).toBe(200)
    await res.text()

    // Exactly two attempts: the refused one, and the retry on a fresh address.
    expect(store.upstream).toHaveLength(2)
    expect(store.upstream[0]!.url).toBe('http://ws-runtime-wrong.local/agent/chat')
    expect(store.upstream[1]!.url).toBe('http://ws-runtime-2.local/agent/chat')

    // The cached address was dropped before the retry, and the runtime was
    // asked again — a retry of the same URL could not have reached a new one.
    expect(store.invalidated).toEqual(['ws:ws-1'])
    expect(store.resolves).toEqual(['ws-1', 'ws-1'])

    // Both carries the identity of the runtime the call is for, so a runtime
    // built with the guard refuses the wrong one before any handler runs.
    expect(store.upstream.map((c) => c.runtimeFor)).toEqual(['ws:ws-1', 'ws:ws-1'])
  })

  test('AC10: a second refusal is a retryable 503 — never the runtime 401', async () => {
    store.answers = [authMismatch]
    const res = await sendChat(buildApp())

    expect(res.status).toBe(503)
    const body = (await res.json()) as any
    expect(body.error.code).toBe('runtime_misrouted')
    expect(body.error.retryable).toBe(true)

    // One re-resolve and one retry. The 30-attempt loop over one address is
    // what turned a routing fault into a 41-second "session expired" burst.
    expect(store.upstream).toHaveLength(2)
    expect(store.resolves).toHaveLength(2)
  })

  test('a 421 from the guard is handled the same way', async () => {
    store.answers = [
      () =>
        new Response(JSON.stringify({ error: { code: 'runtime_misrouted' } }), {
          status: 421,
          headers: { 'Content-Type': 'application/json' },
        }),
      chatStream,
    ]
    const res = await sendChat(buildApp())

    expect(res.status).toBe(200)
    await res.text()
    expect(store.upstream).toHaveLength(2)
    expect(store.invalidated).toEqual(['ws:ws-1'])
  })

})
