// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance (SHO-725) — a server token's ceiling, asserted through the
 * ROUTES, not just `enforceSystemTokenPolicy` in isolation.
 *
 * The unit suite proves the function does the right thing with a body handed to
 * it. The wiring is the other half: a handler that forgets to call it, or calls
 * it after the spend, still passes those tests. Every request below is made
 * against the real `aiProxyRoutes()` app with a real signed token, and each
 * refusal asserts that NO upstream call was made (money never left).
 *
 * Covered: untagged/unknown tag (403), streaming (400), oversized input via
 * `messages` and via `tools` (413 — the round-1 QA finding), a token naming the
 * system sentinel in only one field (403), media / images / audio / uploads
 * (403), the Anthropic error envelope, and the arithmetic that each of the five
 * real internal callers fits inside its own policy (the class of bug that let a
 * full-size context_summary fold 413 and silently drop).
 */

process.env.AI_PROXY_SECRET = 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.AI_PROXY_SYSTEM_SECRET = 'test-secret-ai-proxy-system-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret'

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

mock.module('../lib/prisma', () =>
  withPrismaExports({
    prisma: {
      project: {
        findFirst: async () => ({ id: 'qa-project', name: 'QA' }),
        findUnique: async () => ({ id: 'qa-project', workspaceId: 'qa-workspace' }),
      },
      usageEvent: { create: async (args: any) => args.data, count: async () => 0 },
      usageWallet: { findUnique: async () => null, upsert: async (args: any) => args.create },
    },
  }),
)
mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  usageLimitErrorPayload: () => ({ message: 'limit', code: 'usage_limit_reached', status: 402 }),
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
  hasAdvancedModelAccess: async () => true,
}))
mock.module('../lib/proxy-billing-session', () => ({
  accumulateUsage: () => {},
  accumulateImageUsage: () => false,
  hasSession: () => false,
  hasActiveSession: () => false,
}))
mock.module('../lib/project-user-context', () => ({ getProjectUser: () => 'qa-user' }))

const { generateProxyToken } = await import('../lib/ai-proxy-token')
const { aiProxyRoutes } = await import('../routes/ai-proxy')
const { MAX_TITLE_INPUT_CHARS } = await import('../lib/title-model')
const {
  LEARN_COACH_MAX_INPUT_CHARS,
  LEARN_COACH_MAX_MESSAGE_CHARS,
  LEARN_COACH_MAX_MESSAGES,
  LEARN_COACH_MAX_CONTEXT_CHARS,
} = await import('../lib/learn-coach-model')
const { MAX_DIGEST_INPUT_CHARS } = await import('../lib/analytics-digest-collector')
const { ABUSE_JUDGE_MAX_INPUT_CHARS } = await import('../config/abuse-config')
const {
  CONTEXT_SUMMARY_MAX_INPUT_CHARS,
  CONTEXT_SUMMARY_MAX_PROMPT_CHARS,
} = await import('../services/chat-history-seed.service')

const app = new Hono()
app.route('/api', aiProxyRoutes())

/** Every upstream call a refusal must never make. */
let upstream: string[] = []
const realFetch = global.fetch

