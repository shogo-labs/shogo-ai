// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Token accounting and token-billed finalization for Gemini Live sessions.
 *
 *   bun test apps/api/src/lib/__tests__/live-session-meter.gemini.test.ts
 */

import { beforeEach, describe, expect, test, mock } from 'bun:test'

const meterRows = new Map<string, any>()
const updates: Array<{ where: any; data: any }> = []
const debits: any[] = []

// The meter module reaches the whole API graph through its imports; only the
// pieces this test drives are worth loading.
mock.module('../prisma', () => ({
  prisma: {
    liveSessionMeter: {
      findUnique: async ({ where }: any) => meterRows.get(where.sessionId) ?? null,
      updateMany: async ({ where, data }: any) => {
        updates.push({ where, data })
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
  },
}))

mock.module('../../routes/ai-proxy', () => ({ recordUsage: () => {} }))

mock.module('../../services/billing-runtime', () => ({
  consumeUsage: async (input: any) => {
    debits.push(input)
    return { success: true }
  },
}))

// The catalog's `gemini-4-live` card: $0.75 text in, $4.50 text out (thinking
// included), $3.00 audio in, $12.00 audio out — Google's published rates.
const GEMINI_ENTRY = {
  id: 'gemini-4-live',
  provider: 'google',
  apiModel: 'gemini-4-live',
  kind: 'live',
  livePricing: { audioInPerMillion: 3, audioOutPerMillion: 12, textInPerMillion: 0.75, textOutPerMillion: 4.5 },
}

// `mock.module` is process-wide in bun, so this stub covers every export the
// other files in this directory import from the registry.
mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) => (id === 'gemini-4-live' ? GEMINI_ENTRY : undefined),
  getMergedCatalogSync: () => [GEMINI_ENTRY],
  getModelAliasesSync: () => [],
}))

const { geminiTokensFromUsage } = await import('../live-session-meter')

describe('geminiTokensFromUsage', () => {
  test('splits a turn by modality and bills thinking as text output', () => {
    // Measured on a live session: 4.6 s of speech in, 57 audio out, 32 thoughts.
    const tokens = geminiTokensFromUsage({
      promptTokenCount: 201,
      responseTokenCount: 57,
      totalTokenCount: 258,
      promptTokensDetails: [
        { modality: 'TEXT', tokenCount: 61 },
        { modality: 'AUDIO', tokenCount: 113 },
      ],
      responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 57 }],
      thoughtsTokenCount: 32,
    })
    expect(tokens.audioInTokens).toBe(113)
    // Whatever the details don't attribute to audio is text, so the totals
    // match Google's own counts exactly.
    expect(tokens.textInTokens).toBe(201 - 113)
    expect(tokens.audioOutTokens).toBe(57)
    expect(tokens.textOutTokens).toBe(0 + 32)
  })

  test('a tool-call turn reports text output plus its thinking tokens', () => {
    const tokens = geminiTokensFromUsage({
      promptTokenCount: 146,
      responseTokenCount: 91,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: 78 }],
      responseTokensDetails: [
        { modality: 'AUDIO', tokenCount: 41 },
        { modality: 'TEXT', tokenCount: 50 },
      ],
      thoughtsTokenCount: 652,
    })
    expect(tokens.audioInTokens).toBe(0)
    expect(tokens.textInTokens).toBe(146)
    expect(tokens.audioOutTokens).toBe(41)
    expect(tokens.textOutTokens).toBe(50 + 652)
  })

  test('a report with no details counts everything as text', () => {
    const tokens = geminiTokensFromUsage({ promptTokenCount: 12, responseTokenCount: 4 })
    expect(tokens).toEqual({
      audioInTokens: 0,
      textInTokens: 12,
      audioOutTokens: 0,
      textOutTokens: 4,
    })
  })

  test('never let a modality detail exceed the provider total', () => {
    const tokens = geminiTokensFromUsage({
      promptTokenCount: 10,
      promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 99 }],
    })
    expect(tokens.audioInTokens).toBe(10)
    expect(tokens.textInTokens).toBe(0)
  })

  test('garbage numbers are ignored instead of poisoning the bill', () => {
    const tokens = geminiTokensFromUsage({
      promptTokenCount: Number.NaN,
      responseTokenCount: -4,
      thoughtsTokenCount: 'lots',
      promptTokensDetails: 'nope',
    } as unknown as Record<string, unknown>)
    expect(tokens).toEqual({
      audioInTokens: 0,
      textInTokens: 0,
      audioOutTokens: 0,
      textOutTokens: 0,
    })
  })
})

