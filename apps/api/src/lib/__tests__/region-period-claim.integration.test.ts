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
 * The point of the card is that a lost claim costs no failed INSERT, so the
 * already-claimed case also spies on `console.warn`: a P2002 that leaks into
 * the log is a failure even when every caller happens to return `false`.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from '../../__tests__/helpers/channels-test-db'

setupChannelsTestDb()

const { prisma } = await import('../../lib/prisma')
const { claimRegionPeriod, periodBucket } = await import('../../lib/region-period-claim')

const MINUTE = 60_000
const REGION = 'us-ashburn-1'
const JOB = 'sho714-claim-integration'
const KEY = `${JOB}:last-claimed:${REGION}`
const T0 = new Date(Date.UTC(2026, 11, 11, 12, 0, 7))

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

    const stored = await rows()
    expect(stored).toHaveLength(1)
    expect(stored[0].value).toBe(periodBucket(T0, MINUTE))
  })

  test('10 concurrent claims of an already-claimed bucket: all lose, nothing thrown or logged', async () => {
    expect(await claim(T0)).toBe(true)

    const { result: wins, warnings } = await captureWarnings(() =>
      Promise.all(Array.from({ length: PODS }, () => claim(new Date(T0.getTime() + 20_000)))),
    )

    expect(wins.filter(Boolean)).toHaveLength(0)
    expect(warnings).toEqual([])
    expect(await rows()).toHaveLength(1)
  })

  test('the next bucket opens once, and the stored value moves forward', async () => {
    expect(await claim(T0)).toBe(true)
    expect(await claim(new Date(T0.getTime() + 20_000))).toBe(false)

    const next = new Date(T0.getTime() + MINUTE)
    const { result: wins, warnings } = await captureWarnings(() =>
      Promise.all(Array.from({ length: PODS }, () => claim(next))),
    )

    expect(wins.filter(Boolean)).toHaveLength(1)
    expect(warnings).toEqual([])

    const stored = await rows()
    expect(stored).toHaveLength(1)
    expect(stored[0].value).toBe(periodBucket(next, MINUTE))
  })
})
