// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-731 — every OpenAI request on our key carries a server-set
 * `safety_identifier` (the acting user, else the workspace), and a client can
 * neither spoof it nor smuggle it to a provider that does not take the field.
 *
 * No real network: `globalThis.fetch` is stubbed at file scope and every
 * upstream body is read back from the captured `RequestInit`.
 *
 *   bun test apps/api/src/routes/__tests__/ai-proxy-safety-identifier.test.ts
 */

process.env.AI_PROXY_SECRET = 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret'
delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY
delete process.env.SHOGO_CLOUD_URL
delete process.env.GOOGLE_BASE_URL

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from '../../__tests__/helpers/prisma-mock-exports'

const OPENAI_KEY = 'sk-test-openai-safety-identifier'
const GOOGLE_KEY = 'AIza-test-google-safety-identifier'
const ANTHROPIC_KEY = 'sk-ant-test-safety-identifier'
const OPENROUTER_KEY = 'sk-or-test-safety-identifier'
const PUBLIC_KEY = 'shogo_sk_test1234567890abcdef'

const PUBLIC_MODELS_JSON = JSON.stringify([
  { publicId: 'hoshi-1.0', displayName: 'Hoshi 1.0', backingModelId: 'gpt-5.5', enabled: true },
])

mock.module('../../lib/prisma', () =>
  withPrismaExports({
    prisma: {
      apiKey: {
        findUnique: async ({ where }: any) =>
          where?.keyHash
            ? {
                id: 'key-1',
                workspaceId: 'ws-1',
                userId: 'user-1',
                revokedAt: null,
                expiresAt: null,
                kind: 'user',
                deviceId: null,
              }
            : null,
        update: async () => ({}),
      },
      platformSetting: {
        findUnique: async ({ where }: any) =>
          where?.key === 'public-models' ? { key: 'public-models', value: PUBLIC_MODELS_JSON } : null,
        findMany: async () => [],
      },
      project: {
        findFirst: async () => ({ id: 'proj-1', name: 'Test' }),
        findUnique: async () => ({ id: 'proj-1', workspaceId: 'ws-1' }),
      },
      modelDefinition: { findMany: async () => [] },
      modelProvider: { findMany: async () => [] },
      workspace: { findUnique: async () => ({ parentWorkspaceId: null }) },
      usageEvent: { create: async () => ({}) },
      usageWallet: {
        findUnique: async () => ({
          workspaceId: 'ws-1',
          monthlyIncludedUsd: 20,
          dailyIncludedUsd: 10,
          dailyUsedThisMonthUsd: 0,
          fiveHourWindowStart: null,
          fiveHourUsedUsd: 0,
          weeklyWindowStart: null,
          weeklyUsedUsd: 0,
          overageEnabled: false,
          overageHardLimitUsd: null,
          overageAccumulatedUsd: 0,
        }),
        upsert: async (a: any) => a.create,
        update: async (a: any) => a.data,
      },
      subscription: { findFirst: async () => ({ planId: 'pro', status: 'active' }) },
    },
  }),
)

const billingStub = () => ({
  SYSTEM_WORKSPACE_ID: 'system',
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true as const }),
  usageLimitErrorPayload: (reason?: string) => ({
    code: reason ?? 'usage_limit_reached',
    message: 'Usage limit reached.',
    status: 402,
  }),
  hasAdvancedModelAccess: async () => true,
  hasPaidSubscription: async () => true,
  resolveBillingWorkspaceId: async (workspaceId: string) => workspaceId,
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 100 }),
  getSubscription: async () => ({ planId: 'pro', status: 'active' }),
  getUsageWallet: async () => ({ workspaceId: 'ws-1' }),
  getUsageWindows: async () => null,
  ensureSystemWorkspace: async () => ({}),
})
mock.module('../../services/billing.service', billingStub)
mock.module('../../services/billing-runtime', billingStub)

