// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Project-chat router — proxy / admin endpoint coverage.
 *
 * Complements `chat-eof-resume.test.ts` (trackUsageFromStream) and
 * `chat-turn-route.test.ts` (the public /api/chat/turn entry) by
 * exercising the per-project proxy endpoints that forward to a
 * Runtime pod via `fetchFromRuntime`:
 *
 *   - GET  /projects/:projectId/chat/:chatSessionId/stream
 *   - GET  /projects/:projectId/chat/:chatSessionId/turn
 *   - POST /projects/:projectId/chat/stop
 *   - POST /projects/:projectId/chat/subagents/:instanceId/stop
 *   - POST /projects/:projectId/permission-response
 *   - GET  /projects/:projectId/chat/status
 *   - POST /projects/:projectId/chat/wake
 *
 *   bun test apps/api/src/__tests__/project-chat-route.test.ts
 */

import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test'
import { Hono } from 'hono'

// @shogo/model-catalog re-exports from @shogo-ai/sdk/model-catalog which has no
// built dist on this branch — stub before the dynamic import chain loads it.
mock.module('@shogo/model-catalog', () => ({
  getModelTier: (_modelId: string) => 'standard',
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
  // The RBAC run-model path reads these; a partial mock must still answer them.
  getAgentModeOverrides: () => ({}),
  getAutoTierOverrides: () => ({}),
}))

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET ?? 'test-secret'
delete process.env.KUBERNETES_SERVICE_HOST

let projectFixture: { id: string; name: string; workspaceId: string } | null = {
  id: 'p-1', name: 'Test', workspaceId: 'w-1',
}
let memberFixture: { id: string } | null = { id: 'member-1' }

/** Every `chatMessage.create` the routes make, in order (role + model stamps). */
const chatMessageWrites: Array<Record<string, any>> = []

/**
 * The run-model answer for this request, recording what the route asked about
 * (SHO-497). Defaults to the fixed service's rule — the pick wins — so these
 * route tests assert the *wiring* while the rule itself is covered in
 * `agent-run-model-picked.test.ts`.
 */
const runModelCalls: Array<{
  projectId: string | null
  workspaceId: string | undefined
  userId: string | null | undefined
  requested: string | null | undefined
}> = []
let runModelAnswer: (requested: string | null | undefined) => any = (requested) => ({
  model: requested ?? 'auto',
  downgrade: null,
  autoTiers: null,
})
mock.module('../services/agent-run-model.service', () => ({
  AUTO_MODEL_ID: 'auto',
  resolveAgentRunModelFor: async (
    projectId: string | null,
    workspaceId: string | undefined,
    userId: string | null | undefined,
    requested?: string | null,
  ) => {
    runModelCalls.push({ projectId, workspaceId, userId, requested })
    return runModelAnswer(requested)
  },
  resolveAgentRunModel: async () => 'auto',
  resolveAgentRunModelLabel: async () => ({ id: 'auto', label: 'Auto' }),
}))

mock.module('../lib/prisma', () => ({
  prisma: {
    project: {
      findUnique: async (args: any) => {
        if (args?.where?.id === 'p-missing') return null
        return projectFixture
      },
      update: async () => ({}),
    },
    chatMessage: {
      create: async (args: any) => {
        chatMessageWrites.push(args?.data)
        return { id: `m-${chatMessageWrites.length}`, ...args.data }
      },
      findUnique: async () => null,
      findMany: async () => [],
    },
    chatSession: {
      findUnique: async (args: any) =>
        args?.where?.id === 's-foreign'
          ? { id: 's-foreign', contextType: 'project', contextId: 'p-other-tenant', createdByUserId: null }
          : { id: 's-1', contextType: 'project', contextId: 'p-1' },
      update: async () => ({ id: 's-1' }),
      updateMany: async () => ({ count: 1 }),
    },
    toolCallLog: { createMany: async () => ({ count: 0 }) },
    member: {
      findFirst: async () => memberFixture,
      findMany: async () => (memberFixture ? [{ role: 'member', projectId: null, isBillingAdmin: false }] : []),
    },
    user: { findUnique: async () => ({ role: 'user' }) },
    // The runtime resolver asks which desktop hosts a workspace (SHO-285);
    // this fixture's workspaces are all cloud compute.
    workspace: { findUnique: async () => null },
  },
}))

