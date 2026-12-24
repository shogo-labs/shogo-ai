// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A key rotated in admin → Model catalog → Provider keys reaches every API
 * path that spends money at OpenAI, on the next call (SHO-664).
 *
 * Prod rotated the key there and chat picked it up, because chat resolves it
 * through `getNativeProviderApiKeySync('openai')`. Embeddings, transcription
 * and the live meeting stream read `process.env.OPENAI_API_KEY` directly, so
 * they kept failing until someone changed a GitHub secret and rolled the API.
 * These tests hold every one of those paths to the resolver:
 *
 *   - with no `OPENAI_API_KEY` in the environment, the key stored in
 *     `PlatformSetting provider-key.openai` is what goes on the wire;
 *   - a rotation invalidates the cache and the very next call uses the new key,
 *     with no restart;
 *   - a dead key is reported as such: the provider's `type`/`code` is in the
 *     error and the log, and transcription answers 503 `provider_unavailable`
 *     instead of a 429 that tells the client to retry.
 */

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const OPENAI_KEY = 'sk-admin-rotated-9f2a'
const ROTATED_KEY = 'sk-admin-rotated-b7c1'

/** `provider-key.<provider>` → the stored (mock-encrypted) blob. */
let store: Map<string, string>
/** Every Authorization header the code under test sent upstream. */
let sentAuth: string[]

const prismaStub: any = {
  platformSetting: {
    findMany: async ({ where }: any = {}) => {
      let entries = [...store.entries()]
      if (where?.key?.startsWith) entries = entries.filter(([k]) => k.startsWith(where.key.startsWith))
      return entries.map(([key, value]) => ({ key, value }))
    },
    upsert: async ({ where, create, update }: any) => {
      store.set(where.key, String(store.has(where.key) ? update.value : create.value))
      return { key: where.key }
    },
    deleteMany: async ({ where }: any) => {
      if (where?.key) store.delete(where.key)
      return {}
    },
  },
  project: {
    findFirst: async () => ({ id: 'audio-project', name: 'Audio Test' }),
    findUnique: async () => ({ id: 'audio-project', workspaceId: 'audio-workspace' }),
  },
  usageEvent: { create: async (args: any) => args.data },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: prismaStub }))
// Reversible stand-in crypto, so the key round-trips without a real
// SECRETS_ENCRYPTION_KEY in the test environment.
mock.module('../lib/secret-crypto', () => ({
  encryptSecret: (p: string) => `enc(${p})`,
  decryptSecret: (c: string) => c.replace(/^enc\(|\)$/g, ''),
  isSecretCryptoConfigured: () => true,
  maskSecret: (s: string) => `${s.slice(0, 4)}…${s.slice(-2)}`,
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: () => ({ message: 'Usage limit reached.', code: 'usage_limit_reached', status: 402 }),
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
}))
mock.module('../lib/proxy-billing-session', () => ({
  accumulateUsage: () => {},
  accumulateImageUsage: () => false,
  hasSession: () => false,
  hasActiveSession: () => false,
}))
mock.module('../lib/project-user-context', () => ({ getProjectUser: () => 'test-user' }))

const { invalidateProviderCredentials } = await import('../services/provider-credentials.service')
const { embeddingProvider, EmbeddingProviderError } = await import('../services/conversation-semantic')
const { chooseStreamingBackend } = await import('../services/meeting-live-stream')
const { generateProxyToken } = await import('../lib/ai-proxy-token')
const { aiProxyRoutes } = await import('../routes/ai-proxy')

const originalFetch = global.fetch

function embeddingsOk(): Response {
  return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }), { status: 200 })
}

/** The body OpenAI answers with when the account cannot pay. */
function deadAccountBody(): string {
  return JSON.stringify({
    error: {
      message: 'Your account is not active, please check your billing details on our website.',
      type: 'insufficient_quota',
      code: 'billing_not_active',
    },
  })
}

beforeAll(() => {
  delete process.env.LOCAL_LLM_BASE_URL
  delete process.env.LOCAL_EMBEDDING_MODEL
  // Cloud routing: the live meeting stream takes the cloud branch.
  delete process.env.SHOGO_LOCAL_MODE
})

beforeEach(async () => {
  store = new Map<string, string>()
  sentAuth = []
  store.set('provider-key.openai', `enc(${OPENAI_KEY})`)
  // The whole point: nothing in the environment.
  delete process.env.OPENAI_API_KEY
  delete process.env.LOCAL_LLM_BASE_URL
  delete process.env.LOCAL_EMBEDDING_MODEL
  await invalidateProviderCredentials()

  global.fetch = (async (_url: any, init: any) => {
    if (init?.headers?.authorization) sentAuth.push(init.headers.authorization)
    return embeddingsOk()
  }) as any
})

