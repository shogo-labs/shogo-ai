// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * AI Proxy — a provider 4xx must reach the caller as that 4xx, not as a 500.
 *
 * Production shape (sweep #549, `shogo-api-production-us`): a prompt over the
 * model's context window made the provider answer 400, the proxy re-raised it
 * as **500** and echoed the whole provider payload — 2 098 473 bytes for one
 * rejected call. A caller obeying HTTP semantics retries a 500, and the retry
 * can never succeed; the request also polluted every 5xx SLO on this route.
 *
 *   bun test apps/api/src/__tests__/ai-proxy-upstream-error-status.test.ts
 */

import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

process.env.AI_PROXY_SECRET = 'upstream-status-test-secret'
process.env.SHOGO_LOCAL_MODE = 'true'
delete process.env.AI_MODE
delete process.env.SHOGO_API_KEY
delete process.env.SHOGO_CLOUD_URL
process.env.ANTHROPIC_API_KEY = 'sk-ant-upstream-status-test'
process.env.OPENAI_API_KEY = 'sk-openai-upstream-status-test'

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    project: {
      findFirst: async () => ({ id: 'proj-1', workspaceId: 'ws-1', name: 'P' }),
      findUnique: async () => ({
        id: 'proj-1',
        workspaceId: 'ws-1',
        members: [{ userId: 'user-1' }],
        workspace: { members: [{ userId: 'user-1' }] },
      }),
    },
    usageWallet: {
      findUnique: async () => null,
      upsert: async (a: any) => a.create,
      create: async (a: any) => a.data,
      update: async (a: any) => a.data,
    },
    usageEvent: { create: async () => ({}) },
    subscription: { findFirst: async () => null },
  },
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  hasAdvancedModelAccess: async () => true,
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
  getSubscription: async () => null,
  getUsageWallet: async () => null,
  syncFromStripe: async () => ({}),
  allocateMonthlyIncluded: async () => ({}),
}))

mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => null,
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => false,
  accumulateImageUsage: () => false,
  setQualitySignals: () => false,
  closeSession: async () => null,
}))

mock.module('../lib/project-user-context', () => ({
  getProjectUser: () => 'user-1',
}))

mock.module('../lib/cloud-key-wipe', () => ({
  wipeCloudKey: async () => {},
  wipeCloudKeyIfRejected: async () => ({ wiped: false }),
}))

mock.module('../routes/api-keys', () => ({
  resolveApiKey: async (key: string) => {
    if (key === 'shogo_sk_upstream_status') return { workspaceId: 'ws-1', userId: 'user-1' }
    return null
  },
}))

const originalFetch = globalThis.fetch
type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>
let upstream: FetchHandler | null = null
let upstreamCalls = 0

beforeAll(() => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url
    upstreamCalls += 1
    if (upstream) return upstream(url, init) as Response
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as any
})

afterAll(() => { globalThis.fetch = originalFetch })

beforeEach(() => {
  upstream = null
  upstreamCalls = 0
})

/** A provider answer, freshly constructed per call so retries can re-read it. */
function providerStatus(status: number, body: string): FetchHandler {
  return () => new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const { Hono } = await import('hono')
const aiProxyMod = await import('../routes/ai-proxy')
const { aiProxyRoutes } = aiProxyMod as { aiProxyRoutes: () => any }
const { buildProxyErrorResponse, UpstreamProviderError } = aiProxyMod as any

const app = new Hono()
app.route('/api', aiProxyRoutes())

function chatCompletion(model = 'claude-haiku-4-5') {
  return app.fetch(new Request('http://localhost/api/ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer shogo_sk_upstream_status',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  }))
}

/** The provider body Anthropic really returns for an over-long prompt. */
const CONTEXT_LENGTH_BODY = JSON.stringify({
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message: "prompt is too long: 1050187 tokens > 1048576 maximum",
  },
})

// ============================================================================
// Through the route — /ai/v1/chat/completions
// ============================================================================

