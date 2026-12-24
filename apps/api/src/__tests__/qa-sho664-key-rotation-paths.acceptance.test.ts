// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA (SHO-664, AC 1): a key rotated in admin → Model catalog → Provider keys
 * reaches the three paths the branch's own test file does not drive end to end.
 *
 * The card's item 1 lists six direct `process.env.OPENAI_API_KEY` reads. The
 * dev's `sho-664-provider-key-resolution.test.ts` proves embeddings, the
 * transcription proxy route and `chooseStreamingBackend`. These three are the
 * rest:
 *
 *   - `POST /api/ai/anthropic/v1/messages` (the OpenAI branch, ai-proxy:7559),
 *     which the card calls out as "the same class of bug" because QA's original
 *     "chat picked it up" observation was the other provider-key path at :4832;
 *   - `transcribeCloud()` in transcription.service — the direct-key fallback
 *     used when there is no proxy token;
 *   - `cloudAvailable` on GET /api/local/meetings/transcription-status.
 *
 * Each assertion is on the `Authorization` header the code actually sent, with
 * `OPENAI_API_KEY` deleted from the environment and the key stored only in
 * `PlatformSetting provider-key.openai` — the shape of the prod incident.
 */

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const OPENAI_KEY = 'sk-admin-rotated-9f2a'
const ROTATED_KEY = 'sk-admin-rotated-b7c1'
/** OpenAI's economy-tier model: no Business plan needed to reach the provider. */
const OPENAI_MODEL = 'gpt-6-luna'

let store: Map<string, string>
/** `[url, authorization]` for every upstream call. */
let sent: { url: string; auth: string | null }[]

const prismaStub: any = {
  platformSetting: {
    findMany: async ({ where }: any = {}) => {
      let entries = [...store.entries()]
      if (where?.key?.startsWith) entries = entries.filter(([k]) => k.startsWith(where.key.startsWith))
      return entries.map(([key, value]) => ({ key, value }))
    },
    findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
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
    findFirst: async () => ({ id: 'qa-project', name: 'QA Test' }),
    findUnique: async () => ({ id: 'qa-project', workspaceId: 'qa-workspace' }),
  },
  usageEvent: { create: async (args: any) => args.data, count: async () => 0 },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: prismaStub }))
mock.module('../lib/secret-crypto', () => ({
  encryptSecret: (p: string) => `enc(${p})`,
  decryptSecret: (c: string) => c.replace(/^enc\(|\).*$/g, ''),
  isSecretCryptoConfigured: () => true,
  maskSecret: (s: string) => `${s.slice(0, 4)}…${s.slice(-2)}`,
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: () => ({ message: 'Usage limit reached.', code: 'usage_limit_reached', status: 402 }),
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
  hasAdvancedModelAccess: async () => true,
}))
mock.module('../lib/proxy-billing-session', () => ({
  accumulateUsage: () => {},
  accumulateImageUsage: () => false,
  hasSession: () => false,
  hasActiveSession: () => false,
}))
mock.module('../lib/project-user-context', () => ({ getProjectUser: () => 'test-user' }))

const { invalidateProviderCredentials } = await import('../services/provider-credentials.service')
const { generateProxyToken } = await import('../lib/ai-proxy-token')
const { aiProxyRoutes } = await import('../routes/ai-proxy')
const { meetingRoutes } = await import('../routes/meetings')
const { transcribeCloud } = await import('../services/transcription.service')

const originalFetch = global.fetch

beforeAll(() => {
  delete process.env.SHOGO_LOCAL_MODE
  delete process.env.LOCAL_LLM_BASE_URL
  delete process.env.AI_PROXY_URL
  delete process.env.AI_PROXY_TOKEN
  delete process.env.SHOGO_CLOUD_URL
})

beforeEach(async () => {
  store = new Map<string, string>([['provider-key.openai', `enc(${OPENAI_KEY})`]])
  sent = []
  delete process.env.OPENAI_API_KEY
  delete process.env.AI_PROXY_URL
  delete process.env.AI_PROXY_TOKEN
  await invalidateProviderCredentials()
})