let hasBalanceResult = true
let hasAdvancedModelAccessResult = true
// Reason surfaced when `hasBalanceResult` is false — defaults to the
// generic code; flipped per-test to cover the entitlement-expired path
// (on-demand usage was on, but the paid entitlement backing it lapsed).
let balanceBlockReason: 'usage_limit_reached' | 'entitlement_expired' | 'overage_cap_reached' = 'usage_limit_reached'
const billingMock = {
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
  hasBalance: async () => hasBalanceResult,
  checkUsageBalance: async () => (hasBalanceResult ? { ok: true } : { ok: false, reason: balanceBlockReason }),
  usageLimitErrorPayload: (reason?: string) => {
    if (reason === 'entitlement_expired') {
      return {
        code: 'entitlement_expired',
        message: 'Your on-demand billing entitlement has expired. Reactivate your subscription or license key to continue using on-demand usage.',
        status: 402,
      }
    }
    if (reason === 'overage_cap_reached') {
      return {
        code: 'overage_cap_reached',
        message: "You've reached your on-demand spending cap for this period. Raise your cap in Billing settings to continue.",
        status: 402,
      }
    }
    return {
      code: 'usage_limit_reached',
      message: "You've reached your usage limit. Enable usage-based pricing or upgrade your plan to continue.",
      status: 402,
    }
  },
  hasAdvancedModelAccess: async () => hasAdvancedModelAccessResult,
  getUsageWindows: async () => ({
    fiveHour: { kind: 'fiveHour', limitUsd: 10, utilization: 1, resetsAt: new Date('2099-01-01T00:00:00.000Z') },
    weekly: { kind: 'weekly', limitUsd: 50, utilization: 0.4, resetsAt: new Date('2099-01-05T00:00:00.000Z') },
  }),
  getEffectivePlanId: async () => 'pro',
  canPublishSubdomain: async () => true,
  resolveBillingWorkspaceId: async (workspaceId: string) => workspaceId,
  hasPaidSubscription: async () => true,
  SYSTEM_WORKSPACE_ID: 'system-workspace',
}
mock.module('../services/billing.service', () => billingMock)
// The router reaches billing through the runtime seam (`services/billing-runtime`),
// which resolves the real service unless the seam itself is mocked.
mock.module('../services/billing-runtime', () => billingMock)

// Model registry: a UUID-addressed DB model resolves to its native provider.
// stampModelProvider (the real helper) reads this to stamp `modelProvider`
// on the forwarded body so the runtime routes natively instead of `custom`.
const OPUS_UUID = '11111111-2222-3333-4444-555555555555'
// An admin-managed economy model (Hoshi 2.0 on staging): unknown to the static
// catalog, so only its DB tier marks it as available on every plan.
const HOSHI_UUID = 'a6f55a2b-2ef6-4543-8b78-9745af477ba2'
// The tier guard asks the model-access helper, not the billing seam. Economy
// and admin-managed models are open to every plan; everything else follows the
// workspace's advanced-model entitlement.
mock.module('../lib/model-access', () => ({
  isModelAccessibleForWorkspace: async (_workspaceId: string, modelId: string) =>
    modelId === HOSHI_UUID || modelId === 'hoshi-2-0' || modelId === 'auto'
      ? true
      : hasAdvancedModelAccessResult,
}))

mock.module('../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) =>
    id === OPUS_UUID
      ? { provider: 'anthropic' }
      : id === HOSHI_UUID
        ? { provider: 'custom', tier: 'economy' }
        : undefined,
  getMergedCatalogSync: () => [],
  resolveModelLabel: async (id: string) => id,
  resolveModelLabelSync: (id: string) => id,
}))
mock.module('../services/public-models.service', () => ({
  resolvePublicModelSync: (id: string) =>
    id === 'hoshi-2-0' ? { publicId: 'hoshi-2-0', backingModelId: HOSHI_UUID, enabled: true } : null,
}))

mock.module('../services/git.service', () => ({
  isGitAvailable: () => false,
}))

mock.module('../services/checkpoint.service', () => ({
  createAutoCheckpoint: async () => ({ id: 'ck-1' }),
  createCheckpoint: async () => ({ id: 'ck-1' }),
}))

mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => 'sess-1',
  closeSession: async () => ({ done: true }),
  setQualitySignals: () => false,
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => {},
}))

let resolvePodUrlResult: { url: string } | Error = { url: 'http://runtime-p-1.local' }
mock.module('../lib/resolve-pod-url', () => ({
  resolveProjectPodUrl: async () => {
    if (resolvePodUrlResult instanceof Error) throw resolvePodUrlResult
    return resolvePodUrlResult
  },
}))

const metalInvalidated: string[] = []
const metalDestroyed: string[] = []
mock.module('../lib/metal-warm-pool-controller', () => ({
  workspaceRuntimeKey: (workspaceId: string, anchorProjectId?: string) =>
    anchorProjectId ? `ws:proj:${anchorProjectId}` : `ws:${workspaceId}`,
  getMetalWarmPoolController: () => ({
    invalidateUrlCache: (key: string) => { metalInvalidated.push(key) },
  }),
  destroyMetalProject: async (key: string) => { metalDestroyed.push(key) },
}))

