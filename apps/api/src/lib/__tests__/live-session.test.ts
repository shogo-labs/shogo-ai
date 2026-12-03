// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit tests for `validateLiveSessionStart` — in particular the
 * cloud-forwarding scenario where a device (desktop) has no locally-seeded
 * `ModelDefinition` rows and resolves `gpt-live-1` via the static catalog
 * (id === the code-shipped slug `'gpt-live-1'`), while the workspace's
 * visible-models list is mirrored from a connected Shogo Cloud whose
 * `/api/platform/visible-models` payload keys the very same model under an
 * opaque DB id (a UUID). Prior to the `visibleEntry` kind+provider fallback,
 * this id mismatch made every Live session request 403 with
 * `model_not_visible` even though the workspace was fully entitled.
 *
 *   bun test apps/api/src/lib/__tests__/live-session.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import type { ProxyTokenPayload } from '../ai-proxy-token'

// ─── Mutable mock data ──────────────────────────────────────────────────────

const STATIC_LIVE_ENTRY = {
  id: 'gpt-live-1',
  provider: 'openai',
  apiModel: 'gpt-live-1',
  displayName: 'GPT-Live 1',
  shortDisplayName: 'GPT-Live 1',
  tier: 'standard',
  family: 'gpt',
  generation: 'current',
  kind: 'live',
  billingModel: 'gpt-live-1',
  maxOutputTokens: 0,
}

const STATIC_LIVE_11_ENTRY = {
  id: 'gpt-live-1.1',
  provider: 'openai',
  apiModel: 'gpt-live-1.1',
  displayName: 'GPT-Live 1.1',
  shortDisplayName: 'GPT-Live 1.1',
  tier: 'standard',
  family: 'gpt',
  generation: 'current',
  kind: 'live',
  billingModel: 'gpt-live-1.1',
  maxOutputTokens: 0,
}

const STATIC_GEMINI_LIVE_ENTRY = {
  id: 'gemini-4-live',
  provider: 'google',
  apiModel: 'gemini-4-live',
  displayName: 'Gemini 4 Live',
  shortDisplayName: 'Gemini Live',
  tier: 'standard',
  family: 'gemini',
  generation: 'current',
  kind: 'live',
  billingModel: 'gemini-4-live',
  maxOutputTokens: 0,
  livePricing: {
    audioInPerMillion: 3,
    audioOutPerMillion: 12,
    textInPerMillion: 0.75,
    textOutPerMillion: 4.5,
  },
}

const STATIC_CHAT_ENTRY = {
  id: 'gpt-6-astra',
  provider: 'openai',
  apiModel: 'gpt-6-astra',
  displayName: 'GPT-6 Astra',
  shortDisplayName: 'GPT-6 Astra',
  tier: 'premium',
  family: 'gpt',
  generation: 'current',
  billingModel: 'opus',
  maxOutputTokens: 128_000,
}

let MERGED_ENTRIES: Record<string, any> = {}
let VISIBLE_CATALOG_MODELS: Array<{ id: string; provider?: string; kind?: string }> = []
let PROVIDER_CONFIGURED = true
let CONFIGURED_PROVIDERS: Set<string> | null = null
let WORKSPACE_ALLOWED_IDS: Set<string> | null = null

mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) => MERGED_ENTRIES[id],
  getMergedCatalogSync: () => Object.values(MERGED_ENTRIES),
}))

mock.module('../../services/visible-models.service', () => ({
  isModelProviderConfigured: (provider: string) =>
    CONFIGURED_PROVIDERS ? CONFIGURED_PROVIDERS.has(provider) : PROVIDER_CONFIGURED,
  resolveVisibleModelsForWorkspace: async () => ({
    catalogModels: VISIBLE_CATALOG_MODELS,
    openrouterModels: [],
  }),
}))

mock.module('../../services/workspace-models.service', () => ({
  isModelVisibleForWorkspace: async (_workspaceId: string, modelId: string) =>
    WORKSPACE_ALLOWED_IDS === null || WORKSPACE_ALLOWED_IDS.has(modelId),
  getAllowedModelIds: async () => WORKSPACE_ALLOWED_IDS,
}))

const { validateLiveSessionStart, DEFAULT_OPENAI_LIVE_MODEL } = await import('../live-session')

const TOKEN: ProxyTokenPayload = {
  projectId: 'proj_1',
  workspaceId: 'ws_1',
  type: 'ai-proxy',
  iat: 0,
  exp: 0,
}

