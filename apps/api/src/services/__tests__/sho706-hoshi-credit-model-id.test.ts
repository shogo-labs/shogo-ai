// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-706 — Shogo credit recognises Hoshi from the model data, not the shape of
 * the id.
 *
 * The app, the runtime and the AI proxy send Hoshi 2.0 as its ModelDefinition
 * id, which no `hoshi-*` prefix test can see. These cases cover the decision
 * function and the lazy first load it needs on a cold process.
 *
 * The seed mirrors production (read 2026-12-11): Hoshi 2.0 is the row
 * `4fa677d1…` with the DB aliases `hoshi-2-0` / `deepseek-flash`, Hoshi 1.0 is
 * the row `38e6339d…` reachable only through the public alias `hoshi-1-0`, and
 * Claude Opus 4.7 is a disabled row that resolves to the static catalog.
 *
 *   bun test apps/api/src/services/__tests__/sho706-hoshi-credit-model-id.test.ts
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { withPrismaExports } from '../../__tests__/helpers/prisma-mock-exports'

const HOSHI_2_0_ID = '4fa677d1-e4a6-4ea1-88b5-e57101e810cd'
const HOSHI_1_0_ID = '38e6339d-9135-4aff-8641-eba3ae7bebe5'
const OPUS_4_7_ROW_ID = '83cd1cea-1a33-428f-a8a9-5638a8472eb1'
const GLM_DB_ROW_ID = '8c1f4e02-9d3a-4b7e-8f21-6a5c7d9e0b13'

function modelRow(overrides: Record<string, unknown>) {
  return {
    provider: 'custom',
    providerId: null,
    apiModel: 'deepseek/deepseek-v4.1-flash-1017',
    displayName: 'Hoshi 2.0',
    shortDisplayName: 'Hoshi 2.0',
    tier: 'economy',
    family: 'deepseek',
    generation: '2',
    kind: null,
    maxOutputTokens: 128_000,
    enabled: true,
    sortOrder: 1,
    aliases: [],
    capabilities: null,
    description: null,
    contextWindow: 128_000,
    reasoningEffort: null,
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.001,
    cacheWritePerMillion: 0.15,
    outputPerMillion: 0.3,
    ...overrides,
  }
}

const modelRows = [
  // Hoshi 2.0: its own DB alias carries the `hoshi-*` name.
  modelRow({ id: HOSHI_2_0_ID, aliases: ['hoshi-2-0', 'deepseek-flash'] }),
  // Hoshi 1.0: no hoshi alias of its own, only the public alias below.
  modelRow({ id: HOSHI_1_0_ID, apiModel: 'mimo-v2.5', displayName: 'Hoshi 1.0', shortDisplayName: 'Hoshi 1.0', family: 'mimo', aliases: ['mimo-v2.5'] }),
  // Disabled in production, so it resolves to the static catalog entry.
  modelRow({ id: OPUS_4_7_ROW_ID, apiModel: 'claude-opus-4-7', displayName: 'Claude Opus 4.7', shortDisplayName: 'Opus 4.7', family: 'opus', tier: 'premium', enabled: false, aliases: ['claude-opus-4-7'] }),
  // A DB model that is not Hoshi in any way.
  modelRow({ id: GLM_DB_ROW_ID, apiModel: 'glm-5-air', displayName: 'GLM 5 Air', shortDisplayName: 'GLM 5 Air', family: 'glm', tier: 'standard', aliases: ['glm-5-air-db'] }),
]

const publicModels = [
  { publicId: 'hoshi-1-0', displayName: 'Hoshi 1.0', backingModelId: HOSHI_1_0_ID, enabled: true },
]

const loads = { modelDefinition: 0, platformSetting: 0 }

const prismaStub: any = {
  modelDefinition: {
    findMany: async (args: any) => {
      loads.modelDefinition++
      return modelRows.filter(
        (row) => args?.where?.enabled === undefined || row.enabled === args.where.enabled,
      )
    },
  },
  modelProvider: { findMany: async () => [] },
  platformSetting: {
    findUnique: async (args: any) => {
      loads.platformSetting++
      return args.where.key === 'public-models'
        ? { key: 'public-models', value: JSON.stringify(publicModels) }
        : null
    },
  },
}

mock.module('../../lib/prisma', () => withPrismaExports({ prisma: prismaStub }))

const { ensureShogoCreditModelData, isShogoCreditModel } = await import('../shogo-credit.service')

beforeEach(() => {
  loads.modelDefinition = 0
  loads.platformSetting = 0
})

describe('isShogoCreditModel reads the model data (SHO-706)', () => {
  // First on purpose: nothing has been loaded yet, which is exactly the state
  // the desktop is in on its first request (it never primes either cache).
  it('a cold process learns nothing from an empty snapshot, and ensureShogoCreditModelData fixes it', async () => {
    expect(isShogoCreditModel(HOSHI_2_0_ID)).toBe(false)

    await ensureShogoCreditModelData(HOSHI_2_0_ID)

    expect(isShogoCreditModel(HOSHI_2_0_ID)).toBe(true)
    expect(loads.modelDefinition).toBeGreaterThan(0)
    expect(loads.platformSetting).toBeGreaterThan(0)
  })

  it('decides a ModelDefinition id, its alias slug and the public spellings the same way', () => {
    // Rule 1: the public id itself.
    for (const id of ['hoshi-2-0', 'hoshi-2.0', 'hoshi-1.0']) {
      expect(isShogoCreditModel(id)).toBe(true)
    }
    // Rule 4: the Hoshi 2.0 row's own `hoshi-*` DB alias — the rule that
    // matches it in production today.
    expect(isShogoCreditModel(HOSHI_2_0_ID)).toBe(true)
    // The same row through another of its aliases.
    expect(isShogoCreditModel('deepseek-flash')).toBe(true)
    expect(isShogoCreditModel('hoshi-2-0')).toBe(true)
  })

  it('recognises the row an enabled public hoshi alias forwards to', () => {
    // Rule 2: Hoshi 1.0 has no hoshi alias of its own.
    expect(isShogoCreditModel(HOSHI_1_0_ID)).toBe(true)
  })

  it('keeps a non-Hoshi DB row and a catalog model behind a hoshi alias out', () => {
    expect(isShogoCreditModel(GLM_DB_ROW_ID)).toBe(false)
    expect(isShogoCreditModel('glm-5-air-db')).toBe(false)
    // A disabled DB row resolves to the static catalog, so picking it is not a
    // Hoshi call — the DB-defined guard must hold even if an alias forwards to
    // that model id.
    expect(isShogoCreditModel('claude-opus-4-7')).toBe(false)
    expect(isShogoCreditModel(OPUS_4_7_ROW_ID)).toBe(false)
  })

  it('refuses empty and unknown ids', () => {
    for (const id of [null, undefined, '', '   ', 'gpt-5.1', 'not-a-model']) {
      expect(isShogoCreditModel(id as any)).toBe(false)
    }
  })

  it('skips the lazy load for a literal hoshi id, which needs no model data', async () => {
    await ensureShogoCreditModelData('hoshi-2.0')
    expect(loads.modelDefinition).toBe(0)
    expect(loads.platformSetting).toBe(0)
  })
})
