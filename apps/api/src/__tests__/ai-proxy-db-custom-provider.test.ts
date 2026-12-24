// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'
// A real 32-byte master key so the registry can decrypt the custom provider key.
process.env.SECRETS_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
process.env.ANTHROPIC_API_KEY = 'sk-ant-db-routing-test'
process.env.OPENAI_API_KEY = 'sk-openai-db-routing-test'

/**
 * AI Proxy — DB-defined model routing (the model-registry → ai-proxy seam).
 *
 * Verifies that the chat-completions proxy honors the merged catalog:
 *   - A custom-provider model (MiMo) routes to the provider's configured
 *     base URL with its decrypted key + Bearer auth.
 *   - A native DB-defined model (Opus 4.8) routes to Anthropic.
 *   - DB-configured tier gates free/basic users (premium custom model).
 *
 * No external network: `globalThis.fetch` is stubbed at file scope.
 *
 *   bun test apps/api/src/__tests__/ai-proxy-db-custom-provider.test.ts
 */

import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'
import { encryptSecret } from '../lib/secret-crypto'

// Cloud-side path: no local mode / no cloud-key forwarding.
delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY
delete process.env.SHOGO_CLOUD_URL

const MIMO_KEY = 'sk-mimo-staging-routing-key-abcdef'
const DEEPSEEK_KEY = 'sk-deepseek-staging-routing-key-abcdef'
const OPENROUTER_KEY = 'sk-or-staging-routing-key-abcdef'
const DEEPSEEK_UUID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
const HOSHI_OPENROUTER_UUID = 'cccccccc-dddd-eeee-ffff-000000000001'
const OPENROUTER_NATIVE_UUID = 'cccccccc-dddd-eeee-ffff-000000000002'
const GLM_FLASH_UUID = 'cccccccc-dddd-eeee-ffff-000000000003'
// The default `OPENROUTER_CATEGORIES` the proxy falls back to.
const DEFAULT_OPENROUTER_CATEGORIES = ['cloud-agent', 'native-app-builder', 'personal-agent']

/** Split a sent `X-OpenRouter-Categories` value into its category list. */
function sentCategories(headers: Record<string, string>): string[] {
  return (headers['X-OpenRouter-Categories'] ?? '').split(',').filter(Boolean)
}

// Opaque UUIDs are how DB models are really addressed in production (the slug
// lives in `apiModel`/`aliases`, not the id). The prior native-routing
// attempt's test used the slug as the id and so never exercised the
// UUID → apiModel rewrite that actually 404s upstream.
const OPUS_UUID = '11111111-2222-3333-4444-555555555555'
const GPT_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
// Claude Opus 5, addressed by its DB UUID exactly as production does — this is
// the id/apiModel pairing from the 2026-08-16 incident (86b8db4c-78fa-4594-
// 95ea-35058748a986 in prod, apiModel `claude-opus-5`).
const OPUS5_UUID = '22222222-3333-4444-5555-666666666666'
// Claude Fable 5.1, addressed by its DB UUID — same production-incident
// shape as Opus 5/Sonnet 5 above: a new current-gen Anthropic model whose
// apiModel supports adaptive thinking but whose id does not.
const FABLE51_UUID = '33333333-4444-5555-6666-777777777777'
// Claude Haiku 5.5, addressed by its DB UUID — same shape again (2026-10-15
// staging: every turn 400'd on the legacy thinking block).
const HAIKU55_UUID = '44444444-5555-6666-7777-888888888888'

// ─── Mutable DB rows the registry loads through the mocked prisma ──────────
let MODELS: any[] = []
let PROVIDERS: any[] = []
let hasAdvanced = true
let consumedUsageCalls: any[] = []
let nextOpenAIUsage: any = null

