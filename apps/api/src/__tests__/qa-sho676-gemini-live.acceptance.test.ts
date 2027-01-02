// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * QA acceptance — SHO-676: offer Gemini 4 Live everywhere GPT-Live works.
 *
 * The dev-side tests cover the transport pieces (gate, relay, upstream,
 * meter, browser hook) and provider resolution. This file covers the
 * acceptance criterion a user actually walks, plus the security of the
 * browser mint:
 *
 *   AC1  `gemini-4-live` appears in the live-model listing when a Google key is
 *        configured (or the desktop forwards to Shogo Cloud) and is hidden
 *        without either; chat pickers never see it, and GPT-Live is unchanged.
 *
 *   bun test apps/api/src/__tests__/qa-sho676-gemini-live.acceptance.test.ts
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

// ─── Mutable mock data ──────────────────────────────────────────────────────

let PLATFORM_SETTINGS: Record<string, string> = {}
let MODEL_DEFS: any[] = []
let CONFIGURED_PROVIDERS = new Set<string>()

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    platformSetting: {
      findUnique: async ({ where }: any) => {
        const value = PLATFORM_SETTINGS[where.key]
        return value !== undefined ? { key: where.key, value } : null
      },
      upsert: async ({ where, create, update }: any) => {
        PLATFORM_SETTINGS[where.key] = (update ?? create).value
        return { key: where.key, value: PLATFORM_SETTINGS[where.key] }
      },
    },
    modelDefinition: {
      findMany: async () => MODEL_DEFS.filter((m) => m.enabled),
    },
    modelProvider: {
      findMany: async () => [],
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

const { primeModelRegistry, getMergedModelEntrySync } = await import('../services/model-registry.service')
const { resolveVisibleCatalogModels } = await import('../services/visible-models.service')
const { createLiveSessionTicket, verifyLiveSessionTicket, LIVE_SESSION_TICKET_TTL_MS } =
  await import('../lib/live-session-ticket')

// ─── Fixtures ──────────────────────────────────────────────────────────────

function dbModel(overrides: Record<string, unknown>) {
  return {
    provider: 'anthropic',
    providerId: null,
    tier: 'standard',
    family: 'other',
    generation: 'current',
    maxOutputTokens: 8192,
    enabled: true,
    sortOrder: 0,
    aliases: [],
    capabilities: null,
    inputPerMillion: 1,
    cachedInputPerMillion: 0,
    cacheWritePerMillion: 0,
    outputPerMillion: 2,
    ...overrides,
  }
}

/** The two live rows, exactly as `scripts/seed-db-models.ts` writes them. */
const LIVE_ROWS = [
  dbModel({
    id: 'gpt-live-row',
    provider: 'openai',
    apiModel: 'gpt-live-1',
    displayName: 'GPT-Live 1',
    shortDisplayName: 'GPT-Live',
    kind: 'live',
    family: 'gpt',
    sortOrder: 100,
    maxOutputTokens: 0,
    usdPerMinute: 0.1,
  }),
  dbModel({
    id: 'gemini-live-row',
    provider: 'google',
    apiModel: 'gemini-4-live',
    displayName: 'Gemini 4 Live',
    shortDisplayName: 'Gemini Live',
    kind: 'live',
    family: 'gemini',
    sortOrder: 101,
    maxOutputTokens: 0,
    usdPerMinute: null,
  }),
]

const CHAT_ROW = dbModel({
  id: 'opus-row',
  provider: 'anthropic',
  apiModel: 'claude-opus-5-5',
  displayName: 'Opus 5.5',
  shortDisplayName: 'Opus 5.5',
  tier: 'premium',
})

const savedEnv = {
  SHOGO_LOCAL_MODE: process.env.SHOGO_LOCAL_MODE,
  SHOGO_API_KEY: process.env.SHOGO_API_KEY,
  AI_MODE: process.env.AI_MODE,
}

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

beforeEach(async () => {
  PLATFORM_SETTINGS = {}
  MODEL_DEFS = [...LIVE_ROWS, CHAT_ROW]
  CONFIGURED_PROVIDERS = new Set(['anthropic', 'openai'])
  delete process.env.SHOGO_LOCAL_MODE
  delete process.env.SHOGO_API_KEY
  delete process.env.AI_MODE
  await primeModelRegistry()
})

afterEach(restoreEnv)

async function liveIds(): Promise<string[]> {
  const models = await resolveVisibleCatalogModels(null, { includeLive: true })
  return models.filter((m) => m.kind === 'live').map((m) => m.id)
}

// ─── AC1: catalog + visible models ─────────────────────────────────────────

describe('AC1 — gemini-4-live in the live-model listing', () => {
  test('with only an OpenAI key, GPT-Live is listed and Gemini Live is hidden', async () => {
    expect(await liveIds()).toEqual(['gpt-live-row'])
  })

  test('with a Google key, Gemini Live is listed beside GPT-Live as kind live / provider google', async () => {
    CONFIGURED_PROVIDERS = new Set(['anthropic', 'openai', 'google'])
    const live = (await resolveVisibleCatalogModels(null, { includeLive: true })).filter(
      (m) => m.kind === 'live',
    )
    const gemini = live.find((m) => m.id === 'gemini-live-row')
    expect(gemini).toBeTruthy()
    expect(gemini?.provider).toBe('google')
    expect(gemini?.kind).toBe('live')
    // Per-minute models carry `usdPerMinute`; a token-billed live model must not.
    expect(gemini?.usdPerMinute).toBeUndefined()
    expect(live.find((m) => m.id === 'gpt-live-row')?.usdPerMinute).toBe(0.1)
  })

  // The registry, not the picker, is what the meter prices from: the seeded
  // row must inherit the catalog's token prices and its own billing bucket.
  test('the seeded row carries livePricing and a gemini-4-live billing bucket, never a per-minute rate', () => {
    const entry = getMergedModelEntrySync('gemini-live-row') as any
    expect(entry?.billingModel).toBe('gemini-4-live')
    expect(entry?.livePricing).toEqual({
      audioInPerMillion: 3,
      audioOutPerMillion: 12,
      textInPerMillion: 0.75,
      textOutPerMillion: 4.5,
    })
    expect(entry?.usdPerMinute).toBeUndefined()
    // GPT-Live keeps its per-minute bucket.
    const gpt = getMergedModelEntrySync('gpt-live-row') as any
    expect(gpt?.billingModel).toBe('gpt-live-1')
    expect(gpt?.usdPerMinute).toBe(0.1)
    expect(gpt?.livePricing).toBeUndefined()
  })

  test('a chat picker (includeLive off) never shows either live model', async () => {
    CONFIGURED_PROVIDERS = new Set(['anthropic', 'openai', 'google'])
    const ids = (await resolveVisibleCatalogModels(null)).map((m) => m.id)
    expect(ids).toEqual(['opus-row'])
  })

  test('a desktop forwarding to Shogo Cloud sees Gemini Live with no local Google key', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    process.env.SHOGO_API_KEY = 'shogo_sk_test'
    delete process.env.AI_MODE
    CONFIGURED_PROVIDERS = new Set(['anthropic'])
    expect(await liveIds()).toEqual(['gpt-live-row', 'gemini-live-row'])
  })

  test('AI_MODE=api-keys on a cloud-authed desktop keeps the local-key gate', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    process.env.SHOGO_API_KEY = 'shogo_sk_test'
    process.env.AI_MODE = 'api-keys'
    CONFIGURED_PROVIDERS = new Set(['anthropic', 'openai'])
    expect(await liveIds()).toEqual(['gpt-live-row'])
  })
})

