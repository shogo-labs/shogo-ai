// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit tests for apps/api/src/services/visible-models.service.ts — the
 * admin-curated, provider-key-gated model resolution shared by the chat
 * picker (`/api/platform/visible-models`, `/api/workspaces/:id/visible-models`)
 * and the `GET /ai/v1/models` gateway listing.
 *
 *   bun test apps/api/src/services/__tests__/visible-models.service.test.ts
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'

// ─── Mutable mock data ──────────────────────────────────────────────────────

let PLATFORM_SETTINGS: Record<string, string> = {}
let MODEL_DEFS: any[] = []
let CONFIGURED_PROVIDERS = new Set<string>()
let ALLOWED_IDS: Set<string> | null = null
let CLOUD_CATALOG_MODELS: any[] | null = null

mock.module('../../lib/prisma', () => ({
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
      findMany: async (_args?: any) => MODEL_DEFS.filter((m) => m.enabled),
    },
    modelProvider: {
      findMany: async () => [],
    },
  },
}))

// No connected cloud by default in these tests — always resolve locally.
// Tests that need cloud-proxy mode set `CLOUD_CATALOG_MODELS` directly.
mock.module('../../lib/federated-upstream', () => ({
  fetchCloudVisibleModels: async () => (CLOUD_CATALOG_MODELS ? { catalogModels: CLOUD_CATALOG_MODELS } : null),
}))

mock.module('../provider-credentials.service', () => ({
  NATIVE_PROVIDER_ENV_KEY: {
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    google: 'GOOGLE_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
  },
  getNativeProviderApiKeySync: (provider: string) => (CONFIGURED_PROVIDERS.has(provider) ? 'test-key' : null),
}))

// Real `filterToAllowlist` logic (kept in sync with workspace-models.service),
// with `getAllowedModelIds` swapped for a deterministic in-memory value so
// tests don't need a `workspaceModelVisibility` prisma mock.
mock.module('../workspace-models.service', () => ({
  getAllowedModelIds: async (_workspaceId: string) => ALLOWED_IDS,
  filterToAllowlist: (platform: any, allowed: Set<string> | null) => {
    if (allowed === null) return platform
    return {
      catalogModels: platform.catalogModels.filter((m: any) => allowed.has(m.id)),
      openrouterModels: platform.openrouterModels.filter((m: any) => allowed.has(m.id)),
    }
  },
}))

const { primeModelRegistry } = await import('../model-registry.service')
const {
  readVisibleModelsConfig,
  writeVisibleModelsConfig,
  resolveVisibleCatalogModels,
  resolvePlatformVisibleModels,
  resolvePlatformVisibleModelsForRequest,
  resolveVisibleModelsForWorkspace,
  isModelProviderConfigured,
} = await import('../visible-models.service')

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

beforeEach(async () => {
  PLATFORM_SETTINGS = {}
  MODEL_DEFS = []
  CONFIGURED_PROVIDERS = new Set(['anthropic', 'openai'])
  ALLOWED_IDS = null
  CLOUD_CATALOG_MODELS = null
  await primeModelRegistry()
})

