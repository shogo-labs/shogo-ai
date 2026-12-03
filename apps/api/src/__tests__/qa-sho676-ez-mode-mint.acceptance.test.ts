// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * QA acceptance — SHO-676: EZ Mode can run its browser voice session on
 * Gemini Live, on the desktop and in the cloud.
 *
 * The relay/gate/hook tests prove the transport. This file walks the two HTTP
 * hops a user actually hits, on the real routers:
 *
 *   AC7  `POST /voice/live/session/:chatSessionId` on a Gemini instance mints a
 *        WebSocket session (never an SDP), hands back a signed ticket instead
 *        of a key, and leaks neither the key nor the composed prompt. On a
 *        GPT-Live instance the same route still demands an SDP.
 *        `GET /platform/config` (desktop) reports the provider the mint uses.
 *
 *   bun test apps/api/src/__tests__/qa-sho676-ez-mode-mint.acceptance.test.ts
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'
import { Hono } from 'hono'

process.env.AI_PROXY_SECRET = 'qa-sho676-secret'

// ─── Mutable mock data ──────────────────────────────────────────────────────

let PLATFORM_SETTINGS: Record<string, string> = {}
let CONFIGURED_PROVIDERS = new Set<string>()

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    platformSetting: {
      findUnique: async ({ where }: any) => {
        const value = PLATFORM_SETTINGS[where.key]
        return value !== undefined ? { key: where.key, value } : null
      },
    },
    user: { count: async () => 1 },
    chatSession: {
      findUnique: async ({ where }: any) =>
        where.id === 'chat-qa'
          ? {
              id: 'chat-qa',
              workspaceId: 'ws-qa',
              contextId: null,
              contextType: null,
              project: { id: 'proj-qa', workspaceId: 'ws-qa' },
            }
          : null,
    },
    project: {
      findUnique: async ({ where }: any) =>
        where.id === 'proj-qa' ? { id: 'proj-qa', workspaceId: 'ws-qa' } : null,
    },
  },
}))

mock.module('../services/provider-credentials.service', () => ({
  NATIVE_PROVIDER_ENV_KEY: {
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    google: 'GOOGLE_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
  },
  getNativeProviderApiKeySync: (provider: string) =>
    CONFIGURED_PROVIDERS.has(provider) ? 'test-key' : null,
}))

const actualAuthz = await import('../lib/authz')
mock.module('../lib/authz', () => ({
  ...actualAuthz,
  loadAccess: async () => ({
    permissions: new Set(['workspace:read', 'project:read']),
  }),
}))

const actualFederated = await import('../lib/federated-upstream')
mock.module('../lib/federated-upstream', () => ({
  ...actualFederated,
  getUpstreamCredential: async () => null,
  fetchCloudVisibleModels: async () => null,
  fetchCloudAgentModelDefaults: async () => null,
}))

const { voiceRoutes } = await import('../routes/voice')
const { localPlatformRoutes } = await import('../routes/local-platform')
const { verifyLiveSessionTicket } = await import('../lib/live-session-ticket')

// ─── Test app ──────────────────────────────────────────────────────────────

function appWithAuth() {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth' as never, {
      isAuthenticated: true,
      userId: 'user-qa',
      via: 'session',
    } as never)
    await next()
  })
  app.route('/', voiceRoutes())
  return app
}

const savedEnv = {
  SHOGO_LOCAL_MODE: process.env.SHOGO_LOCAL_MODE,
  SHOGO_API_KEY: process.env.SHOGO_API_KEY,
  AI_MODE: process.env.AI_MODE,
  SHOGO_EZ_MODE_GEMINI_LIVE_MODEL: process.env.SHOGO_EZ_MODE_GEMINI_LIVE_MODEL,
}

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

beforeEach(() => {
  PLATFORM_SETTINGS = {}
  CONFIGURED_PROVIDERS = new Set(['google'])
  delete process.env.SHOGO_LOCAL_MODE
  delete process.env.SHOGO_API_KEY
  delete process.env.AI_MODE
  delete process.env.SHOGO_EZ_MODE_GEMINI_LIVE_MODEL
})

afterEach(restoreEnv)

async function mintSession(body: unknown = {}) {
  const app = appWithAuth()
  return app.fetch(
    new Request('http://localhost/voice/live/session/chat-qa', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

// ─── AC7: the browser mint ─────────────────────────────────────────────────

describe('AC7 — EZ Mode mints a Gemini Live WebSocket session', () => {
  test('a Google-only instance answers with a socket URL and a signed ticket, not an SDP', async () => {
    const response = await mintSession()
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, any>
    expect(body.transport).toBe('websocket')
    expect(typeof body.url).toBe('string')
    expect(body.url.startsWith('/api/ai/v1/live/sessions?ticket=')).toBe(true)
    expect(body.sdp).toBeUndefined()

    const ticket = decodeURIComponent(new URL(body.url, 'http://localhost').searchParams.get('ticket')!)
    expect(verifyLiveSessionTicket(ticket)).toMatchObject({
      workspaceId: 'ws-qa',
      userId: 'user-qa',
      projectId: 'proj-qa',
      chatSessionId: 'chat-qa',
      model: 'gemini-4-live',
    })

    // The key and the composed prompt stay on the server.
    const raw = JSON.stringify(body)
    expect(raw).not.toContain('test-key')
    expect(raw).not.toContain('systemInstruction')
    expect(raw).not.toContain('delegate_to_shogo')
  })

  test('the admin override to Gemini Live wins even when OpenAI is configured', async () => {
    CONFIGURED_PROVIDERS = new Set(['openai', 'google'])
    PLATFORM_SETTINGS['feature.ez_mode_voice_provider'] = 'gemini-live'
    const response = await mintSession()
    expect(response.status).toBe(200)
    expect(((await response.json()) as any).transport).toBe('websocket')
  })

  test('a GPT-Live instance is unchanged: no SDP means 400, not a socket', async () => {
    CONFIGURED_PROVIDERS = new Set(['openai'])
    const response = await mintSession({})
    expect(response.status).toBe(400)
    expect(((await response.json()) as any).error).toBe('sdp is required')
  })

  test('an unknown chat session is refused before any provider work', async () => {
    const app = appWithAuth()
    const response = await app.fetch(
      new Request('http://localhost/voice/live/session/not-mine', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    )
    expect(response.status).toBe(404)
  })
})

// ─── AC7: the desktop reports the provider it will use ─────────────────────

describe('AC7 — desktop platform config names the provider', () => {
  async function platformConfig() {
    const response = await localPlatformRoutes().fetch(new Request('http://localhost/config'))
    expect(response.status).toBe(200)
    return ((await response.json()) as any).features.ezModeVoiceProvider
  }

  test('a Gemini instance reports gemini-live', async () => {
    expect(await platformConfig()).toBe('gemini-live')
  })

  test('an OpenAI instance still reports gpt-live', async () => {
    CONFIGURED_PROVIDERS = new Set(['openai'])
    expect(await platformConfig()).toBe('gpt-live')
  })

  test('Auto prefers GPT-Live on a forwarding desktop that holds a Google key', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    process.env.SHOGO_API_KEY = 'shogo_sk_test'
    expect(await platformConfig()).toBe('gpt-live')
  })

  test('an instance with no live provider falls back to elevenlabs', async () => {
    CONFIGURED_PROVIDERS = new Set()
    expect(await platformConfig()).toBe('elevenlabs')
  })
})
