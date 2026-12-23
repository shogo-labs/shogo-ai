// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-700 acceptance — a real chat turn reaches PostHog from the server.
 *
 * The unit test in `chat-message-event.test.ts` proves the helper sends to both
 * sinks. This drives the actual `POST /projects/:id/chat` route so the call
 * path is pinned: the route writes the person's message through
 * `persistUserMessageForTurn` with `surface: 'project'`, and that write sends
 * the event. Drop either and these fail even though the helper still works.
 *
 * Nothing leaves the process: Loops is a spy module and PostHog/Bun fetch are
 * mocked. The chat upstream is a canned turn-complete SSE stream.
 *
 *   bun test apps/api/src/__tests__/sho-700-chat-message-posthog.acceptance.test.ts
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET ?? 'test-secret'
delete process.env.KUBERNETES_SERVICE_HOST
const WORKSPACES_DIR = mkdtempSync(join(tmpdir(), 'sho700-ws-'))
process.env.WORKSPACES_DIR = WORKSPACES_DIR

const POSTHOG_HOST = 'https://ph.sho700.test'
process.env.POSTHOG_HOST = POSTHOG_HOST

// ─── Controllable fixtures ────────────────────────────────────────────────────

let memberFindFirstImpl: () => Promise<any> = async () => ({ id: 'member-1' })

interface LoopsCall {
  userId: string
  event: string
  properties: Record<string, unknown>
}
const loopsCalls: LoopsCall[] = []

// ─── Mocks — must come before any dynamic import of project-chat ─────────────

mock.module('../services/loops.service', () => ({
  trackEvent: async (userId: string, event: string, properties: Record<string, unknown>) => {
    loopsCalls.push({ userId, event, properties })
  },
  identifyUser: async () => {},
  unsubscribeUser: async () => {},
  resubscribeUser: async () => {},
}))

mock.module('@shogo/model-catalog', () => ({
  getModelTier: (_modelId: string) => 'standard',
  resolveModelId: (mode: string) => mode || 'claude-haiku-4-5',
  MODEL_CATALOG: {},
  getModelEntry: (_id: string) => null,
  MODEL_DOLLAR_COSTS: {} as Record<string, any>,
  calculateDollarCost: () => 0,
  getModelDollarCosts: (_m: string, _at?: Date) => ({ inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0, cacheWritePerMillion: 0 }),
  getModelBillingModel: (id: string) => id,
  getSupportedReasoningEfforts: () => [],
  resolveAgentModeDefault: (mode: string) => mode,
  AUTO_MODEL_ID: 'auto',
  isAutoModel: (id: string) => id === 'auto',
  inferProviderFromModel: (_id: string, fallback: string) => fallback,
  getAgentModeOverrides: () => ({}),
  getAutoTierOverrides: () => ({}),
}))

mock.module('../services/cost-analytics.service', () => ({
  recordAgentCostMetric: async () => {},
  getAgentCostBreakdown: async () => [],
  isCostPeriod: () => false,
  isBudgetPeriod: () => false,
  VALID_COST_PERIODS: ['7d', '30d', '90d', '1y'],
  VALID_BUDGET_PERIODS: ['daily', 'weekly', 'monthly'],
}))

const chatSessionRow = () => ({
  id: 's-1',
  contextType: 'project',
  contextId: 'p-1',
  workspaceId: 'w-1',
  project: { workspaceId: 'w-1' },
})

