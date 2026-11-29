// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-633: a streaming turn must not rewrite its whole `parts` row every
 * second. Each flush on the desktop frees and rewrites the row's overflow
 * chain, so the write count *is* the cost.
 *
 * The scheduler in `project-chat.ts` is a timer around these two functions;
 * these tests drive the same state machine with a fake clock to pin the
 * contract it has to keep: a token drip costs one write per `text` gap, a tool
 * result lands on the `step` gap, and a step boundary never waits behind a
 * pending text write.
 */

import { describe, expect, it } from 'bun:test'
import {
  SNAPSHOT_INTERVAL_MS,
  snapshotDelayMs,
  strongestSnapshotReason,
  type SnapshotReason,
} from '../chat-snapshot-cadence'

/**
 * A fake-clock twin of the route's scheduling: latest state wins, one write in
 * flight, a stronger reason moves a pending timer earlier.
 */
function makeTurn() {
  let now = 0
  let lastWriteAt = 0
  let pending = false
  let reason: SnapshotReason | null = null
  let timerAt: number | null = null
  const writes: number[] = []

  function request(next: SnapshotReason) {
    pending = true
    reason = strongestSnapshotReason(reason, next)
    const want = now + snapshotDelayMs(reason, lastWriteAt, now)
    if (timerAt === null || want < timerAt) timerAt = want
  }

  /** Advance the clock to `at`, firing the timer if it falls due by then. */
  function advanceTo(at: number) {
    now = at
    if (timerAt !== null && timerAt <= now) {
      timerAt = null
      if (!pending) return
      pending = false
      reason = null
      lastWriteAt = now
      writes.push(now)
    }
  }

  return { request, advanceTo, writes }
}

describe('chat snapshot cadence', () => {
  it('persists a token drip less often than once a second', () => {
    expect(SNAPSHOT_INTERVAL_MS.text).toBeGreaterThan(1_000)
    expect(SNAPSHOT_INTERVAL_MS.step).toBeLessThanOrEqual(SNAPSHOT_INTERVAL_MS.text)
  })

  it('a ten-minute text-only turn writes at most once per text gap', () => {
    const turn = makeTurn()
    const tenMinutes = 10 * 60_000
    // A delta every 100 ms, a tick every 50 ms — the shape of a streaming turn.
    for (let t = 0; t <= tenMinutes; t += 50) {
      if (t % 100 === 0) turn.request('text')
      turn.advanceTo(t)
    }

    const ceiling = Math.floor(tenMinutes / SNAPSHOT_INTERVAL_MS.text) + 1
    expect(turn.writes.length).toBeLessThanOrEqual(ceiling)
    // The one-per-second schedule this replaced would have written ~600 times.
    expect(turn.writes.length).toBeLessThan(61)
    for (let i = 1; i < turn.writes.length; i++) {
      expect(turn.writes[i] - turn.writes[i - 1]).toBeGreaterThanOrEqual(SNAPSHOT_INTERVAL_MS.text)
    }
  })

  it('a finished tool call is persisted on the step gap, not the text gap', () => {
    const turn = makeTurn()
    turn.request('text')
    turn.advanceTo(500)
    // The tool finishes 0.5 s into the wait for a text flush.
    turn.request('step')
    turn.advanceTo(SNAPSHOT_INTERVAL_MS.step)
    expect(turn.writes).toHaveLength(1)
    expect(turn.writes[0]).toBe(SNAPSHOT_INTERVAL_MS.step)
  })

  it('coalesces a burst of tool results into one write', () => {
    const turn = makeTurn()
    for (let i = 0; i < 5; i++) {
      turn.request('step')
      turn.advanceTo(i * 100)
    }
    turn.advanceTo(SNAPSHOT_INTERVAL_MS.step)
    expect(turn.writes).toHaveLength(1)
  })

  it('never weakens a pending step write back to text', () => {
    expect(strongestSnapshotReason('step', 'text')).toBe('step')
    expect(strongestSnapshotReason('text', 'step')).toBe('step')
    expect(strongestSnapshotReason(null, 'text')).toBe('text')
  })
})