const billingSessionStub = () => ({
  openSession: async () => {},
  closeSession: async () => ({ billedUsd: 0, rawUsd: 0, totalTokens: 0 }),
  hasSession: async () => false,
  hasActiveSession: async () => false,
  accumulateUsage: async () => false,
  accumulateImageUsage: async () => false,
  accumulateVideoUsage: async () => false,
  accumulate3dUsage: async () => false,
  accumulateMusicUsage: async () => false,
  getPendingBilledUsd: async () => 0,
  setQualitySignals: async () => false,
  recordTurnUsage: async () => ({ billedUsd: 0, rawUsd: 0, totalTokens: 0 }),
})
mock.module('../../lib/proxy-billing-session-runtime', billingSessionStub)
mock.module('../../lib/proxy-billing-session', billingSessionStub)
mock.module('../../lib/project-user-context', () => ({ getProjectUser: () => 'test-user' }))

// ---------------------------------------------------------------------------
// Fetch stub — one queued responder per upstream call
// ---------------------------------------------------------------------------
const originalFetch = globalThis.fetch
let fetches: Array<{ url: string; init?: RequestInit }> = []
let responders: Array<(url: string, init?: RequestInit) => Response> = []

function queue(handler: (url: string, init?: RequestInit) => Response) {
  responders.push(handler)
}

function lastFetch() {
  const call = fetches[fetches.length - 1]
  if (!call) throw new Error('no fetch was made')
  return call
}

function lastJsonBody(): any {
  const body = lastFetch().init?.body
  if (typeof body !== 'string') throw new Error('last fetch body was not JSON')
  return JSON.parse(body)
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const openAIChatJson = () =>
  json({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  })

const openAIChatSse = () =>
  new Response(
    [
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}',
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}',
      'data: [DONE]',
      '',
    ].join('\n\n'),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )

const openAIResponsesJson = () =>
  json({
    id: 'resp_1',
    object: 'response',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] }],
    usage: { input_tokens: 3, output_tokens: 2 },
  })

const openAIResponsesSse = () =>
  new Response(
    [
      'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.5"}}',
      'data: {"type":"response.output_text.delta","delta":"hi"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":2}}}',
      '',
    ].join('\n\n'),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )

const anthropicJson = () =>
  json({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 2 },
  })

const imageJson = () => json({ created: 1, data: [{ b64_json: 'AA==' }] })

beforeAll(() => {
  process.env.OPENAI_API_KEY = OPENAI_KEY
  process.env.GOOGLE_API_KEY = GOOGLE_KEY
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY
  process.env.OPENROUTER_API_KEY = OPENROUTER_KEY
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url
    fetches.push({ url, init })
    const respond = responders.shift()
    if (!respond) throw new Error(`unexpected fetch: ${url}`)
    return respond(url, init)
  }) as any
})

afterAll(() => {
  globalThis.fetch = originalFetch
  delete process.env.OPENAI_API_KEY
  delete process.env.GOOGLE_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.OPENROUTER_API_KEY
})

beforeEach(() => {
  fetches = []
  responders = []
})

// Imports AFTER the mocks.
const { aiProxyRoutes, buildOpenAICompatibleBody, __setEarlySseTimingForTests } = await import('../ai-proxy')
const { publicApiRoutes } = await import('../public-api')
const { generateProxyToken } = await import('../../lib/ai-proxy-token')
const { openaiSafetyIdentifier, openaiSafetyIdentifierForSubject } = await import(
  '../../lib/openai-safety-identifier'
)
const { signRequesterTicket, REQUESTER_TICKET_HEADER } = await import('../../lib/requester-ticket')
const { primePublicModels } = await import('../../services/public-models.service')

const proxyApp = new Hono()
proxyApp.route('/api', aiProxyRoutes())
const publicApp = new Hono()
publicApp.route('/v1', publicApiRoutes())

