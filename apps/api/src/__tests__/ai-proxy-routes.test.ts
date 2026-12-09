// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'
/**
 * AI Proxy Route Handler Tests (unit-level, no server needed)
 *
 * Tests the proxy route handlers using Hono's built-in test utilities.
 * These tests validate the request handling logic without making real API calls.
 *
 * Run: bun test apps/api/src/__tests__/ai-proxy-routes.test.ts
 */

import { describe, test, expect, beforeAll, afterEach, mock } from 'bun:test'
import { Hono } from 'hono'
import { generateProxyToken } from '../lib/ai-proxy-token'
import {
  aiProxyRoutes,
  anthropicUsageToOpenAI,
  proxyOpenAIStream,
  splitOpenAICompletionUsage,
  splitOpenAIPromptUsage,
} from '../routes/ai-proxy'
import { withPrismaExports } from './helpers/prisma-mock-exports'

// Mock prisma to avoid database dependency
mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    project: {
      findFirst: async () => ({ id: 'test-project', name: 'Test' }),
      findUnique: async () => ({ id: 'test-project', workspaceId: 'test-workspace' }),
    },
    // Balance checks first resolve a workspace to its billing workspace
    // (child workspaces pool into a parent). Standalone workspace → self.
    workspace: {
      findUnique: async () => ({ parentWorkspaceId: null }),
    },
    subscription: {
      findFirst: async () => null,
    },
    workspaceGrant: {
      findMany: async () => [],
    },
    usageEvent: {
      create: async () => ({}),
    },
    usageWallet: {
      findUnique: async () => ({
        workspaceId: 'test-workspace',
        dailyIncludedUsd: 0.5,
        monthlyIncludedUsd: 10,
        monthlyIncludedAllocationUsd: 10,
        dailyUsedThisMonthUsd: 0,
        overageEnabled: false,
        overageHardLimitUsd: null,
        overageAccumulatedUsd: 0,
        stripeMeteredItemId: null,
        lastDailyReset: new Date(),
        // Rolling windows: unopened (null start, 0 used) → free plan has room.
        fiveHourWindowStart: null,
        fiveHourUsedUsd: 0,
        weeklyWindowStart: null,
        weeklyUsedUsd: 0,
      }),
      create: async (data: any) => data,
    },
  },
}))

// `POST /ai/proxy/tokens` authorizes through the RBAC engine; allow here, the
// refusal paths are covered in ai-proxy.expanded.test.ts.
const realAuthz = await import('../lib/authz')
mock.module('../lib/authz', () => ({ ...realAuthz, authorize: async () => ({ ok: true, access: {} }) }))

