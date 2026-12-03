// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-641 acceptance — the shipped summarization budget and the idle floor.
 *
 * Russell's two rules: never summarize an *idle* conversation under 150k
 * tokens, and raise the summarize cap from 235k to 300k. This file pins the
 * numbers as **shipped** (no env overrides, which is how prod runs) and proves
 * the one interaction the unit-level cases cannot: an idle session that is
 * *over* the cap is still summarized, so the new floor gates only the idle
 * trigger and never the cap path.
 *
 * The per-case behaviour (140k idle left alone, 160k idle summarized, pre-turn
 * and mid-turn) lives in `autocompact-idle.test.ts`; this is the contract, read
 * off the constants and one real `AgentGateway.agentTurn`.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { Message, UserMessage } from '@mariozechner/pi-ai'
import { AgentGateway } from '../gateway'
import {
  DEFAULT_AUTOCOMPACT_TOKENS,
  DEFAULT_IDLE_COMPACT_FLOOR_TOKENS,
  SessionManager,
  resolveAutoCompactTokens,
  resolveIdleCompactFloorTokens,
} from '../session-manager'
import { DEFAULT_INLOOP_CONTEXT_BUDGET_TOKENS, resolveInLoopContextBudgetTokens } from '../stable-compaction'
import { createMockStreamFn, buildTextResponse } from './helpers/mock-anthropic'
import { trustWorkspaceForTests, clearTrustForTests } from './helpers/test-trust'

const ROOT = join(tmpdir(), 'qa-sho641')
const RESERVE = 16_384 + 15_000

const user = (text: string): UserMessage => ({ role: 'user', content: text, timestamp: 1 })

function makeWs(name: string): string {
  const ws = join(ROOT, name)
  if (existsSync(ws)) rmSync(ws, { recursive: true, force: true })
  mkdirSync(ws, { recursive: true })
  mkdirSync(join(ws, 'memory'), { recursive: true })
  mkdirSync(join(ws, 'skills'), { recursive: true })
  writeFileSync(join(ws, 'config.json'), JSON.stringify({
    heartbeatInterval: 1800,
    heartbeatEnabled: false,
    quietHours: { start: '23:00', end: '07:00', timezone: 'UTC' },
    channels: [],
    model: { provider: 'anthropic', name: 'claude-haiku-5-5' },
  }))
  writeFileSync(join(ws, 'AGENTS.md'), '# Identity\nqa sho641\n')
  writeFileSync(join(ws, 'MEMORY.md'), '# Memory\n- nothing yet\n')
  return ws
}

const framesOf = (frames: any[], type: string) => frames.filter((f) => f.type === type)

const ENV_KEYS = [
  'AGENT_AUTOCOMPACT_TOKENS',
  'AGENT_INLOOP_CONTEXT_BUDGET_TOKENS',
  'AGENT_IDLE_COMPACT_FLOOR_TOKENS',
  'AGENT_IDLE_COMPACT_MINUTES',
] as const
const prevEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

function clearOverrides() {
  for (const key of ENV_KEYS) delete process.env[key]
}

afterEach(() => {
  for (const [key, prev] of prevEnv) {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
})

beforeAll(() => {
  if (existsSync(ROOT)) rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
})
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('SHO-641 acceptance: production defaults, no env overrides', () => {
  test('cap 300k on a 1M window, 200k window unchanged, in-loop budget tracks the cap', () => {
    clearOverrides()

    expect(DEFAULT_AUTOCOMPACT_TOKENS).toBe(300_000)
    expect(DEFAULT_INLOOP_CONTEXT_BUDGET_TOKENS).toBe(300_000)
    expect(resolveAutoCompactTokens({ contextWindowTokens: 1_000_000 })).toBe(300_000)
    // A 200k-window model was never capped by this number and must stay put.
    expect(resolveAutoCompactTokens({ contextWindowTokens: 200_000 })).toBe(200_000 - RESERVE)
    // SHO-259's coupling: the cheap checkpoint layer must not sit far under the
    // cap, so the in-loop budget moves with it.
    expect(resolveInLoopContextBudgetTokens(1_000_000)).toBe(300_000)
  })

  test('the effective idle floor is 150k, above the kept tail', () => {
    clearOverrides()

    expect(DEFAULT_IDLE_COMPACT_FLOOR_TOKENS).toBe(150_000)
    expect(resolveIdleCompactFloorTokens()).toBe(150_000)

    const sm = new SessionManager({ contextWindowTokens: 1_000_000 })
    expect(sm.compactionTailBudgetTokens).toBe(120_000) // 40% of the 300k cap
    expect(sm.idleCompactFloorTokens).toBe(150_000)
    // A caller that configures a bigger tail keeps the bigger value: below the
    // tail a summary would fold nothing away.
    const bigTail = new SessionManager({
      contextWindowTokens: 1_000_000,
      compactionTailBudgetTokens: 220_000,
    })
    expect(bigTail.idleCompactFloorTokens).toBe(220_000)
  })

  test('an idle session over the cap is still summarized — the floor gates only the idle trigger', async () => {
    clearOverrides()
    const ws = makeWs('over-cap')
    trustWorkspaceForTests(ws)
    const gw = new AgentGateway(ws, 'p-sho641-over-cap')
    gw.setStreamFn(createMockStreamFn([
      buildTextResponse('ok'),
      buildTextResponse('ok'),
      buildTextResponse('ok'),
    ]))
    await gw.start()
    const sm = gw.getSessionManager()
    const sessionId = 'sess-qa641'
    const turn = async (text: string) => {
      const frames: any[] = []
      await (gw as any).agentTurn(text, sessionId, false, undefined, {
        write: (chunk: any) => frames.push(chunk),
      })
      return frames
    }
    try {
      // 16 x 80k chars = 320k tokens: over the 300k cap and over the 150k floor.
      sm.getOrCreate(sessionId)
      const seeds: Message[] = []
      for (let i = 0; i < 16; i++) seeds.push(user(`OVER_MARKER_${i} ${'z'.repeat(80_000)}`))
      sm.addMessages(sessionId, ...seeds)
      expect(sm.estimateTokens(sm.get(sessionId)!)).toBeGreaterThan(DEFAULT_AUTOCOMPACT_TOKENS)
      expect(sm.get(sessionId)!.compactionCount).toBe(0)

      // Idle *and* over the cap: the floor must not hold this one back.
      sm.get(sessionId)!.lastActivityAt = Date.now() - 11 * 60_000
      const frames = await turn('after the wait')

      expect(sm.get(sessionId)!.compactionCount).toBe(1)
      const summarizing = framesOf(frames, 'data-context-summarizing')
      expect(summarizing).toHaveLength(1)
      expect(['idle', 'pre-turn']).toContain(summarizing[0].data.trigger)
    } finally {
      clearTrustForTests()
      try { await gw.stop() } catch {}
    }
  }, 120_000)
})