describe('isModelProviderConfigured', () => {
  test('custom and local providers are always configured', () => {
    expect(isModelProviderConfigured('custom')).toBe(true)
    expect(isModelProviderConfigured('local')).toBe(true)
  })

  test('native providers are gated on a usable key', () => {
    CONFIGURED_PROVIDERS = new Set(['anthropic'])
    expect(isModelProviderConfigured('anthropic')).toBe(true)
    expect(isModelProviderConfigured('openai')).toBe(false)
  })

  // SHO-145: a desktop signed in to Shogo Cloud forwards its LLM traffic
  // upstream and holds no local provider key, so gating on a local key hid
  // every model the plan allows and left the runtime offering Hoshi only.
  describe('cloud-forwarding desktop', () => {
    const savedEnv = {
      SHOGO_LOCAL_MODE: process.env.SHOGO_LOCAL_MODE,
      SHOGO_API_KEY: process.env.SHOGO_API_KEY,
      AI_MODE: process.env.AI_MODE,
    }
    afterEach(() => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })

    test('every forwarded provider counts as configured with no local key', () => {
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo_sk_test'
      delete process.env.AI_MODE
      CONFIGURED_PROVIDERS = new Set()

      expect(isModelProviderConfigured('anthropic')).toBe(true)
      expect(isModelProviderConfigured('openai')).toBe(true)
      expect(isModelProviderConfigured('google')).toBe(true)
      expect(isModelProviderConfigured('openrouter')).toBe(true)
    })

    test('a forwarded model is listed even when its provider has no local key', async () => {
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo_sk_test'
      delete process.env.AI_MODE
      CONFIGURED_PROVIDERS = new Set()
      MODEL_DEFS = [
        dbModel({ id: 'opus-uuid', apiModel: 'claude-opus-5-5', displayName: 'Opus 5.5', shortDisplayName: 'Opus 5.5', provider: 'anthropic', tier: 'premium' }),
      ]
      await primeModelRegistry()

      // Explicit allowlist branch — the one `project_configure` reads.
      expect((await resolveVisibleCatalogModels(['opus-uuid'])).map((m) => m.id)).toEqual(['opus-uuid'])
      expect((await resolveVisibleCatalogModels(null)).map((m) => m.id)).toEqual(['opus-uuid'])
    })

    test('AI_MODE=api-keys keeps the local-key gate', () => {
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo_sk_test'
      process.env.AI_MODE = 'api-keys'
      CONFIGURED_PROVIDERS = new Set(['anthropic'])

      expect(isModelProviderConfigured('anthropic')).toBe(true)
      expect(isModelProviderConfigured('openai')).toBe(false)
    })

    test('AI_MODE=local-llm keeps the local-key gate', () => {
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo_sk_test'
      process.env.AI_MODE = 'local-llm'
      CONFIGURED_PROVIDERS = new Set()

      expect(isModelProviderConfigured('anthropic')).toBe(false)
    })

    test('a cloud-authed desktop that is not forwarding is gated locally', () => {
      // No SHOGO_API_KEY → the cloud cannot answer for this instance.
      process.env.SHOGO_LOCAL_MODE = 'true'
      delete process.env.SHOGO_API_KEY
      delete process.env.AI_MODE
      CONFIGURED_PROVIDERS = new Set()

      expect(isModelProviderConfigured('anthropic')).toBe(false)
    })
  })
})