describe('AI Proxy Route Handlers', () => {
  let app: Hono
  let validToken: string

  beforeAll(async () => {
    app = new Hono()
    // Stands in for authMiddleware: `x-test-user` is the signed-in session.
    app.use('*', async (c, next) => {
      const userId = c.req.header('x-test-user')
      if (userId) c.set('auth' as any, { userId, isAuthenticated: true, via: 'session' })
      await next()
    })
    const proxyRouter = aiProxyRoutes()
    app.route('/api', proxyRouter)

    // Generate a valid test token
    validToken = await generateProxyToken('test-project', 'test-workspace', 'test-user')
  })

  // ===========================================================================
  // Health Check
  // ===========================================================================

  test('GET /api/ai/proxy/health returns status', async () => {
    const req = new Request('http://localhost/api/ai/proxy/health')
    const res = await app.fetch(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.status).toBe('ok')
    expect(data.providers).toBeDefined()
    expect(data.modelCount).toBeGreaterThan(0)
  })

  // ===========================================================================
  // Models
  // ===========================================================================

  test('a server (system) token signed the pre-fix way is refused at the proxy even with the title_generation usage tag', async () => {
    const { createHmac } = await import('node:crypto')
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const iat = Math.floor(Date.now() / 1000)
    const input = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ projectId: 'system', workspaceId: 'system', type: 'ai-proxy', iat, exp: iat + 7 * 24 * 3600 })}`
    const leaked = `${input}.${createHmac('sha256', process.env.AI_PROXY_SECRET!).update(input).digest('base64url')}`
    const send = (token: string) => app.fetch(new Request('http://localhost/api/ai/anthropic/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': token,
        'anthropic-version': '2023-06-01',
        'x-shogo-usage-tag': 'title_generation',
      },
      body: JSON.stringify({ model: 'claude-3-haiku-20240307', messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 }),
    }))
    expect((await send(leaked)).status).toBe(401)
    const current = await generateProxyToken('system', 'system', undefined, 60 * 60 * 1000)
    expect((await send(current)).status).not.toBe(401)
  })

  test('GET /api/ai/v1/models rejects without auth', async () => {
    const req = new Request('http://localhost/api/ai/v1/models')
    const res = await app.fetch(req)
    expect(res.status).toBe(401)

    const data = await res.json() as any
    expect(data.error.type).toBe('authentication_error')
  })

  test('GET /api/ai/v1/models returns models with valid token', async () => {
    const req = new Request('http://localhost/api/ai/v1/models', {
      headers: { Authorization: `Bearer ${validToken}` },
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.object).toBe('list')
    expect(Array.isArray(data.data)).toBe(true)
    expect(data.data.length).toBeGreaterThan(0)

    // Check that models have correct structure
    const firstModel = data.data[0]
    expect(firstModel.id).toBeDefined()
    expect(firstModel.object).toBe('model')
    expect(firstModel.owned_by).toBeDefined()
    expect(typeof firstModel.available).toBe('boolean')
  })

  // ===========================================================================
  // OpenAI-compatible Completions
  // ===========================================================================

  test('POST /api/ai/v1/chat/completions rejects without auth', async () => {
    const req = new Request('http://localhost/api/ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(401)
  })

  test('POST /api/ai/v1/chat/completions rejects unknown model', async () => {
    const req = new Request('http://localhost/api/ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        model: 'unknown-model-xyz',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error.code).toBe('model_not_found')
  })

  test('POST /api/ai/v1/chat/completions rejects missing model', async () => {
    const req = new Request('http://localhost/api/ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(400)

    const data = await res.json() as any
    expect(data.error.code).toBe('model_required')
  })

  // ===========================================================================
  // Anthropic Native Pass-Through
  // ===========================================================================

  test('POST /api/ai/anthropic/v1/messages rejects without x-api-key', async () => {
    const req = new Request('http://localhost/api/ai/anthropic/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-3-haiku-20240307',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 10,
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(401)

    const data = await res.json() as any
    expect(data.error.type).toBe('authentication_error')
  })

  test('POST /api/ai/anthropic/v1/messages rejects invalid token', async () => {
    const req = new Request('http://localhost/api/ai/anthropic/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'not-a-valid-token',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-haiku-20240307',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 10,
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(401)
  })

  test('POST /api/ai/anthropic/v1/messages accepts valid proxy token as x-api-key', async () => {
    // This test validates the auth flow but won't succeed with real Anthropic
    // unless ANTHROPIC_API_KEY is set. We test the auth validation path.
    const req = new Request('http://localhost/api/ai/anthropic/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': validToken,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-haiku-20240307',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 10,
      }),
    })
    const res = await app.fetch(req)

    // Should be 503 (Anthropic not configured) rather than 401 (auth failed)
    // This proves the token was accepted and validated successfully
    if (!process.env.ANTHROPIC_API_KEY) {
      expect(res.status).toBe(503)
      const data = await res.json() as any
      expect(data.error.type).toBe('api_error')
      expect(data.error.message).toContain('not configured')
    } else {
      // If Anthropic key is configured, we should get a real response
      expect(res.status).toBe(200)
    }
  })

  // ===========================================================================
  // Anthropic Token Counting Pass-Through
  // ===========================================================================

  test('POST /api/ai/anthropic/v1/messages/count_tokens rejects without auth', async () => {
    const req = new Request('http://localhost/api/ai/anthropic/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-3-haiku-20240307',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(401)
  })

  // ===========================================================================
  // Anthropic Models Pass-Through
  // ===========================================================================

  test('GET /api/ai/anthropic/v1/models rejects without auth', async () => {
    const req = new Request('http://localhost/api/ai/anthropic/v1/models')
    const res = await app.fetch(req)
    expect(res.status).toBe(401)
  })

  // ===========================================================================
  // Token Generation
  // ===========================================================================

  test('POST /api/ai/proxy/tokens generates token for valid project', async () => {
    const req = new Request('http://localhost/api/ai/proxy/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'test-user' },
      body: JSON.stringify({
        projectId: 'test-project',
        workspaceId: 'test-workspace',
      }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(200)

    const data = await res.json() as any
    expect(data.token).toBeDefined()
    expect(data.projectId).toBe('test-project')
    expect(data.workspaceId).toBe('test-workspace')
  })

  test('POST /api/ai/proxy/tokens rejects missing fields', async () => {
    const req = new Request('http://localhost/api/ai/proxy/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'test-user' },
      body: JSON.stringify({ projectId: 'test-project' }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(400)
  })

  test('POST /api/ai/proxy/tokens refuses a caller with no session (401)', async () => {
    const req = new Request('http://localhost/api/ai/proxy/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'test-project', workspaceId: 'test-workspace', userId: 'test-user' }),
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(401)
  })
})

describe('splitOpenAIPromptUsage', () => {
  test('plain OpenAI usage: cached tokens are carved out of prompt_tokens', () => {
    expect(splitOpenAIPromptUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 } }))
      .toEqual({ inputTokens: 200, cachedInputTokens: 800, cacheWriteTokens: 0 })
  })

  test('OpenRouter-style cache writes are counted inside prompt_tokens and cached_tokens', () => {
    expect(splitOpenAIPromptUsage({
      prompt_tokens: 7203,
      prompt_tokens_details: { cached_tokens: 7200, cache_write_tokens: 1200 },
    })).toEqual({ inputTokens: 3, cachedInputTokens: 6000, cacheWriteTokens: 1200 })
  })

  test('DeepSeek hit/miss counters', () => {
    expect(splitOpenAIPromptUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40 }))
      .toEqual({ inputTokens: 40, cachedInputTokens: 60, cacheWriteTokens: 0 })
  })

  test('missing usage is all zeros', () => {
    expect(splitOpenAIPromptUsage(undefined)).toEqual({ inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 })
  })
})

describe('splitOpenAICompletionUsage', () => {
  test('Gemini: thinking tokens left only in total_tokens are billed as output', () => {
    expect(splitOpenAICompletionUsage({ prompt_tokens: 36, completion_tokens: 5, total_tokens: 103 }))
      .toEqual({ outputTokens: 67, reasoningTokens: 62 })
  })

  test('OpenAI: reasoning already inside completion_tokens is not counted twice', () => {
    expect(splitOpenAICompletionUsage({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 30 },
    })).toEqual({ outputTokens: 50, reasoningTokens: 30 })
  })

  test('missing or short total_tokens never produces a negative output', () => {
    expect(splitOpenAICompletionUsage({ prompt_tokens: 100, completion_tokens: 50 }))
      .toEqual({ outputTokens: 50, reasoningTokens: 0 })
    expect(splitOpenAICompletionUsage({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 120 }))
      .toEqual({ outputTokens: 50, reasoningTokens: 0 })
    expect(splitOpenAICompletionUsage(undefined)).toEqual({ outputTokens: 0, reasoningTokens: 0 })
  })

  test('cache shapes leave no gap, so output stays completion_tokens', () => {
    // anthropicUsageToOpenAI sets total_tokens = prompt_tokens + completion_tokens.
    expect(splitOpenAICompletionUsage(anthropicUsageToOpenAI(1000, 900, 100, 50)))
      .toEqual({ outputTokens: 50, reasoningTokens: 0 })
    // DeepSeek prompt_cache_hit/miss counters.
    expect(splitOpenAICompletionUsage({
      prompt_tokens: 100,
      completion_tokens: 40,
      total_tokens: 140,
      prompt_cache_hit_tokens: 60,
      prompt_cache_miss_tokens: 40,
    })).toEqual({ outputTokens: 40, reasoningTokens: 0 })
  })
})

describe('proxyOpenAIStream — Gemini thinking tokens', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('the SSE final chunk bills unreported thinking tokens as output', async () => {
    globalThis.fetch = (async () => new Response(
      [
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hi"}}]}',
        '',
        'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":36,"completion_tokens":5,"total_tokens":103}}',
        '',
        'data: [DONE]',
        '',
      ].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )) as any

    const completions: number[][] = []
    const res = await proxyOpenAIStream(
      { model: 'gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'hi' }] } as any,
      'google-key',
      { provider: 'google', apiModel: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite' },
      (...args: number[]) => completions.push(args),
    )
    // onComplete fires from the transform's flush, so the body must be read.
    await res.text()

    // (inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cacheWriteTokens)
    expect(completions).toEqual([[36, 67, 0, 62, 0]])
  })
})