afterEach(() => {
  global.fetch = originalFetch
})

afterAll(() => {
  global.fetch = originalFetch
})

describe('embeddings', () => {
  test('use the admin-stored key when the environment has none', async () => {
    const provider = embeddingProvider()
    expect(provider).not.toBeNull()

    const vectors = await provider!.embed(['hello'])

    expect(vectors).toEqual([[0.1, 0.2]])
    expect(sentAuth).toEqual([`Bearer ${OPENAI_KEY}`])
  })

  test('use a rotated key on the very next batch, with no restart', async () => {
    const provider = embeddingProvider()
    await provider!.embed(['before'])

    store.set('provider-key.openai', `enc(${ROTATED_KEY})`)
    await invalidateProviderCredentials()
    await provider!.embed(['after'])

    expect(sentAuth).toEqual([`Bearer ${OPENAI_KEY}`, `Bearer ${ROTATED_KEY}`])
  })

  test('report the provider code, never the key', async () => {
    global.fetch = (async () => new Response(deadAccountBody(), { status: 429 })) as any

    const error = await embeddingProvider()!.embed(['hello']).catch((e) => e)

    expect(error).toBeInstanceOf(EmbeddingProviderError)
    expect(error.message).toContain('429')
    expect(error.message).toContain('billing_not_active')
    expect(error.message).not.toContain(OPENAI_KEY)
    expect(error.provider).toBe('openai')
    expect(error.status).toBe(429)
    expect(error.code).toBe('billing_not_active')
    // A dead key is not worth retrying — this is what pauses the indexer.
    expect(error.retryable).toBe(false)
  })

  test('treat a plain rate limit as retryable', async () => {
    global.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { message: 'Rate limit reached.', type: 'requests', code: 'rate_limit_exceeded' } }),
        { status: 429 },
      )) as any

    const error = await embeddingProvider()!.embed(['hello']).catch((e) => e)

    expect(error.message).toContain('429 rate_limit_exceeded')
    expect(error.retryable).toBe(true)
  })
})

describe('the live meeting stream', () => {
  test('offers the OpenAI backend in cloud mode with only the admin-stored key', () => {
    const choice = chooseStreamingBackend()
    expect(choice?.name).toBe('openai')
  })

  test('offers nothing once the admin key is cleared and the env var is unset', async () => {
    store.delete('provider-key.openai')
    await invalidateProviderCredentials()

    expect(chooseStreamingBackend()).toBeNull()
  })
})

describe('POST /api/ai/v1/audio/transcriptions', () => {
  let app: Hono
  let proxyToken: string

  beforeAll(async () => {
    app = new Hono()
    app.route('/api', aiProxyRoutes())
    proxyToken = await generateProxyToken('audio-project', 'audio-workspace', 'audio-user')
  })

  function audioForm(): FormData {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'clip.wav')
    return form
  }

  function transcribe(): Promise<Response> {
    return app.fetch(
      new Request('http://localhost/api/ai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${proxyToken}` },
        body: audioForm(),
      }),
    )
  }

  test('sends the admin-stored key upstream when the environment has none', async () => {
    global.fetch = (async (_url: string, init: any) => {
      sentAuth.push(init.headers.Authorization)
      return new Response(JSON.stringify({ text: 'hello world', language: 'en', duration: 3 }), { status: 200 })
    }) as any

    const res = await transcribe()

    expect(res.status).toBe(200)
    expect(((await res.json()) as any).text).toBe('hello world')
    expect(sentAuth).toEqual([`Bearer ${OPENAI_KEY}`])
  })

  test('answers a dead key with 503 provider_unavailable and does not leak the provider body', async () => {
    global.fetch = (async () => new Response(deadAccountBody(), { status: 429 })) as any
    const logged: string[] = []
    const errorLog = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    })

    try {
      const res = await transcribe()
      const body: any = await res.json()

      expect(res.status).toBe(503)
      expect(body.error.code).toBe('provider_unavailable')
      // The user is told the service is down, not handed OpenAI's raw body.
      expect(JSON.stringify(body)).not.toContain('Your account is not active')
      expect(JSON.stringify(body)).not.toContain('billing_not_active')
      const line = logged.find((l) => l.includes('[AI Proxy] Transcription error'))
      expect(line).toContain('openai 429 billing_not_active')
      expect(line).not.toContain(OPENAI_KEY)
    } finally {
      errorLog.mockRestore()
    }
  })

  test('keeps a genuine rate limit a 429', async () => {
    global.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { message: 'Rate limit reached for requests.', type: 'requests', code: 'rate_limit_exceeded' } }),
        { status: 429 },
      )) as any

    const res = await transcribe()

    expect(res.status).toBe(429)
    expect(((await res.json()) as any).error.code).toBe('transcription_error')
  })
})