describe('validateLiveSessionStart', () => {
  beforeEach(() => {
    MERGED_ENTRIES = {
      'gpt-live-1': STATIC_LIVE_ENTRY,
      'gpt-live-1.1': STATIC_LIVE_11_ENTRY,
      'gemini-4-live': STATIC_GEMINI_LIVE_ENTRY,
      'gpt-6-astra': STATIC_CHAT_ENTRY,
    }
    VISIBLE_CATALOG_MODELS = []
    PROVIDER_CONFIGURED = true
    CONFIGURED_PROVIDERS = null
    WORKSPACE_ALLOWED_IDS = null
  })

  test('passes when the cloud-mirrored visible entry shares the id (normal case)', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-live-1', provider: 'openai', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(true)
  })

  test('passes via kind+provider fallback when the visible entry is keyed by a cloud UUID (desktop, no local DB rows, cloud-forwarding)', async () => {
    // Mirrors a cloud-connected desktop with an empty local `model_definitions`
    // table: the static catalog resolves `gpt-live-1` under its slug id, but
    // the cloud's `/api/platform/visible-models` payload — which doesn't carry
    // `apiModel`/aliases — reports the same model under its opaque DB id.
    VISIBLE_CATALOG_MODELS = [
      { id: 'b1918b49-c3c6-49c8-8e33-aa7defc8b5f9', provider: 'openai', kind: 'live' },
    ]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(true)
  })

  test('fails with model_not_visible when no live model is in the visible set at all', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-6-astra', provider: 'openai' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(403)
      expect(result.code).toBe('model_not_visible')
    }
  })

  test('kind+provider fallback does not leak visibility across providers', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'some-other-id', provider: 'anthropic', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('model_not_visible')
  })

  test('chat (non-live) models still require an exact id match — no kind+provider fallback', async () => {
    // A chat model round-trips its id unchanged from the picker, so a
    // mismatched id must still fail closed, even though the live model
    // itself is visible.
    VISIBLE_CATALOG_MODELS = [
      { id: 'gpt-live-1', provider: 'openai', kind: 'live' },
      { id: 'different-chat-model-id', provider: 'openai', kind: undefined },
    ]
    const result = await validateLiveSessionStart(TOKEN, {
      model: 'gpt-live-1',
      delegation: { type: 'responses', responses: { model: 'gpt-6-astra' } },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('backend_model_not_visible')
  })

  test('workspace-level allowlist can still hide the live model even when platform-visible', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-live-1', provider: 'openai', kind: 'live' }]
    WORKSPACE_ALLOWED_IDS = new Set(['gpt-6-astra']) // explicit allowlist that excludes the live model
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('model_not_visible')
  })

  test('returns model_not_found for an unknown model id', async () => {
    const result = await validateLiveSessionStart(TOKEN, { model: 'not-a-real-model' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(400)
      expect(result.code).toBe('model_not_found')
    }
  })
})

describe('validateLiveSessionStart — Google Live', () => {
  beforeEach(() => {
    MERGED_ENTRIES = {
      'gpt-live-1': STATIC_LIVE_ENTRY,
      'gpt-live-1.1': STATIC_LIVE_11_ENTRY,
      'gemini-4-live': STATIC_GEMINI_LIVE_ENTRY,
      'gpt-6-astra': STATIC_CHAT_ENTRY,
    }
    VISIBLE_CATALOG_MODELS = [{ id: 'gemini-4-live', provider: 'google', kind: 'live' }]
    PROVIDER_CONFIGURED = true
    CONFIGURED_PROVIDERS = null
    WORKSPACE_ALLOWED_IDS = null
  })

  test('accepts a Gemini setup and rewrites the model to the provider naming', async () => {
    const result = await validateLiveSessionStart(TOKEN, {
      setup: { model: 'gemini-4-live', generationConfig: { responseModalities: ['AUDIO'] } },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.model.id).toBe('gemini-4-live')
      expect(result.upstreamModel).toBe('models/gemini-4-live')
    }
  })

  test('accepts a setup that already names models/<id>', async () => {
    const result = await validateLiveSessionStart(TOKEN, { setup: { model: 'models/gemini-4-live' } })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.upstreamModel).toBe('models/gemini-4-live')
  })

  test('refuses Gemini when the Google provider is not configured, naming Google', async () => {
    CONFIGURED_PROVIDERS = new Set(['openai'])
    const result = await validateLiveSessionStart(TOKEN, { setup: { model: 'gemini-4-live' } })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(503)
      expect(result.code).toBe('provider_not_configured')
      expect(result.message).toContain('Google')
    }
  })

  test('a member who cannot see the model is refused before anything reaches Google', async () => {
    WORKSPACE_ALLOWED_IDS = new Set(['gpt-live-1'])
    const result = await validateLiveSessionStart(TOKEN, { setup: { model: 'gemini-4-live' } })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(403)
      expect(result.code).toBe('model_not_visible')
    }
  })

  test('responses delegation is rejected on a Google live model', async () => {
    const result = await validateLiveSessionStart(TOKEN, {
      model: 'gemini-4-live',
      delegation: { type: 'responses', responses: { model: 'gpt-6-astra' } },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(400)
      expect(result.code).toBe('backend_model_not_supported')
    }
  })

  test('responses delegation inside a setup is rejected the same way', async () => {
    const result = await validateLiveSessionStart(TOKEN, {
      setup: { model: 'gemini-4-live', delegation: { type: 'responses' } },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('backend_model_not_supported')
  })

  test('a Google model opened with session.start is steered to the setup frame', async () => {
    const result = await validateLiveSessionStart(TOKEN, { model: 'gemini-4-live' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(400)
      expect(result.code).toBe('gemini_setup_required')
    }
  })

  test('a setup naming an OpenAI live model is refused', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-live-1', provider: 'openai', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { setup: { model: 'gpt-live-1' } })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('gemini_setup_required')
  })

  test('GPT-Live keeps its exact-id visibility rules — the kind+provider fallback still keys off provider', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'some-uuid', provider: 'google', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('model_not_visible')
  })
})

