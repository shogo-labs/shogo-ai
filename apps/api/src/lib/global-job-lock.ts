// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Postgres advisory-lock wrapper for globally-aggregating in-process crons.
 *
 * Background
 * ----------
 * Shogo runs two OCI regions (US/EU) against a single logical-
 * replicated Postgres database (CNPG, PG 18, `INSERT_EXISTS_ACTION =
 * last_update_wins`). `last_update_wins` only resolves PRIMARY-KEY
 * collisions on apply; a conflict on any other UNIQUE INDEX halts the
 * apply worker until a human deletes the loser row. The 2026-05-21
 * `analytics_digests` incident was the first symptom — and the audit
 * trail in this repo identified `storage_usage` and `usage_wallets` as
 * latent versions of the same class.
 *
 * Every API replica in every region boots the same `setInterval`-based
 * cron schedulers (see `apps/api/src/server.ts` lines 6975-7157). For a
 * cron whose unique-key columns don't already include a writer-identity
 * column (`region`, `instanceId`, `writerId`, …), two regions hitting
 * the same tick produce two row inserts with different PKs but the same
 * secondary unique key. They both INSERT locally, replicate to the peer,
 * and poison the apply worker on conflict.
 *
 * Fix shape
 * ---------
 * Wrap the body of every "globally-aggregating" cron in
 * `withGlobalJobLock(jobName, body)` and give it a scope in
 * `KNOWN_JOB_IDS`:
 *
 *   - `global` — the job is not region-partitioned, so only
 *     `PRIMARY_REGION` may run it while a mesh is active. Every other
 *     region returns `{ skipped: true, reason: 'not_primary_region' }`
 *     WITHOUT opening a pg connection. This is the only mechanism that
 *     actually spans regions: `pg_try_advisory_lock(<jobId>)` below is
 *     taken on THIS region's primary, so US and EU each win their own
 *     copy of it (that is how the 2026-12-01 v2.7.0 deploy re-sent the
 *     same 20 "your idea is still waiting" emails from EU). Choosing a
 *     skipped tick over a cross-region lease keeps every job's query
 *     unchanged: a delayed email or payout costs far less than a double
 *     charge or a duplicate email.
 *   - `region` — the job's writes are already home-region partitioned
 *     (`homeRegionWorkspaceWhere()` / `homeWorkspaceIds()`), so every
 *     region runs it and the advisory lock only serialises the pods
 *     inside one region.
 *
 * Within an allowed region the lock still does its original job: one
 * pod per tick holds `pg_try_advisory_lock(<jobId>)` and the others
 * return `{ skipped: true }`. If the holder's pod dies mid-body the TCP
 * connection drops and Postgres releases the session-level lock, so the
 * next tick can pick the job back up — failover is automatic, no
 * external coordinator needed.
 *
 * `analytics_digests` is INTENTIONALLY NOT wrapped — it's the one cron
 * we want to evolve into a genuine per-region aggregation (separate
 * funnel numbers for US/EU). The CI guard at
 * `scripts/check-multiregion-cron-locks.ts` knows about this exemption
 * via an explicit `INTENTIONALLY_REGIONAL` allowlist entry.
 *
 * Implementation notes
 * --------------------
 * - The lock is held on a DEDICATED `pg.Client` connection (not on the
 *   shared Prisma pool). This way the body can issue its own
 *   `prisma.*` calls against the pool in parallel without re-entering
 *   the lock connection, and the body's duration doesn't tie up a pool
 *   slot or hold an XID open. (`pg_try_advisory_xact_lock` inside a
 *   `prisma.$transaction` was the original sketch — rejected because
 *   `recalculateAllStorageUsage` iterates every workspace, calls S3 per
 *   project, and can run for minutes; that's too long to hold an
 *   open transaction.)
 * - Lock keys are SHA-256(jobName) truncated to 64 bits and interpreted
 *   as a signed `BIGINT` (pg's `pg_try_advisory_lock(bigint)`
 *   signature). Stable across language/process restarts; the
 *   `KNOWN_JOB_IDS` map below is the CI guard's source of truth for
 *   "which crons must be wrapped".
 * - Local-mode (SQLite, `SHOGO_LOCAL_MODE === 'true'`) bypasses the
 *   lock and runs the body directly — there's only one writer in local
 *   mode by definition.
 */