let tokenA = ''
let tokenB = ''
const SID_A = openaiSafetyIdentifier({ userId: 'user-a', workspaceId: 'ws-1' })
const SID_B = openaiSafetyIdentifier({ userId: 'user-b', workspaceId: 'ws-1' })
const SID_WS = openaiSafetyIdentifier({ workspaceId: 'ws-1' })
const SID_PUBLIC_KEY_USER = openaiSafetyIdentifier({ userId: 'user-1', workspaceId: 'ws-1' })

beforeAll(async () => {
  __setEarlySseTimingForTests({ graceMs: 5, keepaliveMs: 5_000, maxWaitMs: 50 })
  tokenA = await generateProxyToken('proj-1', 'ws-1', 'user-a')
  tokenB = await generateProxyToken('proj-1', 'ws-1', 'user-b')
  await primePublicModels()
})

function postProxy(path: string, token: string, body: unknown, headers: Record<string, string> = {}) {
  return proxyApp.fetch(
    new Request(`http://localhost/api${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )
}

function postPublic(path: string, body: unknown) {
  return publicApp.fetch(
    new Request(`http://localhost/v1${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${PUBLIC_KEY}` },
      body: JSON.stringify(body),
    }),
  )
}

// ===========================================================================
// AC1 — the identifier itself
// ===========================================================================
describe('openaiSafetyIdentifier (unit)', () => {
  test('same user always gets the same identifier, two users get different ones', () => {
    expect(openaiSafetyIdentifier({ userId: 'user-a', workspaceId: 'ws-1' })).toBe(SID_A)
    expect(openaiSafetyIdentifier({ userId: 'user-a', workspaceId: 'ws-1' })).toBe(SID_A)
    expect(SID_A).not.toBe(SID_B)
  })

  test('actingUserId wins over userId', () => {
    expect(openaiSafetyIdentifier({ userId: 'user-b', actingUserId: 'user-a', workspaceId: 'ws-1' })).toBe(SID_A)
  })

  test('with no user it is the workspace-derived value', () => {
    expect(openaiSafetyIdentifier({ workspaceId: 'ws-1' })).toBe(SID_WS)
    expect(openaiSafetyIdentifier({ userId: null, actingUserId: null, workspaceId: 'ws-1' })).toBe(SID_WS)
    expect(openaiSafetyIdentifier({ workspaceId: 'ws-1' })).toBe(openaiSafetyIdentifierForSubject('w:ws-1'))
  })

  test('format: sid_ prefix, base64url, ≤ 64 chars, no raw id or workspace embedded', () => {
    for (const sid of [SID_A, SID_B, SID_WS]) {
      expect(sid.startsWith('sid_')).toBe(true)
      expect(sid.length).toBeLessThanOrEqual(64)
      expect(sid).toBe('sid_' + sid.slice(4))
      expect(sid).toMatch(/^sid_[A-Za-z0-9_-]+$/)
    }
    expect(SID_A).not.toContain('user-a')
    expect(SID_A).not.toContain('ws-1')
    expect(SID_WS).not.toContain('ws-1')
  })
})

