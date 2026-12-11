// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The weekly conversion counts an admin reads to check the ad account against
 * our own database (SHO-635).
 *
 * The point is not another dashboard: it is to answer "did Meta receive the
 * same number of Purchases we charged for this week, and how many of them could
 * it even match?" in one request. So every row counts the same week two ways —
 * how many happened, and how many carried an `fbc` (a click id, which is what
 * makes Meta attribute them at all). A week where purchases happen but almost
 * none carry `fbc` is a tracking problem, not a sales problem.
 *
 * Pure and clock-injected: the route fetches rows, this buckets them, and the
 * test pins the calendar instead of the wall clock.
 */

/** One ISO week (Monday 00:00 UTC → next Monday), oldest first in the output. */
export interface ConversionWeek {
  /** `YYYY-MM-DD` of that week's Monday. */
  weekStart: string
  /** Accounts created. */
  newUsers: number
  /** Of those, how many we hold a Meta click id for. */
  newUsersWithFbc: number
  /** Attribution rows written — one per sign-up, each eligible for CompleteRegistration. */
  signups: number
  signupsWithFbc: number
  /** Free trials started (a blocked trial is not a trial). */
  newTrials: number
  newTrialsWithFbc: number
  /** Subscriptions whose first real payment landed. */
  newPaidSubscriptions: number
  newPaidSubscriptionsWithFbc: number
  /** First typed messages within 72h of sign-up (the `Activated` event). */
  activatedUsers: number
  activatedUsersWithFbc: number
  /** 5th typed message inside 24h (the `Engaged` event, SHO-708). */
  engagedUsers: number
  engagedUsersWithFbc: number
  /** Typed message 20h–7d after sign-up (the `Returned` event, SHO-708). */
  returnedUsers: number
  returnedUsersWithFbc: number
}

/** One dated fact, with the click id we hold for that person (if any). */
export interface DatedFact {
  at: Date
  fbc?: string | null
}

export interface ReconciliationRows {
  users: DatedFact[]
  signups: DatedFact[]
  trials: DatedFact[]
  paidSubscriptions: DatedFact[]
  activations: DatedFact[]
  /** Rows claiming `engagedAt` (SHO-708). Optional so older callers still build. */
  engaged?: DatedFact[]
  /** Rows claiming `returnedAt` (SHO-708). */
  returned?: DatedFact[]
}

const DAY_MS = 24 * 60 * 60 * 1000
export const MAX_RECONCILIATION_WEEKS = 26

/** Monday 00:00 UTC of the week `date` falls in. */
export function isoWeekStart(date: Date): Date {
  const day = date.getUTCDay() // 0 = Sunday
  const sinceMonday = (day + 6) % 7
  const monday = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  ) - sinceMonday * DAY_MS)
  return monday
}

function weekKey(date: Date): string {
  return isoWeekStart(date).toISOString().slice(0, 10)
}

function hasFbc(fact: DatedFact): boolean {
  return typeof fact.fbc === 'string' && fact.fbc.trim() !== ''
}

/**
 * Bucket the rows into `weeks` ISO weeks ending with the one `now` is in.
 * Weeks with no activity are present with zeros, so a gap is visible as a gap.
 */
export function buildWeeklyConversions(
  rows: ReconciliationRows,
  weeks: number,
  now: Date = new Date(),
): ConversionWeek[] {
  const total = Math.max(1, Math.min(MAX_RECONCILIATION_WEEKS, Math.floor(weeks) || 1))
  const currentMonday = isoWeekStart(now)

  const buckets = new Map<string, ConversionWeek>()
  const order: string[] = []
  for (let i = total - 1; i >= 0; i--) {
    const key = new Date(currentMonday.getTime() - i * 7 * DAY_MS).toISOString().slice(0, 10)
    order.push(key)
    buckets.set(key, {
      weekStart: key,
      newUsers: 0,
      newUsersWithFbc: 0,
      signups: 0,
      signupsWithFbc: 0,
      newTrials: 0,
      newTrialsWithFbc: 0,
      newPaidSubscriptions: 0,
      newPaidSubscriptionsWithFbc: 0,
      activatedUsers: 0,
      activatedUsersWithFbc: 0,
      engagedUsers: 0,
      engagedUsersWithFbc: 0,
      returnedUsers: 0,
      returnedUsersWithFbc: 0,
    })
  }

  const add = (
    facts: DatedFact[],
    count:
      | 'newUsers'
      | 'signups'
      | 'newTrials'
      | 'newPaidSubscriptions'
      | 'activatedUsers'
      | 'engagedUsers'
      | 'returnedUsers',
    withFbc:
      | 'newUsersWithFbc'
      | 'signupsWithFbc'
      | 'newTrialsWithFbc'
      | 'newPaidSubscriptionsWithFbc'
      | 'activatedUsersWithFbc'
      | 'engagedUsersWithFbc'
      | 'returnedUsersWithFbc',
  ) => {
    for (const fact of facts) {
      const bucket = buckets.get(weekKey(fact.at))
      if (!bucket) continue
      bucket[count] += 1
      if (hasFbc(fact)) bucket[withFbc] += 1
    }
  }

  add(rows.users, 'newUsers', 'newUsersWithFbc')
  add(rows.signups, 'signups', 'signupsWithFbc')
  add(rows.trials, 'newTrials', 'newTrialsWithFbc')
  add(rows.paidSubscriptions, 'newPaidSubscriptions', 'newPaidSubscriptionsWithFbc')
  add(rows.activations, 'activatedUsers', 'activatedUsersWithFbc')
  add(rows.engaged ?? [], 'engagedUsers', 'engagedUsersWithFbc')
  add(rows.returned ?? [], 'returnedUsers', 'returnedUsersWithFbc')

  return order.map((key) => buckets.get(key) as ConversionWeek)
}

/** The `createdAt`/timestamp lower bound for a window of `weeks` ISO weeks. */
export function reconciliationWindowStart(weeks: number, now: Date = new Date()): Date {
  const total = Math.max(1, Math.min(MAX_RECONCILIATION_WEEKS, Math.floor(weeks) || 1))
  return new Date(isoWeekStart(now).getTime() - (total - 1) * 7 * DAY_MS)
}
