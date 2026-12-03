// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Token accounting and token-billed finalization for Gemini Live sessions.
 *
 *   bun test apps/api/src/lib/__tests__/live-session-meter.gemini.test.ts
 */

import { describe, expect, test, mock } from 'bun:test'

// The meter module reaches the whole API graph through its imports; only the
// pieces this test drives are worth loading.
mock.module('../prisma', () => ({
  prisma: {
    liveSessionMeter: {
      findUnique: async () => null,
      updateMany: async () => ({ count: 0 }),
      upsert: async () => ({}),
    },
  },
}))

mock.module('../../routes/ai-proxy', () => ({ recordUsage: () => {} }))

mock.module('../../services/billing-runtime', () => ({
  consumeUsage: async () => ({ success: true }),
}))

const GEMINI_ENTRY = {
  id: 'gemini-4-live',
  provider: 'google',
  apiModel: 'gemini-4-live',
  kind: 'live',
  livePricing: { audioInPerMillion: 3, audioOutPerMillion: 12, textInPerMillion: 0.75, textOutPerMillion: 3 },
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
  test('accumulates a session and writes the running cost while unbilled', async () => {
    const { observeGeminiEvent } = await import('../live-session-meter')
    const { prisma } = await import('../prisma')
    const updated: any[] = []
    ;(prisma as any).liveSessionMeter.updateMany = async (args: any) => {
      updated.push(args)
      return { count: 1 }
    }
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
    expect(updated).toHaveLength(2)
    expect(updated[1].where).toEqual({ sessionId: 'glive_1', billed: false })
    expect(updated[1].data.seconds).toBeGreaterThan(50)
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