describe('resolveVisibleCatalogModels — unseeded DB (first-run fallback)', () => {
  test('falls back to the current-generation static catalog, ungated', async () => {
    CONFIGURED_PROVIDERS = new Set() // no provider keys at all
    const models = await resolveVisibleCatalogModels(null)
    const ids = models.map((m) => m.id)

    expect(ids).toContain('claude-opus-5-5')
    expect(ids).toContain('claude-sonnet-5')
    expect(ids).toContain('gpt-6-luna')
    expect(ids).toContain('claude-haiku-5-5')
    const gpt6 = models.find((model) => model.id === 'gpt-6-luna')
    expect(gpt6?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    // Legacy catalog entries are a routing-only fallback, not listed.
    expect(ids).not.toContain('claude-3-haiku-20240307')
    expect(ids).not.toContain('claude-opus-5')
    expect(ids).not.toContain('claude-haiku-4-5-20251001')
    expect(ids).not.toContain('gpt-4o-mini')
    expect(ids).not.toContain('gpt-5.4-nano')
    expect(ids).not.toContain('gpt-5.6-luna')
  })
})

describe('resolveVisibleCatalogModels — DB-managed picker', () => {
  test('reflects only enabled DB rows and hides ones missing a provider key', async () => {
    MODEL_DEFS = [
      dbModel({ id: 'db-model-a', apiModel: 'db-model-a', displayName: 'DB Model A', shortDisplayName: 'A', provider: 'anthropic', sortOrder: 0, capabilities: { reasoningEfforts: ['low', 'high'] } }),
      dbModel({ id: 'db-model-b', apiModel: 'db-model-b', displayName: 'DB Model B', shortDisplayName: 'B', provider: 'google', sortOrder: 1 }),
      dbModel({ id: 'db-model-disabled', apiModel: 'db-model-disabled', displayName: 'Disabled', shortDisplayName: 'D', provider: 'anthropic', enabled: false }),
    ]
    await primeModelRegistry()
    CONFIGURED_PROVIDERS = new Set(['anthropic']) // google key missing

    const models = await resolveVisibleCatalogModels(null)
    const ids = models.map((m) => m.id)

    expect(ids).toEqual(['db-model-a'])
    expect(models[0]?.reasoningEfforts).toEqual(['low', 'high'])
    // Once the DB has rows, the static catalog is no longer used as a source.
    expect(ids).not.toContain('claude-opus-5')
  })

  test('an explicit catalogIds allowlist resolves each id against the merged catalog', async () => {
    MODEL_DEFS = [
      dbModel({ id: 'db-model-a', apiModel: 'db-model-a', displayName: 'DB Model A', shortDisplayName: 'A', provider: 'anthropic' }),
    ]
    await primeModelRegistry()

    const models = await resolveVisibleCatalogModels(['db-model-a', 'claude-opus-5', 'does-not-exist'])
    expect(models.map((m) => m.id)).toEqual(['db-model-a', 'claude-opus-5'])
  })
})

describe('resolveVisibleCatalogModels — cloud-proxy mode (mirrored catalog)', () => {
  // Regression test for the 2026-09-23 desktop app report: a cloud-connected
  // local instance with an empty local DB showed Astra / Fable 5.1 / Sonnet 5
  // TWICE in the picker. Root cause: an empty local DB (`dbEntries.length ===
  // 0`) fell back to `getMergedCatalogSync()`, which mixes the slug-keyed
  // static MODEL_CATALOG with the UUID-keyed cloud-mirrored rows — so any
  // model present in both (same conceptual model, two different ids) rendered
  // as two picker rows.
  const CLOUD_ASTRA_UUID = 'aaaaaaaa-0000-0000-0000-000000000001'

  test('an empty local DB + a cloud mirror does not duplicate a model that also exists in the static catalog', async () => {
    CLOUD_CATALOG_MODELS = [
      {
        id: CLOUD_ASTRA_UUID,
        provider: 'openai',
        displayName: 'GPT-6 Astra',
        shortDisplayName: 'Astra',
        tier: 'premium',
        family: 'gpt',
        maxOutputTokens: 128000,
      },
    ]
    await primeModelRegistry() // MODEL_DEFS is [] (empty local DB) per beforeEach

    const models = await resolveVisibleCatalogModels(null)
    const astraRows = models.filter((m) => m.displayName === 'GPT-6 Astra')

    expect(astraRows).toHaveLength(1)
    expect(astraRows[0]!.id).toBe(CLOUD_ASTRA_UUID)
    // The static catalog's own slug id must not also survive alongside it.
    expect(models.map((m) => m.id)).not.toContain('gpt-6-astra')
  })

  test('a cloud-only model not in the static catalog still resolves normally', async () => {
    CLOUD_CATALOG_MODELS = [
      {
        id: 'cloud-only-uuid',
        provider: 'custom',
        displayName: 'Cloud Custom Model',
        shortDisplayName: 'Custom',
        tier: 'standard',
        family: 'other',
        maxOutputTokens: 8192,
      },
    ]
    await primeModelRegistry()

    const models = await resolveVisibleCatalogModels(null)
    expect(models.map((m) => m.id)).toEqual(['cloud-only-uuid'])
  })

  test('cloud-forwarded picker payload includes known effort choices from model aliases', async () => {
    CLOUD_CATALOG_MODELS = [
      {
        id: 'cloud-opus-uuid',
        provider: 'anthropic',
        displayName: 'Claude Opus 5.5',
        shortDisplayName: 'Opus 5.5',
        aliases: ['claude-opus-5-5', 'opus'],
        tier: 'premium',
        family: 'opus',
        maxOutputTokens: 128000,
      },
    ]

    const payload = await resolvePlatformVisibleModelsForRequest()
    expect(payload.catalogModels[0]?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })
})

describe('resolvePlatformVisibleModels — OpenRouter extras', () => {
  test('admin-curated OpenRouter extras persisted via writeVisibleModelsConfig are included', async () => {
    await writeVisibleModelsConfig(
      {
        catalogIds: null,
        openrouterModels: [
          { id: 'openrouter:meta-llama/llama-3.1-405b-instruct', displayName: 'Llama 3.1 405B (OpenRouter)', tier: 'standard' },
        ],
      },
      'user-1',
    )

    const stored = await readVisibleModelsConfig()
    expect(stored.openrouterModels.map((m) => m.id)).toEqual(['openrouter:meta-llama/llama-3.1-405b-instruct'])

    const payload = await resolvePlatformVisibleModels()
    expect(payload.openrouterModels.map((m) => m.id)).toEqual(['openrouter:meta-llama/llama-3.1-405b-instruct'])
  })
})

describe('resolveVisibleModelsForWorkspace', () => {
  test('inherits the full platform set when the workspace has no restriction', async () => {
    ALLOWED_IDS = null
    const resolved = await resolveVisibleModelsForWorkspace('ws-1')
    expect(resolved.catalogModels.length).toBeGreaterThan(1)
    expect(resolved.catalogModels.some((m) => m.id === 'claude-haiku-5-5')).toBe(true)
  })

  test('narrows the platform set to the workspace allowlist', async () => {
    ALLOWED_IDS = new Set(['claude-haiku-5-5'])
    const resolved = await resolveVisibleModelsForWorkspace('ws-1')
    expect(resolved.catalogModels.map((m) => m.id)).toEqual(['claude-haiku-5-5'])
  })

  test('an empty allowlist hides every model', async () => {
    ALLOWED_IDS = new Set()
    const resolved = await resolveVisibleModelsForWorkspace('ws-1')
    expect(resolved.catalogModels).toEqual([])
    expect(resolved.openrouterModels).toEqual([])
  })
})