// ─── The browser mint ticket ───────────────────────────────────────────────

describe('EZ Mode Gemini ticket', () => {
  const identity = {
    workspaceId: 'ws-qa',
    userId: 'user-qa',
    projectId: 'proj-qa',
    chatSessionId: 'chat-qa',
    model: 'gemini-4-live',
  }

  test('round-trips the session identity the relay composes the setup from', () => {
    const ticket = createLiveSessionTicket(identity)
    expect(verifyLiveSessionTicket(ticket)).toMatchObject(identity)
    // Nothing secret and no prompt text travels in the ticket.
    expect(ticket).not.toContain('systemInstruction')
  })

  test('a tampered signature or payload verifies as null', () => {
    const ticket = createLiveSessionTicket(identity)
    const [payload, signature] = ticket.split('.')
    // Always a different last digit: a fixed one matches the real signature 1 time in 16.
    const tampered = signature.slice(0, -1) + (signature.endsWith('0') ? '1' : '0')
    expect(verifyLiveSessionTicket(`${payload}.${tampered}`)).toBeNull()
    const forged = Buffer.from(JSON.stringify({ ...identity, exp: Date.now() + 60_000 })).toString(
      'base64url',
    )
    expect(verifyLiveSessionTicket(`${forged}.${signature}`)).toBeNull()
  })

  test('an expired ticket, or one that is not a ticket, verifies as null', () => {
    const now = Date.now()
    const expired = createLiveSessionTicket(identity, now - LIVE_SESSION_TICKET_TTL_MS - 1)
    expect(verifyLiveSessionTicket(expired, now)).toBeNull()
    expect(verifyLiveSessionTicket(null)).toBeNull()
    expect(verifyLiveSessionTicket('not-a-ticket')).toBeNull()
    expect(verifyLiveSessionTicket('a'.repeat(4096))).toBeNull()
  })
})