function seed() {
  PROVIDERS = [
    {
      id: 'prov-mimo',
      label: 'MiMo',
      baseUrl: 'https://api.xiaomimimo.com/v1',
      protocol: 'openai',
      authStyle: 'bearer',
      encryptedApiKey: encryptSecret(MIMO_KEY),
      enabled: true,
    },
    {
      id: 'prov-deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai',
      authStyle: 'bearer',
      encryptedApiKey: encryptSecret(DEEPSEEK_KEY),
      enabled: true,
    },
    {
      id: 'prov-openrouter',
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      protocol: 'openai',
      authStyle: 'bearer',
      encryptedApiKey: encryptSecret(OPENROUTER_KEY),
      enabled: true,
    },
  ]
  MODELS = [
    {
      id: 'mimo-v2.5',
      provider: 'custom',
      providerId: 'prov-mimo',
      apiModel: 'mimo-v2.5',
      displayName: 'MiMo v2.5',
      shortDisplayName: 'MiMo 2.5',
      tier: 'standard',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 1,
      aliases: ['mimo'],
      // A stray routing block on a non-OpenRouter host must never be forwarded.
      capabilities: { openrouterProvider: { sort: 'price' } },
      inputPerMillion: 1.5,
      cachedInputPerMillion: 0.3,
      cacheWritePerMillion: 2,
      outputPerMillion: 6,
    },
    {
      id: DEEPSEEK_UUID,
      provider: 'custom',
      providerId: 'prov-deepseek',
      apiModel: 'deepseek-flash',
      displayName: 'Hoshi 2.0',
      shortDisplayName: 'Hoshi 2.0',
      tier: 'standard',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 2,
      aliases: ['hoshi-2-0'],
      capabilities: { upstream: 'deepseek', supportsAudioInput: false },
      reasoningEffort: 'high',
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0.003,
      cacheWritePerMillion: 0,
      outputPerMillion: 0.6,
    },
    {
      id: HOSHI_OPENROUTER_UUID,
      provider: 'custom',
      providerId: 'prov-openrouter',
      apiModel: 'deepseek/deepseek-v4.1-flash',
      displayName: 'Hoshi 2.0',
      shortDisplayName: 'Hoshi 2.0',
      tier: 'standard',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 2,
      aliases: ['hoshi-2-0-openrouter'],
      capabilities: {
        upstream: 'deepseek',
        supportsAudioInput: false,
        openrouterProvider: { order: ['DeepSeek'], allow_fallbacks: false, data_collection: 'deny' },
        fallback: { providerId: 'prov-deepseek', apiModel: 'deepseek-flash' },
      },
      reasoningEffort: 'high',
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0.003,
      cacheWritePerMillion: 0,
      outputPerMillion: 0.6,
    },
    {
      id: 'claude-opus-4-8',
      provider: 'anthropic',
      providerId: null,
      apiModel: 'claude-opus-4-8',
      displayName: 'Claude Opus 4.8',
      shortDisplayName: 'Opus 4.8',
      tier: 'premium',
      family: 'opus',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 0,
      aliases: ['opus'],
      capabilities: null,
      inputPerMillion: 5,
      cachedInputPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      outputPerMillion: 25,
    },
    // UUID-addressed Opus: id is an opaque UUID, the real Anthropic slug lives
    // in apiModel. This is the production addressing the routing must honor.
    {
      id: OPUS_UUID,
      provider: 'anthropic',
      providerId: null,
      apiModel: 'claude-opus-4-8',
      displayName: 'Claude Opus 4.8 (DB)',
      shortDisplayName: 'Opus 4.8',
      tier: 'premium',
      family: 'opus',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 2,
      aliases: [],
      capabilities: null,
      inputPerMillion: 5,
      cachedInputPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      outputPerMillion: 25,
    },
    // UUID-addressed Opus 5 — the exact addressing that broke in production
    // (2026-08-16): apiModel supports adaptive thinking but the id does not.
    {
      id: OPUS5_UUID,
      provider: 'anthropic',
      providerId: null,
      apiModel: 'claude-opus-5',
      displayName: 'Claude Opus 5 (DB)',
      shortDisplayName: 'Opus 5',
      tier: 'premium',
      family: 'opus',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 4,
      aliases: [],
      capabilities: null,
      inputPerMillion: 5,
      cachedInputPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      outputPerMillion: 25,
    },
    // UUID-addressed Fable 5.1 — same addressing shape as Opus 5 above.
    {
      id: FABLE51_UUID,
      provider: 'anthropic',
      providerId: null,
      apiModel: 'claude-fable-5-1',
      displayName: 'Claude Fable 5.1 (DB)',
      shortDisplayName: 'Fable 5.1',
      tier: 'premium',
      family: 'fable',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 5,
      aliases: [],
      capabilities: null,
      inputPerMillion: 10,
      cachedInputPerMillion: 0.25,
      cacheWritePerMillion: 12.5,
      outputPerMillion: 50,
    },
    {
      id: HAIKU55_UUID,
      provider: 'anthropic',
      providerId: null,
      apiModel: 'claude-haiku-5-5',
      displayName: 'Claude Haiku 5.5 (DB)',
      shortDisplayName: 'Haiku 5.5',
      tier: 'economy',
      family: 'haiku',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 6,
      aliases: [],
      capabilities: null,
      inputPerMillion: 0.1,
      cachedInputPerMillion: 0.01,
      cacheWritePerMillion: 0.125,
      outputPerMillion: 0.5,
    },
    // UUID-addressed GPT: native OpenAI, routed through the Responses API.
    {
      id: GPT_UUID,
      provider: 'openai',
      providerId: null,
      apiModel: 'gpt-5.5',
      displayName: 'GPT 5.5 (DB)',
      shortDisplayName: 'GPT 5.5',
      tier: 'standard',
      family: 'gpt',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 3,
      aliases: [],
      capabilities: null,
      inputPerMillion: 2,
      cachedInputPerMillion: 0.2,
      cacheWritePerMillion: 2.5,
      outputPerMillion: 10,
    },
    // Native `openrouter:` BYOK model — the other isOpenRouterHost branch.
    {
      id: OPENROUTER_NATIVE_UUID,
      provider: 'openrouter',
      providerId: null,
      apiModel: 'anthropic/claude-haiku-4.5',
      displayName: 'Haiku via OpenRouter (DB)',
      shortDisplayName: 'Haiku (OR)',
      tier: 'economy',
      family: 'haiku',
      generation: 'current',
      maxOutputTokens: 64000,
      enabled: true,
      sortOrder: 7,
      aliases: [],
      capabilities: null,
      inputPerMillion: 1,
      cachedInputPerMillion: 0.1,
      cacheWritePerMillion: 1.25,
      outputPerMillion: 5,
    },
    // GLM 5.3 Flash as seeded (SHO-337): a `custom` row on OpenRouter with no
    // `upstream: 'deepseek'`, so it used to skip the routing block entirely.
    {
      id: GLM_FLASH_UUID,
      provider: 'custom',
      providerId: 'prov-openrouter',
      apiModel: 'z-ai/glm-5.3-flash',
      displayName: 'GLM 5.3 Flash',
      shortDisplayName: 'GLM 5.3 Flash',
      tier: 'economy',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 8,
      aliases: ['glm-5-3-flash'],
      capabilities: {
        supportsVideoInput: true,
        openrouterProvider: { order: ['Friendli', 'NextBit'], allow_fallbacks: false },
      },
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0.03,
      cacheWritePerMillion: 0.15,
      outputPerMillion: 0.5,
    },
  ]
}

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    modelDefinition: { findMany: async () => MODELS.filter((m) => m.enabled) },
    modelProvider: { findMany: async () => PROVIDERS },
    project: {
      findFirst: async () => ({ id: 'proj-1', name: 'Test' }),
      findUnique: async () => ({ id: 'proj-1', workspaceId: 'ws-1' }),
    },
    apiKey: { findUnique: async () => null, update: async () => ({}) },
    usageEvent: { create: async () => ({}) },
    usageWallet: {
      findUnique: async () => ({ workspaceId: 'ws-1', monthlyIncludedUsd: 20 }),
      upsert: async (a: any) => a.create,
      update: async (a: any) => a.data,
    },
    subscription: { findFirst: async () => ({ planId: 'pro', status: 'active' }) },
  },
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: (reason?: string) => ({
    code: reason ?? 'usage_limit_reached',
    message: "You've reached your usage limit. Enable usage-based pricing or upgrade your plan to continue.",
    status: reason === 'account_banned' ? 403 : 402,
  }),
  hasAdvancedModelAccess: async () => hasAdvanced,
  consumeUsage: async (args: any) => {
    consumedUsageCalls.push(args)
    return { success: true, remainingIncludedUsd: 100 }
  },
  getSubscription: async () => ({ planId: 'pro', status: 'active' }),
  getUsageWallet: async () => ({ workspaceId: 'ws-1' }),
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

mock.module('../lib/project-user-context', () => ({ getProjectUser: () => 'test-user' }))

// ─── Stub fetch and capture the last call ─────────────────────────────────
const originalFetch = globalThis.fetch
let lastFetchUrl: string | null = null
let lastFetchInit: RequestInit | undefined
let fetchCalls: { url: string; init?: RequestInit }[] = []
let fetchQueue: Array<Response | Error> = []

beforeAll(() => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url
    lastFetchUrl = url
    lastFetchInit = init
    fetchCalls.push({ url, init })
    const scripted = fetchQueue.shift()
    if (scripted instanceof Error) throw scripted
    if (scripted) return scripted
    if (url.includes('anthropic')) {
      return new Response(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        model: 'claude-opus-4-8', stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }) as any
    }
    return new Response(JSON.stringify({
      id: 'cmpl_1', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: nextOpenAIUsage ?? { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }) as any
  }) as any
})

afterAll(() => { globalThis.fetch = originalFetch })

// ─── Imports AFTER mocks ──────────────────────────────────────────────────
const { MODEL_CATALOG } = await import('@shogo/model-catalog')
const { Hono } = await import('hono')
const {
  aiProxyRoutes,
  __resetReasoningNoneCacheForTests,
  openRouterCategoriesForRequest,
  OPENROUTER_MAX_CATEGORIES_PER_REQUEST,
} = await import('../routes/ai-proxy')
const { generateProxyToken } = await import('../lib/ai-proxy-token')
const { primeModelRegistry, invalidateModelRegistry } = await import('../services/model-registry.service')