beforeEach(() => {
  upstream = []
  global.fetch = (async (input: any) => {
    upstream.push(String(input))
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as any
})

afterEach(() => {
  global.fetch = realFetch
})

async function post(
  path: string,
  token: string,
  body?: any,
  headers: Record<string, string> = {},
  authHeader: 'authorization' | 'x-api-key' = 'authorization',
) {
  return app.fetch(
    new Request(`http://localhost/api${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [authHeader === 'x-api-key' ? 'x-api-key' : 'Authorization']:
          authHeader === 'x-api-key' ? token : `Bearer ${token}`,
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
}

/** Codes the system-token policy answers with; none may appear on a legit call. */
const POLICY_CODES = new Set([
  'system_token_untagged',
  'system_token_endpoint_forbidden',
  'internal_usage_no_stream',
  'internal_usage_input_too_large',
])

/** Server token: signed with the system key, shortest legal lifetime. */
function systemToken(expiryMs = 60 * 60 * 1000) {
  return generateProxyToken('system', 'system', undefined, expiryMs)
}

const chat = (body: any) => body

describe('SHO-725 — a system token through the chat completions route', () => {
  test('untagged is refused 403 and nothing is sent upstream', async () => {
    const res = await post('/ai/v1/chat/completions', await systemToken(), chat({ model: 'hoshi-2-0', messages: [{ role: 'user', content: 'hi' }] }))
    expect(res.status).toBe(403)
    expect((await res.json() as any).error.code).toBe('system_token_untagged')
    expect(upstream).toHaveLength(0)
  })

  test('an invented tag is refused 403', async () => {
    const res = await post(
      '/ai/v1/chat/completions',
      await systemToken(),
      chat({ model: 'hoshi-2-0', messages: [{ role: 'user', content: 'hi' }] }),
      { 'x-shogo-usage-tag': 'free_please' },
    )
    expect(res.status).toBe(403)
    expect((await res.json() as any).error.code).toBe('system_token_untagged')
    expect(upstream).toHaveLength(0)
  })

  test('streaming is refused 400 before anything is spent', async () => {
    const res = await post(
      '/ai/v1/chat/completions',
      await systemToken(),
      chat({ model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      { 'x-shogo-usage-tag': 'title_generation' },
    )
    expect(res.status).toBe(400)
    expect((await res.json() as any).error.code).toBe('internal_usage_no_stream')
    expect(upstream).toHaveLength(0)
  })

  test('oversized prompt text is refused 413 (messages)', async () => {
    const res = await post(
      '/ai/v1/chat/completions',
      await systemToken(),
      chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x'.repeat(MAX_TITLE_INPUT_CHARS + 1) }] }),
      { 'x-shogo-usage-tag': 'title_generation' },
    )
    expect(res.status).toBe(413)
    expect((await res.json() as any).error.code).toBe('internal_usage_input_too_large')
    expect(upstream).toHaveLength(0)
  })

  test('oversized input hidden in a tool schema is refused 413 (QA round 1)', async () => {
    const res = await post(
      '/ai/v1/chat/completions',
      await systemToken(),
      chat({
        model: 'claude-opus-5-5',
        messages: [{ role: 'user', content: 'name this chat' }],
        tools: [
          {
            type: 'function',
            function: { name: 't', description: 'd'.repeat(200_000), parameters: { type: 'object', properties: {} } },
          },
        ],
      }),
      { 'x-shogo-usage-tag': 'title_generation' },
    )
    expect(res.status).toBe(413)
    expect((await res.json() as any).error.code).toBe('internal_usage_input_too_large')
    expect(upstream).toHaveLength(0)
  })

  test('a token that names the system sentinel in only one field is a server token', async () => {
    for (const token of [
      await generateProxyToken('system', 'qa-workspace', 'qa-user', 60 * 60 * 1000),
      await generateProxyToken('qa-project', 'system', 'qa-user', 60 * 60 * 1000),
    ]) {
      const res = await post('/ai/v1/chat/completions', token, chat({ model: 'hoshi-2-0', messages: [{ role: 'user', content: 'hi' }] }))
      expect(res.status).toBe(403)
    }
    expect(upstream).toHaveLength(0)
  })
})

describe('SHO-725 — a system token cannot reach the money endpoints', () => {
  const endpoints: Array<[string, any]> = [
    ['/ai/v1/images/generations', { model: 'image-x', prompt: 'a cat' }],
    ['/ai/v1/videos/generations', { model: 'video-x', prompt: 'a cat' }],
    ['/ai/v1/music/generations', { model: 'music-x', prompt: 'a cat' }],
    ['/ai/v1/3d/generations', { model: '3d-x', prompt: 'a cat' }],
    ['/ai/v1/media/uploads', {}],
    ['/ai/v1/3d/files', {}],
  ]

  for (const [path, body] of endpoints) {
    test(`${path} is refused 403 for a system token`, async () => {
      const res = await post(path, await systemToken(), body, { 'x-shogo-usage-tag': 'title_generation' })
      expect(res.status).toBe(403)
      expect((await res.json() as any).error.code).toBe('system_token_endpoint_forbidden')
      expect(upstream).toHaveLength(0)
    })
  }

  test('/ai/v1/audio/transcriptions is refused 403 for a system token', async () => {
    const res = await app.fetch(
      new Request('http://localhost/api/ai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${await systemToken()}`, 'x-shogo-usage-tag': 'title_generation' },
        body: new FormData(),
      }),
    )
    expect(res.status).toBe(403)
    expect(upstream).toHaveLength(0)
  })

  test('the Anthropic route refuses streaming with a {type:"error"} envelope', async () => {
    const res = await post(
      '/ai/anthropic/v1/messages',
      await systemToken(),
      { model: 'claude-opus-5-5', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
      { 'x-shogo-usage-tag': 'title_generation' },
      'x-api-key',
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.type).toBe('error')
    expect(body.error.code).toBe('internal_usage_no_stream')
    expect(upstream).toHaveLength(0)
  })
})