mock.module('../lib/project-runtime-token', () => ({
  deriveProjectRuntimeToken: () => 'tok-1',
}))

mock.module('../lib/project-user-context', () => ({
  setProjectUser: (projectId: string, userId: string) => { setProjectUserCalls.push({ projectId, userId }) },
  getProjectUser: () => null,
}))

// Stub fetch — used by fetchFromRuntime.
let nextFetchResponse: () => Response = () =>
  new Response(JSON.stringify({ status: 'running' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
let lastFetchUrl: string | null = null
let lastFetchInit: RequestInit | undefined
const setProjectUserCalls: Array<{ projectId: string; userId: string }> = []
const originalFetch = globalThis.fetch
beforeAll(() => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    lastFetchUrl = typeof input === 'string' ? input : input.url
    lastFetchInit = init
    return nextFetchResponse() as any
  }) as any
})
afterAll(() => {
  globalThis.fetch = originalFetch
})

beforeEach(() => {
  projectFixture = { id: 'p-1', name: 'Test', workspaceId: 'w-1' }
  memberFixture = { id: 'member-1' }
  chatMessageWrites.length = 0
  runModelCalls.length = 0
  runModelAnswer = (requested) => ({ model: requested ?? 'auto', downgrade: null, autoTiers: null })
  hasBalanceResult = true
  balanceBlockReason = 'usage_limit_reached'
  hasAdvancedModelAccessResult = true
  resolvePodUrlResult = { url: 'http://runtime-p-1.local' }
  lastFetchUrl = null
  lastFetchInit = undefined
  setProjectUserCalls.length = 0
  nextFetchResponse = () =>
    new Response(JSON.stringify({ status: 'running' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
})

// Imports AFTER mocks.
const { projectChatRoutes } = await import('../routes/project-chat')

const runtimeManager: any = {
  status: (_id: string) => ({ status: 'running', url: 'http://localhost:5200', port: 5200 }),
  start: async () => ({ status: 'running' }),
  stop: async () => {},
}

function buildApp() {
  const app = new Hono()
  app.route('/api', projectChatRoutes({ runtimeManager }))
  return app
}

/**
 * Wait for a row the stream tracker writes *after* the response body drains —
 * `trackUsageFromStream` owns persistence for the life of the turn, so the
 * assistant row lands a tick after `res.text()` resolves.
 */
async function waitForRow(
  predicate: (row: Record<string, any>) => boolean,
): Promise<Record<string, any>> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const row = chatMessageWrites.find(predicate)
    if (row) return row
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`row was never written: ${JSON.stringify(chatMessageWrites)}`)
}

// =========================================================================
// primary chat proxy
// =========================================================================

describe('POST /projects/:projectId/chat', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat', {
      method: 'POST',
      body: '{}',
    }))
    expect(res.status).toBe(404)
  })

  test('402 when the workspace has no remaining balance', async () => {
    hasBalanceResult = false
    balanceBlockReason = 'usage_limit_reached'
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1' }),
    }))
    expect(res.status).toBe(402)
    const body = (await res.json()) as any
    expect(body.error.code).toBe('usage_limit_reached')
    // The client shows when usage resets next to its Upgrade button.
    expect(body.error.resetsAt).toBe('2099-01-01T00:00:00.000Z')
    expect(body.error.window).toBe('fiveHour')
  })

  // Regression: a user with on-demand usage turned on (overageEnabled=true)
  // whose paid entitlement (subscription or license grant) has since
  // expired must NOT see the generic "enable usage-based pricing" message —
  // they already enabled it. See `billingService.checkUsageBalance`.
  test('402 with entitlement_expired (not the generic message) when on-demand usage was on but the entitlement lapsed', async () => {
    hasBalanceResult = false
    balanceBlockReason = 'entitlement_expired'
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1' }),
    }))
    expect(res.status).toBe(402)
    const body = (await res.json()) as any
    expect(body.error.code).toBe('entitlement_expired')
    expect(body.error.message).not.toMatch(/enable usage-based pricing/i)
    expect(body.error.message).toMatch(/expired/i)
  })

  test('503 with pod_starting when runtime URL resolution times out', async () => {
    resolvePodUrlResult = new Error('Timeout waiting for runtime')
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1' }),
    }))

    expect(res.status).toBe(503)
    const body = await res.json() as any
    expect(body.error.code).toBe('pod_starting')
    expect(body.error.retryable).toBe(true)
  })

  // Regression: WorkerRuntimeManager's circuit breaker (see
  // packages/shogo-worker/src/lib/runtime-manager.ts) now self-heals on a
  // cooldown rather than staying `'failed'` forever, but until that
  // cooldown elapses `ensureRunning` throws a directive error mentioning
  // "Circuit breaker tripped" / "resetFailure". That error must be
  // classified as a retryable 503 — never a hard 500 — or a transient
  // jetsam-OOM blip permanently breaks the user's chat until the whole
  // app/worker restarts.
  test('503 (not 500) when the runtime fetch fails with a circuit-breaker message', async () => {
    resolvePodUrlResult = { url: 'http://runtime-p-1.local' }
    nextFetchResponse = () => {
      throw new Error(
        '[WorkerRuntimeManager] cannot ensureRunning(p-1): Circuit breaker tripped (trip #1): ' +
          '8 consecutive non-clean exits within 300s. Will auto-retry in ~117s; ' +
          'call resetFailure(p-1) to retry immediately, or stop(p-1) to give up.',
      )
    }
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1' }),
    }))

    expect(res.status).toBe(503)
    const body = await res.json() as any
    expect(body.error.retryable).toBe(true)
  })

  // Regression: a metal upstream timeout used to fire destroyMetalProject. It
  // only avoided wiping runtimes because it passed the bare id; with the real
  // `ws:proj:<id>` key it would discard the snapshot on every slow turn.
  test('metal upstream timeout invalidates the cached ws:proj URL and never destroys', async () => {
    metalInvalidated.length = 0
    metalDestroyed.length = 0
    const prevK8s = process.env.KUBERNETES_SERVICE_HOST
    const prevAll = process.env.SHOGO_METAL_ALL_PROJECTS
    process.env.KUBERNETES_SERVICE_HOST = 'k8s.test'
    process.env.SHOGO_METAL_ALL_PROJECTS = 'true'
    nextFetchResponse = () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    }
    try {
      const app = buildApp()
      const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
        method: 'POST',
        body: JSON.stringify({ chatSessionId: 's-1' }),
      }))
      expect(res.status).toBeGreaterThanOrEqual(500)
      expect(metalInvalidated).toContain('ws:proj:p-1')
      expect(metalDestroyed).toEqual([])
    } finally {
      if (prevK8s === undefined) delete process.env.KUBERNETES_SERVICE_HOST
      else process.env.KUBERNETES_SERVICE_HOST = prevK8s
      if (prevAll === undefined) delete process.env.SHOGO_METAL_ALL_PROJECTS
      else process.env.SHOGO_METAL_ALL_PROJECTS = prevAll
    }
  })

  // Regression: the metal fetch budget was an AbortSignal.timeout on the whole
  // fetch, so it also aborted the response body — every metal turn longer than
  // 90s was cut mid-stream ("Background reader error: The operation timed out").
  test('metal fetch budget does not cut a turn that streams past it', async () => {
    const prevK8s = process.env.KUBERNETES_SERVICE_HOST
    const prevAll = process.env.SHOGO_METAL_ALL_PROJECTS
    const prevBudget = process.env.METAL_CHAT_FETCH_TIMEOUT_MS
    process.env.KUBERNETES_SERVICE_HOST = 'k8s.test'
    process.env.SHOGO_METAL_ALL_PROJECTS = 'true'
    process.env.METAL_CHAT_FETCH_TIMEOUT_MS = '50'
    const enc = new TextEncoder()
    nextFetchResponse = () => {
      const signal = lastFetchInit?.signal
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          signal?.addEventListener('abort', () => {
            try { controller.error(signal.reason) } catch { /* closed */ }
          })
          controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"first"}\n\n'))
          await new Promise((r) => setTimeout(r, 200))
          if (signal?.aborted) return
          controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"second"}\n\n'))
          controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    try {
      const app = buildApp()
      const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
        method: 'POST',
        body: JSON.stringify({ chatSessionId: 's-1' }),
      }))
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('first')
      expect(text).toContain('second')
    } finally {
      if (prevK8s === undefined) delete process.env.KUBERNETES_SERVICE_HOST
      else process.env.KUBERNETES_SERVICE_HOST = prevK8s
      if (prevAll === undefined) delete process.env.SHOGO_METAL_ALL_PROJECTS
      else process.env.SHOGO_METAL_ALL_PROJECTS = prevAll
      if (prevBudget === undefined) delete process.env.METAL_CHAT_FETCH_TIMEOUT_MS
      else process.env.METAL_CHAT_FETCH_TIMEOUT_MS = prevBudget
    }
  })

  test('streams a successful runtime response with trusted billing user and model downgrade', async () => {
    hasAdvancedModelAccessResult = false
    nextFetchResponse = () => new Response('data: {"type":"text-delta","delta":"hi"}\n\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Content-Length': '999',
        'X-Turn-Id': 'turn-1',
      },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-session',
        'X-Session-Id': 'session-1',
      },
      body: JSON.stringify({
        chatSessionId: 'chat-1',
        userId: 'user-1',
        agentMode: 'advanced',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }))

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Length')).toBeNull()
    expect(res.headers.get('X-Turn-Id')).toBe('turn-1')
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await res.text()).toContain('data:')
    expect(lastFetchUrl).toBe('http://runtime-p-1.local/agent/chat')
    const headers = new Headers(lastFetchInit?.headers)
    expect(headers.get('Authorization')).toBe('Bearer user-session')
    expect(headers.get('X-Session-Id')).toBe('session-1')
    expect(headers.get('X-Billing-User-Id')).toBe('user-1')
    expect(headers.get('X-User-Id')).toBe('user-1')
    expect(headers.get('x-runtime-token')).toBe('tok-1')
    expect(JSON.parse(String(lastFetchInit?.body)).agentMode).toBe('auto')
    expect(setProjectUserCalls).toEqual([{ projectId: 'p-1', userId: 'user-1' }])
  })

  test('keeps the picked model on the run and stamps the pick on the user row (SHO-497)', async () => {
    // The person picked Opus and the agent's own config is Auto. The turn must
    // run on Opus: the route asks the run-model step about *their* pick, and the
    // forwarded body carries what it answered.
    nextFetchResponse = () => new Response('data: {"type":"text-delta","delta":"hi"}\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatSessionId: 'chat-1',
        userId: 'user-1',
        agentMode: OPUS_UUID,
        messageId: 'u-1',
        messages: [{ id: 'u-1', role: 'user', content: 'hi' }],
      }),
    }))

    expect(res.status).toBe(200)
    await res.text()

    // The run-model step is asked about the pick, not about the agent config.
    expect(runModelCalls).toEqual([
      { projectId: 'p-1', workspaceId: 'w-1', userId: 'user-1', requested: OPUS_UUID },
    ])
    const forwarded = JSON.parse(String(lastFetchInit?.body))
    expect(forwarded.agentMode).toBe(OPUS_UUID)

    // The question records the pick; the reply records the model that ran.
    const userRow = chatMessageWrites.find((row) => row.role === 'user')
    expect(userRow?.model).toBe(OPUS_UUID)
    const assistantRow = await waitForRow((row) => row.role === 'assistant')
    expect(assistantRow.model).toBe(OPUS_UUID)
  })

  test('a downgraded run still records the pick on the user row and the run model on the reply', async () => {
    // AC3 (SHO-417): a pick above the person's role is downgraded for the run
    // and the reply says so — but the question keeps the pick, so the composer
    // does not adopt the downgrade either.
    runModelAnswer = () => ({
      model: 'auto',
      downgrade: { from: OPUS_UUID, to: 'auto', fromLabel: 'Claude Opus 4.5' },
      autoTiers: null,
    })
    nextFetchResponse = () => new Response('data: {"type":"text-delta","delta":"hi"}\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatSessionId: 'chat-1',
        userId: 'user-1',
        agentMode: OPUS_UUID,
        messageId: 'u-1',
        messages: [{ id: 'u-1', role: 'user', content: 'hi' }],
      }),
    }))

    expect(res.status).toBe(200)
    await res.text()

    const forwarded = JSON.parse(String(lastFetchInit?.body))
    expect(forwarded.agentMode).toBe('auto')
    expect(forwarded.modelDowngrade).toEqual({
      from: OPUS_UUID,
      to: 'auto',
      fromLabel: 'Claude Opus 4.5',
    })

    expect(chatMessageWrites.find((row) => row.role === 'user')?.model).toBe(OPUS_UUID)
    const assistantRow = await waitForRow((row) => row.role === 'assistant')
    expect(assistantRow.model).toBe('auto')
  })

  test('no agentMode: the run uses the agent config and no row is stamped advanced', async () => {
    // AC4: a body with no pick (a channel-style run, or an older client) starts
    // from the configured model, and the legacy `advanced` sentinel is gone —
    // it used to be written on every reply and then adopted as a "pick".
    runModelAnswer = () => ({ model: 'auto', downgrade: null, autoTiers: null })
    nextFetchResponse = () => new Response('data: {"type":"text-delta","delta":"hi"}\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatSessionId: 'chat-1',
        userId: 'user-1',
        messageId: 'u-1',
        messages: [{ id: 'u-1', role: 'user', content: 'hi' }],
      }),
    }))

    expect(res.status).toBe(200)
    await res.text()

    expect(runModelCalls[0]?.requested).toBeUndefined()
    expect(JSON.parse(String(lastFetchInit?.body)).agentMode).toBe('auto')
    expect(chatMessageWrites.find((row) => row.role === 'user')?.model).toBeUndefined()
    const assistantRow = await waitForRow((row) => row.role === 'assistant')
    expect(assistantRow.model).toBe('auto')
    expect(chatMessageWrites.some((row) => row.model === 'advanced')).toBe(false)
  })

  test('stamps the resolved native provider onto the forwarded body for a UUID model', async () => {
    nextFetchResponse = () => new Response('data: ok\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatSessionId: 'chat-1',
        agentMode: OPUS_UUID,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }))

    expect(res.status).toBe(200)
    await res.text()
    const forwarded = JSON.parse(String(lastFetchInit?.body))
    // The opaque id is preserved; the registry-resolved provider rides along.
    expect(forwarded.agentMode).toBe(OPUS_UUID)
    expect(forwarded.modelProvider).toBe('anthropic')
  })

  test('drops the provider hint when the model is downgraded to auto', async () => {
    // No advanced access → agentMode is rewritten to auto, which the registry
    // mock doesn't know, so stampModelProvider clears any stale hint.
    hasAdvancedModelAccessResult = false
    nextFetchResponse = () => new Response('data: ok\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatSessionId: 'chat-1',
        agentMode: OPUS_UUID,
        modelProvider: 'anthropic',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }))

    expect(res.status).toBe(200)
    await res.text()
    const forwarded = JSON.parse(String(lastFetchInit?.body))
    expect(forwarded.agentMode).toBe('auto')
    expect('modelProvider' in forwarded).toBe(false)
  })

  for (const agentMode of [HOSHI_UUID, 'hoshi-2-0', 'auto']) {
    test(`keeps ${agentMode} on a plan without advanced model access`, async () => {
      hasAdvancedModelAccessResult = false
      nextFetchResponse = () => new Response('data: ok\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
      const app = buildApp()
      const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatSessionId: 'chat-1',
          agentMode,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }))

      expect(res.status).toBe(200)
      await res.text()
      expect(JSON.parse(String(lastFetchInit?.body)).agentMode).toBe(agentMode)
    })
  }

  test('does not forward X-User-Id when claimed user is not a workspace member', async () => {
    memberFixture = null
    nextFetchResponse = () => new Response('data: ok\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Billing-User-Id': 'outsider' },
      body: JSON.stringify({ chatSessionId: 'chat-1', messages: [] }),
    }))

    expect(res.status).toBe(200)
    await res.text()
    const headers = new Headers(lastFetchInit?.headers)
    expect(headers.get('X-Billing-User-Id')).toBe('outsider')
    expect(headers.get('X-User-Id')).toBeNull()
    expect(headers.get('X-Requester-Ticket')).toBeNull()
  })

  describe('requester ticket (who started the turn, for "acts as the requester" integrations)', () => {
    const chat = async (auth?: { userId: string; via?: string }) => {
      nextFetchResponse = () => new Response('data: ok\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      const app = new Hono()
      if (auth) app.use('*', async (c, next) => { c.set('auth' as never, auth as never); await next() })
      app.route('/api', projectChatRoutes({ runtimeManager }))
      const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatSessionId: 'chat-1', userId: 'user-1', messages: [] }),
      }))
      await res.text()
      return new Headers(lastFetchInit?.headers).get('X-Requester-Ticket')
    }

    test('is issued for the verified sender and bound to the project', async () => {
      process.env.BETTER_AUTH_SECRET = 'ticket-secret'
      const { verifyRequesterTicket } = await import('../lib/requester-ticket')
      expect(verifyRequesterTicket(await chat({ userId: 'user-1' }), 'p-1')?.userId).toBe('user-1')
      expect(verifyRequesterTicket(await chat(), 'p-1')?.userId).toBe('user-1')
      expect(verifyRequesterTicket(await chat({ userId: 'user-1' }), 'p-2')).toBeNull()
    })

    test('names the chat session, so a connect link can pick the conversation back up', async () => {
      process.env.BETTER_AUTH_SECRET = 'ticket-secret'
      const { verifyRequesterTicket } = await import('../lib/requester-ticket')
      expect(verifyRequesterTicket(await chat({ userId: 'user-1' }), 'p-1')).toMatchObject({
        origin: { kind: 'chat', chatSessionId: 'chat-1' },
        via: [],
      })
    })

    test('is not issued to runtime-token callers, which authenticate as the project owner', async () => {
      process.env.BETTER_AUTH_SECRET = 'ticket-secret'
      expect(await chat({ userId: 'owner-1', via: 'runtimeToken' })).toBeNull()
    })
  })
})