import { createHash } from 'node:crypto'
import { PRIMARY_REGION, RAW_REGION_ID, REGION_PEERS } from './region'

/** Which regions may run a job, and why. See the file header. */
export type JobScope = 'global' | 'region'

export interface JobLockSpec {
  /**
   * SHA-256-derived advisory-lock key, exposed so operators can correlate
   * `pg_locks` rows back to job names when debugging a stuck lock.
   */
  id: bigint
  /**
   * `global` → only `PRIMARY_REGION` runs it while a mesh is active; every
   * other region skips the tick. `region` → every region runs it because its
   * writes are already home-region partitioned.
   */
  scope: JobScope
  /** Why this scope. Required: a scope without a reason is a guess. */
  reason: string
  /**
   * `scope: 'region'` only: the `HOME_REGION_PARTITIONED[].fn` in
   * `scripts/check-multiregion-cron-locks.ts` that proves the partition.
   * The CI guard fails if the two disagree.
   */
  partitionedBy?: string
}

/**
 * Registry of every cron currently wrapped in `withGlobalJobLock`.
 * The CI guard (`scripts/check-multiregion-cron-locks.ts`) reads this
 * map as the source of truth for which jobs are expected to use the
 * wrapper. Adding a new entry here without also wrapping the cron, or
 * vice versa, fails CI — and so does an entry without a `scope`/`reason`.
 *
 * `jobName` is the string passed to `withGlobalJobLock(jobName, ...)`.
 */
// NOTE: `grant-monthly-refill` used to live here. It is now home-region
// *partitioned* instead of globally locked — each region refills only the
// workspaces it is the home-writer for, so the write sets are disjoint and no
// global lock is needed. `usage_wallets` is excluded from `shogo_all_pub` for
// the same reason. See the `HOME_REGION_PARTITIONED` allowlist in
// `scripts/check-multiregion-cron-locks.ts` and the docstring on
// `runGrantMonthlyRefill`.
//
// NOTE (SHO-345): `published-usage-collect` / `published-usage-bill` are
// home-region *partitioned*. They keep the lock because it still serialises the
// pods inside ONE region; cross-region safety comes from the workspace
// homeRegion partition (and a region-scoped minute claim), which is why they are
// `region` scope. That distinction is now explicit per entry instead of implied
// by a `KNOWN_JOB_IDS` membership.
const spec = (id: string, scope: JobScope, reason: string, partitionedBy?: string): JobLockSpec =>
  Object.freeze({ id: jobNameToLockId(id), scope, reason, ...(partitionedBy ? { partitionedBy } : {}) })

