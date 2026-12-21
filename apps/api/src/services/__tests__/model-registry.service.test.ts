// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit tests for apps/api/src/services/model-registry.service.ts — the merge
 * of the static MODEL_CATALOG with DB-defined models + custom providers.
 *
 *   bun test apps/api/src/services/__tests__/model-registry.service.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { encryptSecret } from '../../lib/secret-crypto'
import { calculateUsageCost, MARKUP_MULTIPLIER } from '../../lib/usage-cost'

// A real master key so the registry can decrypt the custom provider key.
process.env.SECRETS_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')

// ─── Mutable mock data ──────────────────────────────────────────────────────
let MODELS: any[] = []
let PROVIDERS: any[] = []

mock.module('../../lib/prisma', () => ({
  prisma: {
    modelDefinition: {
      findMany: async (_args?: any) => MODELS.filter((m) => m.enabled),
    },
    modelProvider: {
      findMany: async () => PROVIDERS,
    },
  },
}))

// Cloud catalog the registry mirrors in cloud-proxy mode. Defaults to "no
// cloud" (null) so non-cloud tests are unaffected; individual tests opt in by
// pushing entries. Mocked here because the registry lazily imports it.
let CLOUD_MODELS: any[] = []
mock.module('../../lib/federated-upstream', () => ({
  fetchCloudVisibleModels: async () =>
    CLOUD_MODELS.length
      ? { catalogIds: null, openrouterModels: [], catalogModels: CLOUD_MODELS }
      : null,
}))

const {
  primeModelRegistry,
  invalidateModelRegistry,
  getMergedCatalogSync,
  getMergedModelEntrySync,
  getModelAliasesSync,
  getDbModelEntriesSync,
  getDbRoutingConfigSync,
  getDbModelPricingSync,
  resolveModelLabelSync,
  resolveModelLabels,
  resolveModelLabel,
  debugRegistrySnapshotForId,
  enrichCloudVisibleCatalogModels,
} = await import('../model-registry.service')

const MIMO_KEY = 'sk-mimo-staging-key-abcdef'

function seedMimo() {
  PROVIDERS = [
    {
      id: 'prov-1',
      label: 'MiMo',
      baseUrl: 'https://api.xiaomimimo.com/v1',
      protocol: 'openai',
      authStyle: 'bearer',
      encryptedApiKey: encryptSecret(MIMO_KEY),
      enabled: true,
    },
  ]
  MODELS = [
    {
      id: 'mimo-v2.5',
      provider: 'custom',
      providerId: 'prov-1',
      apiModel: 'mimo-v2.5',
      displayName: 'MiMo v2.5',
      shortDisplayName: 'MiMo 2.5',
      tier: 'standard',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 1,
      aliases: ['mimo', 'mimo-2.5'],
      capabilities: null,
      inputPerMillion: 1.5,
      cachedInputPerMillion: 0.3,
      cacheWritePerMillion: 2,
      outputPerMillion: 6,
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
      capabilities: { subagentOrchestration: 'reliable' },
      inputPerMillion: 5,
      cachedInputPerMillion: 0.5,
      cacheWritePerMillion: 6.25,
      outputPerMillion: 25,
    },
  ]
}

