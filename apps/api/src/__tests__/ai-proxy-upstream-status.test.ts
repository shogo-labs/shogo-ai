// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'
/**
 * AI Proxy — a provider 4xx reaches the caller as that 4xx (PERF-37).
 *
 * The catch read the thrown error's text for "429" or "503" and answered 500 for
 * anything else. 500 is retryable, so an SDK retried a request the provider will
 * never accept: in production one client held a 38.6% error rate, three calls
 * per request, on a 404 the provider's guardrails returned.
 *
 * Run: bun test apps/api/src/__tests__/ai-proxy-upstream-status.test.ts
 */

import { describe, test, expect, beforeAll, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

process.env.SHOGO_LOCAL_MODE = 'true'
delete process.env.SHOGO_API_KEY
process.env.OPENAI_API_KEY = 'sk-openai-test'
process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    project: {
      findFirst: async () => ({ id: 'proj-status', workspaceId: 'ws-status', name: 'Upstream Status Test' }),
      findUnique: async () => ({ id: 'proj-status', workspaceId: 'ws-status' }),
    },
    usageEvent: { create: async () => ({}) },
  },
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  hasAdvancedModelAccess: async () => true,
  checkUsageBalance: async () => ({ ok: true }),
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 99 }),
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
  getProjectUser: () => 'user-status',
}))

let nextResponse: Response | null = null
let fetchCalls = 0

beforeAll(() => {
  globalThis.fetch = (async () => {
    fetchCalls += 1
    return (
      nextResponse ??
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
  }) as any
})

const { Hono } = await import('hono')
const { aiProxyRoutes, statusForThrownProviderError } = await import('../routes/ai-proxy')
const { generateProxyToken } = await import('../lib/ai-proxy-token')

let TOKEN: string

beforeAll(async () => {
  TOKEN = await generateProxyToken('proj-status', 'ws-status', 'user-status')
})

beforeEach(() => {
  nextResponse = null
  fetchCalls = 0
})

function postChatCompletions(body: any) {
  const app = new Hono()
  app.route('/api', aiProxyRoutes())
  return app.fetch(
    new Request('http://x/api/ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    }),
  )
}

const body = { model: 'gpt-5.5', messages: [{ role: 'user', content: 'hi' }] }

describe('a provider error status reaches the caller (PERF-37)', () => {
  test('an upstream 404 is a 404, not a retryable 500', async () => {
    nextResponse = new Response(
      JSON.stringify({ error: { message: 'This model is not available for this account', type: 'not_found' } }),
      { status: 404, headers: { 'Content-Type': 'application/json' } },
    )
    const res = await postChatCompletions(body)
    const data = (await res.json()) as any
    expect({ status: res.status, data }).toEqual({ status: 404, data: expect.anything() })
    expect(data.error.code).toBe('proxy_error')
    expect(fetchCalls).toBe(1)
  })

  test('an upstream 429 stays 429, so the client still backs off', async () => {
    nextResponse = new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    })
    const res = await postChatCompletions(body)
    expect(res.status).toBe(429)
  })

  test('an upstream 5xx is a 502: the gateway failed, not the request', async () => {
    nextResponse = new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })
    const res = await postChatCompletions(body)
    expect(res.status).toBe(502)
  })
})

describe('statusForThrownProviderError', () => {
  test('reads the status the providers raise, in parentheses', () => {
    expect(statusForThrownProviderError(new Error('OpenAI API error (404): {"error":"nope"}'))).toBe(404)
    expect(statusForThrownProviderError(new Error('Anthropic API error (400): bad thinking'))).toBe(400)
    expect(statusForThrownProviderError(new Error('z-ai API error (422): bad field'))).toBe(422)
  })

  test('wrapped forms', () => {
    expect(statusForThrownProviderError(new Error('upstream said HTTP 418'))).toBe(418)
    expect(statusForThrownProviderError(new Error('failed, status: 409 conflict'))).toBe(409)
  })

  test('a status on the error object wins', () => {
    expect(statusForThrownProviderError(Object.assign(new Error('boom'), { status: 413 }))).toBe(413)
    expect(statusForThrownProviderError({ response: { status: 402 } })).toBe(402)
  })

  test('401 and 5xx are a gateway problem, not the caller\'s', () => {
    expect(statusForThrownProviderError(new Error('Anthropic API error (401): invalid x-api-key'))).toBe(502)
    expect(statusForThrownProviderError(new Error('OpenAI API error (500): oops'))).toBe(502)
    expect(statusForThrownProviderError(new Error('OpenAI API error (529): overloaded'))).toBe(502)
  })

  test('a number that is not a status stays 500', () => {
    expect(statusForThrownProviderError(new Error('TypeError: cannot read properties of undefined'))).toBe(500)
    // The old text search turned any of these into 429/503; none is a status.
    expect(statusForThrownProviderError(new Error('quota 429 remaining exceeded'))).toBe(500)
    expect(statusForThrownProviderError(new Error('tried 3 routes, 503 bytes left'))).toBe(500)
    expect(statusForThrownProviderError(new Error('status 302 redirect'))).toBe(500)
  })
})