function buildApp() {
  const app = new Hono()
  app.route('/api', aiProxyRoutes())
  return app
}

let TOKEN: string

beforeAll(async () => {
  TOKEN = await generateProxyToken('proj-1', 'ws-1', 'user-1')
})

beforeEach(async () => {
  lastFetchUrl = null
  lastFetchInit = undefined
  fetchCalls = []
  fetchQueue = []
  hasAdvanced = true
  consumedUsageCalls = []
  nextOpenAIUsage = null
  __resetReasoningNoneCacheForTests()
  seed()
  await primeModelRegistry()
})

function postChat(app: any, model: string) {
  return postChatBody(app, { model, messages: [{ role: 'user', content: 'hi' }] })
}

function postChatBody(app: any, body: Record<string, unknown>) {
  return app.fetch(new Request('http://x/api/ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  }))
}

// The runtime speaks the native Anthropic Messages API for `provider:anthropic`
// models — this is the endpoint a UUID-addressed Opus turn actually hits.
function postAnthropic(app: any, model: string, extra: Record<string, unknown> = {}) {
  return app.fetch(new Request('http://x/api/ai/anthropic/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': TOKEN },
    body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], ...extra }),
  }))
}

// The runtime speaks the OpenAI Responses API for native `provider:openai`
// models — the endpoint a UUID-addressed GPT turn hits.
function postResponses(app: any, model: string) {
  return app.fetch(new Request('http://x/api/ai/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ model, input: 'hi' }),
  }))
}