mock.module('../lib/prisma', () => ({
  prisma: {
    project: {
      findUnique: async (args: any) =>
        args?.where?.id === 'p-missing' ? null : { id: 'p-1', name: 'Test', workspaceId: 'w-1' },
      findFirst: async () => ({ id: 'p-1', name: 'Test', workspaceId: 'w-1' }),
      update: async () => ({}),
    },
    chatMessage: {
      findUnique: async () => null,
      create: async (args: any) => ({ id: 'm-1', ...args.data }),
      findMany: async () => [],
      findFirst: async () => null,
      update: async (args: any) => ({ id: args?.where?.id ?? 'm-1', ...args?.data }),
      count: async () => 0,
    },
    chatSession: {
      findUnique: async () => chatSessionRow(),
      findFirst: async () => chatSessionRow(),
      findMany: async () => [chatSessionRow()],
      create: async (args: any) => ({ ...chatSessionRow(), ...args?.data }),
      update: async (args: any) => ({ ...chatSessionRow(), ...args?.data }),
      updateMany: async () => ({ count: 1 }),
      upsert: async () => chatSessionRow(),
    },
    chatTurnFrame: { create: async (args: any) => ({ id: 'f-1', ...args?.data }) },
    chatQueuedMessage: { findFirst: async () => null, findMany: async () => [], update: async () => ({}) },
    user: {
      findUnique: async () => ({ id: 'u-real', email: 'u@example.test', name: 'Real User' }),
      findFirst: async () => ({ id: 'u-real', email: 'u@example.test', name: 'Real User' }),
    },
    workspace: { findMany: async () => [], findUnique: async () => ({ id: 'w-1', kind: 'team' }) },
    subscription: { findFirst: async () => null, findMany: async () => [] },
    toolCallLog: { createMany: async () => ({ count: 0 }) },
    member: { findFirst: async () => memberFindFirstImpl(), findMany: async () => [] },
  },
}))

mock.module('../services/billing.service', () => ({
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: (reason?: string) => ({
    code: reason ?? 'usage_limit_reached',
    message: 'Usage limit reached',
    status: reason === 'account_banned' ? 403 : 402,
  }),
  hasAdvancedModelAccess: async () => true,
  getPlanStamp: async () => ({ planId: 'free', desktopUnlimited: false }),
  canPublishSubdomain: async () => false,
  getAlwaysOnAllowanceForWorkspace: async () => 0,
}))

mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => 'sess-sho700',
  closeSession: async () => ({ billedUsd: 0 }),
  setQualitySignals: () => {},
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => {},
}))

mock.module('../lib/resolve-pod-url', () => ({
  resolveProjectPodUrl: async () => ({ url: 'http://runtime-sho700.local' }),
}))

mock.module('../lib/runtime-token', () => ({
  deriveRuntimeToken: () => 'tok-sho700',
}))

mock.module('../lib/project-user-context', () => ({
  setProjectUser: () => {},
  getProjectUser: () => null,
}))

mock.module('../lib/warm-pool-self-heal', () => ({
  evictIfPodMissingAuth: async () => false,
}))

mock.module('../lib/knative-project-manager', () => ({
  getKnativeProjectManager: () => ({
    getStatus: async () => ({ exists: true, ready: true, url: 'http://k8s', replicas: 1 }),
    waitForReady: async () => {},
  }),
}))

// ─── Fetch mock: PostHog is recorded, the chat upstream is a canned stream ────

interface Capture {
  url: string
  body: { api_key: string; event: string; distinct_id: string; properties: Record<string, unknown> }
}

