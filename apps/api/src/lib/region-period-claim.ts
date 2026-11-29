// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * "One run per region per period" claim for in-process crons.
 *
 * `withGlobalJobLock` is a `pg_advisory_lock` on THIS region's database, so all
 * it buys a once-a-minute job is mutual exclusion: every pod in a region boots
 * the same `setInterval` at its own offset, so pod A takes the lock, runs, and
 * releases it; pod B then takes it 3 s later and runs the same work again. The
 * cost is one full query per pod per tick (SHO-347: the team-chat sweeps ran
 * ~7.8 times a minute in US, not once).
 *
 * This claim is a per-region, per-period marker on `platform_settings`, written
 * by the region that owns the key. A pod that loses the claim skips the whole
 * tick, so a job runs once per region per period no matter how many pods boot.
 *
 * Two properties matter:
 *
 *  - It is region-scoped, never global. The keys embed `REGION_ID`, so US and EU
 *    claim independently and neither can block the other. That is only correct
 *    for a job whose query is already partition-scoped (`homeRegionWorkspaceWhere()`
 *    or equivalent), which is what makes each region's slice disjoint.
 *  - The conditional `UPDATE … WHERE value < bucket` is the authority. Postgres
 *    (and SQLite) take a row lock, so of N concurrent pods exactly one sees its
 *    bucket win. The `create` path is only for the first tick a key ever runs.
 *
 * On the desktop `platform_settings` is a plain SQLite table with one writer, so
 * the same code just works.
 */

import { prisma } from './prisma'
import { REGION_ID } from './region'

/** The period bucket `now` falls in, as a sortable ISO string. */
export function periodBucket(now: Date, periodMs: number): string {
  return new Date(Math.floor(now.getTime() / periodMs) * periodMs).toISOString()
}

/**
 * True when this caller should run the body for the current period. False means
 * another pod in this region already did.
 *
 * `regionId` is only for tests: in production it is always `REGION_ID`.
 */
export async function claimRegionPeriod(
  jobName: string,
  periodMs: number,
  now: Date = new Date(),
  regionId: string = REGION_ID,
): Promise<boolean> {
  const key = `${jobName}:last-claimed:${regionId}`
  const bucket = periodBucket(now, periodMs)
  try {
    // Steady state: the row exists, and exactly one caller can move it forward.
    // A key that has never run in this region has no row yet, and only the
    // insert below creates it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const moved = await prisma.platformSetting.updateMany({
        where: { key, value: { lt: bucket } },
        data: { value: bucket },
      })
      if (moved.count > 0) return true

      // The conditional update did not move the row: either a peer already
      // claimed this bucket, or this key has never run in this region. Ask
      // before inserting. A losing insert is a P2002 that the Prisma client
      // logs as `prisma:error` before we can catch it, and the hourly
      // `channels-indexer-full` claim loses that race 59 times an hour — that
      // one logged failure per minute was a false trail in the SHO-633
      // investigation. The insert path stays for the first tick a key ever
      // runs, and the duplicate is still treated as a lost race.
      const existing = await prisma.platformSetting.findUnique({
        where: { key },
        select: { value: true },
      })
      if (!existing) {
        try {
          await prisma.platformSetting.create({ data: { key, value: bucket } })
          return true
        } catch (err: any) {
          if (String(err?.code ?? '') === 'P2002') return false
          throw err
        }
      }
      // A peer claimed this bucket.
      if (existing.value >= bucket) return false
      // The row is behind our bucket but the update above missed it — a
      // concurrent writer moved it between the two statements. One more pass
      // re-reads the new value; nothing else can be true here.
    }
    // Two passes and the row is neither ours nor a peer's: treat the claim as
    // won, so a marker quirk degrades to the pre-claim behaviour (wasteful,
    // not wrong) instead of silently stopping the job.
    return true
  } catch (err: any) {
    console.warn(`[RegionPeriodClaim] ${jobName} claim failed (running anyway):`, err?.message ?? err)
    // Never let the claim itself stop a job: a broken marker degrades to the
    // pre-claim behaviour, which is merely wasteful, not wrong.
    return true
  }
}