// =========================================================================
// stream proxy
// =========================================================================

describe('SEC-27: a chat session id from another project is refused', () => {
  test('POST /chat with a foreign session id answers 404 and never reaches the runtime', async () => {
    let reachedRuntime = false
    nextFetchResponse = () => { reachedRuntime = true; return new Response('{}', { status: 200 }) }
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Chat-Session-Id': 's-foreign' },
      body: JSON.stringify({ messages: [{ id: 'm-x', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] }),
    }))
    expect(res.status).toBe(404)
    expect(((await res.json()) as any).error.code).toBe('chat_session_not_found')
    expect(reachedRuntime).toBe(false)
  })

  test('stream and turn refuse a foreign session id', async () => {
    const app = buildApp()
    expect((await app.fetch(new Request('http://x/api/projects/p-1/chat/s-foreign/stream'))).status).toBe(404)
    expect((await app.fetch(new Request('http://x/api/projects/p-1/chat/s-foreign/turn'))).status).toBe(404)
  })
})

describe('GET /projects/:projectId/chat/:chatSessionId/stream', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat/s-1/stream'))
    expect(res.status).toBe(404)
  })

  test('forwards 204 from the runtime', async () => {
    nextFetchResponse = () => new Response(null, { status: 204 })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/stream'))
    expect(res.status).toBe(204)
  })

  test('forwards a streaming body and strips hop-by-hop headers', async () => {
    nextFetchResponse = () => new Response('data: hi\n\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Transfer-Encoding': 'chunked',
        'X-Turn-Id': 'turn-7',
        'X-Last-Seq': '42',
      },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/stream?fromSeq=10'))
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Turn-Id')).toBe('turn-7')
    expect(res.headers.get('X-Last-Seq')).toBe('42')
    // Hop-by-hop strip — we should not be forwarding Transfer-Encoding.
    expect(res.headers.get('Transfer-Encoding')).toBeNull()
    // fromSeq propagates to upstream URL.
    expect(lastFetchUrl).toContain('fromSeq=10')
  })

  test('forwards ?snapshot=1 to the runtime, alone or with fromSeq', async () => {
    nextFetchResponse = () => new Response('data: hi\n\n', { status: 200 })
    const app = buildApp()
    await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/stream?snapshot=1'))
    expect(lastFetchUrl).toContain('/agent/chat/s-1/stream?snapshot=1')
    await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/stream?fromSeq=4&snapshot=1'))
    expect(lastFetchUrl).toContain('fromSeq=4')
    expect(lastFetchUrl).toContain('snapshot=1')
    // Anything but `1` is not forwarded.
    await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/stream?snapshot=yes'))
    expect(lastFetchUrl).not.toContain('snapshot')
  })

  test('returns 502 (not 204) when runtime resolution throws, so the client retries', async () => {
    resolvePodUrlResult = new Error('runtime down')
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/stream'))
    expect(res.status).toBe(502)
  })
})