describe('model-registry.service', () => {
  beforeEach(async () => {
    CLOUD_MODELS = []
    seedMimo()
    await primeModelRegistry()
  })

  test('merged catalog includes both static and DB models', () => {
    const ids = new Set(getMergedCatalogSync().map((m) => m.id))
    // DB models present
    expect(ids.has('mimo-v2.5')).toBe(true)
    expect(ids.has('claude-opus-4-8')).toBe(true)
    // A known static model is still present
    expect(ids.has('claude-sonnet-4-6')).toBe(true)
  })

  test('getDbModelEntriesSync returns only DB models, not the static catalog', () => {
    const ids = new Set(getDbModelEntriesSync().map((m) => m.id))
    // DB-defined models are present…
    expect(ids.has('mimo-v2.5')).toBe(true)
    expect(ids.has('claude-opus-4-8')).toBe(true)
    // …while static-only catalog entries are excluded (the picker uses this
    // so the admin's DB set is the source of truth).
    expect(ids.has('claude-sonnet-4-6')).toBe(false)
  })

  test('getDbModelEntriesSync drops disabled DB models', async () => {
    MODELS = MODELS.map((m) => (m.id === 'mimo-v2.5' ? { ...m, enabled: false } : m))
    await invalidateModelRegistry()
    const ids = new Set(getDbModelEntriesSync().map((m) => m.id))
    expect(ids.has('mimo-v2.5')).toBe(false)
    expect(ids.has('claude-opus-4-8')).toBe(true)
  })

  test('DB model overrides static on id collision', async () => {
    MODELS.push({
      id: 'claude-sonnet-4-6',
      provider: 'anthropic',
      providerId: null,
      apiModel: 'claude-sonnet-4-6',
      displayName: 'OVERRIDDEN Sonnet',
      shortDisplayName: 'Sonnet*',
      tier: 'premium',
      family: 'sonnet',
      generation: 'current',
      maxOutputTokens: 64000,
      enabled: true,
      sortOrder: null,
      aliases: [],
      capabilities: null,
      inputPerMillion: 0,
      cachedInputPerMillion: 0,
      cacheWritePerMillion: 0,
      outputPerMillion: 0,
    })
    await invalidateModelRegistry()
    expect(getMergedModelEntrySync('claude-sonnet-4-6')?.displayName).toBe('OVERRIDDEN Sonnet')
  })

  test('resolves a DB alias to the canonical entry', () => {
    expect(getMergedModelEntrySync('opus')?.id).toBe('claude-opus-4-8')
    expect(getMergedModelEntrySync('mimo')?.id).toBe('mimo-v2.5')
  })

  // ── Cloud-proxy catalog mirroring (Option C) ──────────────────────────────
  // In cloud-proxy mode the cloud is authoritative for the catalog. The local
  // registry mirrors the cloud's resolved entries so a cloud-only UUID id
  // resolves locally (provider for routing, tier for gating) instead of
  // falling through to `custom` inference in stampModelProvider.

  const CLOUD_OPUS_UUID = 'aed2d224-7056-4c79-ab14-fb10ca620be4'

  test('mirrors cloud catalog entries so a cloud-only UUID resolves', async () => {
    CLOUD_MODELS = [
      {
        id: CLOUD_OPUS_UUID,
        provider: 'anthropic',
        displayName: 'Claude Opus 4.8',
        shortDisplayName: 'Opus 4.8',
        tier: 'premium',
        family: 'opus',
        maxOutputTokens: 128000,
      },
    ]
    await invalidateModelRegistry()

    const entry = getMergedModelEntrySync(CLOUD_OPUS_UUID)
    expect(entry).toBeDefined()
    expect(entry!.provider).toBe('anthropic') // ← what stampModelProvider needs
    expect(entry!.tier).toBe('premium')

    // Mirrored entries are tracked distinctly from local DB rows.
    const dbg = debugRegistrySnapshotForId(CLOUD_OPUS_UUID)
    expect(dbg.isCloudMirrored).toBe(true)
    expect(new Set(getDbModelEntriesSync().map((m) => m.id)).has(CLOUD_OPUS_UUID)).toBe(false)
  })

  test('enriches older cloud catalog projections with known reasoning choices', () => {
    const cloudModels = enrichCloudVisibleCatalogModels([
      {
        id: CLOUD_OPUS_UUID,
        provider: 'anthropic',
        aliases: ['claude-opus-5-5', 'opus'],
      },
      {
        id: '02ad0bec-375c-4c53-bf9d-cc795caf7978',
        provider: 'openai',
        aliases: ['gpt-6-sol', 'sol'],
      },
      {
        id: 'hoshi-cloud-uuid',
        provider: 'custom',
        aliases: ['hoshi-2-0'],
        reasoningEffort: 'high',
      },
    ]) as Array<Record<string, unknown>>

    expect(cloudModels[0]?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(cloudModels[1]?.reasoningEfforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    // A configured default is not proof that an arbitrary custom endpoint
    // accepts user-selected effort values.
    expect(cloudModels[2]).not.toHaveProperty('reasoningEfforts')
  })

  test('a mirrored cloud model bills at the cloud pricing, not the sonnet fallback', async () => {
    // Hoshi 2.0 is a cloud-defined DB model. Its rates live only on cloud, so
    // the local DB has no row to price it from.
    const CLOUD_HOSHI_UUID = '38e6339d-9135-4aff-8641-eba3ae7bebe5'
    CLOUD_MODELS = [
      {
        id: CLOUD_HOSHI_UUID,
        provider: 'custom',
        displayName: 'Hoshi 2.0',
        shortDisplayName: 'Hoshi 2.0',
        tier: 'standard',
        family: 'other',
        maxOutputTokens: 128000,
        pricing: { inputPerMillion: 0.15, cachedInputPerMillion: 0.001, cacheWritePerMillion: 0.15, outputPerMillion: 0.3 },
      },
    ]
    await invalidateModelRegistry()

    expect(getDbModelPricingSync(CLOUD_HOSHI_UUID)).toEqual({
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0.001,
      cacheWritePerMillion: 0.15,
      outputPerMillion: 0.3,
    })
    // 1M input at $0.15/M, times the 1.20 markup.
    const { rawUsd } = calculateUsageCost(1_000_000, 0, CLOUD_HOSHI_UUID)
    expect(rawUsd).toBeCloseTo(0.15, 10)
  })

  test('a local DB row is never clobbered by a cloud entry on id collision', async () => {
    CLOUD_MODELS = [
      {
        id: 'claude-opus-4-8', // collides with the local DB row
        provider: 'openai', // wrong on purpose
        displayName: 'CLOUD SHADOW',
        tier: 'standard',
        family: 'gpt',
        maxOutputTokens: 1000,
      },
    ]
    await invalidateModelRegistry()
    const entry = getMergedModelEntrySync('claude-opus-4-8')
    // Local DB row wins: provider stays anthropic, display unchanged.
    expect(entry!.provider).toBe('anthropic')
    expect(entry!.displayName).toBe('Claude Opus 4.8')
  })

  test('no cloud catalog → snapshot is unchanged (no mirrored ids)', () => {
    // beforeEach left CLOUD_MODELS empty, so the registry sourced DB-only.
    expect(debugRegistrySnapshotForId('claude-opus-4-8').cloudCount).toBe(0)
  })

  test('custom provider routing decrypts the key and builds the base URL', () => {
    const routing = getDbRoutingConfigSync('mimo-v2.5')
    expect(routing).toBeDefined()
    expect(routing!.provider).toBe('custom')
    expect(routing!.apiModel).toBe('mimo-v2.5')
    expect(routing!.baseUrl).toBe('https://api.xiaomimimo.com/v1')
    expect(routing!.authStyle).toBe('bearer')
    expect(routing!.apiKey).toBe(MIMO_KEY) // decrypted in-memory
  })

  test('resolves a capability fallback onto a different provider', async () => {
    const fallbackKey = 'sk-deepseek-fallback-key'
    PROVIDERS.push({
      id: 'prov-deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai',
      authStyle: 'bearer',
      encryptedApiKey: encryptSecret(fallbackKey),
      enabled: true,
    })
    MODELS.push({
      id: 'hoshi-openrouter',
      provider: 'custom',
      providerId: 'prov-1',
      apiModel: 'deepseek/deepseek-v4.1-flash',
      displayName: 'Hoshi 2.0',
      shortDisplayName: 'Hoshi 2.0',
      tier: 'standard',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 2,
      aliases: ['hoshi-2-0'],
      capabilities: {
        upstream: 'deepseek',
        openrouterProvider: { order: ['DeepSeek'], allow_fallbacks: false },
        fallback: { providerId: 'prov-deepseek', apiModel: 'deepseek-flash' },
      },
      inputPerMillion: 0.15,
      cachedInputPerMillion: 0,
      cacheWritePerMillion: 0,
      outputPerMillion: 0.3,
    })
    await invalidateModelRegistry()
    const routing = getDbRoutingConfigSync('hoshi-2-0')
    expect(routing?.upstream).toBe('deepseek')
    expect(routing?.openrouterProvider).toEqual({ order: ['DeepSeek'], allow_fallbacks: false })
    expect(routing?.fallback).toEqual({
      apiModel: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      authStyle: 'bearer',
      apiKey: fallbackKey,
    })
  })

  test('a disabled fallback provider is omitted from routing', async () => {
    PROVIDERS.push({
      id: 'prov-deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai',
      authStyle: 'bearer',
      encryptedApiKey: encryptSecret('sk-unused'),
      enabled: false,
    })
    MODELS.push({
      id: 'hoshi-openrouter',
      provider: 'custom',
      providerId: 'prov-1',
      apiModel: 'deepseek/deepseek-v4.1-flash',
      displayName: 'Hoshi 2.0',
      shortDisplayName: 'Hoshi 2.0',
      tier: 'standard',
      family: 'other',
      generation: 'current',
      maxOutputTokens: 128000,
      enabled: true,
      sortOrder: 2,
      aliases: [],
      capabilities: {
        upstream: 'deepseek',
        fallback: { providerId: 'prov-deepseek', apiModel: 'deepseek-flash' },
      },
      inputPerMillion: 0,
      cachedInputPerMillion: 0,
      cacheWritePerMillion: 0,
      outputPerMillion: 0,
    })
    await invalidateModelRegistry()
    expect(getDbRoutingConfigSync('hoshi-openrouter')?.fallback).toBeUndefined()
  })

  test('native DB model routing carries no baseUrl/apiKey', () => {
    const routing = getDbRoutingConfigSync('claude-opus-4-8')
    expect(routing!.provider).toBe('anthropic')
    expect(routing!.baseUrl).toBeUndefined()
    expect(routing!.apiKey).toBeUndefined()
  })

  test('per-token pricing is exposed and alias-resolvable', () => {
    expect(getDbModelPricingSync('mimo-v2.5')).toEqual({
      inputPerMillion: 1.5,
      cachedInputPerMillion: 0.3,
      cacheWritePerMillion: 2,
      outputPerMillion: 6,
    })
    expect(getDbModelPricingSync('opus')?.outputPerMillion).toBe(25)
  })

  test('disabled models are excluded from the merge', async () => {
    MODELS = MODELS.map((m) => (m.id === 'mimo-v2.5' ? { ...m, enabled: false } : m))
    await invalidateModelRegistry()
    expect(getMergedModelEntrySync('mimo-v2.5')).toBeUndefined()
    expect(getDbRoutingConfigSync('mimo-v2.5')).toBeUndefined()
  })

  test('a disabled provider yields routing without a key', async () => {
    PROVIDERS = PROVIDERS.map((p) => ({ ...p, enabled: false }))
    await invalidateModelRegistry()
    const routing = getDbRoutingConfigSync('mimo-v2.5')
    expect(routing!.provider).toBe('custom')
    expect(routing!.apiKey).toBeUndefined()
    expect(routing!.baseUrl).toBeUndefined()
  })

  test('a UUID-keyed model resolves routing + pricing by its slug alias', async () => {
    // Mirrors the post-migration world: the canonical id is an opaque UUID and
    // the provider slug lives in `apiModel` + `aliases`. Existing references
    // that still hold the slug must resolve to the UUID row.
    const uuid = '11111111-2222-4333-8444-555555555555'
    MODELS = [
      {
        id: uuid,
        provider: 'custom',
        providerId: 'prov-1',
        apiModel: 'mimo-v2.5',
        displayName: 'MiMo v2.5',
        shortDisplayName: 'MiMo 2.5',
        tier: 'standard',
        family: 'other',
        generation: 'current',
        maxOutputTokens: 128000,
        enabled: true,
        sortOrder: 1,
        aliases: ['mimo-v2.5', 'mimo'],
        capabilities: null,
        inputPerMillion: 1.5,
        cachedInputPerMillion: 0.3,
        cacheWritePerMillion: 2,
        outputPerMillion: 6,
      },
    ]
    await invalidateModelRegistry()

    // Canonical UUID lookup works.
    expect(getMergedModelEntrySync(uuid)?.apiModel).toBe('mimo-v2.5')
    expect(getDbRoutingConfigSync(uuid)?.apiModel).toBe('mimo-v2.5')
    // …and so does the legacy slug, via the alias map.
    expect(getMergedModelEntrySync('mimo-v2.5')?.id).toBe(uuid)
    expect(getDbRoutingConfigSync('mimo-v2.5')?.apiKey).toBe(MIMO_KEY)
    expect(getDbModelPricingSync('mimo-v2.5')?.outputPerMillion).toBe(6)
    // Billing keys on the slug resolve to the same per-token rates.
    const { billedUsd } = calculateUsageCost(1_000_000, 0, 'mimo-v2.5')
    expect(billedUsd).toBeCloseTo(1.5 * MARKUP_MULTIPLIER, 10)
  })
})

describe('usage-cost DB per-token billing', () => {
  beforeEach(async () => {
    seedMimo()
    await primeModelRegistry()
  })

  test('bills a DB model at its configured per-token rates (× markup)', () => {
    // mimo-v2.5: input 1.5, cachedInput 0.3, cacheWrite 2, output 6 (per 1M).
    const inputTokens = 1_000_000
    const outputTokens = 500_000
    const cachedInputTokens = 200_000
    const cacheWriteTokens = 100_000
    const { rawUsd, billedUsd } = calculateUsageCost(
      inputTokens,
      outputTokens,
      'mimo-v2.5',
      cachedInputTokens,
      cacheWriteTokens,
    )
    const expectedRaw =
      (inputTokens * 1.5) / 1_000_000 +
      (cacheWriteTokens * 2) / 1_000_000 +
      (cachedInputTokens * 0.3) / 1_000_000 +
      (outputTokens * 6) / 1_000_000
    expect(rawUsd).toBeCloseTo(expectedRaw, 10)
    expect(billedUsd).toBeCloseTo(expectedRaw * MARKUP_MULTIPLIER, 10)
  })

  test('resolves billing through a DB alias', () => {
    const { billedUsd } = calculateUsageCost(1_000_000, 0, 'opus')
    // opus alias -> claude-opus-4-8: input 5 per 1M.
    expect(billedUsd).toBeCloseTo(5 * MARKUP_MULTIPLIER, 10)
  })

  test('zero usage yields zero cost even for DB models', () => {
    expect(calculateUsageCost(0, 0, 'mimo-v2.5')).toEqual({ rawUsd: 0, billedUsd: 0, pricedAs: 'mimo-v2.5' })
  })

  test('unknown DB id falls back to the static bucket path', () => {
    // A non-DB, non-catalog id should not blow up; it returns a finite cost.
    const { billedUsd } = calculateUsageCost(1000, 1000, 'totally-unknown-model-id')
    expect(Number.isFinite(billedUsd)).toBe(true)
  })
})

// ─── Model label resolution (UUID → human display name) ─────────────────────
// Post catalog-uuid-migration, stored references are opaque UUIDs. These cover
// the resolvers the analytics / eval / cost surfaces use to render names.
const LABEL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

describe('model label resolution', () => {
  beforeEach(async () => {
    seedMimo()
    await primeModelRegistry()
  })

  test('resolveModelLabelSync resolves a DB model id to its short display name', () => {
    expect(resolveModelLabelSync('claude-opus-4-8')).toBe('Opus 4.8')
    expect(resolveModelLabelSync('mimo-v2.5')).toBe('MiMo 2.5')
  })

  test('resolveModelLabelSync resolves a DB alias to the canonical entry label', () => {
    expect(resolveModelLabelSync('opus')).toBe('Opus 4.8')
    expect(resolveModelLabelSync('mimo')).toBe('MiMo 2.5')
  })

  test('resolveModelLabelSync resolves a static-catalog id via the entry label', () => {
    const entry = getMergedModelEntrySync('claude-sonnet-4-6')
    expect(entry).toBeDefined()
    const expected = entry!.shortDisplayName || entry!.displayName || entry!.apiModel
    expect(resolveModelLabelSync('claude-sonnet-4-6')).toBe(expected)
    // …and it never just echoes the raw slug back as the "label".
    expect(resolveModelLabelSync('claude-sonnet-4-6')).not.toBe('claude-sonnet-4-6')
  })

  test('resolveModelLabelSync echoes the raw id for unknown / empty input', () => {
    expect(resolveModelLabelSync('totally-unknown-model-id')).toBe('totally-unknown-model-id')
    expect(resolveModelLabelSync('')).toBe('')
  })

  test('resolveModelLabels batch-resolves DB ids, aliases, and unknown slugs', async () => {
    const map = await resolveModelLabels(['claude-opus-4-8', 'mimo', 'ghost-model'])
    expect(map.get('claude-opus-4-8')).toBe('Opus 4.8')
    expect(map.get('mimo')).toBe('MiMo 2.5')
    // Unknown, non-UUID id maps to itself so callers can blindly use the map.
    expect(map.get('ghost-model')).toBe('ghost-model')
  })

  test('resolveModelLabels ignores blank / duplicate ids', async () => {
    const map = await resolveModelLabels(['mimo', 'mimo', '', 'mimo'])
    expect(map.get('mimo')).toBe('MiMo 2.5')
    expect(map.has('')).toBe(false)
  })

  test('resolveModelLabels does a targeted lookup for UUIDs absent from the enabled snapshot', async () => {
    // A canonical UUID not in the primed snapshot (mirrors an admin-disabled
    // row the enabled-only refresh skips). We mutate MODELS *without* re-priming
    // so the snapshot still lacks it and the registry is fresh (no auto-refresh),
    // forcing resolution down the targeted `model_definitions` fallback.
    const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    MODELS = [
      ...MODELS,
      {
        id: uuid,
        provider: 'anthropic',
        providerId: null,
        apiModel: 'claude-ancient',
        displayName: 'Claude Ancient',
        shortDisplayName: 'Ancient',
        tier: 'premium',
        family: 'opus',
        generation: 'legacy',
        maxOutputTokens: 4096,
        enabled: true,
        sortOrder: null,
        aliases: [],
        capabilities: null,
        inputPerMillion: 1,
        cachedInputPerMillion: 0,
        cacheWritePerMillion: 0,
        outputPerMillion: 1,
      },
    ]
    const map = await resolveModelLabels([uuid])
    expect(map.get(uuid)).toBe('Ancient')
  })

  test('resolveModelLabels maps a UUID with no DB match to itself', async () => {
    const orphan = '99999999-9999-4999-8999-999999999999'
    expect(LABEL_UUID_RE.test(orphan)).toBe(true)
    const map = await resolveModelLabels([orphan])
    expect(map.get(orphan)).toBe(orphan)
  })

  test('resolveModelLabel (single, async) resolves an alias and passes through empty', async () => {
    expect(await resolveModelLabel('opus')).toBe('Opus 4.8')
    expect(await resolveModelLabel('')).toBe('')
  })
})

/**
 * GPT-Live 1.1 as a DB row (SHO-681): the row is keyed by a UUID and carries
 * `apiModel: 'gpt-live-1.1'`, with no standby column — so the standby rate the
 * meter bills against has to come back from the catalog through `apiModel`.
 */
describe('model-registry.service — GPT-Live 1.1 DB row', () => {
  const LIVE_ROW_ID = '7c3f6f8e-2a5d-4a6c-9c8f-1b2d3e4f5a60'

  beforeEach(async () => {
    PROVIDERS = []
    MODELS = [
      {
        id: LIVE_ROW_ID,
        provider: 'openai',
        providerId: null,
        apiModel: 'gpt-live-1.1',
        displayName: 'GPT-Live 1.1',
        shortDisplayName: 'GPT-Live 1.1',
        tier: 'standard',
        family: 'gpt',
        generation: 'current',
        kind: 'live',
        maxOutputTokens: 0,
        enabled: true,
        sortOrder: 100,
        aliases: ['gpt-live-1.1'],
        capabilities: null,
        usdPerMinute: 0.05,
        inputPerMillion: 0,
        cachedInputPerMillion: 0,
        cacheWritePerMillion: 0,
        outputPerMillion: 0,
      },
    ]
    await invalidateModelRegistry()
  })

  test('resolves the row with the catalog’s billing bucket and standby rate', () => {
    const entry = getMergedModelEntrySync(LIVE_ROW_ID)
    expect(entry?.kind).toBe('live')
    expect(entry?.provider).toBe('openai')
    expect(entry?.apiModel).toBe('gpt-live-1.1')
    expect(entry?.usdPerMinute).toBe(0.05)
    // Not a column on the row: read back from the catalog via `apiModel`.
    expect(entry?.usdPerMinuteStandby).toBe(0.02)
    // `deriveBillingModel` would answer 'sonnet'; the live catalog branch wins.
    expect(entry?.billingModel).toBe('gpt-live-1.1')
  })

  test('the alias resolves to the same row, and GPT-Live 1 stays separate', () => {
    expect(getMergedModelEntrySync('gpt-live-1.1')?.id).toBe(LIVE_ROW_ID)
    // The static 1.0 entry is untouched by the 1.1 row.
    expect(getMergedModelEntrySync('gpt-live-1')?.id).toBe('gpt-live-1')
    expect(getModelAliasesSync(LIVE_ROW_ID)).toEqual(['gpt-live-1.1'])
  })
})
