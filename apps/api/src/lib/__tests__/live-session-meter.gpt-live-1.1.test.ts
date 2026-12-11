// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * GPT-Live 1.1 billing: the same $0.05/min active + $0.02/min standby as
 * GPT-Live 1, whether the session names the catalog slug or a DB row that
 * resolves to it by `apiModel` (SHO-681).
 *
 *   bun test apps/api/src/lib/__tests__/live-session-meter.gpt-live-1.1.test.ts
 */

import { describe, expect, mock, test } from 'bun:test'
import { getModelEntry } from '@shogo/model-catalog'

const rows = new Map<string, any>()
const debits: any[] = []

mock.module('../prisma', () => ({
  prisma: {
    liveSessionMeter: {
      findUnique: async ({ where }: any) => rows.get(where.sessionId) ?? null,
      updateMany: async ({ where, data }: any) => {
        const row = rows.get(where.sessionId)
        const matches = !!row && (where.billed === undefined || row.billed === where.billed)
        if (row && matches) Object.assign(row, data)
        return { count: matches ? 1 : 0 }
      },
      upsert: async ({ where, create }: any) => {
        if (!rows.has(where.sessionId)) rows.set(where.sessionId, { ...create, billed: false })
        return rows.get(where.sessionId)
      },
    },
  },
}))

mock.module('../../routes/ai-proxy', () => ({ recordUsage: () => {} }))

mock.module('../../services/billing-runtime', () => ({
  consumeUsage: async (input: any) => {
    debits.push(input)
    return { success: true }
  },
}))

// The catalog entry is the real one. The DB-row entry is the same entry under
// a UUID id, which is exactly what `rowToModelEntry` builds for a row with
// `apiModel: 'gpt-live-1.1'` and no per-minute overrides — the registry test
// (`services/__tests__/model-registry.service.test.ts`) proves that resolution.
const ROW_ID = '0f0e4c74-7f2e-4f2a-9a8e-2c5b6d1a3e91'
const STATIC_ENTRY = getModelEntry('gpt-live-1.1')!
const ROW_ENTRY = { ...STATIC_ENTRY, id: ROW_ID }
const V1_ENTRY = getModelEntry('gpt-live-1')!

mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) => {
    if (id === 'gpt-live-1.1') return STATIC_ENTRY
    if (id === ROW_ID) return ROW_ENTRY
    if (id === 'gpt-live-1') return V1_ENTRY
    return undefined
  },
  getMergedCatalogSync: () => [STATIC_ENTRY],
  getModelAliasesSync: () => [],
}))

const { MARKUP_MULTIPLIER } = await import('../usage-cost')
const { observeLiveEvent, ensureLiveSessionMeter, finalizeLiveSessionMeter } =
  await import('../live-session-meter')

function contextFor(sessionId: string, model: string) {
  return {
    sessionId,
    tokenPayload: {
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      userId: 'member-1',
      type: 'ai-proxy',
      iat: 0,
      exp: 0,
    } as any,
    model,
    transport: 'sideband' as const,
    responseIds: new Set<string>(),
    startedAtMs: Date.now(),
  }
}

async function startSession(sessionId: string, model: string) {
  const context = contextFor(sessionId, model)
  await ensureLiveSessionMeter(context)
  await observeLiveEvent(
    context,
    JSON.stringify({ type: 'session.started', session: { id: sessionId } }),
  )
  return context
}

describe('GPT-Live 1.1 billing', () => {
  for (const [label, model] of [
    ['the catalog slug', 'gpt-live-1.1'],
    ['a DB row resolving to it', ROW_ID],
  ] as const) {
    test(`a mixed 90 s session bills 60 s active + 30 s standby at the two rates — ${label}`, async () => {
      const context = await startSession(`sess_mixed_${label.includes('slug') ? 'slug' : 'row'}`, model)
      expect(context.model).toBe(model)

      await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
      context.standbySince = Date.now() - 30_000
      await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))
      await observeLiveEvent(
        context,
        JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 90 } }),
      )

      const before = debits.length
      await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 90 })

      expect(debits).toHaveLength(before + 1)
      const debit = debits.at(-1)!
      // 60 s at $0.05/min + 30 s at $0.02/min = $0.05 + $0.01.
      expect(debit.rawUsd).toBeCloseTo(60 / 60 * 0.05 + 30 / 60 * 0.02, 6)
      expect(debit.billedUsd).toBeCloseTo(debit.rawUsd * MARKUP_MULTIPLIER, 6)
      expect(debit.actionType).toBe('ai_live_session_minutes')
      expect(debit.actionMetadata.standbySeconds).toBeCloseTo(30, 6)
      expect(debit.actionMetadata.seconds).toBe(90)
    })
  }

  test('an all-active 60 s session bills the full $0.05/min', async () => {
    const context = await startSession('sess_active', 'gpt-live-1.1')
    await observeLiveEvent(
      context,
      JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 60 } }),
    )
    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 60 })

    expect(debits.at(-1)!.rawUsd).toBeCloseTo(0.05, 6)
  })

  test('GPT-Live 1 keeps its own rate — the two models never share a bucket', async () => {
    const before = debits.length
    const context = await startSession('sess_v1', 'gpt-live-1')
    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    context.standbySince = Date.now() - 30_000
    await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))
    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 90 })

    // Same published rates, priced from its own entry: 60 s + 30 s standby.
    expect(debits).toHaveLength(before + 1)
    expect(debits.at(-1).rawUsd).toBeCloseTo(60 / 60 * 0.05 + 30 / 60 * 0.02, 6)
  })
})
