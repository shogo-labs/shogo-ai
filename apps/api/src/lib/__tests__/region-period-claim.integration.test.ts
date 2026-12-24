// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-714 — `claimRegionPeriod` against a real database, on both engines.
 *
 * The unit tests in `jobs/__tests__/chat-sweep-cadence.test.ts` use a mock, so
 * they prove the code path, not the database. These cases run the same claim on
 * the real thing: SQLite by default (the desktop table), or Postgres with the
 * cloud migrations when `CHANNELS_TEST_PG_URL` is set:
 *   CHANNELS_TEST_PG_URL=postgresql://postgres@127.0.0.1:55432/postgres \
 *     bun --no-env-file test src/lib/__tests__/region-period-claim.integration.test.ts
 *
 * The card is about a failed INSERT per lost claim, and neither engine reports
 * that to the caller: SQLite fails silently and Postgres writes it to the server
 * log. So the real-DB proof is to count the statements the claim actually sends
 * to Prisma — a losing call must attempt no `create` at all, only a `SELECT`.
 * `console.warn` is spied on too: a P2002 that leaks into the app log is a
 * failure even when every caller happens to return `false`.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from '../../__tests__/helpers/channels-test-db'

setupChannelsTestDb()

const { prisma } = await import('../../lib/prisma')
const { claimRegionPeriod, periodBucket } = await import('../../lib/region-period-claim')

const MINUTE = 60_000
const REGION = 'us-ashburn-1'
const JOB = 'sho714-claim-integration'
const KEY = `${JOB}:last-claimed:${REGION}`

// Anchored to the live clock (`check:test-clock` forbids an unpinned date seed),
// 7 s into a minute so T0 and T0 + MINUTE are adjacent buckets and T0 + 20 s
// stays inside T0's bucket. The claim always receives `now` explicitly.
const T0 = new Date(Math.floor(Date.now() / MINUTE) * MINUTE + 7_000)

// Count what reaches the database. `create` on an existing key is exactly the
// statement this card removes; on the old code it fired once per losing caller.
const calls = { create: 0, findUnique: 0, updateMany: 0 }
type Counted = keyof typeof calls
const delegate: any = prisma.platformSetting
const passthrough: Record<string, (...args: any[]) => any> = {}
for (const name of Object.keys(calls) as Counted[]) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  passthrough[name] = (delegate as any)[name].bind(delegate)
  delegate[name] = (...args: any[]) => {
    calls[name]++
    return passthrough[name](...args)
  }
}

const PODS = 10
const claim = (now: Date) => claimRegionPeriod(JOB, MINUTE, now, REGION)

async function rows() {
  return prisma.platformSetting.findMany({ where: { key: KEY } })
}

async function captureWarnings<T>(body: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = []
  const original = console.warn
  console.warn = ((...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(' '))
  }) as typeof console.warn
  try {
    const result = await body()
    return { result, warnings }
  } finally {
    console.warn = original
  }
}

function resetCalls() {
  calls.create = 0
  calls.findUnique = 0
  calls.updateMany = 0
}

beforeEach(resetCalls)

afterEach(async () => {
  await prisma.platformSetting.deleteMany({ where: { key: KEY } })
})

describe('claimRegionPeriod on a real database', () => {
  test('10 concurrent first-ever claims: exactly one wins, one row, no error', async () => {
    const { result: wins, warnings } = await captureWarnings(() =>
      Promise.all(Array.from({ length: PODS }, () => claim(T0))),
    )

    expect(wins.filter(Boolean)).toHaveLength(1)
    expect(warnings).toEqual([])
    // The instrumentation must see the first-ever INSERT, otherwise the
    // "no create on a lost claim" cases below would pass vacuously.
    expect(calls.create).toBeGreaterThan(0)

    const stored = await rows()
    expect(stored).toHaveLength(1)
    expect(stored[0].value).toBe(periodBucket(T0, MINUTE))
  })

  test('10 concurrent claims of an already-claimed bucket: all lose, no INSERT, nothing thrown or logged', async () => {
    expect(await claim(T0)).toBe(true)
    resetCalls()

    const { result: wins, warnings } = await captureWarnings(() =>
      Promise.all(Array.from({ length: PODS }, () => claim(new Date(T0.getTime() + 20_000)))),
    )

    expect(wins.filter(Boolean)).toHaveLength(0)
    expect(warnings).toEqual([])
    expect(calls.create).toBe(0)
    expect(calls.findUnique).toBe(PODS)
    expect(await rows()).toHaveLength(1)
  })

  test('the next bucket opens once, and the stored value moves forward', async () => {
    expect(await claim(T0)).toBe(true)
    expect(await claim(new Date(T0.getTime() + 20_000))).toBe(false)
    resetCalls()

    const next = new Date(T0.getTime() + MINUTE)
    const { result: wins, warnings } = await captureWarnings(() =>
      Promise.all(Array.from({ length: PODS }, () => claim(next))),
    )

    expect(wins.filter(Boolean)).toHaveLength(1)
    expect(warnings).toEqual([])
    expect(calls.create).toBe(0)

    const stored = await rows()
    expect(stored).toHaveLength(1)
    expect(stored[0].value).toBe(periodBucket(next, MINUTE))
  })
})
