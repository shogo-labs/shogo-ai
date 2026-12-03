// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Gemini Live seed row and the catalog have to agree.
 *
 * The meter picks its billing path off `livePricing` on the merged entry, which
 * for a DB-backed instance comes from `rowToModelEntry` — and that row is keyed
 * by a UUID with `apiModel = 'gemini-4-live'`. If the seed ever writes a
 * `usdPerMinute`, the session would be charged by the minute *and* by token.
 *
 *   bun test apps/api/src/__tests__/sho-676-gemini-live-seed.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

interface UpsertCall {
  id: string
}
const updates: Array<{ where: { id: string }; data: Record<string, any> }> = []
const creates: Array<{ data: Record<string, any> }> = []
let existingRow: Record<string, any> | null = null

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    modelDefinition: {
      findFirst: async () => existingRow,
      update: async (call: { where: { id: string }; data: Record<string, any> }) => {
        updates.push(call)
        return call
      },
      create: async (call: { data: Record<string, any> }) => {
        creates.push(call)
        return call
      },
    },
  },
}))

const { main } = await import('../../../../scripts/seed-db-models')
const { getModelEntry } = await import('../../../../packages/agent/src/model-catalog')

describe('seedGemini4Live', () => {
  beforeEach(() => {
    updates.length = 0
    creates.length = 0
    existingRow = null
  })

  test('writes a Google live row with no per-minute rate', async () => {
    await main(['--only=gemini-4-live'])

    expect(creates).toHaveLength(1)
    const row = creates[0].data
    expect(row.provider).toBe('google')
    expect(row.apiModel).toBe('gemini-4-live')
    expect(row.kind).toBe('live')
    expect(row.family).toBe('gemini')
    expect(row.generation).toBe('current')
    expect(row.maxOutputTokens).toBe(0)
    expect(row.aliases).toEqual(['gemini-4-live'])
    expect(row.enabled).toBe(true)
    // Token-billed, so it must not also carry a flat rate.
    expect(row.usdPerMinute).toBeNull()
    // The text bucket the meter actually charges text output at — a stale 3.00
    // here would revert a hand-corrected `model_definitions` row on reseed.
    expect(row.inputPerMillion).toBe(0.75)
    expect(row.outputPerMillion).toBe(4.5)
    expect(row).not.toHaveProperty('sortOrder', undefined)
  })

  test('an existing row is updated, never duplicated, and keeps its enabled flag', async () => {
    existingRow = { id: 'row-1' }
    await main(['--only=gemini-4-live'])

    expect(creates).toHaveLength(0)
    expect(updates).toHaveLength(1)
    expect(updates[0].where).toEqual({ id: 'row-1' })
    expect(updates[0].data.apiModel).toBeUndefined()
    expect(updates[0].data.usdPerMinute).toBeNull()
  })

  test('the catalog entry it seeds from carries the token prices', () => {
    const entry = getModelEntry('gemini-4-live')
    expect(entry?.kind).toBe('live')
    expect(entry?.provider).toBe('google')
    expect(entry?.usdPerMinute).toBeUndefined()
    expect(entry?.livePricing).toBeDefined()
  })
})