// ===========================================================================
// AC5 (unit) — the body builder keeps the field only for direct OpenAI
// ===========================================================================
describe('buildOpenAICompatibleBody — safety_identifier routing', () => {
  const request = (over: Record<string, unknown> = {}) =>
    ({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
      user: 'x',
      ...over,
    }) as any

  test('direct OpenAI keeps safety_identifier and drops user', () => {
    const body = buildOpenAICompatibleBody(
      request({ safety_identifier: SID_A }),
      { provider: 'openai', apiModel: 'gpt-5.5', displayName: 'GPT' } as any,
      {},
    )
    expect(body.safety_identifier).toBe(SID_A)
    expect(body.user).toBeUndefined()
  })

  test('Google strips safety_identifier', () => {
    const body = buildOpenAICompatibleBody(
      request(),
      { provider: 'google', apiModel: 'gemini-4-carbon', displayName: 'Gemini' } as any,
      {},
    )
    expect(body.safety_identifier).toBeUndefined()
  })

  test('custom (the failover config shape) strips safety_identifier', () => {
    const body = buildOpenAICompatibleBody(
      request(),
      { provider: 'custom', apiModel: 'm', displayName: 'm', baseUrl: 'https://api.deepseek.com' } as any,
      {},
    )
    expect(body.safety_identifier).toBeUndefined()
  })

  test('OpenRouter strips safety_identifier', () => {
    const body = buildOpenAICompatibleBody(
      request(),
      { provider: 'openrouter', apiModel: 'meta-llama/llama-3.1-405b-instruct', displayName: 'OR' } as any,
      {},
    )
    expect(body.safety_identifier).toBeUndefined()

    const openrouterHost = buildOpenAICompatibleBody(
      request(),
      { provider: 'openai', apiModel: 'm', displayName: 'm', baseUrl: 'https://openrouter.ai/api/v1' } as any,
      {},
    )
    expect(openrouterHost.safety_identifier).toBeUndefined()
  })
})