describe('observeGeminiEvent', () => {
  beforeEach(() => {
    meterRows.clear()
    updates.length = 0
    debits.length = 0
  })

  test('accumulates a session and writes the running cost while unbilled', async () => {
    const { observeGeminiEvent } = await import('../live-session-meter')
    const context = {
      sessionId: 'glive_1',
      tokenPayload: { projectId: 'p', workspaceId: 'w', type: 'ai-proxy', iat: 0, exp: 0 } as any,
      model: 'gemini-4-live',
      transport: 'websocket' as const,
      responseIds: new Set<string>(),
      startedAtMs: Date.now() - 60_000,
    }
    await observeGeminiEvent(context, JSON.stringify({
      usageMetadata: {
        promptTokenCount: 1_000_000,
        responseTokenCount: 0,
        promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 1_000_000 }],
      },
    }))
    // 1M audio-in tokens at $3/1M.
    expect(context.liveRawUsd).toBeCloseTo(3, 6)
    await observeGeminiEvent(context, JSON.stringify({
      usageMetadata: {
        promptTokenCount: 1_000_000,
        responseTokenCount: 1_000_000,
        responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 1_000_000 }],
      },
    }))
    // The second turn's prompt reports no modality details, so those 1M input
    // tokens bill as text ($0.75); the response audio adds $12.
    expect(context.liveRawUsd).toBeCloseTo(15.75, 6)
    expect(updates).toHaveLength(2)
    expect(updates[1].where).toEqual({ sessionId: 'glive_1', billed: false })
    expect(updates[1].data.seconds).toBeGreaterThan(50)
  })

  test('bills a mixed session at the published per-modality rates', async () => {
    const { observeGeminiEvent } = await import('../live-session-meter')
    const context = {
      sessionId: 'glive_mixed',
      tokenPayload: { projectId: 'p', workspaceId: 'w', type: 'ai-proxy', iat: 0, exp: 0 } as any,
      model: 'gemini-4-live',
      transport: 'websocket' as const,
      responseIds: new Set<string>(),
      startedAtMs: Date.now(),
    }
    // One turn carrying 1M of every bucket, with thinking reported separately
    // (it bills as text output). audio in 3 + audio out 12 + text in 0.75 +
    // text out 4.50 = 20.25.
    await observeGeminiEvent(context, JSON.stringify({
      usageMetadata: {
        promptTokenCount: 2_000_000,
        promptTokensDetails: [
          { modality: 'AUDIO', tokenCount: 1_000_000 },
          { modality: 'TEXT', tokenCount: 1_000_000 },
        ],
        responseTokenCount: 2_000_000,
        responseTokensDetails: [
          { modality: 'AUDIO', tokenCount: 1_000_000 },
          { modality: 'TEXT', tokenCount: 1_000_000 },
        ],
        thoughtsTokenCount: 0,
      },
    }))
    expect(context.liveRawUsd).toBeCloseTo(20.25, 6)
  })

  test('a 1M-token thinking turn costs Google\'s $4.50, not the old $3.00', async () => {
    const { observeGeminiEvent } = await import('../live-session-meter')
    const { ensureLiveSessionMeter, finalizeLiveSessionMeter } = await import('../live-session-meter')
    const { MARKUP_MULTIPLIER } = await import('../usage-cost')
    const context = {
      sessionId: 'glive_thoughts',
      tokenPayload: { projectId: 'p', workspaceId: 'w', userId: 'm', type: 'ai-proxy', iat: 0, exp: 0 } as any,
      model: 'gemini-4-live',
      transport: 'websocket' as const,
      responseIds: new Set<string>(),
      startedAtMs: Date.now() - 30_000,
    }
    await ensureLiveSessionMeter(context)
    await observeGeminiEvent(context, JSON.stringify({
      usageMetadata: {
        promptTokenCount: 0,
        responseTokenCount: 0,
        thoughtsTokenCount: 1_000_000,
      },
    }))
    // Thinking tokens bill as text output: 1M at $4.50/1M.
    expect(context.liveRawUsd).toBeCloseTo(4.5, 6)

    await finalizeLiveSessionMeter(context, { confirmed: true, seconds: 30 })
    expect(debits).toHaveLength(1)
    expect(debits[0].rawUsd).toBeCloseTo(4.5, 6)
    // Billed at the 1.20 markup: $5.40, not the $3.60 the old rate produced.
    expect(debits[0].billedUsd).toBeCloseTo(5.4, 6)
    expect(debits[0].billedUsd).toBeCloseTo(debits[0].rawUsd * MARKUP_MULTIPLIER, 6)
  })

  test('ignores frames without usageMetadata', async () => {
    const { observeGeminiEvent } = await import('../live-session-meter')
    const context = {
      sessionId: 'glive_2',
      tokenPayload: { projectId: 'p', workspaceId: 'w', type: 'ai-proxy', iat: 0, exp: 0 } as any,
      model: 'gemini-4-live',
      transport: 'websocket' as const,
      responseIds: new Set<string>(),
      startedAtMs: Date.now(),
    }
    await observeGeminiEvent(context, JSON.stringify({ serverContent: { turnComplete: true } }))
    expect(context.liveRawUsd).toBeUndefined()
  })
})
