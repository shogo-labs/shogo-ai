// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-681: GPT-Live 1.1 is a second OpenAI live model, so the
 * live gate has to tell the two apart by something other than kind+provider,
 * and the rates have to survive the DB-row path prod actually runs.
 *
 * The dev-side tests stub the registry with hand-written entries. This file
 * drives the real chain end to end, with only the DB doubled:
 *
 *   seeded row shape → model-registry.service `rowToModelEntry`
 *                    → visible-models `toVisible` (aliases on the wire payload)
 *                    → live-session `visibleEntry` (the gate)
 *                    → live-session-meter (what the customer is billed)
 *
 *   AC1  `gpt-live-1.1` is in the catalog at $0.05/$0.02 and `gpt-live-1` is
 *        untouched.
 *   AC2  A session named by the row's UUID — a picker selection — bills 60 s
 *        active + 30 s standby at the two rates the catalog declares, without
 *        any standby column on the row.
 *   AC4  With admin allowlists (the prod `catalogIds`), hiding either OpenAI
 *        live row really hides it; with both allowed, both start. That works
 *        because the wire payload carries the row's aliases.
 *
 *   bun test apps/api/src/__tests__/qa-sho681-gpt-live-11.acceptance.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import type { ProxyTokenPayload } from '../lib/ai-proxy-token'

process.env.SECRETS_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')

// ─── Fixtures: the rows `bun scripts/seed-db-models.ts --only=gpt-live-1.1`
// and `--only=gpt-live-1` write, verbatim (no standby column — the registry
// reads that back from the catalog through `apiModel`). ──────────────────────

const LIVE_11_ID = 'e95394f6-1712-4d25-892e-94bb295f6523'
const LIVE_1_ID = '8c1b7a52-6f0d-4e63-9a2f-3d4c5b6a7e80'

const LIVE_11_ROW = {
  id: LIVE_11_ID,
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
  description: 'Full-duplex voice conversations with interruption handling and backend delegation.',
  usdPerMinute: 0.05,
  inputPerMillion: 0,
  cachedInputPerMillion: 0,
  cacheWritePerMillion: 0,
  outputPerMillion: 0,
}

const LIVE_1_ROW = {
  ...LIVE_11_ROW,
  id: LIVE_1_ID,
  apiModel: 'gpt-live-1',
  displayName: 'GPT-Live 1',
  shortDisplayName: 'GPT-Live 1',
  aliases: ['gpt-live-1'],
}

let MODELS: any[] = []
let ALLOWLIST: string[] | null = null

// ─── Doubles ───────────────────────────────────────────────────────────────

const meterRows = new Map<string, any>()
const debits: any[] = []

const prismaDouble = {
  modelDefinition: {
    findMany: async () => MODELS.filter((m) => m.enabled),
  },
  modelProvider: {
    findMany: async () => [],
  },
  liveSessionMeter: {
    findUnique: async ({ where }: any) => meterRows.get(where.sessionId) ?? null,
    updateMany: async ({ where, data }: any) => {
      const row = meterRows.get(where.sessionId)
      const matches = !!row && (where.billed === undefined || row.billed === where.billed)
      if (row && matches) Object.assign(row, data)
      return { count: matches ? 1 : 0 }
    },
    upsert: async ({ where, create }: any) => {
      if (!meterRows.has(where.sessionId)) meterRows.set(where.sessionId, { ...create, billed: false })
      return meterRows.get(where.sessionId)
    },
  },
}

mock.module('../lib/prisma', () => ({ prisma: prismaDouble }))
mock.module('../../lib/prisma', () => ({ prisma: prismaDouble }))
mock.module('../routes/ai-proxy', () => ({ recordUsage: () => {} }))
mock.module('../services/billing-runtime', () => ({
  consumeUsage: async (input: any) => {
    debits.push(input)
    return { success: true }
  },
}))
mock.module('../services/access-policy.service', () => ({
  checkModelAccess: async () => ({ allowed: true }),
}))

// The real visible-models resolver stays in play (it is where `aliases` gets
// onto the payload); only the workspace read around it is stubbed.
const realVisible = await import('../services/visible-models.service')
mock.module('../services/visible-models.service', () => ({
  isModelProviderConfigured: () => true,
  resolveVisibleCatalogModels: realVisible.resolveVisibleCatalogModels,
  resolveVisibleModelsForWorkspace: async () => ({
    catalogIds: ALLOWLIST,
    openrouterModels: [],
    catalogModels: await realVisible.resolveVisibleCatalogModels(ALLOWLIST, { includeLive: true }),
  }),
}))

const registry = await import('../services/model-registry.service')
const { validateLiveSessionStart, DEFAULT_OPENAI_LIVE_MODEL } = await import('../lib/live-session')
const { getModelEntry, MODEL_DOLLAR_COSTS } = await import('@shogo/model-catalog')
const { ensureLiveSessionMeter, observeLiveEvent, finalizeLiveSessionMeter } =
  await import('../lib/live-session-meter')
const { MARKUP_MULTIPLIER } = await import('../lib/usage-cost')

const TOKEN: ProxyTokenPayload = {
  projectId: 'proj_1',
  workspaceId: 'ws_1',
  userId: 'member_1',
  type: 'ai-proxy',
  iat: 0,
  exp: 0,
}

beforeEach(async () => {
  MODELS = [{ ...LIVE_11_ROW }, { ...LIVE_1_ROW }]
  ALLOWLIST = null
  meterRows.clear()
  debits.length = 0
  await registry.invalidateModelRegistry()
})