// =========================================================================
// turn snapshot
// =========================================================================

describe('GET /projects/:projectId/chat/:chatSessionId/turn', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat/s-1/turn'))
    expect(res.status).toBe(404)
  })

  test('forwards a JSON snapshot from the runtime', async () => {
    nextFetchResponse = () => new Response(JSON.stringify({ status: 'in_progress', lastSeq: 5 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/turn'))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.status).toBe('in_progress')
    expect(body.lastSeq).toBe(5)
  })

  test('returns { status: "unknown" } when the upstream 404s', async () => {
    nextFetchResponse = () => new Response('not found', { status: 404 })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/turn'))
    expect(res.status).toBe(404)
    const body = await res.json() as any
    expect(body.status).toBe('unknown')
  })

  test('returns 502 (not 404) when runtime resolution throws, so the probe retries', async () => {
    resolvePodUrlResult = new Error('down')
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/s-1/turn'))
    expect(res.status).toBe(502)
    const body = await res.json() as any
    expect(body.error.code).toBe('proxy_error')
  })
})

// =========================================================================
// stop / subagent stop
// =========================================================================

describe('POST /projects/:projectId/chat/stop', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat/stop', { method: 'POST' }))
    expect(res.status).toBe(404)
  })

  test('forwards stop result from runtime', async () => {
    nextFetchResponse = () => new Response(JSON.stringify({ stopped: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'user' }),
    }))
    expect(res.status).toBe(200)
    expect((await res.json() as any).stopped).toBe(true)
    expect(lastFetchInit?.body).toBe(JSON.stringify({ reason: 'user' }))
  })

  test('500 when runtime resolution fails', async () => {
    resolvePodUrlResult = new Error('boom')
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/stop', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }))
    expect(res.status).toBe(500)
  })
})

