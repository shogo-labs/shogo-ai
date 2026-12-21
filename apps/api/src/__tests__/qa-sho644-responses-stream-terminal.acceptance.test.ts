// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'
/**
 * SHO-644 — QA acceptance, at the route prod traffic actually takes.
 *
 * `ai-proxy-streaming.test.ts` proves `wrapSseForErrorVisibility` understands the
 * Responses API when it is *given* `terminal: 'openai-responses'`. It cannot prove
 * `POST /ai/v1/responses` passes that option: delete the option from the route and
 * the unit file stays green while every finished GPT-5.x turn is flagged truncated
 * again in prod. These two tests drive the real router end-to-end with a recorded-
 * shape upstream body, so they fail if the wiring regresses.
 *
 *   bun --no-env-file --conditions=development test \
 *     src/__tests__/qa-sho644-responses-stream-terminal.acceptance.test.ts
 */

import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY
delete process.env.GOOGLE_API_KEY
process.env.OPENAI_API_KEY = 'sk-openai-test'

let walletStub: any
let subStub: any

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    project: {
      findFirst: async () => ({ id: 'proj-1', name: 'Test' }),
      findUnique: async () => ({ id: 'proj-1', workspaceId: 'ws-1' }),
    },
    apiKey: {
      findUnique: async () => null,
      update: async () => ({}),
    },
    usageEvent: {
      create: async () => ({}),
    },
    usageWallet: {
      findUnique: async () => walletStub,
      create: async (args: any) => args.data,
      update: async (args: any) => args.data,
      upsert: async (args: any) => args.create,
    },
    subscription: {
      findFirst: async () => subStub,
      upsert: async () => subStub,
    },
  },
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: (reason?: string) => ({ code: reason ?? 'usage_limit_reached', message: 'limit', status: reason === 'account_banned' ? 403 : 402 }),
  hasAdvancedModelAccess: async () => true,
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 100 }),
  getSubscription: async () => subStub,
  getUsageWallet: async () => walletStub,
  syncFromStripe: async () => ({}),
  allocateMonthlyIncluded: async () => ({}),
}))

mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => null,
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => {},
  accumulateImageUsage: () => {},
  setQualitySignals: () => false,
  closeSession: async () => null,
}))

mock.module('../lib/project-user-context', () => ({
  getProjectUser: () => 'test-user',
}))

const originalFetch = globalThis.fetch
let lastFetchUrl: string | null = null
let nextFetchResponses: Array<() => Response> = []

beforeAll(() => {
  globalThis.fetch = (async (input: any) => {
    lastFetchUrl = typeof input === 'string' ? input : input.url
    const next = nextFetchResponses.shift()
    if (next) return next() as any
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }) as any
  }) as any
})

afterAll(() => {
  globalThis.fetch = originalFetch
})

beforeEach(() => {
  lastFetchUrl = null
  nextFetchResponses = []
  delete process.env.SHOGO_API_KEY
  delete process.env.SHOGO_CLOUD_URL
  walletStub = {
    workspaceId: 'ws-1',
    monthlyIncludedUsd: 20,
    monthlyIncludedAllocationUsd: 20,
    dailyIncludedUsd: 0.5,
    dailyUsedThisMonthUsd: 0,
    overageEnabled: false,
    overageHardLimitUsd: null,
    overageAccumulatedUsd: 0,
    stripeMeteredItemId: null,
    lastDailyReset: new Date(),
    lastMonthlyReset: new Date(),
  }
  subStub = {
    id: 'sub_1',
    workspaceId: 'ws-1',
    planId: 'pro',
    status: 'active',
    billingInterval: 'monthly',
    currentPeriodEnd: new Date(Date.now() + 86_400_000),
    cancelAtPeriodEnd: false,
  }
})

const { Hono } = await import('hono')
const { aiProxyRoutes } = await import('../routes/ai-proxy')
const { generateProxyToken } = await import('../lib/ai-proxy-token')

function buildApp() {
  const app = new Hono()
  app.route('/api', aiProxyRoutes())
  return app
}

let TOKEN: string
beforeAll(async () => {
  TOKEN = await generateProxyToken('proj-1', 'ws-1', 'user-1')
})

async function postResponses(body: Record<string, unknown>): Promise<Response> {
  const app = buildApp()
  return app.fetch(new Request('http://x/api/ai/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  }))
}

/**
 * The body OpenAI really sends for a finished turn: named events, no `[DONE]`,
 * and a `response.completed` line carrying the entire response (24 KB here).
 */
function completedResponsesBody(terminate: 'response.completed' | null): string {
  const events = [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello"}',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":" world"}',
  ]
  if (terminate) {
    const response = {
      id: 'resp_1',
      status: terminate.slice('response.'.length),
      output_text: 'Hello world',
      padding: 'x'.repeat(24_000),
    }
    events.push(`event: ${terminate}\ndata: {"type":"${terminate}","response":${JSON.stringify(response)}}`)
  }
  return `${events.join('\n\n')}\n\n`
}

function injectedErrorFrames(sse: string): string[] {
  return sse.split('\n\n').filter((block) => block.includes('"stream_error"'))
}

describe('SHO-644: POST /ai/v1/responses does not flag a finished stream truncated', () => {
  test('AC1 at the route: a 24 KB response.completed stream reaches the client untouched', async () => {
    const upstream = completedResponsesBody('response.completed')
    expect(upstream.length).toBeGreaterThan(8_192)
    nextFetchResponses.push(() => new Response(upstream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    const res = await postResponses({ model: 'gpt-4o-mini', input: 'hi', stream: true })

    expect(res.status).toBe(200)
    expect(lastFetchUrl).toContain('/v1/responses')
    const text = await res.text()
    expect(injectedErrorFrames(text)).toHaveLength(0)
    expect(text).not.toContain('upstream_truncated')
    expect(text).not.toContain('"stream_error"')
    expect(text).toBe(upstream)
  })

  test('AC4 at the route: a stream that stops mid-reply still gets exactly one truncated frame', async () => {
    const upstream = completedResponsesBody(null)
    nextFetchResponses.push(() => new Response(upstream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    const res = await postResponses({ model: 'gpt-4o-mini', input: 'hi', stream: true })

    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toStartWith(upstream)
    const frames = injectedErrorFrames(text)
    expect(frames).toHaveLength(1)
    expect(frames[0]).toContain('upstream_truncated')
  })
})
