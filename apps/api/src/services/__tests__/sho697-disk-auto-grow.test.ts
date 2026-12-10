// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `planAutoGrow` — the pure decision behind disk auto-grow (SHO-697).
 *
 * Every rule the feature promises has one test here: the 90% threshold, the
 * ×1.5 growth, the +5 GiB headroom floor, the tier and per-drive caps, the
 * cooldown (and the shorter one for ENOSPC), the off switch, and a free plan
 * that grows to what it includes but never past it.
 */

import { describe, expect, it, mock } from 'bun:test'

// The service pulls prisma and the notification writer at import time; neither
// is used by the pure planner.
mock.module('../../lib/prisma', () => ({
  prisma: { project: {}, workspace: {} },
}))

const {
  planAutoGrow,
  DISK_AUTO_GROW_COOLDOWN_MS,
  DISK_AUTO_GROW_ENOSPC_COOLDOWN_MS,
} = await import('../disk-auto-grow.service')

const GiB = 1024 ** 3
// The planner never reads the live clock — `now` is an input — so the tests
// drive it from the real clock and only ever assert relative ages.
const now = new Date()

/** A drive of `currentGiB` that is `percent` full. */
function at(percent: number, currentGiB = 20, over: Record<string, unknown> = {}) {
  const totalBytes = currentGiB * GiB
  return {
    currentGiB,
    usedBytes: Math.round((totalBytes * percent) / 100),
    totalBytes,
    ceilingGiB: 200,
    now,
    ...over,
  }
}

describe('planAutoGrow', () => {
  it('does not grow at 89% full', () => {
    expect(planAutoGrow(at(89))).toMatchObject({ grow: false, reason: 'below_threshold' })
  })

  it('grows ×1.5 at 90% full', () => {
    expect(planAutoGrow(at(90.5))).toMatchObject({ grow: true, toGiB: 30 })
  })

  it('keeps at least 5 GiB of headroom above what is used', () => {
    // ×1.5 normally wins (20 → 30 for 19.9 GiB used). The floor only binds on a
    // small drive, where 1.5× leaves less than 5 GiB above what is already used:
    // 8 GiB × 1.5 = 12, but 7.9 GiB used + 5 = 12.9, so the floor decides.
    expect(planAutoGrow(at(99.5, 20))).toMatchObject({ grow: true, toGiB: 30 })
    expect(planAutoGrow({ currentGiB: 8, usedBytes: Math.round(7.9 * GiB), totalBytes: 8 * GiB, ceilingGiB: 200, now })).toMatchObject({
      grow: true,
      toGiB: 13,
    })
  })

  it('caps at the tier ceiling', () => {
    expect(planAutoGrow(at(95, 100, { ceilingGiB: 200, maxGiB: null }))).toMatchObject({
      grow: true,
      toGiB: 150,
    })
    expect(planAutoGrow(at(95, 190, { ceilingGiB: 200 }))).toMatchObject({ grow: true, toGiB: 200 })
  })

  it('stops at the ceiling instead of failing', () => {
    expect(planAutoGrow(at(98, 200, { ceilingGiB: 200 }))).toMatchObject({
      grow: false,
      reason: 'at_ceiling',
    })
  })

  it('honours Workspace.diskAutoGrowMaxGiB', () => {
    expect(planAutoGrow(at(95, 20, { maxGiB: 25 }))).toMatchObject({ grow: true, toGiB: 25 })
    expect(planAutoGrow(at(95, 25, { maxGiB: 25 }))).toMatchObject({
      grow: false,
      reason: 'at_ceiling',
    })
  })

  it('refuses a second grow inside the hour', () => {
    const lastGrewAt = new Date(now.getTime() - 30 * 60 * 1000)
    expect(planAutoGrow(at(95, 20, { lastGrewAt }))).toMatchObject({
      grow: false,
      reason: 'cooldown',
    })
    const old = new Date(now.getTime() - DISK_AUTO_GROW_COOLDOWN_MS - 1000)
    expect(planAutoGrow(at(95, 20, { lastGrewAt: old }))).toMatchObject({ grow: true })
  })

  it('grows on ENOSPC even below the threshold, but not inside ten minutes', () => {
    expect(planAutoGrow(at(50, 20, { enospc: true }))).toMatchObject({ grow: true })
    const justGrew = new Date(now.getTime() - DISK_AUTO_GROW_ENOSPC_COOLDOWN_MS + 30_000)
    expect(planAutoGrow(at(99, 20, { enospc: true, lastGrewAt: justGrew }))).toMatchObject({
      grow: false,
      reason: 'cooldown',
    })
    // Eleven minutes past a grow: past the ENOSPC cooldown, well inside the
    // normal hour. ENOSPC is allowed, a sampler tick at the same age is not.
    const elevenMinutes = new Date(now.getTime() - 11 * 60 * 1000)
    expect(planAutoGrow(at(99, 20, { enospc: true, lastGrewAt: elevenMinutes }))).toMatchObject({
      grow: true,
    })
    expect(planAutoGrow(at(99, 20, { lastGrewAt: elevenMinutes }))).toMatchObject({
      grow: false,
      reason: 'cooldown',
    })
  })

  it('does nothing when the workspace turned auto-grow off', () => {
    expect(planAutoGrow(at(99, 20, { enabled: false }))).toMatchObject({
      grow: false,
      reason: 'disabled',
    })
  })

  it('grows a free workspace to what its plan includes, never past it', () => {
    // Free/micro includes 20 GiB and the drive is already at it: nothing to do.
    expect(planAutoGrow(at(99, 20, { ceilingGiB: 20 }))).toMatchObject({
      grow: false,
      reason: 'at_ceiling',
    })
    // A 15 GiB drive on the same plan may grow to the 20 GiB it includes.
    expect(planAutoGrow({ ...at(99, 15), ceilingGiB: 20 })).toMatchObject({ grow: true, toGiB: 20 })
  })

  it('reports the fullness it decided on', () => {
    const plan = planAutoGrow(at(91, 20))
    expect(plan.usedPercent).toBeCloseTo(91, 0)
  })

  it('treats a zero-size drive as 0% rather than NaN', () => {
    expect(planAutoGrow({ currentGiB: 20, usedBytes: 0, totalBytes: 0, ceilingGiB: 200, now })).toMatchObject({
      grow: false,
      reason: 'below_threshold',
      usedPercent: 0,
    })
  })
})