describe('POST /projects/:projectId/chat/subagents/:instanceId/stop', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat/subagents/inst-1/stop', { method: 'POST' }))
    expect(res.status).toBe(404)
  })

  test('forwards subagent stop result', async () => {
    nextFetchResponse = () => new Response(JSON.stringify({ stopped: true, instanceId: 'inst-1' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/subagents/inst-1/stop', { method: 'POST' }))
    expect(res.status).toBe(200)
    expect((await res.json() as any).instanceId).toBe('inst-1')
  })
})

// =========================================================================
// permission-response
// =========================================================================

describe('POST /projects/:projectId/permission-response', () => {
  test('forwards permission result', async () => {
    nextFetchResponse = () => new Response(JSON.stringify({ accepted: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/permission-response', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    }))
    expect(res.status).toBe(200)
  })

  test('503 when runtime is unreachable (ECONNREFUSED-shaped error)', async () => {
    resolvePodUrlResult = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/permission-response', {
      method: 'POST', body: '{}',
    }))
    expect(res.status).toBe(503)
  })

  test('500 on other proxy errors', async () => {
    resolvePodUrlResult = new Error('unexpected')
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/permission-response', {
      method: 'POST', body: '{}',
    }))
    expect(res.status).toBe(500)
  })
})

// =========================================================================
// status (local-mode branch)
// =========================================================================