type FetchFn = (input: any, init?: RequestInit) => Promise<Response>
let chatUpstream: FetchFn = async () =>
  new Response('data: {"type":"data-turn-complete","data":{"status":"completed"}}\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
let posthogCalls: Capture[] = []
let posthogStatus: number | 'throw' = 200

const originalFetch = globalThis.fetch

// ─── System under test (imported AFTER all mocks) ────────────────────────────

const { projectChatRoutes } = await import('../routes/project-chat')

/**
 * Who is calling, as `authMiddleware` would have resolved it: a person in a
 * browser is a session, the project's own runtime is a runtime token.
 */
type CallerAuth = { userId: string; via: 'session' | 'runtimeToken' } | null

function buildApp(auth: CallerAuth = null) {
  const app = new Hono()
  if (auth) {
    app.use('*', async (c, next) => {
      c.set('auth' as never, { ...auth, isAuthenticated: true } as never)
      await next()
    })
  }
  app.route(
    '/api',
    projectChatRoutes({
      runtimeManager: {
        status: () => ({ status: 'running', url: 'http://localhost:5200', port: 5200 }),
        start: async () => ({ status: 'running' }),
        stop: async () => {},
        restart: async () => ({ status: 'running' }),
      } as any,
    }),
  )
  return app
}

function makeChatReq(body: Record<string, unknown>) {
  return new Request('http://x/api/projects/p-1/chat', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Give a fire-and-forget analytics call time to land. */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Poll until the fire-and-forget analytics call has run. */
async function settleUntil(predicate: () => boolean, timeoutMs = 2_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
}

const SIGNED_IN: CallerAuth = { userId: 'u-real', via: 'session' }

let turnSeq = 0

/**
 * One chat turn carrying the person's message, the way the app sends it; asserts
 * the response itself is unaffected by analytics.
 */
async function chatTurn(body: Record<string, unknown>, auth: CallerAuth = null) {
  const messageId = `ui-sho700-${++turnSeq}`
  const res = await buildApp(auth).fetch(
    makeChatReq({
      messageId,
      messages: [{ id: messageId, role: 'user', parts: [{ type: 'text', text: 'build me a CRM' }] }],
      ...body,
    }),
  )
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).toContain('data-turn-complete')
  return text
}

beforeEach(() => {
  loopsCalls.length = 0
  posthogCalls = []
  posthogStatus = 200
  memberFindFirstImpl = async () => ({ id: 'member-1' })
  process.env.POSTHOG_API_KEY = 'phc_sho700'
  ;(globalThis as any).fetch = async (input: any, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith(POSTHOG_HOST)) {
      if (posthogStatus === 'throw') throw new Error('network down')
      posthogCalls.push({ url, body: JSON.parse(String(init?.body)) })
      return new Response('{}', { status: posthogStatus })
    }
    return chatUpstream(input, init)
  }
  chatUpstream = async () =>
    new Response('data: {"type":"data-turn-complete","data":{"status":"completed"}}\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
})

afterEach(() => {
  globalThis.fetch = originalFetch
  delete process.env.POSTHOG_API_KEY
})

afterAll(() => {
  rmSync(WORKSPACES_DIR, { recursive: true, force: true })
})

describe('SHO-700 — a chat turn reaches PostHog and Loops from the route', () => {
  test('a real user turn posts chat_message_sent to PostHog keyed by user id and project', async () => {
    await chatTurn({ userId: 'u-real', chatSessionId: 'c-1' }, SIGNED_IN)
    await settleUntil(() => posthogCalls.length > 0 && loopsCalls.length > 0)

    expect(posthogCalls).toHaveLength(1)
    expect(posthogCalls[0].url).toBe(`${POSTHOG_HOST}/capture/`)
    expect(posthogCalls[0].body.api_key).toBe('phc_sho700')
    expect(posthogCalls[0].body.event).toBe('chat_message_sent')
    expect(posthogCalls[0].body.distinct_id).toBe('u-real')
    expect(posthogCalls[0].body.properties).toMatchObject({ project_id: 'p-1', surface: 'project', typed: true })

    // Drip campaign unchanged: Loops still sees the same turn.
    expect(loopsCalls).toEqual([
      {
        userId: 'u-real',
        event: 'chat_message_sent',
        properties: { surface: 'project', typed: true, project_id: 'p-1' },
      },
    ])
  })

  test('a runtime/system turn sends nothing to either sink', async () => {
    await chatTurn({ userId: 'system', chatSessionId: 'c-2' }, { userId: 'u-owner', via: 'runtimeToken' })
    await wait(300)

    expect(posthogCalls).toHaveLength(0)
    expect(loopsCalls).toHaveLength(0)
  })

  test('a turn with no billing user sends nothing to either sink', async () => {
    await chatTurn({ chatSessionId: 'c-3' })
    await wait(300)

    expect(posthogCalls).toHaveLength(0)
    expect(loopsCalls).toHaveLength(0)
  })

  test('without a PostHog key the turn still reaches Loops and the chat still streams', async () => {
    delete process.env.POSTHOG_API_KEY
    await chatTurn({ userId: 'u-real', chatSessionId: 'c-4' }, SIGNED_IN)
    await settleUntil(() => loopsCalls.length > 0)

    expect(posthogCalls).toHaveLength(0)
    expect(loopsCalls).toHaveLength(1)
  })

  test('a PostHog outage or 500 never affects the chat response', async () => {
    posthogStatus = 500
    await chatTurn({ userId: 'u-real', chatSessionId: 'c-5' }, SIGNED_IN)
    await settleUntil(() => posthogCalls.length > 0)

    posthogStatus = 'throw'
    await chatTurn({ userId: 'u-real', chatSessionId: 'c-6' }, SIGNED_IN)
    await settleUntil(() => loopsCalls.length >= 2)

    // Both turns completed with a full stream, and Loops still got both.
    expect(posthogCalls).toHaveLength(1)
    expect(loopsCalls).toHaveLength(2)
  })
})
