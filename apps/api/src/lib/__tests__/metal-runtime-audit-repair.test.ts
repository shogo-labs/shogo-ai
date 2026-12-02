// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The audit's repair half (SHO-666).
 *
 * Detection without repair is what let four prod projects run on two hosts at
 * once for days: the audit logged a split every minute and nothing acted on it.
 * These tests pin down exactly which splits may be repaired automatically — the
 * ones where one copy is provably redundant — and which must be left for a
 * person, because dropping the wrong copy is data loss.
 */

import { beforeEach, describe, expect, test } from 'bun:test'
import {
  _resetSplitRepairState,
  repairSplitViolations,
  SPLIT_REPAIR_INTERVAL_MS,
  type RuntimeAuditReport,
  type SplitRepairDeps,
} from '../metal-runtime-audit'

const KEY = 'ws:proj:dfa1c20c-dc26-4140-8264-358856a43584'

function report(severity: 'split' | 'stale_copy' = 'split', hosts = ['dal-1', 'dal-2']): RuntimeAuditReport {
  return {
    at: 1_000,
    runtimes: 2,
    violations: [{ kind: 'duplicate_host', key: KEY, severity, hosts }],
  }
}

interface Recorder {
  deps: SplitRepairDeps
  discarded: string[]
  probed: string[]
}

function harness(
  over: {
    placement?: { hostId: string } | null
    status?: SplitRepairDeps['hostStatus']
    discard?: SplitRepairDeps['discardCopy']
    now?: () => number
  } = {},
): Recorder {
  const discarded: string[] = []
  const probed: string[] = []
  const rec: Recorder = {
    discarded,
    probed,
    deps: {
      getPlacement: async () => ('placement' in over ? (over.placement ?? null) : { hostId: 'dal-1' }),
      hostStatus: async (key, hostId) => {
        probed.push(`${key}@${hostId}`)
        if (over.status) return over.status(key, hostId)
        return { state: 'assigned', busy: false, activeStreams: 0, durability: { state: 'ok' } }
      },
      discardCopy: async (key, hostId) => {
        if (over.discard) return over.discard(key, hostId)
        discarded.push(`${key}@${hostId}`)
        return { discarded: true }
      },
      now: over.now ?? (() => 1_000_000),
    },
  }
  return rec
}

beforeEach(() => _resetSplitRepairState())

describe('repairSplitViolations', () => {
  test('discards an idle, clean non-owner copy and keeps the placement owner', async () => {
    const h = harness()

    const out = await repairSplitViolations(report(), h.deps)

    expect(out).toEqual([{ key: KEY, outcome: 'repaired', kept: 'dal-1', discarded: 'dal-2' }])
    expect(h.discarded).toEqual([`${KEY}@dal-2`])
  })

  test('a busy copy is left alone with "needs a person"', async () => {
    const h = harness({ status: async () => ({ state: 'assigned', busy: true, activeStreams: 1 }) })

    const out = await repairSplitViolations(report(), h.deps)

    expect(out[0]).toMatchObject({ outcome: 'needs_person' })
    expect((out[0] as { reason: string }).reason).toContain('busy')
    expect(h.discarded).toEqual([])
  })

  test('a copy holding work durable does not is left alone', async () => {
    const h = harness({ status: async () => ({ state: 'assigned', busy: false, durability: { state: 'saving-failing' } }) })

    const out = await repairSplitViolations(report(), h.deps)

    expect(out[0]).toMatchObject({ outcome: 'needs_person' })
    expect((out[0] as { reason: string }).reason).toContain('saving-failing')
    // The message must name the way out, because the owner is often the empty
    // copy that just booted and saved over the other one.
    expect((out[0] as { reason: string }).reason).toContain("keepHostId: 'dal-2'")
    expect(h.discarded).toEqual([])
  })

  test('a copy that is still booting is left alone', async () => {
    const h = harness({ status: async () => ({ state: 'assigning' }) })

    const out = await repairSplitViolations(report(), h.deps)

    expect(out[0]).toMatchObject({ outcome: 'needs_person' })
    expect(h.discarded).toEqual([])
  })

  test('a split with no placement is left alone: which copy is the real one is unknowable', async () => {
    const h = harness({ placement: null })

    const out = await repairSplitViolations(report(), h.deps)

    expect(out[0]).toMatchObject({ outcome: 'needs_person' })
    expect((out[0] as { reason: string }).reason).toContain('no placement')
    expect(h.discarded).toEqual([])
  })

  test('a placement naming neither holder is left alone', async () => {
    const h = harness({ placement: { hostId: 'dal-9' } })

    const out = await repairSplitViolations(report(), h.deps)

    expect(out[0]).toMatchObject({ outcome: 'needs_person' })
    expect(h.discarded).toEqual([])
  })

  test('a stale_copy is never repaired here — the alert covers it', async () => {
    const h = harness()

    const out = await repairSplitViolations(report('stale_copy'), h.deps)

    expect(out).toEqual([])
    expect(h.discarded).toEqual([])
    expect(h.probed).toEqual([])
  })

  test('repairs one key at most once per 10 minutes', async () => {
    let clock = 1_000_000
    // First attempt cannot complete (the host will not answer), so it is left
    // for a person — and must not be probed again on the next tick.
    const h = harness({
      status: async () => undefined,
      now: () => clock,
    })

    const first = await repairSplitViolations(report(), h.deps)
    expect(first[0]).toMatchObject({ outcome: 'needs_person' })
    expect(h.probed).toHaveLength(1)

    clock += 60_000 // one minute later
    const second = await repairSplitViolations(report(), h.deps)
    expect(second).toEqual([])
    expect(h.probed).toHaveLength(1)

    clock += SPLIT_REPAIR_INTERVAL_MS // past the interval
    await repairSplitViolations(report(), h.deps)
    expect(h.probed).toHaveLength(2)
  })

  test('a refused discard is reported as needing a person with the host’s reason', async () => {
    const h = harness({
      discard: async () => ({ discarded: false, refused: true, reason: 'HEAD abc is not in the durable repo' }),
    })

    const out = await repairSplitViolations(report(), h.deps)

    expect(out[0]).toMatchObject({ outcome: 'needs_person' })
    expect((out[0] as { reason: string }).reason).toContain('not in the durable repo')
  })
})