describe('GET /projects/:projectId/chat/status', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat/status'))
    expect(res.status).toBe(404)
  })

  test('returns local-mode shape when a runtimeManager is configured', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/status'))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.mode).toBe('local')
    expect(body.ready).toBe(true)
    expect(body.url).toBe('http://localhost:5200')
  })

  test('reports "stopped" when the local runtime has no entry', async () => {
    const rm: any = { status: () => null, start: async () => ({}), stop: async () => {} }
    const app = new Hono()
    app.route('/api', projectChatRoutes({ runtimeManager: rm }))
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/status'))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.mode).toBe('local')
    expect(body.exists).toBe(false)
    expect(body.status).toBe('stopped')
  })

  test('returns mode=none when no runtimeManager is configured (and not in K8s)', async () => {
    const app = new Hono()
    app.route('/api', projectChatRoutes({}))
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/status'))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.mode).toBe('none')
    expect(body.message).toContain('No runtime manager')
  })
})

// =========================================================================
// wake
// =========================================================================

describe('POST /projects/:projectId/chat/wake', () => {
  test('404 when project does not exist', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-missing/chat/wake', { method: 'POST' }))
    expect(res.status).toBe(404)
  })

  test('returns the resolved URL on success', async () => {
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/wake', { method: 'POST' }))
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.success).toBe(true)
    expect(body.url).toBe('http://runtime-p-1.local')
  })

  test('500 when project URL resolution fails', async () => {
    resolvePodUrlResult = new Error('still booting')
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat/wake', { method: 'POST' }))
    expect(res.status).toBe(500)
  })
})

