// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-674 — leave the app mid-stream, come back, and the chat must not sit on
 * the stale partial reply.
 *
 * Sentry shape this guards (Russell's iPhone18,1 / SM-S938B, 2026-11-29…12-03):
 * background ~5 min mid-turn, return, and the panel keeps the partial. The
 * first `/turn` probe runs before the radio is back (`probeAnswered false`),
 * the watchdog falls through to a hard `stop()` + "Runtime unreachable — tap
 * retry" (`SHOGO-IOS-10`, `elapsedMs 297363`), and `history-behind` paints keep
 * the dead partial because the turn never finished (`SHOGO-IOS-R`,
 * `SHOGO-IOS-1D`).
 *
 * Run: bun --no-env-file ../../scripts/run-tests-isolated.ts . --roots components/chat
 */

import { describe, test, expect } from 'bun:test'
import {
  FOREGROUND_BYTE_GRACE_MS,
  FOREGROUND_PROBE_BACKOFF_MS,
  decideForegroundResume,
  isAppForeground,
  resumeTurnAfterForeground,
  stallRecoveryGate,
  type ForegroundTurnProbe,
} from '../foreground-resume'

const noSleep = async () => {}

function probeSequence(...answers: Array<ForegroundTurnProbe | Error>) {
  let index = 0
  return async (): Promise<ForegroundTurnProbe> => {
    const answer = answers[Math.min(index, answers.length - 1)]
    index += 1
    if (answer instanceof Error) throw answer
    return answer
  }
}

const ACTIVE: ForegroundTurnProbe = { answered: true, status: 'active' }
const COMPLETED: ForegroundTurnProbe = { answered: true, status: 'completed' }
const NO_ANSWER: ForegroundTurnProbe = { answered: false, status: 'unknown' }
const NO_TURN: ForegroundTurnProbe = { answered: true, status: 'unknown' }

describe('decideForegroundResume', () => {
  test('AC1: a body that went silent while the app was away, turn still active → drop it and reattach', () => {
    expect(
      decideForegroundResume({
        isStreaming: true,
        msSinceLastByte: 297_363,
        probe: ACTIVE,
      }),
    ).toBe('stop-and-reattach')
  })

  test('AC2: the turn finished while the app was away → drop the body and reload saved history', () => {
    for (const status of ['completed', 'failed', 'aborted'] as const) {
      expect(
        decideForegroundResume({
          isStreaming: true,
          msSinceLastByte: 180_000,
          probe: { answered: true, status },
        }),
      ).toBe('stop-and-reload')
    }
  })

  test('a runtime that holds no turn for the session → verify against saved history', () => {
    expect(
      decideForegroundResume({
        isStreaming: true,
        msSinceLastByte: 60_000,
        probe: NO_TURN,
      }),
    ).toBe('stop-and-verify')
  })

  test('AC7: a healthy stream (bytes inside the flush grace) is left alone', () => {
    expect(
      decideForegroundResume({
        isStreaming: true,
        msSinceLastByte: FOREGROUND_BYTE_GRACE_MS - 1,
      }),
    ).toBe('healthy')
    // Clock skew backwards is not a stall either.
    expect(decideForegroundResume({ isStreaming: true, msSinceLastByte: -5 })).toBe('healthy')
  })

  test('nothing streaming keeps the pre-existing attach/repaint path', () => {
    expect(
      decideForegroundResume({ isStreaming: false, msSinceLastByte: 0, probe: ACTIVE }),
    ).toBe('idle')
  })

  test('a silent body asks the runtime before deciding anything', () => {
    expect(
      decideForegroundResume({ isStreaming: true, msSinceLastByte: 30_000 }),
    ).toBe('probe')
    expect(
      decideForegroundResume({
        isStreaming: true,
        msSinceLastByte: 30_000,
        probe: NO_ANSWER,
      }),
    ).toBe('probe')
  })
})

describe('resumeTurnAfterForeground — network-wake retry (§C)', () => {
  test('AC5: two unanswered probes then `active` reattaches with no Retry banner', async () => {
    const result = await resumeTurnAfterForeground({
      isStreaming: true,
      msSinceLastByte: 300_000,
      probe: probeSequence(NO_ANSWER, NO_ANSWER, ACTIVE),
      sleep: noSleep,
    })
    expect(result.action).toBe('stop-and-reattach')
    expect(result.attempts).toBe(3)
    expect(result.cancelled).toBe(false)
  })

  test('a thrown probe counts as unanswered and is retried', async () => {
    const result = await resumeTurnAfterForeground({
      isStreaming: true,
      msSinceLastByte: 300_000,
      probe: probeSequence(new Error('network down'), ACTIVE),
      sleep: noSleep,
    })
    expect(result.action).toBe('stop-and-reattach')
    expect(result.attempts).toBe(2)
  })

  test('every probe unanswered falls through to the existing unanswered path (Retry)', async () => {
    const result = await resumeTurnAfterForeground({
      isStreaming: true,
      msSinceLastByte: 300_000,
      probe: probeSequence(NO_ANSWER),
      sleep: noSleep,
    })
    expect(result.action).toBe('retry-banner')
    expect(result.attempts).toBe(FOREGROUND_PROBE_BACKOFF_MS.length)
    expect(result.probe).toBeNull()
  })

  test('a healthy body never probes', async () => {
    let probes = 0
    const result = await resumeTurnAfterForeground({
      isStreaming: true,
      msSinceLastByte: 1_000,
      probe: async () => {
        probes += 1
        return ACTIVE
      },
      sleep: noSleep,
    })
    expect(result.action).toBe('healthy')
    expect(probes).toBe(0)
  })

  test('a session switch during the probe budget cancels instead of acting', async () => {
    let movedOn = false
    const result = await resumeTurnAfterForeground({
      isStreaming: true,
      msSinceLastByte: 300_000,
      probe: async () => {
        movedOn = true
        return NO_ANSWER
      },
      sleep: noSleep,
      isCancelled: () => movedOn,
    })
    expect(result.cancelled).toBe(true)
    expect(result.action).toBe('idle')
  })

  test('the first probe is immediate, then it backs off before meaning anything', () => {
    expect(FOREGROUND_PROBE_BACKOFF_MS[0]).toBe(0)
    expect([...FOREGROUND_PROBE_BACKOFF_MS]).toEqual([0, 500, 1_000, 2_000, 4_000])
  })
})

// ---------------------------------------------------------------------------
// §6 / §D — recovery must not spend its budget while the app is away.
//
// Mirrors `attemptStallRecovery`'s gate and the parked-restart in
// `onForeground`, with a fake AppState, the same way chat-panel-wedge.test.ts
// mirrors the panel's send/queue state.
// ---------------------------------------------------------------------------

interface FakePanel {
  appState: string
  parked: { sessionId: string; turnId: string } | null
  probes: number
  reattached: boolean
}

function attempStallRecoveryMirror(panel: FakePanel, turnId: string) {
  const appActive = isAppForeground({ platform: 'ios', appState: panel.appState })
  if (stallRecoveryGate(appActive) === 'park') {
    panel.parked = { sessionId: 'sess-1', turnId }
    return
  }
  panel.probes += 1
  panel.reattached = true
}

function onForegroundMirror(panel: FakePanel) {
  const parked = panel.parked
  if (parked && parked.sessionId === 'sess-1') {
    panel.parked = null
    attempStallRecoveryMirror(panel, parked.turnId ?? 'turn_1')
  }
}

describe('background recovery gate (§D) + fake AppState', () => {
  test('AC6: no probes while the app is in the background; foreground runs it and reattaches', () => {
    const panel: FakePanel = { appState: 'background', parked: null, probes: 0, reattached: false }

    attempStallRecoveryMirror(panel, 'turn_1')
    expect(panel.probes).toBe(0)
    expect(panel.parked).toEqual({ sessionId: 'sess-1', turnId: 'turn_1' })

    panel.appState = 'active'
    onForegroundMirror(panel)
    expect(panel.probes).toBe(1)
    expect(panel.reattached).toBe(true)
    expect(panel.parked).toBeNull()
  })

  test('a parked recovery for another session is not resumed into this one', () => {
    const panel: FakePanel = { appState: 'active', parked: null, probes: 0, reattached: false }
    panel.parked = { sessionId: 'sess-other', turnId: 'turn_9' }
    onForegroundMirror(panel)
    expect(panel.probes).toBe(0)
  })

  test('active runs recovery straight away', () => {
    const panel: FakePanel = { appState: 'active', parked: null, probes: 0, reattached: false }
    attempStallRecoveryMirror(panel, 'turn_1')
    expect(panel.probes).toBe(1)
    expect(panel.parked).toBeNull()
  })
})

describe('isAppForeground — one answer for native and web (AC8)', () => {
  test('web reads the document, not AppState', () => {
    expect(isAppForeground({ platform: 'web', documentHidden: false })).toBe(true)
    expect(isAppForeground({ platform: 'web', documentHidden: true })).toBe(false)
    // RN-web reports AppState too; the document is the honest signal.
    expect(isAppForeground({ platform: 'web', documentHidden: true, appState: 'active' })).toBe(false)
  })

  test('native reads AppState', () => {
    expect(isAppForeground({ platform: 'ios', appState: 'active' })).toBe(true)
    expect(isAppForeground({ platform: 'android', appState: 'background' })).toBe(false)
    expect(isAppForeground({ platform: 'ios', appState: 'inactive' })).toBe(false)
  })

  test('the first AppState read after launch is "unknown", which is not "away"', () => {
    expect(isAppForeground({ platform: 'ios', appState: 'unknown' })).toBe(true)
    expect(isAppForeground({ platform: 'android', appState: null })).toBe(true)
  })
})