describe('POST /ai/v1/chat/completions — provider 4xx is relayed', () => {
  test('context-length rejection answers 400 with type=context_length_exceeded, never 500', async () => {
    upstream = providerStatus(400, CONTEXT_LENGTH_BODY)

    const res = await chatCompletion()
    const body = await res.json() as any

    expect(res.status).toBe(400)
    expect(body.error.type).toBe('context_length_exceeded')
    expect(body.error.message).toContain('prompt is too long')
    expect(body.error.provider).toBe('anthropic')
  })

  test('a generic 400 stays a 400 labelled invalid_request', async () => {
    upstream = providerStatus(400, JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'max_tokens: must be greater than 0' },
    }))

    const res = await chatCompletion()
    const body = await res.json() as any

    expect(res.status).toBe(400)
    expect(body.error.type).toBe('invalid_request')
  })

  test('a provider 429 answers 429 with type=rate_limit_exceeded', async () => {
    upstream = providerStatus(429, JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Number of requests has exceeded your rate limit' },
    }))

    const res = await chatCompletion()
    const body = await res.json() as any

    expect(res.status).toBe(429)
    expect(body.error.type).toBe('rate_limit_exceeded')
  })

  test('a provider 503 still answers 500 — no over-correction into masking outages', async () => {
    upstream = providerStatus(503, JSON.stringify({
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded' },
    }))

    const res = await chatCompletion()
    const body = await res.json() as any

    expect(res.status).toBe(500)
    expect(body.error.type).toBe('server_error')
  })

  test('a network failure answers 500', async () => {
    upstream = () => { throw new TypeError('fetch failed') }

    const res = await chatCompletion()
    expect(res.status).toBe(500)
  })

  test('the 2 MB echoed provider payload is capped and metadata.raw never reaches the client', async () => {
    const raw = 'x'.repeat(2_000_000)
    upstream = providerStatus(400, JSON.stringify({
      error: {
        message: 'Provider returned error',
        code: 400,
        metadata: { raw },
      },
    }))

    const res = await chatCompletion()
    const text = await res.text()

    expect(res.status).toBe(400)
    expect(text.length).toBeLessThan(4096)
    expect(text).not.toContain('metadata')
    expect(text).not.toContain('xxxxxxxxxx')
    expect((JSON.parse(text) as any).error.message).toBe('Provider returned error')
  })
})

// ============================================================================
// buildProxyErrorResponse — the classification itself
// ============================================================================

describe('buildProxyErrorResponse', () => {
  test('relays a custom-provider 400 (the production label) as 400', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('custom', 400, CONTEXT_LENGTH_BODY),
    )
    expect(failure.status).toBe(400)
    expect(failure.body.error.provider).toBe('custom')
    expect(failure.body.error.type).toBe('context_length_exceeded')
  })

  test('reads the status off an AI-SDK style statusCode', () => {
    const err: any = new Error('custom API error (413): Request entity too large')
    err.statusCode = 413
    const failure = buildProxyErrorResponse(err)
    expect(failure.status).toBe(413)
    expect(failure.body.error.type).toBe('payload_too_large')
  })

  test('an error that carries no status stays a 500', () => {
    const failure = buildProxyErrorResponse(new Error('boom'))
    expect(failure.status).toBe(500)
    expect(failure.body.error.type).toBe('server_error')
  })

  test('every relayed 4xx body is under 4 KB even with a huge upstream message', () => {
    for (const status of [400, 402, 404, 409, 413, 415, 422, 429]) {
      const body = JSON.stringify({ error: { message: 'y'.repeat(500_000) } })
      const failure = buildProxyErrorResponse(new UpstreamProviderError('custom', status, body))
      expect(failure.status).toBe(status)
      expect(Buffer.byteLength(JSON.stringify(failure.body))).toBeLessThan(4096)
    }
  })

  test('caps the server log line instead of printing the whole upstream body', () => {
    const originalError = console.error
    const lines: string[] = []
    console.error = (...args: any[]) => { lines.push(args.map(String).join(' ')) }
    try {
      buildProxyErrorResponse(new UpstreamProviderError('custom', 400, JSON.stringify({
        error: { message: 'too long', metadata: { raw: 'z'.repeat(2_000_000) } },
      })))
    } finally {
      console.error = originalError
    }
    expect(lines).toHaveLength(1)
    expect(lines[0].length).toBeLessThan(1000)
    expect(lines[0]).toContain('Upstream rejected request (400')
  })
})
