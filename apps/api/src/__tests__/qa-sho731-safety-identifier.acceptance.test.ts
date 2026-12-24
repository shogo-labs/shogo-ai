// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-731 QA acceptance — every OpenAI request on our key carries a
 * server-set `safety_identifier` (hashed acting user, else workspace), and a
 * client cannot spoof it or push it onto a provider that does not take it.
 *
 * Drives the real routes with real signed proxy tokens and real requester
 * tickets; `globalThis.fetch` is stubbed so every upstream body is read back
 * from the captured `RequestInit` and nothing reaches OpenAI.
 *
 *   bun test apps/api/src/__tests__/qa-sho731-safety-identifier.acceptance.test.ts
 */

process.env.AI_PROXY_SECRET = 'qa-sho731-proxy-secret'
process.env.BETTER_AUTH_SECRET = 'qa-sho731-better-auth-secret'
// 32-byte master key so the registry can decrypt the DB provider key used by
// the failover test.
process.env.SECRETS_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY
delete process.env.SHOGO_CLOUD_URL
delete process.env.GOOGLE_BASE_URL

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'
import { encryptSecret } from '../lib/secret-crypto'

const OPENAI_KEY = 'sk-qa-sho731-openai'
const GOOGLE_KEY = 'AIza-qa-sho731-google'
const ANTHROPIC_KEY = 'sk-ant-qa-sho731'
const OPENROUTER_KEY = 'sk-or-qa-sho731'
const DEEPSEEK_KEY = 'sk-qa-sho731-deepseek'
const PUBLIC_KEY = 'shogo_sk_qa731test1234567890abcdef'
const PUBLIC_MODELS_JSON = JSON.stringify([
  { publicId: 'hoshi-1.0', displayName: 'Hoshi 1.0', backingModelId: 'gpt-5.5', enabled: true },
])

// A DB-routed OpenAI model with a pre-first-byte failover target (the shape
// the plan calls "custom/failover"): the OpenAI attempt must carry the
// server identifier, the DeepSeek fallback attempt must never see it.
const OPENAI_FAILOVER_UUID = '73123123-0000-4000-8000-000000000001'

const DB_PROVIDERS = [
  {
    id: 'prov-qa-deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    authStyle: 'bearer',
    encryptedApiKey: encryptSecret(DEEPSEEK_KEY),
    enabled: true,
  },
]

const DB_MODELS = [
  {
    id: OPENAI_FAILOVER_UUID,
    provider: 'openai',
    providerId: null,
    apiModel: 'gpt-5.5',
    displayName: 'GPT 5.5 (failover QA)',
    shortDisplayName: 'GPT 5.5',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    maxOutputTokens: 128000,
    enabled: true,
    sortOrder: 900,
    aliases: [],
    capabilities: {
      fallback: { providerId: 'prov-qa-deepseek', apiModel: 'deepseek-flash' },
    },
    inputPerMillion: 2,
    cachedInputPerMillion: 0.2,
    cacheWritePerMillion: 2.5,
    outputPerMillion: 10,
  },
]

