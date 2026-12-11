// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The weekly ad-conversion buckets (SHO-635).
 *
 * Pure and clock-injected: the calendar is pinned, not the wall clock, so a
 * Monday-midnight UTC boundary cannot make this suite date-dependent.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import {
  MAX_RECONCILIATION_WEEKS,
  buildWeeklyConversions,
  isoWeekStart,
  reconciliationWindowStart,
} from '../conversion-reconciliation'

const NOW = new Date('2026-11-25T12:00:00.000Z') // a Wednesday
const at = (iso: string) => new Date(iso)

beforeAll(() => setSystemTime(NOW))
afterAll(() => setSystemTime())

const empty = {
  users: [],
  signups: [],
  trials: [],
  paidSubscriptions: [],
  activations: [],
  engaged: [],
  returned: [],
}

describe('isoWeekStart', () => {
  test('is the Monday 00:00 UTC of that week', () => {
    expect(isoWeekStart(NOW).toISOString()).toBe('2026-11-23T00:00:00.000Z')
    // Monday itself stays put; Sunday belongs to the week that started 6 days earlier.
    expect(isoWeekStart(at('2026-11-23T00:00:00.000Z')).toISOString()).toBe('2026-11-23T00:00:00.000Z')
    expect(isoWeekStart(at('2026-11-29T23:59:59.000Z')).toISOString()).toBe('2026-11-23T00:00:00.000Z')
    expect(isoWeekStart(at('2026-11-30T00:00:00.000Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z')
  })

  test('the window starts at the oldest week the response covers', () => {
    expect(reconciliationWindowStart(4, NOW).toISOString()).toBe('2026-11-02T00:00:00.000Z')
    expect(reconciliationWindowStart(1, NOW).toISOString()).toBe('2026-11-23T00:00:00.000Z')
  })
})

describe('buildWeeklyConversions', () => {
  test('returns the requested weeks oldest first, with empty weeks as zeros', () => {
    const weeks = buildWeeklyConversions(empty, 3, NOW)

    expect(weeks.map((week) => week.weekStart)).toEqual(['2026-11-09', '2026-11-16', '2026-11-23'])
    for (const week of weeks) {
      expect(week).toMatchObject({
        newUsers: 0,
        signups: 0,
        newTrials: 0,
        newPaidSubscriptions: 0,
        activatedUsers: 0,
        engagedUsers: 0,
        returnedUsers: 0,
      })
    }
  })

  test('counts each fact and how many carried an fbc', () => {
    const weeks = buildWeeklyConversions({
      users: [
        { at: at('2026-11-24T09:00:00.000Z'), fbc: 'fb.1.1.a' },
        { at: at('2026-11-25T09:00:00.000Z'), fbc: null },
      ],
      signups: [
        { at: at('2026-11-24T09:00:00.000Z'), fbc: 'fb.1.1.a' },
        { at: at('2026-11-25T09:00:00.000Z'), fbc: null },
        { at: at('2026-11-25T10:00:00.000Z'), fbc: '' },
      ],
      trials: [{ at: at('2026-11-24T11:00:00.000Z'), fbc: 'fb.1.1.a' }],
      paidSubscriptions: [{ at: at('2026-11-25T11:00:00.000Z'), fbc: null }],
      activations: [{ at: at('2026-11-24T12:00:00.000Z'), fbc: 'fb.1.1.a' }],
      engaged: [
        { at: at('2026-11-24T13:00:00.000Z'), fbc: 'fb.1.1.a' },
        { at: at('2026-11-25T13:00:00.000Z'), fbc: null },
      ],
      returned: [{ at: at('2026-11-25T14:00:00.000Z'), fbc: 'fb.1.1.b' }],
    }, 2, NOW)

    const current = weeks[1]!
    expect(current).toMatchObject({
      weekStart: '2026-11-23',
      newUsers: 2,
      newUsersWithFbc: 1,
      signups: 3,
      // An empty string is not a click id.
      signupsWithFbc: 1,
      newTrials: 1,
      newTrialsWithFbc: 1,
      newPaidSubscriptions: 1,
      newPaidSubscriptionsWithFbc: 0,
      activatedUsers: 1,
      activatedUsersWithFbc: 1,
      // The two early signals SHO-708 adds: 5 typed messages inside 24h, and a
      // typed message 20h–7d after sign-up.
      engagedUsers: 2,
      engagedUsersWithFbc: 1,
      returnedUsers: 1,
      returnedUsersWithFbc: 1,
    })
    expect(weeks[0]!.newUsers).toBe(0)
  })

  test('a fact outside the window is dropped, not folded into the edge week', () => {
    const weeks = buildWeeklyConversions({
      ...empty,
      users: [{ at: at('2026-10-01T00:00:00.000Z'), fbc: null }],
    }, 2, NOW)

    expect(weeks.reduce((sum, week) => sum + week.newUsers, 0)).toBe(0)
  })

  test('the week count is clamped, so a query cannot ask for a lifetime scan', () => {
    expect(buildWeeklyConversions(empty, 500, NOW)).toHaveLength(MAX_RECONCILIATION_WEEKS)
    expect(buildWeeklyConversions(empty, 0, NOW)).toHaveLength(1)
  })
})
