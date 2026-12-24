// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import {
  emptyResponseErrorAfterFinish,
  isChatStalled,
  STALL_TIMEOUT_USER_MESSAGE,
  EMPTY_AGENT_RESPONSE_MESSAGE,
  DEFAULT_SUBMITTED_STALL_MS,
  DEFAULT_STREAMING_STALL_MS,
  DEFAULT_TURN_STREAM_STALL_MS,
} from '../chat-stall-watchdog'

describe('emptyResponseErrorAfterFinish', () => {
  test('user Stop clears the banner', () => {
    expect(
      emptyResponseErrorAfterFinish({
        isAbort: true,
        userInitiatedStop: true,
        stallWatchdogTripped: false,
        hasContent: false,
      }),
    ).toBeNull()
  })

  test('stall-watchdog abort surfaces a timeout with retry, even when isAbort is set', () => {
    expect(
      emptyResponseErrorAfterFinish({
        isAbort: true,
        userInitiatedStop: false,
        stallWatchdogTripped: true,
        hasContent: false,
      }),
    ).toBe(STALL_TIMEOUT_USER_MESSAGE)
  })

  test('user Stop wins over a concurrent stall trip', () => {
    expect(
      emptyResponseErrorAfterFinish({
        isAbort: true,
        userInitiatedStop: true,
        stallWatchdogTripped: true,
        hasContent: false,
      }),
    ).toBeNull()
  })

  test('other aborts (unmount) still clear rather than scare the user', () => {
    expect(
      emptyResponseErrorAfterFinish({
        isAbort: true,
        userInitiatedStop: false,
        stallWatchdogTripped: false,
        hasContent: false,
      }),
    ).toBeNull()
  })

  test('finished with no content → empty-response banner', () => {
    expect(
      emptyResponseErrorAfterFinish({
        isAbort: false,
        userInitiatedStop: false,
        stallWatchdogTripped: false,
        hasContent: false,
      }),
    ).toBe(EMPTY_AGENT_RESPONSE_MESSAGE)
  })

  test('finished with content → no banner', () => {
    expect(
      emptyResponseErrorAfterFinish({
        isAbort: false,
        userInitiatedStop: false,
        stallWatchdogTripped: false,
        hasContent: true,
      }),
    ).toBeNull()
  })
})

/**
 * SHO-674 §B — a stream that has already started is dead long before the
 * pre-turn-start threshold says so.
 *
 * The runtime writes `data-turn-seq` at least every `SEQ_KEEPALIVE_MS` (5 s,
 * packages/agent-runtime/src/buffered-turn.ts) once `data-turn-start` is out,
 * so three missed keepalives is silence a live socket cannot produce. Waiting
 * the 180 s streaming threshold here is what left a body that died in the
 * background on screen for minutes (SHOGO-IOS-18 / ANDROID-22: the turn was
 * `active`, the client waited one more full window).
 */
describe('isChatStalled — a started stream (SHO-674)', () => {
  const base = { lastProgressAt: 1_000_000 } as const

  test('AC3: detected inside ~15 s of silence, not 180 s', () => {
    const justInside = { ...base, status: 'streaming' as const, turnStarted: true, now: base.lastProgressAt + DEFAULT_TURN_STREAM_STALL_MS - 1 }
    const atThreshold = { ...base, status: 'streaming' as const, turnStarted: true, now: base.lastProgressAt + DEFAULT_TURN_STREAM_STALL_MS }
    expect(isChatStalled(justInside)).toBe(false)
    expect(isChatStalled(atThreshold)).toBe(true)
    // The old threshold would have waited three minutes.
    expect(isChatStalled({ ...base, status: 'streaming' as const, now: base.lastProgressAt + DEFAULT_TURN_STREAM_STALL_MS })).toBe(false)
  })

  test('the started threshold also covers a `submitted` status after turn-start', () => {
    // The AI SDK only flips to `streaming` on the first text-delta, so a turn
    // sitting in a tool call can read `submitted` while the seq keepalives flow.
    expect(
      isChatStalled({
        ...base,
        status: 'submitted',
        turnStarted: true,
        now: base.lastProgressAt + DEFAULT_TURN_STREAM_STALL_MS,
      }),
    ).toBe(true)
    expect(
      isChatStalled({
        ...base,
        status: 'submitted',
        turnStarted: true,
        now: base.lastProgressAt + DEFAULT_TURN_STREAM_STALL_MS - 1,
      }),
    ).toBe(false)
  })

  test('AC4: before turn-start the cold-start thresholds are unchanged', () => {
    expect(
      isChatStalled({ ...base, status: 'submitted', now: base.lastProgressAt + DEFAULT_SUBMITTED_STALL_MS - 1 }),
    ).toBe(false)
    expect(
      isChatStalled({ ...base, status: 'submitted', now: base.lastProgressAt + DEFAULT_SUBMITTED_STALL_MS }),
    ).toBe(true)
    expect(
      isChatStalled({ ...base, status: 'streaming', now: base.lastProgressAt + DEFAULT_STREAMING_STALL_MS - 1 }),
    ).toBe(false)
    expect(
      isChatStalled({ ...base, status: 'streaming', now: base.lastProgressAt + DEFAULT_STREAMING_STALL_MS }),
    ).toBe(true)
  })

  test('still never trips while the app is away, however long the silence', () => {
    expect(
      isChatStalled({
        ...base,
        status: 'streaming',
        turnStarted: true,
        now: base.lastProgressAt + 297_363,
        documentHidden: true,
      }),
    ).toBe(false)
  })

  test('the started-stream threshold can be overridden for a caller that knows better', () => {
    expect(
      isChatStalled({
        ...base,
        status: 'streaming',
        turnStarted: true,
        turnStreamThresholdMs: 30_000,
        now: base.lastProgressAt + 20_000,
      }),
    ).toBe(false)
  })
})