// ─── AC1 — catalog ─────────────────────────────────────────────────────────

describe('SHO-681 AC1 — catalog', () => {
  test('gpt-live-1.1 is a live entry at $0.05/min active and $0.02/min standby', () => {
    const entry = getModelEntry('gpt-live-1.1')
    expect(entry?.kind).toBe('live')
    expect(entry?.provider).toBe('openai')
    expect(entry?.apiModel).toBe('gpt-live-1.1')
    expect(entry?.usdPerMinute).toBe(0.05)
    expect(entry?.usdPerMinuteStandby).toBe(0.02)
    expect(MODEL_DOLLAR_COSTS['gpt-live-1.1']).toEqual({
      inputPerMillion: 0,
      cacheWritePerMillion: 0,
      cachedInputPerMillion: 0,
      outputPerMillion: 0,
    })
  })

  test('gpt-live-1 is untouched and the EZ Mode / relay default is 1.1', () => {
    const v1 = getModelEntry('gpt-live-1')
    expect(v1?.apiModel).toBe('gpt-live-1')
    expect(v1?.usdPerMinute).toBe(0.05)
    expect(v1?.usdPerMinuteStandby).toBe(0.02)
    expect(DEFAULT_OPENAI_LIVE_MODEL).toBe('gpt-live-1.1')
  })
})

// ─── AC2 — the DB-row path prod runs bills the catalog's two rates ─────────

describe('SHO-681 AC2 — a UUID-named session bills through the registry', () => {
  test('the seeded row resolves with the catalog bucket and standby rate', () => {
    const entry = registry.getMergedModelEntrySync(LIVE_11_ID)
    expect(entry?.kind).toBe('live')
    expect(entry?.apiModel).toBe('gpt-live-1.1')
    expect(entry?.billingModel).toBe('gpt-live-1.1')
    expect(entry?.usdPerMinute).toBe(0.05)
    // Not a column on the row — read back from the catalog through `apiModel`.
    expect(entry?.usdPerMinuteStandby).toBe(0.02)
    // The 1.0 row keeps its own bucket.
    expect(registry.getMergedModelEntrySync(LIVE_1_ID)?.billingModel).toBe('gpt-live-1')
  })

  test('60 s active + 30 s standby on the row id bills $0.06 before markup', async () => {
    const context: any = {
      sessionId: 'sess_row_11',
      tokenPayload: TOKEN,
      // A picker selection names the DB row, not the slug.
      model: LIVE_11_ID,
      transport: 'websocket',
      responseIds: new Set<string>(),
      startedAtMs: Date.now(),
    }
    await ensureLiveSessionMeter(context)
    await observeLiveEvent(context, JSON.stringify({ type: 'session.started', session: { id: 'sess_row_11' } }))
    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    context.standbySince = Date.now() - 30_000
    await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))
    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 90 })

    expect(debits).toHaveLength(1)
    const debit = debits[0]!
    expect(debit.rawUsd).toBeCloseTo((60 / 60) * 0.05 + (30 / 60) * 0.02, 6)
    expect(debit.billedUsd).toBeCloseTo(debit.rawUsd * MARKUP_MULTIPLIER, 6)
    expect(debit.actionMetadata.standbySeconds).toBeCloseTo(30, 6)
  })
})

// ─── AC4 — the gate, through the real allowlist and payload builder ────────

describe('SHO-681 AC4 — the live gate tells the two OpenAI models apart', () => {
  test('the wire payload carries the row aliases the gate reads', async () => {
    const catalog = await realVisible.resolveVisibleCatalogModels(null, { includeLive: true })
    const live11 = catalog.find((m) => m.id === LIVE_11_ID)
    expect(live11?.kind).toBe('live')
    expect(live11?.aliases).toEqual(['gpt-live-1.1'])
  })

  test('allowlisting only the 1.1 row: the slug starts, gpt-live-1 is refused', async () => {
    ALLOWLIST = [LIVE_11_ID]
    expect((await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })).ok).toBe(true)
    expect((await validateLiveSessionStart(TOKEN, { model: LIVE_11_ID })).ok).toBe(true)

    const refused = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.status).toBe(403)
      expect(refused.code).toBe('model_not_visible')
    }
  })

  test('allowlisting only the 1.0 row: the slug 1.1 is refused', async () => {
    ALLOWLIST = [LIVE_1_ID]
    expect((await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })).ok).toBe(true)
    const refused = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.code).toBe('model_not_visible')
  })

  test('both rows allowed: either model starts, and each forwards its own apiModel', async () => {
    ALLOWLIST = null
    const v11 = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    const v1 = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1' })
    expect(v11.ok).toBe(true)
    expect(v1.ok).toBe(true)
    if (v11.ok) expect(v11.upstreamModel).toBe('gpt-live-1.1')
    if (v1.ok) expect(v1.upstreamModel).toBe('gpt-live-1')
  })

  test('a disabled 1.1 row is not visible even though the static slug exists', async () => {
    // Admin turned the row off: it leaves the picker payload, and the static
    // catalog slug alone must not smuggle it past the gate.
    MODELS = [{ ...LIVE_11_ROW, enabled: false }, { ...LIVE_1_ROW }]
    await registry.invalidateModelRegistry()
    ALLOWLIST = null

    const refused = await validateLiveSessionStart(TOKEN, { model: 'gpt-live-1.1' })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.code).toBe('model_not_visible')
  })
})