/**
 * Two OpenAI live models in the catalog (SHO-681). Visibility has to tell them
 * apart, or a workspace/admin that hides one still admits it through the old
 * kind+provider fallback.
 */
describe('validateLiveSessionStart — two OpenAI live models', () => {
  beforeEach(() => {
    MERGED_ENTRIES = {
      'gpt-live-1': STATIC_LIVE_ENTRY,
      'gpt-live-1.1': STATIC_LIVE_11_ENTRY,
      'gemini-4-live': STATIC_GEMINI_LIVE_ENTRY,
      'gpt-6-astra': STATIC_CHAT_ENTRY,
    }
    VISIBLE_CATALOG_MODELS = []
    PROVIDER_CONFIGURED = true
    CONFIGURED_PROVIDERS = null
    WORKSPACE_ALLOWED_IDS = null
  })

  test('the EZ Mode / relay default is GPT-Live 1.1, a live model', () => {
    expect(DEFAULT_OPENAI_LIVE_MODEL).toBe('gpt-live-1.1')
  })

  test('only gpt-live-1 visible: starting gpt-live-1.1 is refused', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-live-1', provider: 'openai', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(403)
      expect(result.code).toBe('model_not_visible')
    }
  })

  test('only gpt-live-1.1 visible: starting gpt-live-1 is refused', async () => {
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-live-1.1', provider: 'openai', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('model_not_visible')
  })

  test('both visible: either one starts', async () => {
    VISIBLE_CATALOG_MODELS = [
      { id: 'gpt-live-1', provider: 'openai', kind: 'live' },
      { id: 'gpt-live-1.1', provider: 'openai', kind: 'live' },
    ]
    const v11 = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    const v1 = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(v11.ok).toBe(true)
    expect(v1.ok).toBe(true)
  })

  test('cloud-forwarded UUID entries are told apart by their aliases', async () => {
    VISIBLE_CATALOG_MODELS = [
      { id: '9f0c1d2e-0000-4000-8000-000000000001', provider: 'openai', kind: 'live', aliases: ['gpt-live-1.1'] },
    ]
    const v11 = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    expect(v11.ok).toBe(true)
    const v1 = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(v1.ok).toBe(false)
    if (!v1.ok) expect(v1.code).toBe('model_not_visible')
  })

  test('a legacy payload with no aliases still admits the sole OpenAI live candidate', async () => {
    VISIBLE_CATALOG_MODELS = [
      { id: '9f0c1d2e-0000-4000-8000-000000000002', provider: 'openai', kind: 'live' },
    ]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    expect(result.ok).toBe(true)
  })

  test('a legacy payload cannot smuggle a hidden model past a slug-keyed entry', async () => {
    // An older cloud keys by UUID, but this one is a code-shipped slug naming
    // the other model — visibility must still fail closed.
    VISIBLE_CATALOG_MODELS = [{ id: 'gpt-live-1', provider: 'openai', kind: 'live' }]
    const result = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('model_not_visible')
  })
})
