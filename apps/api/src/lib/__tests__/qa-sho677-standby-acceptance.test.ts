// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-677 AC 5 — the standby split is billed from the events
 * the server observes itself, under `ai_live_session_minutes`, and a client that
 * puts standby fields in its usage payload cannot move the bill.
 *
 *   bun test apps/api/src/lib/__tests__/qa-sho677-standby-acceptance.test.ts
 */

import { describe, expect, mock, test } from 'bun:test'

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

mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) =>
    id === 'gpt-live-1'
      ? { id: 'gpt-live-1', provider: 'openai', apiModel: 'gpt-live-1', kind: 'live', usdPerMinute: 0.05, usdPerMinuteStandby: 0.02 }
      : undefined,
  getMergedCatalogSync: () => [],
  getModelAliasesSync: () => [],
}))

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
  await observeLiveEvent(context, JSON.stringify({ type: 'session.started', session: { id: sessionId } }))
  return context
}

describe('SHO-677 AC 5 — the standby split is server-side only', () => {
  test('a usage payload that claims standby time is billed entirely at the active rate', async () => {
    const context = await startSession('sess_client_claims_standby')

    // No session.paused/session.resumed was ever observed for this session, so
    // every second is active no matter what the frame says.
    await observeLiveEvent(
      context,
      JSON.stringify({
        type: 'session.usage.updated',
        usage: { seconds: 60, standbySeconds: 60, standby_seconds: 60, pausedSeconds: 60 },
      }),
    )
    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 60 })

    const debit = debits.at(-1)!
    expect(debit.actionType).toBe('ai_live_session_minutes')
    expect(debit.rawUsd).toBeCloseTo(0.05, 6)
    expect(debit.actionMetadata.standbySeconds).toBeUndefined()
    expect(debit.actionMetadata.seconds).toBe(60)
  })

  test('standby only counts the interval the server clock measured', async () => {
    const context = await startSession('sess_server_clock')

    await observeLiveEvent(context, JSON.stringify({ type: 'session.paused' }))
    // The sideband saw the pause itself; the elapsed time is its own clock, not a
    // number the client supplied.
    context.standbySince = Date.now() - 15_000
    await observeLiveEvent(context, JSON.stringify({ type: 'session.resumed' }))
    await observeLiveEvent(
      context,
      JSON.stringify({ type: 'session.usage.updated', usage: { seconds: 75, standbySeconds: 75 } }),
    )
    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 75 })

    const debit = debits.at(-1)!
    expect(debit.actionMetadata.standbySeconds).toBeCloseTo(15, 6)
    expect(debit.rawUsd).toBeCloseTo(60 / 60 * 0.05 + 15 / 60 * 0.02, 6)
  })
})