export const KNOWN_JOB_IDS: Record<string, JobLockSpec> = Object.freeze({
  // --- region: writes already filtered to this region's home workspaces -----
  'storage-recalculate-all': spec(
    'storage-recalculate-all',
    'region',
    'recalculateAllStorageUsage measures only the workspaces this region homes (measureStorageForWorkspaces → homeRegionWorkspaceWhere) and storage_usage is region-local, so both write sets are disjoint; the lock only stops two pods in one region measuring at once.',
    'recalculateAllStorageUsage',
  ),
  'channels-email-digest': spec(
    'channels-email-digest',
    'region',
    'runDigestPass emails only people in workspaces homed here (homeWorkspaceIds) and claims each row with a conditional lastDigestAt update, so a digest is sent once, by the home region.',
    'runChannelEmailDigest',
  ),
  'channels-scheduler': spec(
    'channels-scheduler',
    'region',
    'sendDueScheduledMessages/fireDueReminders act only on conversations homed here, so only the home region posts the scheduled:<id> message or fires the reminder.',
    'runChannelScheduler',
  ),
  'channels-indexer': spec(
    'channels-indexer',
    'region',
    'Embeds and chunk-indexes only conversations homed here, so each message or file is indexed by exactly one region.',
    'runChannelIndexer',
  ),
  'mail-sender': spec(
    'mail-sender',
    'region',
    'sendDueMail and wakeSnoozedThreads are filtered to mailboxes in workspaces homed here, so each scheduled send and each snooze wake happens in the workspace home region only.',
    'runMailSender',
  ),
  'mail-sync': spec(
    'mail-sync',
    'region',
    'recheckPendingDomains and syncDueAccounts are filtered to mailboxes/domains in workspaces homed here, so each domain recheck and IMAP pull runs in one region.',
    'runMailSync',
  ),
  'chat-dead-reply-sweep': spec(
    'chat-dead-reply-sweep',
    'region',
    'sweepDeadAgentReplies settles only replies whose conversation workspace is homed here (homeRegionWorkspaceWhere), so each region settles its own slice.',
    'runDeadAgentReplySweep',
  ),
  'published-usage-collect': spec(
    'published-usage-collect',
    'region',
    'Samples only published environments whose project workspace is homed here, where the traffic actually runs; the (environmentId,minute) write set is disjoint per region.',
    'runPublishedUsageCollect',
  ),
  'published-usage-bill': spec(
    'published-usage-bill',
    'region',
    'Bills only the PublishedUsageMinute rows its own region collected (homeRegionWorkspaceWhere), so the hourly charge cannot be applied twice for one row.',
    'runPublishedUsageBill',
  ),
  // Workspace compute (SHO-424): prices every closed hour of metal VM time and
  // calls `consumeUsage` once per workspace-hour. Rows are already filtered
  // through homeWorkspaceIds(), so the two regions bill disjoint workspaces;
  // a global lock would only serialise peers over rows they cannot see.
  'vm-usage-bill': spec(
    'vm-usage-bill',
    'region',
    'runVmUsageBill filters pending hours through homeWorkspaceIds(), so only the workspace home region consumes usage for them; the lock plus claimRegionPeriod only de-duplicate the pods inside a region.',
    'runVmUsageBill',
  ),

  // --- global: not region-partitioned, so PRIMARY_REGION only ---------------
  'voice-monthly-rebill': spec(
    'voice-monthly-rebill',
    'global',
    'Rebills every workspace monthly with no home-region filter — two regions would double-charge.',
  ),
  'approve-commissions': spec(
    'approve-commissions',
    'global',
    'Approves commissions across the whole affiliate ledger with no home-region filter — two regions would approve (and pay) the same commission twice.',
  ),
  'affiliate-payouts': spec(
    'affiliate-payouts',
    'global',
    'Creates payouts for every eligible affiliate with no home-region filter — a second region would pay the same commission again.',
  ),
  'affiliate-invoice-reconciliation': spec(
    'affiliate-invoice-reconciliation',
    'global',
    'Reconciles Stripe invoices for the whole affiliate ledger; duplicate runs in two regions race the same commission rows.',
  ),
  'poll-affiliate-content': spec(
    'poll-affiliate-content',
    'global',
    'Polls provider post metrics for every affiliate account and upserts AffiliatePost rows on a global unique; two regions polling the same account write the same rows.',
  ),
  'poll-custom-domains': spec(
    'poll-custom-domains',
    'global',
    'Polls Cloudflare for every pending CustomDomain with no home-region filter, and the hostname unique is global — two regions would race the same domain row.',
  ),
  'sync-pr-links': spec(
    'sync-pr-links',
    'global',
    'Sweeps every project with a GitHub connection for PR state; the WorkItemLink rows it writes are not partitioned by region.',
  ),
  'social-account-monthly': spec(
    'social-account-monthly',
    'global',
    'Charges each connected social account monthly with no home-region filter — a second region would charge the same account again.',
  ),
  'native-release-poll': spec(
    'native-release-poll',
    'global',
    'Starts EAS builds (which cost money) for every NativeRelease with no home-region filter; two regions would start two builds for one release.',
  ),
  'native-update-monthly': spec(
    'native-update-monthly',
    'global',
    'Charges Updates MAU for every app per month; NativeUsageMonth.(month,nativeAppId) is a global unique, so a second region charges the same month twice.',
  ),
  'abuse-check-daily': spec(
    'abuse-check-daily',
    'global',
    'Scores every account created in the window and writes AbuseFlag on a global per-user unique; two regions would flag and ban from two places.',
  ),
  'turn-frame-sweep': spec(
    'turn-frame-sweep',
    'global',
    'Age/cap retention delete across every workspace with no home-region filter. Deleting the same rows twice is harmless, but the table is shared and the delete is the expensive part, so it stays single-region.',
  ),
  // SHO-615: the once-only "your idea is still waiting" nudge. US and EU each
  // held their own advisory lock, so both swept the same 24–72h window and EU
  // re-sent the 20 emails US had already sent (v2.7.0 deploy, 2026-12-01).
  'lifecycle-nurture': spec(
    'lifecycle-nurture',
    'global',
    'Emails every user in the 24–72h window with no home-region filter. The ledger only dedupes once replication has caught up, so on 2026-12-01 EU re-sent the 20 emails US had just sent — only the primary region may run it.',
  ),
}) as Record<string, JobLockSpec>