// =========================================================================
// A chat POST that lands on the wrong runtime (SHO-699 §D / AC10)
// =========================================================================

describe('POST /projects/:projectId/chat — a misrouted turn (SHO-699)', () => {
  /** The runtime that answered was not the one the call was addressed to. */
  const authMismatch = () =>
    new Response(
      JSON.stringify({
        error: 'Unauthorized — missing or invalid runtime token',
        code: 'auth_mismatch',
        tokenScope: 'wrt_v1_4c8530e9',
        apiVerdict: 'not_checked',
      }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    )
  const completeTurn = () =>
    new Response('data: {"type":"data-turn-complete","data":{"status":"completed"}}\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })

  beforeEach(() => {
    // A key on the resolution, so the cache-drop path is the one under test.
    resolvePodUrlResult = { url: 'http://runtime-p-1.local', runtimeKey: 'ws:proj:p-1' }
    metalInvalidated.length = 0
  })

  test('421 from the guard: one re-resolve, then the turn lands', async () => {
    const answers: Array<() => Response> = [
      () =>
        new Response(JSON.stringify({ error: { code: 'runtime_misrouted' } }), {
          status: 421,
          headers: { 'Content-Type': 'application/json' },
        }),
      completeTurn,
    ]
    nextFetchResponse = () => (answers.shift() ?? completeTurn)()
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1', message: 'hi' }),
    }))

    expect(res.status).toBe(200)
    await res.text()
    // The cached address was dropped before the retry.
    expect(metalInvalidated).toEqual(['ws:proj:p-1'])
  })

  test('a runtime 401 auth_mismatch is a misroute, not an expired session', async () => {
    const answers: Array<() => Response> = [authMismatch, completeTurn]
    nextFetchResponse = () => (answers.shift() ?? completeTurn)()
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1', message: 'hi' }),
    }))

    expect(res.status).toBe(200)
    await res.text()
    expect(metalInvalidated).toEqual(['ws:proj:p-1'])
  })

  test('a second refusal is a retryable 503 — never the runtime 401', async () => {
    nextFetchResponse = authMismatch
    const app = buildApp()
    const res = await app.fetch(new Request('http://x/api/projects/p-1/chat', {
      method: 'POST',
      body: JSON.stringify({ chatSessionId: 's-1', message: 'hi' }),
    }))

    expect(res.status).toBe(503)
    const body = (await res.json()) as any
    expect(body.error.code).toBe('runtime_misrouted')
    expect(body.error.retryable).toBe(true)
  })
})
