// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * GPT-Live standby billing: the sideband observes `session.paused` /
 * `session.resumed` itself and splits the session's seconds between the active
 * and standby rates. The client never contributes to the split.
 *
 *   bun test apps/api/src/lib/__tests__/live-session-meter.standby.test.ts
 */

import { describe, expect, mock, test } from 'bun:test'

const rows = new Map<string, any>()
const updates: any[] = []
const debits: any[] = []

mock.module('../prisma', () => ({
  prisma: {
    liveSessionMeter: {
      findUnique: async ({ where }: any) => rows.get(where.sessionId) ?? null,
      updateMany: async ({ where, data }: any) => {
        updates.push({ where, data })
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

// `mock.module` is process-wide in bun, so this stub covers every export the
// other files in this directory import from the registry. The standby rate is
// the catalog's for `gpt-live-1`: $0.05/min active, $0.02/min in standby.
mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) =>
    id === 'gpt-live-1'
      ? { id: 'gpt-live-1', provider: 'openai', apiModel: 'gpt-live-1', kind: 'live', usdPerMinute: 0.05, usdPerMinuteStandby: 0.02 }
      : undefined,
  getMergedCatalogSync: () => [],
  getModelAliasesSync: () => [],
}))

const { MARKUP_MULTIPLIER } = await import('../usage-cost')
const { observeLiveEvent, ensureLiveSessionMeter, finalizeLiveSessionMeter } =
  await import('../live-session-meter')

function contextFor(sessionId: string) {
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
    model: 'gpt-live-1',
    transport: 'sideband' as const,
    responseIds: new Set<string>(),
    startedAtMs: Date.now(),
  }
}

async function startSession(sessionId: string) {
  const context = contextFor(sessionId)
  await ensureLiveSessionMeter(context)
  await observeLiveEvent(
    context,
    JSON.stringify({ type: 'session.started', session: { id: sessionId } }),
  )
  return context
}

describe('GPT-Live standby billing', () => {
  test('30 s of standby inside a 90 s session bills the two rates separately, once', async () => {
    const context = await startSession('sess_standby')

    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    // 30 s pass in standby, then speech wakes the session.
    context.standbySince = Date.now() - 30_000
    await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))
    await observeLiveEvent(
      context,
      JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 90 } }),
    )

    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 90 })

    expect(debits).toHaveLength(1)
    const debit = debits[0]
    // 60 s active at $0.05/min + 30 s standby at $0.02/min.
    expect(debit.rawUsd).toBeCloseTo(60 / 60 * 0.05 + 30 / 60 * 0.02, 6)
    expect(debit.billedUsd).toBeCloseTo(debit.rawUsd * MARKUP_MULTIPLIER, 6)
    expect(debit.actionType).toBe('ai_live_session_minutes')
    expect(debit.actionMetadata.standbySeconds).toBeCloseTo(30, 6)
    expect(debit.actionMetadata.seconds).toBe(90)

    // A second close path must not charge again.
    await finalizeLiveSessionMeter(context, { confirmed: false })
    expect(debits).toHaveLength(1)
  })

  test('a session that closes while in standby counts standby up to the close', async () => {
    const context = await startSession('sess_closed_in_standby')

    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    context.standbySince = Date.now() - 20_000
    await observeLiveEvent(
      context,
      JSON.stringify({ type: 'session.closed', usage: { seconds: 80 } }),
    )

    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 80 })

    const debit = debits.at(-1)!
    expect(debit.actionMetadata.standbySeconds).toBeCloseTo(20, 6)
    expect(debit.rawUsd).toBeCloseTo(60 / 60 * 0.05 + 20 / 60 * 0.02, 6)
  })

  test('a session with no standby events bills exactly as before', async () => {
    const context = await startSession('sess_no_standby')

    await observeLiveEvent(
      context,
      JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 60 } }),
    )
    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 60 })

    const debit = debits.at(-1)!
    expect(debit.rawUsd).toBeCloseTo(0.05, 6)
    expect(debit.actionMetadata.standbySeconds).toBeUndefined()
  })

  test('the running cost on the unbilled row already carries the standby split', async () => {
    const context = await startSession('sess_running')

    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    context.standbySince = Date.now() - 30_000
    await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))
    await observeLiveEvent(
      context,
      JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 90 } }),
    )

    const last = updates.at(-1)!
    expect(last.data.seconds).toBe(90)
    expect(last.data.rawUsd).toBeCloseTo(60 / 60 * 0.05 + 30 / 60 * 0.02, 6)
  })

  test('standby time can never exceed the session total', async () => {
    const context = await startSession('sess_clamped')

    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    context.standbySince = Date.now() - 120_000
    await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))

    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 60 })

    const debit = debits.at(-1)!
    expect(debit.actionMetadata.standbySeconds).toBe(60)
    expect(debit.rawUsd).toBeCloseTo(0.02, 6)
  })
})