mock.module('../lib/prisma', () =>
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
      modelDefinition: { findMany: async () => DB_MODELS },
      modelProvider: { findMany: async () => DB_PROVIDERS },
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
mock.module('../services/billing.service', billingStub)
mock.module('../services/billing-runtime', billingStub)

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
mock.module('../lib/proxy-billing-session-runtime', billingSessionStub)
mock.module('../lib/proxy-billing-session', billingSessionStub)
mock.module('../lib/project-user-context', () => ({ getProjectUser: () => 'test-user' }))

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
const { aiProxyRoutes, __setEarlySseTimingForTests } = await import('../routes/ai-proxy')
const { publicApiRoutes } = await import('../routes/public-api')
const { generateProxyToken } = await import('../lib/ai-proxy-token')
const { signRequesterTicket, REQUESTER_TICKET_HEADER } = await import('../lib/requester-ticket')
const { primePublicModels } = await import('../services/public-models.service')

const proxyApp = new Hono()
proxyApp.route('/api', aiProxyRoutes())
const publicApp = new Hono()
publicApp.route('/v1', publicApiRoutes())

/** Independent derivation of the documented value — not the module under test. */
function expectedSid(subject: string): string {
  const key = createHmac('sha256', process.env.AI_PROXY_SECRET!).update('openai-safety-identifier:v1').digest()
  return `sid_${createHmac('sha256', key).update(subject).digest('base64url')}`
}

const SID_A = expectedSid('u:user-a')
const SID_B = expectedSid('u:user-b')
const SID_WS = expectedSid('w:ws-1')
const SID_PUBLIC_KEY_USER = expectedSid('u:user-1')

let tokenA = ''
let tokenB = ''
let tokenNoUser = ''

beforeAll(async () => {
  __setEarlySseTimingForTests({ graceMs: 5, keepaliveMs: 5_000, maxWaitMs: 50 })
  tokenA = await generateProxyToken('proj-1', 'ws-1', 'user-a')
  tokenB = await generateProxyToken('proj-1', 'ws-1', 'user-b')
  tokenNoUser = await generateProxyToken('proj-1', 'ws-1')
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
// AC1 + AC3 — the identifier: derived value, stable, distinct, opaque
// ===========================================================================
describe('identifier shape and derivation', () => {
  test('wire value is the documented HMAC over the user, stable and distinct per user', async () => {
    queue(() => openAIChatJson())
    let res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(lastJsonBody().safety_identifier).toBe(SID_A)

    queue(() => openAIChatJson())
    res = await postProxy('/ai/v1/chat/completions', tokenB, {
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(lastJsonBody().safety_identifier).toBe(SID_B)

    queue(() => openAIChatJson())
    res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(lastJsonBody().safety_identifier).toBe(SID_A)
    expect(SID_A).not.toBe(SID_B)
  })

  test('format: sid_ prefix, ≤ 64 chars, base64url, contains no raw user or workspace id', () => {
    for (const sid of [SID_A, SID_B, SID_WS]) {
      expect(sid.startsWith('sid_')).toBe(true)
      expect(sid.length).toBeLessThanOrEqual(64)
      expect(sid).toMatch(/^sid_[A-Za-z0-9_-]+$/)
    }
    for (const raw of ['user-a', 'user-b', 'user-1', 'ws-1']) {
      expect(SID_A).not.toContain(raw)
      expect(SID_B).not.toContain(raw)
      expect(SID_WS).not.toContain(raw)
    }
  })

  test('a token with no user falls back to the workspace-derived identifier', async () => {
    queue(() => openAIChatJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenNoUser, {
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(lastJsonBody().safety_identifier).toBe(SID_WS)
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
})

// ===========================================================================
// AC2 — a client cannot spoof safety_identifier or smuggle `user`
// ===========================================================================
describe('client spoofing is overwritten on every OpenAI-bound surface', () => {
  test('ai-proxy chat/completions (non-stream)', async () => {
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

  test('ai-proxy chat/completions (stream)', async () => {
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

  test('ai-proxy Responses (non-stream)', async () => {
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

  test('ai-proxy Responses (stream)', async () => {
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
    expect(lastFetch().url).toBe('https://api.openai.com/v1/responses')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_B)
    expect(upstream.user).toBeUndefined()
  })

  test('ai-proxy Anthropic→OpenAI bridge', async () => {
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
          user: 'x',
        }),
      }),
    )
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/chat/completions')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_A)
    expect(upstream.user).toBeUndefined()
  })

  test('public-api /v1/chat/completions (non-stream)', async () => {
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

  test('public-api /v1/chat/completions (stream)', async () => {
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

  test('public-api /v1/responses (non-stream)', async () => {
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

  test('public-api /v1/responses (stream)', async () => {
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
    expect(lastFetch().url).toBe('https://api.openai.com/v1/responses')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_PUBLIC_KEY_USER)
    expect(upstream.user).toBeUndefined()
  })
})

// ===========================================================================
// AC4 — images (generations JSON body, edits multipart form)
// ===========================================================================
describe('image requests carry the server identifier', () => {
  test('generations JSON body carries the server value, not the client spoof', async () => {
    queue(() => imageJson())
    const res = await postProxy('/ai/v1/images/generations', tokenA, {
      model: 'gpt-image-2.5-flare',
      prompt: 'a red square',
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    expect(lastFetch().url).toBe('https://api.openai.com/v1/images/generations')
    const upstream = lastJsonBody()
    expect(upstream.safety_identifier).toBe(SID_A)
    expect(upstream.user).toBeUndefined()
  })

  test('edits multipart form carries the server value, not a client-supplied one', async () => {
    queue(() => imageJson())
    const form = new FormData()
    form.append('prompt', 'make it blue')
    form.append('model', 'gpt-image-2.5-flare')
    form.append('safety_identifier', 'spoof')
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
    const sentForm = sent as FormData
    expect(sentForm.getAll('safety_identifier')).toEqual([SID_A])
    expect(sentForm.get('user')).toBeNull()
  })
})

// ===========================================================================
// AC5 — other providers never receive safety_identifier
// ===========================================================================
describe('non-OpenAI providers never receive safety_identifier', () => {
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

  test('Anthropic native body never carries safety_identifier', async () => {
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

  test('OpenAI primary keeps the identifier while the custom failover target strips it', async () => {
    queue(() => new Response('rate limited', { status: 429 }))
    queue(() => openAIChatJson())
    const res = await postProxy('/ai/v1/chat/completions', tokenA, {
      model: OPENAI_FAILOVER_UUID,
      messages: [{ role: 'user', content: 'hi' }],
      safety_identifier: 'spoof',
      user: 'x',
    })
    expect(res.status).toBe(200)
    expect(fetches).toHaveLength(2)
    expect(fetches[0].url).toBe('https://api.openai.com/v1/chat/completions')
    expect(fetches[1].url).toBe('https://api.deepseek.com/v1/chat/completions')
    const primary = JSON.parse(String(fetches[0].init?.body))
    expect(primary.safety_identifier).toBe(SID_A)
    expect(primary.user).toBeUndefined()
    const fallback = JSON.parse(String(fetches[1].init?.body))
    expect(fallback.safety_identifier).toBeUndefined()
  })
})