export type GlobalJobLockResult<T> =
  | { acquired: true; result: T }
  | {
      acquired: false
      skipped: true
      reason: 'lock_not_acquired' | 'not_primary_region' | 'local_mode'
    }

/**
 * This pod's place in the replication mesh. Resolved from `lib/region`
 * (`REGION_ID` / `REGION_PEERS` / `PRIMARY_REGION`) unless a caller passes one
 * explicitly, which is what the tests do — the module reads that config once at
 * import, so it cannot be varied inside one process.
 */
export interface RegionIdentity {
  /** This pod's `REGION_ID`, or null when unset (single-region / local). */
  regionId: string | null
  /** Number of peer regions in the mesh (0 = single region). */
  peerCount: number
  /** The region allowed to run `global`-scope jobs. */
  primaryRegion: string
}

/**
 * True when a `global`-scope job may run here: never mind the mesh when this
 * pod is the only writer, otherwise only in the primary region.
 */
export function isGlobalJobRegion(region: RegionIdentity): boolean {
  if (region.regionId === null) return true
  if (region.peerCount === 0) return true
  return region.regionId === region.primaryRegion
}

/** This pod's region identity, from `lib/region`. */
export function currentRegion(): RegionIdentity {
  return { regionId: RAW_REGION_ID, peerCount: REGION_PEERS.length, primaryRegion: PRIMARY_REGION }
}

export interface WithGlobalJobLockOptions {
  /**
   * Optional override of the Postgres connection string. Defaults to
   * `DATABASE_DIRECT_URL ?? DATABASE_URL` — the DIRECT url is preferred so
   * session-scoped advisory locks bypass transaction-mode PgBouncer. Exposed
   * for tests.
   */
  connectionString?: string
  /**
   * Override this pod's region identity for the `global`-scope gate. Defaults
   * to `currentRegion()`. Exposed for tests: `lib/region` snapshots
   * `REGION_ID`/`REGION_PEERS` at import, so one process cannot otherwise act
   * as two regions.
   */
  region?: RegionIdentity
  /**
   * Called when the lock could not be acquired and the body was skipped.
   * Defaults to a `console.log` with the job name.
   */
  onSkipped?: (jobName: string) => void
}

/**
 * Acquire `pg_advisory_lock(<jobId>)` on a dedicated connection, run
 * `body`, then release. Returns `{ skipped: true }` (does not throw) when a
 * `global`-scope job is not on the primary region, or when another pod in this
 * region already holds the lock — callers should log and move on, NOT retry
 * inside the same tick.
 *
 * Exceptions thrown by `body` propagate to the caller AFTER the lock is
 * released; the connection is always closed in `finally`.
 */