// ===========================================================================
// AC2 + AC3 — ai-proxy chat/completions (stream and non-stream)
// ===========================================================================
describe('ai-proxy /ai/v1/chat/completions', () => {
  test('non-stream: overwrites a spoofed safety_identifier and removes user', async () => {
    queue(() => openAIChatJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/chat/completions')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_A)
    expect(upstream.user).toBeUndefined()
  })

  test('stream: overwrites a spoofed safety_identifier and removes user', async () => {
    queue(() => openAIChatSse())
    const res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'gpt-5.5',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    await res.text()
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_A)
    expect(upstream.user).toBeUndefined()
  })

  test('two users get two identifiers; the same token twice gets the same one', async () => {
    for (const [token, expected] of [
      [tokenA, SID_A],
      [tokenB, SID_B],
      [tokenA, SID_A],
    ] as const) {
      queue(() => openAIChatJson())
      const res = await postProxy('/ai/v1/chat/completions', token, {
        model: 'gpt-5.5',
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(200)
      expect(lastJsonBody().safety_identifier).toBe(expected)
    }
    expect(SID_A).not.toBe(SID_B)
  })

  test("a requester ticket for person A on B's token produces A's identifier", async () => {
    const ticket = signRequesterTicket({ projectId: 'proj-1', userId: 'user-a' })
    queue(() => openAIChatJson())
    const res = await postProxy(
      '/ai/v1/chat/completions',
      tokenB,
      { model: 'gpt-5.5', messages: [{ role: 'user', content: 'hi' }] },
      { [REQUESTER_TICKET_HEADER]: ticket },
    )
    expect(res.status).toBe(200)
    expect(lastJsonBody().safety_identifier).toBe(SID_A)
  })

  test('a token with no user falls back to the workspace identifier', async () => {
    const tokenNoUser = await generateProxyToken('proj-1', 'ws-1')
    queue(() => openAIChatJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenNoUser, {
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(lastJsonBody().safety_identifier).toBe(SID_WS)
  })
})

// ===========================================================================
// AC2 — ai-proxy Responses (stream and non-stream)
// ===========================================================================
describe('ai-proxy /ai/v1/responses', () => {
  test('non-stream: sets the server identifier and removes user', async () => {
    queue(() => openAIResponsesJson())
    const res = await postProxy('/ai/v1/responses', tokenA, {
      model: 'gpt-5.5',
      input: 'hi',
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/responses')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_A)
    expect(upstream.user).toBeUndefined()
  })

  test('stream: sets the server identifier and removes user', async () => {
    queue(() => openAIResponsesSse())
    const res = await postProxy('/ai/v1/responses', tokenB, {
      model: 'gpt-5.5',
      stream: true,
      input: 'hi',
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    await res.text()
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_B)
    expect(upstream.user).toBeUndefined()
  })
})

// ===========================================================================
// AC2 — the Anthropic → OpenAI bridge
// ===========================================================================
describe('ai-proxy /ai/anthropic/v1/messages → OpenAI bridge', () => {
  test('the converted OpenAI body carries the server identifier', async () => {
    queue(() => openAIChatJson())
    const res = await proxyApp.fetch(
      new Request('http://localhost/api/ai/anthropic/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': tokenA,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'gpt-5.5',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
          safety_identifier: 'spoof',
        }),
      }),
    )
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/chat/completions')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_A)
  })
})

// ===========================================================================
// AC4 — images
// ===========================================================================
describe('ai-proxy images', () => {
  test('image generations JSON body carries safety_identifier', async () => {
    queue(() => imageJson())
    const res = await postProxy('/ai/v1/images/generations', tokenA, {
      model: 'gpt-image-2.5-flare',
      prompt: 'a red square',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/images/generations')
    expect(lastJsonBody().safety_identifier).toBe(SID_A)
  })

  test('image edits multipart form carries safety_identifier', async () => {
    queue(() => imageJson())
    const form = new FormData()
    form.append('prompt', 'make it blue')
    form.append('model', 'gpt-image-2.5-flare')
    form.append('image', new File([new Uint8Array([137, 80, 78, 71])], 'a.png', { type: 'image/png' }))
    const res = await proxyApp.fetch(
      new Request('http://localhost/api/ai/v1/images/edits', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}` },
        body: form,
      }),
    )
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/images/edits')
    const sent = lastFetch().init?.body
    expect(sent instanceof FormData).toBe(true)
    expect((sent as FormData).get('safety_identifier')).toBe(SID_A)
  })
})

// ===========================================================================
// AC5 — other providers never see the field
// ===========================================================================
describe('other providers never receive safety_identifier', () => {
  test('Google', async () => {
    queue(() => openAIChatJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toContain('generativelanguage.googleapis.com')
    expect(lastJsonBody().safety_identifier).toBeUndefined()
  })

  test('OpenRouter', async () => {
    queue(() => openAIChatJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'openrouter:meta-llama/llama-3.1-405b-instruct',
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toContain('openrouter.ai')
    expect(lastJsonBody().safety_identifier).toBeUndefined()
  })

  test('Anthropic', async () => {
    queue(() => anthropicJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.anthropic.com/v1/messages')
    expect(lastJsonBody().safety_identifier).toBeUndefined()
  })
})

// ===========================================================================
// AC2 — public-api chat/completions and Responses
// ===========================================================================
describe('public-api /v1', () => {
  test('chat/completions (non-stream): server value, no user, spoof overwritten', async () => {
    queue(() => openAIChatJson())
    const res = await postPublic('/chat/completions', {
      model: 'hoshi-1.0',
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_PUBLIC_KEY_USER)
    expect(upstream.user).toBeUndefined()
  })

  test('chat/completions (stream): server value, no user, spoof overwritten', async () => {
    queue(() => openAIChatSse())
    const res = await postPublic('/chat/completions', {
      model: 'hoshi-1.0',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    await res.text()
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_PUBLIC_KEY_USER)
    expect(upstream.user).toBeUndefined()
  })

  test('Responses (non-stream): server value, no user, spoof overwritten', async () => {
    queue(() => openAIResponsesJson())
    const res = await postPublic('/responses', {
      model: 'hoshi-1.0',
      input: 'hi',
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/responses')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_PUBLIC_KEY_USER)
    expect(upstream.user).toBeUndefined()
  })

  test('Responses (stream): server value, no user, spoof overwritten', async () => {
    queue(() => openAIResponsesSse())
    const res = await postPublic('/responses', {
      model: 'hoshi-1.0',
      stream: true,
      input: 'hi',
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    await res.text()
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_PUBLIC_KEY_USER)
    expect(upstream.user).toBeUndefined()
  })
})