describe('SHO-725 — each real internal caller fits its own policy', () => {
  /**
   * Each caller's largest real request, in the OpenAI wire shape the AI SDK
   * actually sends (`messages`, not `prompt`), from the same exported constants
   * the callers use. A policy code here means the caller and the proxy have
   * drifted and a real internal call would be refused — the round-1
   * context_summary bug. The forced model is absent from this test's catalog, so
   * the request stops at model resolution; the point is that it got PAST the
   * policy.
   */
  const callers: Array<[string, any]> = [
    [
      'title_generation',
      {
        model: 'claude-opus-5-5',
        system: 's'.repeat(2_300),
        messages: [{ role: 'user', content: 'p'.repeat(10_000) }],
      },
    ],
    [
      'learn_coach',
      {
        model: 'claude-opus-5-5',
        system: 's'.repeat(LEARN_COACH_MAX_CONTEXT_CHARS),
        messages: Array.from({ length: LEARN_COACH_MAX_MESSAGES }, () => ({
          role: 'user',
          content: 'm'.repeat(LEARN_COACH_MAX_MESSAGE_CHARS),
        })),
      },
    ],
    [
      'analytics_digest',
      {
        model: 'claude-opus-5-5',
        messages: [{ role: 'user', content: 'd'.repeat(MAX_DIGEST_INPUT_CHARS - 20_000) }],
      },
    ],
    [
      'abuse_check',
      {
        model: 'claude-opus-5-5',
        system: 'r'.repeat(2_000),
        messages: [{ role: 'user', content: 't'.repeat(60 * (2_000 + 1_500)) }],
      },
    ],
    [
      'context_summary',
      {
        model: 'claude-opus-5-5',
        system: 's'.repeat(CONTEXT_SUMMARY_MAX_INPUT_CHARS - CONTEXT_SUMMARY_MAX_PROMPT_CHARS - 50),
        messages: [{ role: 'user', content: 'f'.repeat(CONTEXT_SUMMARY_MAX_PROMPT_CHARS) }],
      },
    ],
  ]

  for (const [tag, body] of callers) {
    test(`${tag}: its largest real request passes the policy`, async () => {
      const res = await post('/ai/v1/chat/completions', await systemToken(), body, { 'x-shogo-usage-tag': tag })
      expect(res.status).not.toBe(413)
      expect(res.status).not.toBe(403)
      const payload = (await res.json()) as any
      expect(POLICY_CODES.has(payload?.error?.code)).toBe(false)
    })
  }
})