export async function withGlobalJobLock<T>(
  jobName: string,
  body: () => Promise<T>,
  opts: WithGlobalJobLockOptions = {},
): Promise<GlobalJobLockResult<T>> {
  // Prefer the DIRECT url: session-scoped advisory locks must not run over a
  // transaction-mode PgBouncer (acquire/release can land on different backend
  // sessions). Falls back to DATABASE_URL when no pooler is deployed.
  const connectionString =
    opts.connectionString ?? process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL

  // Local SQLite mode and missing DB — no replication, no peers to
  // race against; run the body unconditionally so dev/test paths still
  // exercise the cron logic.
  if (
    process.env.SHOGO_LOCAL_MODE === 'true' ||
    !connectionString ||
    !connectionString.startsWith('postgres')
  ) {
    const result = await body()
    return { acquired: true, result }
  }

  const spec = KNOWN_JOB_IDS[jobName]
  const key = spec?.id ?? jobNameToLockId(jobName)

  // A `global` job is not region-partitioned and the advisory lock below lives
  // on THIS region's primary, so the lock alone never coordinated the mesh: on
  // 2026-12-01 US and EU each ran `lifecycle-nurture` and EU re-sent the 20
  // "your idea is still waiting" emails US had already sent. Only the primary
  // region runs them, and this returns before any connection is opened.
  if (spec?.scope === 'global') {
    const region = opts.region ?? currentRegion()
    if (!isGlobalJobRegion(region)) {
      const onSkipped =
        opts.onSkipped ??
        ((name: string) =>
          console.log(
            `[GlobalJobLock] ${name} skipped — global job, this region (${region.regionId}) is not ${region.primaryRegion}`,
          ))
      onSkipped(jobName)
      return { acquired: false, skipped: true, reason: 'not_primary_region' }
    }
  }

  // Import `pg` lazily so the lock helper can be imported in SQLite-
  // only test contexts without pulling the driver eagerly.
  const { Client } = await import('pg')
  const client = new Client({ connectionString })
  await client.connect()
  try {
    // Disable statement_timeout for the lock session — the body can run
    // for many minutes (S3 listing, per-workspace recalculation). Some
    // deployments set a global default that would otherwise cancel the
    // session mid-body and release the lock prematurely.
    await client.query('SET LOCAL statement_timeout = 0').catch(() => {
      // `SET LOCAL` requires an active transaction; fall back to
      // session-scoped SET, which is what we actually want here.
      return client.query('SET statement_timeout = 0')
    })

    // `pg` parameterises bigint as a string; pg-side it's cast back to
    // `bigint` by the function signature `pg_try_advisory_lock(bigint)`.
    const acquired = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked',
      [key.toString()],
    )
    if (!acquired.rows[0]?.locked) {
      const onSkipped =
        opts.onSkipped ??
        ((name: string) =>
          console.log(
            `[GlobalJobLock] ${name} skipped — lock held by another pod in this region (key=${key})`,
          ))
      onSkipped(jobName)
      return { acquired: false, skipped: true, reason: 'lock_not_acquired' }
    }

    try {
      const result = await body()
      return { acquired: true, result }
    } finally {
      // Best-effort release; the session-end below will release anyway
      // if this somehow fails.
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [
          key.toString(),
        ])
      } catch (err) {
        console.error(
          `[GlobalJobLock] ${jobName}: pg_advisory_unlock failed (non-fatal — session-end will release):`,
          err,
        )
      }
    }
  } finally {
    try {
      await client.end()
    } catch {
      // Connection might already be closed (pod shutdown race); ignore.
    }
  }
}

/**
 * Map a job name to a stable 64-bit signed integer suitable for
 * `pg_try_advisory_lock(bigint)`. Deterministic across deploys and
 * processes; SHA-256 ensures collision resistance even as we add more
 * cron names.
 *
 * Postgres `bigint` is signed (range -2^63 .. 2^63 - 1). We take the
 * first 8 bytes of the digest and interpret them as a signed BE
 * integer; `BigInt.asIntN(64, x)` masks to that range.
 */
export function jobNameToLockId(jobName: string): bigint {
  const digest = createHash('sha256').update(jobName, 'utf-8').digest()
  // Read big-endian 64-bit unsigned, then reinterpret as signed.
  const unsigned = digest.readBigUInt64BE(0)
  return BigInt.asIntN(64, unsigned)
}