/** Parse the body of the last captured upstream fetch. */
function lastForwardedBody(): any {
  const raw = lastFetchInit?.body
  if (typeof raw !== 'string') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** Parse the `model` field off the body of the last captured upstream fetch. */
function lastForwardedModel(): string | undefined {
  return lastForwardedBody()?.model
}

describe('ai-proxy DB-defined model routing', () => {
  test('routes a custom-provider model to its base URL with Bearer auth', async () => {
    const res = await postChat(buildApp(), 'mimo-v2.5')
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.xiaomimimo.com/v1/chat/completions')
    const auth = (lastFetchInit?.headers as Record<string, string>)?.['Authorization']
    expect(auth).toBe(`Bearer ${MIMO_KEY}`)
    // The routing block is OpenRouter-only; a non-OpenRouter host never sees it.
    expect(lastForwardedBody().provider).toBeUndefined()
  })

  test('strips Anthropic cache markers before forwarding to a non-Anthropic upstream', async () => {
    const cc = { type: 'ephemeral' }
    const res = await postChatBody(buildApp(), {
      model: 'mimo-v2.5',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Be concise.', cache_control: cc }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: 'there', cache_control: cc }] },
      ],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } }, cache_control: cc }],
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.messages[0]).toEqual({ role: 'system', content: 'Be concise.' })
    expect(body.messages[1].content).toEqual([{ type: 'text', text: 'hi' }, { type: 'text', text: 'there' }])
    expect(body.tools[0].cache_control).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain('cache_control')
  })

  test('resolves a DB alias to the custom provider', async () => {
    const res = await postChat(buildApp(), 'mimo')
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.xiaomimimo.com/v1/chat/completions')
  })

  test('adapts a DeepSeek-backed custom model for thinking and tool-call replay', async () => {
    const res = await postChatBody(buildApp(), {
      model: DEEPSEEK_UUID,
      max_completion_tokens: 42,
      store: true,
      messages: [
        { role: 'developer', content: 'Be concise.' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
          }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
        { role: 'user', content: 'Continue.' },
      ],
      tools: [{
        type: 'function',
        function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } },
      }],
    })
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.deepseek.com/v1/chat/completions')
    const body = lastForwardedBody()
    expect(body.model).toBe('deepseek-flash')
    expect(body.max_tokens).toBe(42)
    expect(body.max_completion_tokens).toBeUndefined()
    expect(body.store).toBeUndefined()
    expect(body.thinking).toEqual({ type: 'enabled' })
    expect(body.reasoning_effort).toBe('high')
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[1].reasoning_content).toBe('')
    expect(body.providerOptions).toBeUndefined()
  })

  test('honors an explicit disabled thinking option for DeepSeek titles', async () => {
    const res = await postChatBody(buildApp(), {
      model: DEEPSEEK_UUID,
      messages: [{ role: 'user', content: 'Name this project.' }],
      providerOptions: { shogo: { thinking: { type: 'disabled' } } },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.providerOptions).toBeUndefined()
  })

  function hoshiOpenRouterRequest() {
    return {
      model: HOSHI_OPENROUTER_UUID,
      max_completion_tokens: 42,
      store: true,
      messages: [
        { role: 'developer', content: 'Be concise.' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'look it up',
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{}' },
          }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
        { role: 'user', content: 'Continue.' },
      ],
      tools: [{
        type: 'function',
        function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } },
      }],
    }
  }

  test('translates a DeepSeek model on OpenRouter to reasoning + provider pinning', async () => {
    const res = await postChatBody(buildApp(), hoshiOpenRouterRequest())
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://openrouter.ai/api/v1/chat/completions')
    const headers = lastFetchInit?.headers as Record<string, string>
    expect(headers.Authorization).toBe(`Bearer ${OPENROUTER_KEY}`)
    expect(headers['HTTP-Referer']).toBe('https://shogo.ai')
    expect(headers['X-Title']).toBe('Shogo')
    expect(headers['X-OpenRouter-Title']).toBe('Shogo')
    const categories = sentCategories(headers)
    expect(categories.length).toBeGreaterThan(0)
    expect(categories.length).toBeLessThanOrEqual(OPENROUTER_MAX_CATEGORIES_PER_REQUEST)
    expect(DEFAULT_OPENROUTER_CATEGORIES).toEqual(expect.arrayContaining(categories))
    // Shogo's app page must stay publicly listed.
    expect(headers['X-OpenRouter-App-Visibility']).toBeUndefined()
    const body = lastForwardedBody()
    expect(body.model).toBe('deepseek/deepseek-v4.1-flash')
    expect(body.max_tokens).toBe(42)
    expect(body.max_completion_tokens).toBeUndefined()
    expect(body.store).toBeUndefined()
    expect(body.thinking).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.reasoning).toEqual({ effort: 'high' })
    expect(body.provider).toEqual({ order: ['DeepSeek'], allow_fallbacks: false, data_collection: 'deny' })
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[1].reasoning).toBe('look it up')
    expect(body.messages[1].reasoning_content).toBeUndefined()
    expect(body.messages[1].reasoning_details).toEqual([{ type: 'reasoning.text', text: 'look it up' }])
  })

  // SHO-337: the routing block used to be attached inside the DeepSeek branch
  // only, so every other OpenRouter-hosted DB row let OpenRouter load-balance
  // freely — and Venice accepts `video_url` then drops it.
  test('sends the routing block for a non-DeepSeek OpenRouter model and bridges its video', async () => {
    const VIDEO = 'data:video/mp4;base64,AAAAIGZ0eXBtcDQy'
    const res = await postChatBody(buildApp(), {
      model: GLM_FLASH_UUID,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this clip.' },
          { type: 'image_url', image_url: { url: VIDEO } },
        ],
      }],
    })
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://openrouter.ai/api/v1/chat/completions')
    const body = lastForwardedBody()
    expect(body.model).toBe('z-ai/glm-5.3-flash')
    expect(body.provider).toEqual({ order: ['Friendli', 'NextBit'], allow_fallbacks: false })
    expect(body.messages[0].content[1]).toEqual({ type: 'video_url', video_url: { url: VIDEO } })
  })

  // SHO-337 AC1: "every OpenRouter-hosted DB model" — the GLM row above reaches
  // OpenRouter as `custom` + baseUrl, so this covers the other half of
  // `isOpenRouterHost` (a native BYOK `openrouter:` row) and proves the block
  // is forwarded verbatim, not merged with or replaced by anything else.
  test('sends the routing block for a native openrouter BYOK row too', async () => {
    const saved = process.env.OPENROUTER_API_KEY
    const before = MODELS
    const routed = { order: ['DeepInfra', 'NextBit'], allow_fallbacks: false, data_collection: 'deny' }
    process.env.OPENROUTER_API_KEY = OPENROUTER_KEY
    try {
      MODELS = MODELS.map((m) =>
        m.id === OPENROUTER_NATIVE_UUID ? { ...m, capabilities: { openrouterProvider: routed } } : m,
      )
      await primeModelRegistry()
      const res = await postChatBody(buildApp(), {
        model: OPENROUTER_NATIVE_UUID,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(200)
      expect(lastFetchUrl).toBe('https://openrouter.ai/api/v1/chat/completions')
      expect(lastForwardedBody().provider).toEqual(routed)
    } finally {
      MODELS = before
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY
      else process.env.OPENROUTER_API_KEY = saved
      await primeModelRegistry()
    }
  })

  test('lets env override the OpenRouter attribution headers', async () => {
    const saved = {
      referer: process.env.OPENROUTER_HTTP_REFERER,
      title: process.env.OPENROUTER_X_TITLE,
      categories: process.env.OPENROUTER_CATEGORIES,
    }
    process.env.OPENROUTER_HTTP_REFERER = 'https://staging.shogo.ai'
    process.env.OPENROUTER_X_TITLE = 'Shogo Staging'
    process.env.OPENROUTER_CATEGORIES = 'personal-agent'
    try {
      const res = await postChatBody(buildApp(), hoshiOpenRouterRequest())
      expect(res.status).toBe(200)
      const headers = lastFetchInit?.headers as Record<string, string>
      expect(headers['HTTP-Referer']).toBe('https://staging.shogo.ai')
      expect(headers['X-Title']).toBe('Shogo Staging')
      expect(headers['X-OpenRouter-Title']).toBe('Shogo Staging')
      expect(headers['X-OpenRouter-Categories']).toBe('personal-agent')
    } finally {
      for (const [key, value] of Object.entries({
        OPENROUTER_HTTP_REFERER: saved.referer,
        OPENROUTER_X_TITLE: saved.title,
        OPENROUTER_CATEGORIES: saved.categories,
      })) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('sends no attribution headers to a non-OpenRouter provider', async () => {
    const res = await postChatBody(buildApp(), {
      model: 'mimo-v2.5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.xiaomimimo.com/v1/chat/completions')
    const headers = lastFetchInit?.headers as Record<string, string>
    expect(headers['HTTP-Referer']).toBeUndefined()
    expect(headers['X-Title']).toBeUndefined()
    expect(headers['X-OpenRouter-Title']).toBeUndefined()
    expect(headers['X-OpenRouter-Categories']).toBeUndefined()
    expect(headers['X-OpenRouter-App-Visibility']).toBeUndefined()
  })

  test('sends attribution headers for the native openrouter: provider too', async () => {
    const saved = process.env.OPENROUTER_API_KEY
    process.env.OPENROUTER_API_KEY = OPENROUTER_KEY
    try {
      const res = await postChatBody(buildApp(), {
        model: OPENROUTER_NATIVE_UUID,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(res.status).toBe(200)
      expect(lastFetchUrl).toBe('https://openrouter.ai/api/v1/chat/completions')
      const headers = lastFetchInit?.headers as Record<string, string>
      expect(headers.Authorization).toBe(`Bearer ${OPENROUTER_KEY}`)
      expect(headers['HTTP-Referer']).toBe('https://shogo.ai')
      expect(headers['X-Title']).toBe('Shogo')
      expect(headers['X-OpenRouter-Title']).toBe('Shogo')
      const categories = sentCategories(headers)
      expect(categories.length).toBeGreaterThan(0)
      expect(categories.length).toBeLessThanOrEqual(OPENROUTER_MAX_CATEGORIES_PER_REQUEST)
      expect(DEFAULT_OPENROUTER_CATEGORIES).toEqual(expect.arrayContaining(categories))
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY
      else process.env.OPENROUTER_API_KEY = saved
    }
  })

  test('rotates the category window so every default category is sent within a few requests', async () => {
    expect(DEFAULT_OPENROUTER_CATEGORIES.length).toBeGreaterThan(OPENROUTER_MAX_CATEGORIES_PER_REQUEST)
    const sent = new Set<string>()
    // Two windows cover a 3-item list; ask for a couple of extra requests so a
    // change to the starting slot cannot make this flaky.
    for (let i = 0; i < DEFAULT_OPENROUTER_CATEGORIES.length * 2; i++) {
      const res = await postChatBody(buildApp(), hoshiOpenRouterRequest())
      expect(res.status).toBe(200)
      const headers = lastFetchInit?.headers as Record<string, string>
      const categories = sentCategories(headers)
      expect(categories.length).toBeLessThanOrEqual(OPENROUTER_MAX_CATEGORIES_PER_REQUEST)
      expect(categories.length).toBeGreaterThan(0)
      for (const category of categories) sent.add(category)
    }
    expect([...sent].sort()).toEqual([...DEFAULT_OPENROUTER_CATEGORIES].sort())
  })

  test('honors disabled thinking for an OpenRouter-hosted DeepSeek model', async () => {
    const res = await postChatBody(buildApp(), {
      model: HOSHI_OPENROUTER_UUID,
      messages: [{ role: 'user', content: 'Name this project.' }],
      providerOptions: { shogo: { thinking: { type: 'disabled' } } },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.reasoning).toEqual({ enabled: false })
    expect(body.thinking).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
  })

  test('rewrites OpenRouter reasoning onto reasoning_content', async () => {
    fetchQueue = [new Response(JSON.stringify({
      id: 'cmpl_or',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi', reasoning: 'thought' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, cost: 0.01 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })]
    const res = await postChat(buildApp(), HOSHI_OPENROUTER_UUID)
    expect(res.status).toBe(200)
    const data = await res.json() as any
    expect(data.choices[0].message.reasoning_content).toBe('thought')
    expect(data.choices[0].message.reasoning).toBeUndefined()
  })

  test('rewrites streamed OpenRouter reasoning deltas', async () => {
    fetchQueue = [new Response([
      'data: {"choices":[{"delta":{"reasoning":"plan "}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"hello"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })]
    const res = await postChatBody(buildApp(), {
      model: HOSHI_OPENROUTER_UUID,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toContain('"reasoning_content":"plan "')
    expect(text).not.toContain('"reasoning":')
  })

  test('fails over to DeepSeek direct on OpenRouter 503, 429, and network errors', async () => {
    const ok = () => new Response(JSON.stringify({
      id: 'cmpl_fb',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })

    for (const failure of [
      new Response('unavailable', { status: 503 }),
      new Response('slow down', { status: 429 }),
      new Error('connect ECONNREFUSED'),
    ]) {
      fetchCalls = []
      fetchQueue = [failure, ok()]
      const res = await postChat(buildApp(), HOSHI_OPENROUTER_UUID)
      expect(res.status).toBe(200)
      expect(fetchCalls.map((call) => call.url)).toEqual([
        'https://openrouter.ai/api/v1/chat/completions',
        'https://api.deepseek.com/v1/chat/completions',
      ])
      const fallbackBody = JSON.parse(String(fetchCalls[1].init?.body))
      expect(fallbackBody.model).toBe('deepseek-flash')
      expect(fallbackBody.thinking).toEqual({ type: 'enabled' })
      expect(fallbackBody.reasoning).toBeUndefined()
      expect((fetchCalls[1].init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${DEEPSEEK_KEY}`)
    }
  })

  test('does not fail over on a 400, or when the model has no distinct fallback', async () => {
    fetchQueue = [new Response('bad request', { status: 400 })]
    const rejected = await postChat(buildApp(), HOSHI_OPENROUTER_UUID)
    expect(rejected.status).not.toBe(200)
    expect(fetchCalls).toHaveLength(1)

    fetchCalls = []
    fetchQueue = [new Response('down', { status: 503 })]
    const direct = await postChat(buildApp(), DEEPSEEK_UUID)
    expect(direct.status).not.toBe(200)
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0].url).toBe('https://api.deepseek.com/v1/chat/completions')
  })

  test('meters DeepSeek cache hits and reasoning tokens from usage details', async () => {
    nextOpenAIUsage = {
      prompt_tokens: 100,
      prompt_cache_hit_tokens: 80,
      prompt_cache_miss_tokens: 20,
      completion_tokens: 30,
      completion_tokens_details: { reasoning_tokens: 18 },
    }
    const res = await postChat(buildApp(), DEEPSEEK_UUID)
    expect(res.status).toBe(200)
    const metadata = consumedUsageCalls.at(-1)?.actionMetadata
    expect(metadata.cachedInputTokens).toBe(80)
    expect(metadata.inputTokens).toBe(20)
    expect(metadata.outputTokens).toBe(30)
    expect(metadata.reasoningTokens).toBe(18)
  })

  // SHO-288: Hoshi is a DB-priced model with family `other` and tier
  // `standard`, so `deriveBillingModel` collapsed it to `haiku` and every
  // per-model spend line labelled it Haiku. The recorded `billingModel` must be
  // the model the cost was actually priced as.
  test('records the real model id as billingModel for a DB-priced model', async () => {
    nextOpenAIUsage = { prompt_tokens: 100, completion_tokens: 30 }
    const res = await postChat(buildApp(), DEEPSEEK_UUID)
    expect(res.status).toBe(200)
    const metadata = consumedUsageCalls.at(-1)?.actionMetadata
    expect(metadata.model).toBe(DEEPSEEK_UUID)
    expect(metadata.billingModel).toBe(DEEPSEEK_UUID)
    expect(metadata.billingModel).not.toBe('haiku')
  })

  test('routes a native DB-defined model to Anthropic', async () => {
    const res = await postChat(buildApp(), 'claude-opus-4-8')
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.anthropic.com/v1/messages')
    const apiKey = (lastFetchInit?.headers as Record<string, string>)?.['x-api-key']
    expect(apiKey).toBe('sk-ant-db-routing-test')
  })

  test('gates a premium DB model for users without advanced access', async () => {
    hasAdvanced = false
    const res = await postChat(buildApp(), 'claude-opus-4-8')
    expect(res.status).toBe(403)
    const data = await res.json() as any
    expect(data.error.code).toBe('model_tier_restricted')
  })

  // Staging regression (2026-09-20): the free personal-companion chat routes
  // every message through the super-admin-configured "Hoshi 2.0" model
  // (this DeepSeek DB model, `tier: 'standard'`), but the personal-companion
  // workspace is on the free plan (`hasAdvancedModelAccess` -> false). The
  // tier gate 403'd every message, and the 403 status classified as `auth`
  // in retry-classifier.ts, surfacing "The model provider rejected the
  // request. Please check your AI provider settings." — even though
  // DeepSeek/the provider never saw the call. The fix exempts the
  // `'workspace'` sentinel token (project-less personal-companion runtime;
  // see build-workspace-env.ts) from this gate.
  test("does not gate a non-economy model for the personal-companion ('workspace' sentinel) runtime, even without advanced access", async () => {
    hasAdvanced = false
    const personalToken = await generateProxyToken('workspace', 'ws-personal-1', 'user-1')
    const res = await buildApp().fetch(new Request('http://x/api/ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${personalToken}` },
      body: JSON.stringify({ model: 'hoshi-2-0', messages: [{ role: 'user', content: 'hi' }] }),
    }))
    expect(res.status).toBe(200)
  })

  // A regular project-scoped token for the SAME free/basic workspace must
  // still be gated — the bypass is scoped to the sentinel, not the plan.
  test("still gates a project-scoped token on the same non-economy model without advanced access", async () => {
    hasAdvanced = false
    const res = await postChat(buildApp(), 'hoshi-2-0')
    expect(res.status).toBe(403)
    const data = await res.json() as any
    expect(data.error.code).toBe('model_tier_restricted')
  })

  test('a disabled custom model is not routable', async () => {
    MODELS = MODELS.map((m) => (m.id === 'mimo-v2.5' ? { ...m, enabled: false } : m))
    await invalidateModelRegistry()
    const res = await postChat(buildApp(), 'mimo-v2.5')
    expect(res.status).toBe(400)
    const data = await res.json() as any
    expect(data.error.code).toBe('model_not_found')
  })

  // ── `input_audio` capability sourced from the DB (Hoshi / MiMo) ────────────
  // `resolveModelSupportsAudioInput` (apps/api/src/routes/ai-proxy.ts) must
  // consult the merged model-registry entry, not just the static
  // `MODEL_CATALOG`, since MiMo v2.5 (the model backing the public
  // `hoshi-1.0` alias) is DB-defined and its audio capability is set via
  // `capabilities.supportsAudioInput` on its `ModelDefinition` row.
  describe('input_audio capability sourced from the DB', () => {
    function postChatWithContent(app: any, model: string, content: unknown) {
      return app.fetch(new Request('http://x/api/ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
      }))
    }

    const audioContent = [
      { type: 'input_audio', input_audio: { data: 'ZmFrZS1hdWRpby1kYXRh', format: 'wav' } },
      { type: 'text', text: 'What is said here?' },
    ]

    test('rejects input_audio for a DB model without capabilities.supportsAudioInput', async () => {
      // seed()'s default mimo-v2.5 row has capabilities: null.
      const res = await postChatWithContent(buildApp(), 'mimo-v2.5', audioContent)
      expect(res.status).toBe(400)
      const data = await res.json() as any
      expect(data.error.code).toBe('audio_input_not_supported')
      expect(lastFetchUrl).toBeNull()
    })

    test('accepts and forwards input_audio once the DB row sets capabilities.supportsAudioInput', async () => {
      MODELS = MODELS.map((m) =>
        m.id === 'mimo-v2.5' ? { ...m, capabilities: { supportsAudioInput: true } } : m,
      )
      await invalidateModelRegistry()
      const res = await postChatWithContent(buildApp(), 'mimo-v2.5', audioContent)
      expect(res.status).toBe(200)
      expect(lastFetchUrl).toBe('https://api.xiaomimimo.com/v1/chat/completions')
      const forwardedBlock = lastForwardedBody()?.messages?.[0]?.content?.[0]
      expect(forwardedBlock.type).toBe('input_audio')
      expect(forwardedBlock.input_audio.data).toBe('ZmFrZS1hdWRpby1kYXRh')
    })

    test('the capability resolves through the "mimo" DB alias too', async () => {
      MODELS = MODELS.map((m) =>
        m.id === 'mimo-v2.5' ? { ...m, capabilities: { supportsAudioInput: true } } : m,
      )
      await invalidateModelRegistry()
      const res = await postChatWithContent(buildApp(), 'mimo', audioContent)
      expect(res.status).toBe(200)
      expect(lastFetchUrl).toBe('https://api.xiaomimimo.com/v1/chat/completions')
    })
  })

  // ── UUID-addressed native models (the actual production bug) ──────────────
  // The runtime, given a provider hint, routes these through the native
  // endpoints. The proxy must rewrite the opaque UUID to the upstream
  // `apiModel` or the provider 404s on the unknown id.

  test('Anthropic passthrough rewrites a UUID-addressed Opus to its apiModel', async () => {
    const res = await postAnthropic(buildApp(), OPUS_UUID)
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.anthropic.com/v1/messages')
    // The bug: forwarding the raw UUID 404s upstream. Must send the slug.
    expect(lastForwardedModel()).toBe('claude-opus-4-8')
    const apiKey = (lastFetchInit?.headers as Record<string, string>)?.['x-api-key']
    expect(apiKey).toBe('sk-ant-db-routing-test')
  })

  // ── Adaptive thinking normalization (the production 400) ──────────────────
  // A UUID-addressed Opus reaches pi-ai as an opaque id, so it can't detect
  // adaptive thinking and emits the legacy budget-based `thinking.type:
  // "enabled"` block. Opus 4.7/4.8 reject that with a 400. The proxy — which
  // knows the real apiModel — must rewrite it to the adaptive shape.

  test('rewrites budget-based thinking to adaptive for a UUID-addressed Opus', async () => {
    const res = await postAnthropic(buildApp(), OPUS_UUID, {
      thinking: { type: 'enabled', budget_tokens: 20000, display: 'summarized' },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.model).toBe('claude-opus-4-8')
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    // effort must live in a separate output_config object, not inside thinking.
    expect(body.thinking.budget_tokens).toBeUndefined()
    expect(body.output_config?.effort).toBe('high')
  })

  test('defaults thinking display to summarized when the source omits it', async () => {
    const res = await postAnthropic(buildApp(), OPUS_UUID, {
      thinking: { type: 'enabled', budget_tokens: 8000 },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config?.effort).toBe('medium')
  })

  test('leaves a disabled thinking block untouched for Opus', async () => {
    const res = await postAnthropic(buildApp(), OPUS_UUID, {
      thinking: { type: 'disabled' },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.output_config).toBeUndefined()
  })

  // ── Adaptive thinking visibility (the Opus-only "no thinking" symptom) ─────
  // Opus 4.7/4.8 default `display` to "omitted" — an adaptive block without an
  // explicit display yields empty thinking blocks, so the client renders no
  // reasoning. (Sonnet 4.6 / Opus 4.6 default to "summarized", which is why the
  // bug is Opus-only.) The proxy must default display to "summarized".

  test('defaults display to summarized on an adaptive block missing display', async () => {
    const res = await postAnthropic(buildApp(), OPUS_UUID, {
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    // An effort the caller already set is preserved untouched.
    expect(body.output_config?.effort).toBe('high')
  })

  test('respects an explicit display: omitted on an adaptive block', async () => {
    const res = await postAnthropic(buildApp(), OPUS_UUID, {
      thinking: { type: 'adaptive', display: 'omitted' },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'omitted' })
  })

  // ── The 2026-08-16 production incident ─────────────────────────────────────
  // `claude-opus-5`/`claude-sonnet-5` support adaptive thinking (added to the
  // model catalog and pi-ai's allowlist in 1395fd620) but the proxy's OWN
  // mirrored allowlist (now the shared supportsAdaptiveThinking) was never updated to
  // match, so a UUID-addressed Opus 5 turn kept the legacy budget-based
  // `thinking.type: "enabled"` block all the way to Anthropic, which 400'd it
  // ("thinking.type.enabled is not supported for this model") before
  // generating a single token. Regression coverage for that specific model,
  // not just the older Opus 4.8 already covered above.

  test('rewrites budget-based thinking to adaptive for a UUID-addressed Opus 5', async () => {
    const res = await postAnthropic(buildApp(), OPUS5_UUID, {
      thinking: { type: 'enabled', budget_tokens: 20000 },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.model).toBe('claude-opus-5')
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.thinking.budget_tokens).toBeUndefined()
    expect(body.output_config?.effort).toBe('high')
  })

  // Same regression, for the newly-added Fable 5.1 — guards against Fable 5.1
  // landing in the model catalog / pi-ai patch without also landing in this
  // proxy's own mirrored allowlist (now the shared supportsAdaptiveThinking).
  test('rewrites budget-based thinking to adaptive for a UUID-addressed Fable 5.1', async () => {
    const res = await postAnthropic(buildApp(), FABLE51_UUID, {
      thinking: { type: 'enabled', budget_tokens: 20000 },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.model).toBe('claude-fable-5-1')
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.thinking.budget_tokens).toBeUndefined()
    expect(body.output_config?.effort).toBe('high')
  })

  test('rewrites budget-based thinking to adaptive for a UUID-addressed Haiku 5.5', async () => {
    const res = await postAnthropic(buildApp(), HAIKU55_UUID, {
      thinking: { type: 'enabled', budget_tokens: 2048 },
    })
    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.model).toBe('claude-haiku-5-5')
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config?.effort).toBe('low')
  })

  // ── Preserved thinking (the 2026-12-21 production 400) ─────────────────────
  // Claude 5.x signs thinking against `system` + `tools`, which the runtime
  // changes mid-conversation. Anthropic then 400s the replayed block ("bound to
  // a different conversation") on every retry unless told to drop it.
  describe('replayed thinking on a model with preserved thinking', () => {
    const history = () => [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig-1' },
          { type: 'tool_use', id: 'toolu_1', name: 'exec', input: {} },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
    ]
    const forwardedBeta = () => (lastFetchInit?.headers as Record<string, string>)?.['anthropic-beta']

    test('asks Anthropic to drop blocks that no longer match, keeping the history intact', async () => {
      const res = await postAnthropic(buildApp(), HAIKU55_UUID, {
        thinking: { type: 'enabled', budget_tokens: 20000 },
        messages: history(),
      })
      expect(res.status).toBe(200)
      const body = lastForwardedBody()
      expect(body.thinking).toEqual({
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      })
      expect(body.messages).toEqual(history())
      expect(forwardedBeta()).toBe('thinking-binding-controls-2026-08-01')
    })

    test('logs what Anthropic dropped from a streamed turn and relays the stream', async () => {
      const start = {
        type: 'message_start',
        message: {
          usage: { input_tokens: 5 },
          input_transformations: [
            { type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' },
          ],
        },
      }
      fetchQueue.push(new Response(
        `event: message_start\ndata: ${JSON.stringify(start)}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ))
      const warnings: string[] = []
      const warn = console.warn
      console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')) }
      try {
        const res = await postAnthropic(buildApp(), HAIKU55_UUID, {
          stream: true,
          thinking: { type: 'adaptive' },
          messages: history(),
        })
        expect(await res.text()).toContain('message_stop')
      } finally {
        console.warn = warn
      }
      expect(warnings.join('\n')).toContain('Anthropic dropped 1 thinking block(s) after a prefix change (model=claude-haiku-5-5')
    })

    test('leaves models without preserved thinking alone', async () => {
      await postAnthropic(buildApp(), OPUS5_UUID, {
        thinking: { type: 'enabled', budget_tokens: 20000 },
        messages: history(),
      })
      expect(lastForwardedBody().thinking).toEqual({ type: 'adaptive', display: 'summarized' })
      expect(forwardedBeta()).toBeUndefined()
    })

    test('removes old thinking when thinking is off, where block_binding is a 400', async () => {
      await postAnthropic(buildApp(), HAIKU55_UUID, {
        thinking: { type: 'disabled' },
        messages: history(),
      })
      const body = lastForwardedBody()
      expect(body.thinking).toEqual({ type: 'disabled' })
      expect(body.messages[1].content).toEqual([{ type: 'tool_use', id: 'toolu_1', name: 'exec', input: {} }])
      expect(forwardedBeta()).toBeUndefined()
    })
  })

  test('logs the upstream body when Anthropic rejects a pass-through request', async () => {
    const upstream = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'nope' } })
    fetchQueue.push(new Response(upstream, { status: 400, headers: { 'Content-Type': 'application/json' } }))
    const errors: string[] = []
    const error = console.error
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')) }
    try {
      const res = await postAnthropic(buildApp(), HAIKU55_UUID)
      expect(res.status).toBe(400)
      expect(await res.text()).toBe(upstream)
    } finally {
      console.error = error
    }
    expect(errors.some((line) => line.includes('Anthropic upstream error (400, model=claude-haiku-5-5)') && line.includes('nope'))).toBe(true)
  })

  test('Responses API rewrites a UUID-addressed GPT to its apiModel', async () => {
    const res = await postResponses(buildApp(), GPT_UUID)
    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.openai.com/v1/responses')
    expect(lastForwardedModel()).toBe('gpt-5.5')
    const auth = (lastFetchInit?.headers as Record<string, string>)?.['Authorization']
    expect(auth).toBe('Bearer sk-openai-db-routing-test')
  })

  test('Chat Completions drops reasoning_effort for a GPT tool call', async () => {
    const res = await postChatBody(buildApp(), {
      model: GPT_UUID,
      messages: [{ role: 'user', content: 'Run pwd.' }],
      tools: [{
        type: 'function',
        function: {
          name: 'run_terminal',
          description: 'Run a terminal command.',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      }],
      tool_choice: 'auto',
      reasoning_effort: 'high',
    })

    expect(res.status).toBe(200)
    expect(lastFetchUrl).toBe('https://api.openai.com/v1/chat/completions')
    const body = lastForwardedBody()
    expect(body.model).toBe('gpt-5.5')
    expect(body.tools).toHaveLength(1)
    expect(body.reasoning_effort).toBeUndefined()
  })

  test('Chat Completions retries with reasoning_effort=none when a default-reasoning GPT rejects tools', async () => {
    fetchQueue = [new Response(JSON.stringify({
      error: {
        message: "Function tools with reasoning_effort are not supported for gpt-6-astra in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
        type: 'invalid_request_error',
        param: 'reasoning_effort',
        code: null,
      },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })]
    const res = await postChatBody(buildApp(), {
      model: GPT_UUID,
      messages: [{ role: 'user', content: 'Run pwd.' }],
      tools: [{
        type: 'function',
        function: { name: 'run_terminal', parameters: { type: 'object', properties: {} } },
      }],
    })

    expect(res.status).toBe(200)
    expect(fetchCalls).toHaveLength(2)
    expect(JSON.parse(String(fetchCalls[0].init?.body)).reasoning_effort).toBeUndefined()
    const retried = JSON.parse(String(fetchCalls[1].init?.body))
    expect(retried.reasoning_effort).toBe('none')
    expect(retried.tools).toHaveLength(1)
  })

  test('Chat Completions remembers a model needs reasoning_effort=none, so later tool calls skip the 400', async () => {
    const rejection = () => new Response(JSON.stringify({
      error: { message: 'Function tools with reasoning_effort are not supported for gpt-6-astra in /v1/chat/completions.', type: 'invalid_request_error' },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })
    const body = {
      model: GPT_UUID,
      messages: [{ role: 'user', content: 'Run pwd.' }],
      tools: [{ type: 'function', function: { name: 'run_terminal', parameters: { type: 'object', properties: {} } } }],
    }
    fetchQueue = [rejection()]
    expect((await postChatBody(buildApp(), body)).status).toBe(200)
    expect(fetchCalls).toHaveLength(2)

    fetchCalls = []
    expect((await postChatBody(buildApp(), body)).status).toBe(200)
    expect(fetchCalls).toHaveLength(1)
    expect(JSON.parse(String(fetchCalls[0].init?.body)).reasoning_effort).toBe('none')
  })

  test('Chat Completions does not retry unrelated GPT 400s', async () => {
    fetchQueue = [new Response('{"error":{"message":"bad request"}}', { status: 400 })]
    const res = await postChatBody(buildApp(), {
      model: GPT_UUID,
      messages: [{ role: 'user', content: 'Run pwd.' }],
      tools: [{ type: 'function', function: { name: 'run_terminal' } }],
    })
    expect(res.status).not.toBe(200)
    expect(fetchCalls).toHaveLength(1)
  })

  test('Chat Completions also drops reasoning_effort after a GPT tool result', async () => {
    const res = await postChatBody(buildApp(), {
      model: GPT_UUID,
      messages: [
        { role: 'user', content: 'Run pwd.' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call_pwd',
            type: 'function',
            function: { name: 'run_terminal', arguments: '{"command":"pwd"}' },
          }],
        },
        { role: 'tool', tool_call_id: 'call_pwd', content: '/workspace' },
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'run_terminal',
          description: 'Run a terminal command.',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      }],
      reasoning_effort: 'high',
    })

    expect(res.status).toBe(200)
    const body = lastForwardedBody()
    expect(body.messages.at(-1)).toMatchObject({ role: 'tool', content: '/workspace' })
    expect(body.reasoning_effort).toBeUndefined()
  })
})

// ── Cloud-proxy forwarding for the Responses API (GPT reasoning) ────────────
// GPT-5.x reasoning models route through the Responses API, and that endpoint
// was the only LLM path with no cloud-forwarding branch. In cloud-proxy mode
// the local instance has no OpenAI key, so the request must be forwarded to the
// cloud (which resolves the model id and holds the key) — exactly like
// chat-completions and anthropic-messages. Without it GPT reasoning never
// reaches the client in cloud-proxy mode.
// Every Anthropic catalog model, DB-seeded under a UUID the way production
// addresses it, so a newly added model is covered without anyone writing a
// per-model test (the gap behind both the Opus 5 and Haiku 5.5 incidents).
describe('thinking shape for every UUID-addressed Anthropic catalog model', () => {
  const entries = (Object.values(MODEL_CATALOG) as Array<Record<string, any>>).filter((m) => m.provider === 'anthropic')
  const uuidFor = (i: number) => `cafe${String(i).padStart(4, '0')}-0000-4000-8000-000000000000`

  beforeEach(async () => {
    entries.forEach((entry, i) => {
      MODELS.push({
        id: uuidFor(i),
        provider: 'anthropic',
        providerId: null,
        apiModel: entry.apiModel,
        displayName: `${entry.displayName} (catalog DB)`,
        shortDisplayName: entry.shortDisplayName,
        tier: entry.tier,
        family: entry.family,
        generation: entry.generation,
        maxOutputTokens: entry.maxOutputTokens,
        enabled: true,
        sortOrder: 100 + i,
        aliases: [],
        capabilities: null,
        inputPerMillion: 1,
        cachedInputPerMillion: 0.1,
        cacheWritePerMillion: 1.25,
        outputPerMillion: 5,
      })
    })
    await invalidateModelRegistry()
  })

  test.each(entries.map((entry, i) => [entry.apiModel, i, entry.thinkingApi] as const))(
    '%s',
    async (apiModel, i, thinkingApi) => {
      const res = await postAnthropic(buildApp(), uuidFor(i), {
        thinking: { type: 'enabled', budget_tokens: 20000 },
      })
      expect(res.status).toBe(200)
      const body = lastForwardedBody()
      expect(body.model).toBe(apiModel)
      if (thinkingApi === 'adaptive') {
        expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
        expect(body.output_config?.effort).toBe('high')
      } else {
        expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 20000 })
      }
    },
  )
})

describe('ai-proxy Responses API — cloud-proxy forwarding', () => {
  const ORIG = {
    localMode: process.env.SHOGO_LOCAL_MODE,
    apiKey: process.env.SHOGO_API_KEY,
    cloudUrl: process.env.SHOGO_CLOUD_URL,
  }

  beforeAll(() => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    process.env.SHOGO_API_KEY = 'shogo_sk_cloud_test'
    process.env.SHOGO_CLOUD_URL = 'https://cloud.test'
  })

  afterAll(() => {
    if (ORIG.localMode === undefined) delete process.env.SHOGO_LOCAL_MODE
    else process.env.SHOGO_LOCAL_MODE = ORIG.localMode
    if (ORIG.apiKey === undefined) delete process.env.SHOGO_API_KEY
    else process.env.SHOGO_API_KEY = ORIG.apiKey
    if (ORIG.cloudUrl === undefined) delete process.env.SHOGO_CLOUD_URL
    else process.env.SHOGO_CLOUD_URL = ORIG.cloudUrl
  })

  test('forwards a Responses request to the cloud instead of OpenAI', async () => {
    const res = await postResponses(buildApp(), GPT_UUID)
    expect(res.status).toBe(200)
    // Cloud endpoint, not api.openai.com — the cloud resolves the UUID + key.
    expect(lastFetchUrl).toBe('https://cloud.test/api/ai/v1/responses')
    const auth = (lastFetchInit?.headers as Record<string, string>)?.['Authorization']
    expect(auth).toBe('Bearer shogo_sk_cloud_test')
    // Body passes through unresolved (the cloud owns model resolution).
    expect(lastForwardedModel()).toBe(GPT_UUID)
  })
})

// ─── OpenRouter category window (SHO-281) ─────────────────────────────────
// OpenRouter takes at most 2 categories per request; the helper hands out a
// rotating window so a longer configured list still gets fully recorded.
describe('openRouterCategoriesForRequest', () => {
  test('sends a list of at most two categories unchanged', () => {
    expect(openRouterCategoriesForRequest('cloud-agent,personal-agent', 0)).toBe('cloud-agent,personal-agent')
    expect(openRouterCategoriesForRequest('personal-agent', 3)).toBe('personal-agent')
  })

  test('rotates a three-item list as a, b → c, a', () => {
    const windowAt = (slot: number) => openRouterCategoriesForRequest('a,b,c', slot)
    expect(windowAt(0)).toBe('a,b')
    expect(windowAt(1)).toBe('c,a')
    expect(windowAt(2)).toBe('a,b')
    expect(windowAt(3)).toBe('c,a')
  })

  test('covers every item of an odd five-item list', () => {
    const sent = new Set<string>()
    for (let slot = 0; slot < 3; slot++) {
      const categories = openRouterCategoriesForRequest('a,b,c,d,e', slot).split(',')
      expect(categories.length).toBe(OPENROUTER_MAX_CATEGORIES_PER_REQUEST)
      for (const category of categories) sent.add(category)
    }
    expect([...sent].sort()).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  test('trims, lowercases and drops empty or duplicate entries', () => {
    expect(openRouterCategoriesForRequest(' Personal-Agent , ,PERSONAL-AGENT, general-chat ', 0))
      .toBe('personal-agent,general-chat')
  })

  test('returns an empty string for an empty or whitespace-only list', () => {
    expect(openRouterCategoriesForRequest('', 0)).toBe('')
    expect(openRouterCategoriesForRequest(' , ,', 2)).toBe('')
  })

  test('handles a negative slot without going out of range', () => {
    expect(openRouterCategoriesForRequest('a,b,c', -1)).toBe('c,a')
  })
})