afterEach(() => {
  global.fetch = originalFetch
})

afterAll(() => {
  global.fetch = originalFetch
})

/** Records the upstream auth header and answers like the provider would. */
function stubUpstream(body: unknown): void {
  global.fetch = (async (url: any, init: any) => {
    const headers = init?.headers ?? {}
    sent.push({ url: String(url), auth: headers.Authorization ?? headers.authorization ?? null })
    return new Response(JSON.stringify(body), { status: 200 })
  }) as any
}

async function rotate(key: string): Promise<void> {
  store.set('provider-key.openai', `enc(${key})`)
  await invalidateProviderCredentials()
}

describe('POST /api/ai/anthropic/v1/messages — the OpenAI branch resolves the admin key', () => {
  let app: Hono
  let proxyToken: string

  beforeAll(async () => {
    app = new Hono()
    app.route('/api', aiProxyRoutes())
    // A workspace-project token skips the tier gate, but the provider branch is
    // the same one every OpenAI model takes.
    proxyToken = await generateProxyToken('qa-project', 'qa-workspace', 'qa-user')
  })

  function ask(model = OPENAI_MODEL): Promise<Response> {
    return app.fetch(
      new Request('http://localhost/api/ai/anthropic/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': proxyToken },
        body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      }),
    )
  }

  test('sends the admin-stored key upstream when the environment has none', async () => {
    stubUpstream({
      id: 'chatcmpl-1',
      model: OPENAI_MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    })

    const res = await ask()

    expect(res.status).toBe(200)
    const openai = sent.filter((s) => s.url.includes('api.openai.com'))
    expect(openai).toHaveLength(1)
    expect(openai[0].auth).toBe(`Bearer ${OPENAI_KEY}`)
  })

  test('uses a rotated key on the very next request, with no restart', async () => {
    stubUpstream({
      id: 'chatcmpl-2',
      model: OPENAI_MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    })

    await ask()
    await rotate(ROTATED_KEY)
    await ask()

    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${OPENAI_KEY}`, `Bearer ${ROTATED_KEY}`])
  })
})

describe('transcribeCloud — the direct-key fallback resolves the admin key', () => {
  let audioPath: string

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'qa-sho664-'))
    audioPath = join(dir, 'clip.wav')
    writeFileSync(audioPath, Buffer.from([1, 2, 3, 4]))
  })

  test('sends the admin-stored key when there is no proxy token', async () => {
    stubUpstream({ text: 'hello world', language: 'en', duration: 3, segments: [] })

    const result = await transcribeCloud(audioPath)

    expect(result.text).toBe('hello world')
    expect(sent[0].auth).toBe(`Bearer ${OPENAI_KEY}`)
    expect(sent[0].url).toBe('https://api.openai.com/v1/audio/transcriptions')
  })

  test('uses a rotated key on the next call, with no restart', async () => {
    stubUpstream({ text: 'hello world', language: 'en', duration: 3, segments: [] })

    await transcribeCloud(audioPath)
    await rotate(ROTATED_KEY)
    await transcribeCloud(audioPath)

    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${OPENAI_KEY}`, `Bearer ${ROTATED_KEY}`])
  })
})

describe('GET /api/local/meetings/transcription-status — cloudAvailable follows the resolved key', () => {
  let app: Hono

  beforeAll(() => {
    app = new Hono()
    app.route('/', meetingRoutes)
  })

  test('reports cloud transcription available with only the admin-stored key', async () => {
    const res = await app.fetch(new Request('http://localhost/api/local/meetings/transcription-status'))

    expect(res.status).toBe(200)
    expect(((await res.json()) as any).cloudAvailable).toBe(true)
  })

  test('reports it unavailable once the key is cleared and the env var is unset', async () => {
    store.delete('provider-key.openai')
    await invalidateProviderCredentials()

    const res = await app.fetch(new Request('http://localhost/api/local/meetings/transcription-status'))

    expect(((await res.json()) as any).cloudAvailable).toBe(false)
  })
})
