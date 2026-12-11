// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Guard against the multi-region replication poison-pill failure mode
 * that bit `analytics_digests` on 2026-05-21 (and that the audit
 * identified as latent in `storage_usage`, `usage_wallets`, and a
 * handful of request-scoped tables).
 *
 * Failure mode
 * ------------
 * Shogo runs two OCI regions (US/EU) against a single logical-
 * replicated Postgres database (CNPG, PG 18,
 * `INSERT_EXISTS_ACTION=last_update_wins`). `last_update_wins` only
 * resolves PRIMARY-KEY collisions on apply; a conflict on any other
 * UNIQUE INDEX halts the apply worker until a human deletes the loser
 * row. Every API replica in every region boots the same
 * `setInterval`-based cron schedulers in `apps/api/src/server.ts`, so a
 * cron that upserts on a non-PK unique index produces two inserts with
 * different PKs but the same secondary unique key — the textbook
 * poison-pill shape.
 *
 * Two complementary checks
 * ------------------------
 *
 * 1. Cron-wrapper completeness.
 *    Every cron entry point (top-level exported `run*` in
 *    `apps/api/src/jobs/` or function invoked from a `start*Cron` /
 *    `start*Collector` `setInterval` / `setTimeout` block in
 *    `apps/api/src/server.ts`) must EITHER:
 *      (a) call `withGlobalJobLock(<jobName>, async () => { ... })`
 *          as the outermost await-target in its body, AND have an
 *          entry in `apps/api/src/lib/global-job-lock.ts`'s
 *          `KNOWN_JOB_IDS` map under the same `jobName`, OR
 *      (b) be listed in this script's `INTENTIONALLY_REGIONAL`
 *          allowlist with a justification + a `regionKeyColumn` that
 *          actually exists in `prisma/schema.prisma` AND is part of a
 *          `@@unique` on the same model.
 *
 *    The allowlist friction is intentional — it forces a human to
 *    write down WHY a cron is allowed to run in every region, and the
 *    `regionKeyColumn` proves the schema actually enforces the
 *    region-discriminated unique key the allowlist claims.
 *
 * 2. Job scopes.
 *    Every `KNOWN_JOB_IDS` entry in `apps/api/src/lib/global-job-lock.ts` must
 *    declare `spec('<id>', 'global' | 'region', '<reason>'[, '<partitionedBy>'])`.
 *    A `global` job runs only in `PRIMARY_REGION` while a mesh is active, so an
 *    entry with no scope would silently run in every region — which is how the
 *    2026-12-01 v2.7.0 deploy re-sent 20 lifecycle emails from EU. A `region`
 *    job must name the `HOME_REGION_PARTITIONED` fn that proves its partition.
 *
 * 3. Schema-level uniques registry.
 *    Every `@unique` / `@@unique` in `prisma/schema.prisma` must be
 *    categorised in `ACCEPTED_UNIQUE_KEYS` below. New uniques fail
 *    the check until a human classifies them as one of:
 *      - `random_secret`         — random UUID/hash, collision
 *                                   impossible (api_keys.keyHash,
 *                                   sessions.token, invite_links.token)
 *      - `external_global_id`    — provider-assigned global id with a
 *                                   single ingest path (Stripe
 *                                   subscription/customer/payment ids,
 *                                   Twilio/ElevenLabs ids)
 *      - `request_scoped`        — written by user/webhook request
 *                                   handlers only; conflict possible
 *                                   on cross-region retry but rare
 *                                   enough to handle with idempotency
 *                                   work rather than leader election
 *                                   (acknowledged today, scheduled for
 *                                   a follow-up PR)
 *      - `single_tenant_upsert`  — per-workspace/per-project key
 *                                   written via `prisma.X.upsert` keyed
 *                                   on the same column from a single
 *                                   user-pinned request path
 *      - `cron_locked`           — written by an in-process cron that
 *                                   IS wrapped in `withGlobalJobLock`;
 *                                   must reference a `KNOWN_JOB_IDS`
 *                                   entry
 *      - `cron_regional`         — written by an in-process cron that
 *                                   is intentionally regional; must
 *                                   reference an `INTENTIONALLY_REGIONAL`
 *                                   entry whose `regionKeyColumn` is
 *                                   part of this unique key
 *      - `cron_home_partitioned` — written by an in-process cron that
 *                                   runs lock-free in every region but
 *                                   filters its writes to the current
 *                                   region's home workspaces
 *                                   (`homeRegionWorkspaceWhere()`), so
 *                                   the per-region write sets are
 *                                   disjoint; must reference a
 *                                   `HOME_REGION_PARTITIONED` entry
 *
 * Usage
 * -----
 *   bun scripts/check-multiregion-cron-locks.ts
 *   bun scripts/check-multiregion-cron-locks.ts --quiet
 *
 * Exit code 0 on pass, 1 on any violation.
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import ts from 'typescript'

const REPO_ROOT = resolve(import.meta.dir, '..')
const SCHEMA_PATH = join(REPO_ROOT, 'prisma/schema.prisma')
const JOBS_DIR = join(REPO_ROOT, 'apps/api/src/jobs')
const SERVER_PATH = join(REPO_ROOT, 'apps/api/src/server.ts')
const STORAGE_SERVICE_PATH = join(
  REPO_ROOT,
  'apps/api/src/services/storage.service.ts',
)
const ANALYTICS_DIGEST_PATH = join(
  REPO_ROOT,
  'apps/api/src/lib/analytics-digest-collector.ts',
)
const ABUSE_CHECK_JOB_PATH = join(
  REPO_ROOT,
  'apps/api/src/lib/abuse-check-job.ts',
)
const GLOBAL_JOB_LOCK_PATH = join(
  REPO_ROOT,
  'apps/api/src/lib/global-job-lock.ts',
)

// ===========================================================================
// Allowlists (human-curated; the whole point of this script is the friction
// of adding to them).
// ===========================================================================

interface IntentionallyRegional {
  /** Exported function name that contains the cron body. */
  fn: string
  /** Source file relative to repo root, for error messages. */
  file: string
  /** Why this cron is allowed to run in every region. */
  reason: string
  /**
   * `<table>.<column>` reference; the column must exist in
   * `prisma/schema.prisma` AND be part of a `@@unique` on the same
   * model. Asserted in `checkIntentionallyRegionalSchema()`.
   */
  regionKeyColumn: string
}

const INTENTIONALLY_REGIONAL: IntentionallyRegional[] = [
  {
    fn: 'generateDigest',
    file: 'apps/api/src/lib/analytics-digest-collector.ts',
    reason:
      'Scheduled daily run is pinned to the main region (`shouldScheduleDigest()` => REGION_ID === us-ashburn-1 or unset for dev), so in steady state only one region writes. `region` stays in the unique key (do not wrap in withGlobalJobLock) as a defense-in-depth backstop: the manual admin trigger (POST /analytics/ai-digest/generate) can invoke generateDigest from any region, and the per-region key keeps such a write off the main row instead of poisoning the apply worker. See the MAIN_REGION_ID comment in analytics-digest-collector.ts.',
    regionKeyColumn: 'analytics_digests.region',
  },
]

interface HomeRegionPartitioned {
  /** Exported function name that contains the cron body. */
  fn: string
  /** Source file relative to repo root, for error messages. */
  file: string
  /** Why this cron is allowed to run lock-free in every region. */
  reason: string
  /**
   * `<table>.<column>` proving the partition key exists in the schema.
   *
   * Unlike `INTENTIONALLY_REGIONAL.regionKeyColumn`, this column need NOT be
   * part of the *written* table's unique key. Safety here comes from the
   * cron's runtime home-region filter (`homeRegionWorkspaceWhere()`) making
   * each region's write set DISJOINT — no two regions ever touch the same
   * row — rather than from a region column embedded in the unique key. The
   * column must still exist so a schema rename can't silently orphan the
   * partitioning contract; it is typically `Workspace.homeRegion`, the same
   * ownership column the home-region write router keys on.
   */
  partitionKeyColumn: string
}

/**
 * Crons that run in every region but are safe *without* a global lock because
 * they filter their writes to the workspaces the current region is the single
 * home-writer for. This is the wallet single-writer model: each region owns a
 * disjoint slice of `usage_wallets` (the table is excluded from
 * `shogo_all_pub`), so a lock-free per-region refill can never collide with a
 * peer on the non-region-scoped `usage_wallets.workspaceId` unique.
 */
const HOME_REGION_PARTITIONED: HomeRegionPartitioned[] = [
  {
    fn: 'runExpireSignupCredits',
    file: 'apps/api/src/jobs/expire-signup-credits.ts',
    reason:
      'Each region settles only the expired signup Shogo credit grants (shogo_credit_grants) on workspaces it owns, via homeWorkspaceIds() inside expireSignupCredits(). Grants are published (every region holds a copy) but have one writer per workspace — its home region — so a global lock would serialize peers while one region settled a grant against its peer-owned copy, which last_update_wins cannot merge.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runCreditsResetNotify',
    file: 'apps/api/src/jobs/credits-reset-notify.ts',
    reason:
      'Each region reads and clears capNotifyPendingAt only on usage_wallets it owns, via homeWorkspaceIds(); the flags live on a table that is never replicated, so a lock would just serialize peers over rows they cannot see.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runAgentScheduleDispatch',
    file: 'apps/api/src/jobs/run-agent-schedule-dispatch.ts',
    reason:
      'Each region dispatches only AgentSchedule rows whose workspace is owned by that region via homeRegionWorkspaceWhere(); this keeps schedule claims, next-run advancement, and workspace-runtime turns in the workspace home region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runEventDeliveryDispatch',
    file: 'apps/api/src/jobs/run-event-delivery-dispatch.ts',
    reason:
      'Each region dispatches only EventDelivery rows whose subscription workspace is owned by that region via homeRegionWorkspaceWhere(); this keeps delivery claims, retries, and target-side writes in the workspace home region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runAgentTaskDispatch',
    file: 'apps/api/src/jobs/run-agent-task-dispatch.ts',
    reason:
      'Each region dispatches only AgentTask rows whose workspace is owned by that region via homeRegionWorkspaceWhere(); this keeps queued claims, stale-lease updates, and runtime writes in the workspace home region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runStorageUsageBill',
    file: 'apps/api/src/jobs/storage-usage-bill.ts',
    reason:
      'storage_usage_daily is region-local and each pass measures only the workspaces this region homes, so both the read set and the wallet debit are already home-partitioned via homeRegionWorkspaceWhere(). A global lock would let one region bill days it cannot see (SHO-345); claimRegionPeriod only de-dupes pods inside the region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runChatQueueDrain',
    file: 'apps/api/src/jobs/run-chat-queue-drain.ts',
    reason:
      'chat_queued_messages replicates and its pending→dispatching claim is a local conditional UPDATE, so two regions could both claim a row and insert the same chat_messages.id (insert_exists stopped replication on 2026-10-01). The dispatcher (dispatchNext, resetStuckDispatching, dispatchPendingSessions) only acts on sessions whose project or workspace is homed in this region via homeRegionWorkspaceWhere(), so each region drains a disjoint slice and every turn starts in its home region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runChannelScheduler',
    file: 'apps/api/src/jobs/run-channel-workers.ts',
    reason:
      'Scheduled messages and reminders replicate, and `withGlobalJobLock` is a per-database advisory lock that does not coordinate across regions. sendDueScheduledMessages restricts to conversations whose workspace is homed here (homeRegionWorkspaceWhere) and fireDueReminders to home workspace ids (homeWorkspaceIds), so only the home region posts the `scheduled:<id>` message (seq + clientMsgId uniques) or fires the reminder. The per-region lock only de-duplicates pods within a region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runChannelEmailDigest',
    file: 'apps/api/src/jobs/run-channel-workers.ts',
    reason:
      'chat_user_settings replicates. runDigestPass only considers people in workspaces homed here (homeWorkspaceIds) and claims each row with a conditional lastDigestAt update, so each digest is emailed once, by the home region. The per-region lock only de-duplicates pods within a region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runChannelIndexer',
    file: 'apps/api/src/jobs/run-channel-workers.ts',
    reason:
      'conversation_message_embeddings and conversation_attachment_chunks replicate. indexPendingMessages, chunkPendingAttachments and embedPendingChunks only touch conversations whose workspace is homed here (homeRegionWorkspaceWhere), so each message or file is indexed by one region and the messageId unique never collides across regions. The per-region lock only de-duplicates pods within a region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runPublishedUsageCollect',
    file: 'apps/api/src/jobs/published-usage.ts',
    reason:
      'Each region samples only published environments whose project workspace is homed here (homeRegionWorkspaceWhere()); published traffic is pinned to the home region, so only that region can see the real replica count. The write set is therefore disjoint per (environmentId,minute) and the replicated unique never collides across regions. The region-local advisory lock plus the per-region-minute `published-usage-collect:last-claimed:<REGION_ID>` PlatformSetting claim only de-duplicate the pods inside one region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runPublishedUsageBill',
    file: 'apps/api/src/jobs/published-usage.ts',
    reason:
      'Each region bills and stamps billedAt only on the PublishedUsageMinute rows of environments it collected, i.e. workspaces homed here (homeRegionWorkspaceWhere()). The two regions read disjoint row sets, so the hourly charge cannot be applied twice for one row even though both regions tick.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runDeadAgentReplySweep',
    file: 'apps/api/src/jobs/run-chat-sweep.ts',
    reason:
      'Reports and conversation_messages replicate. sweepDeadAgentReplies only reads and settles replies whose conversation workspace is homed here (homeRegionWorkspaceWhere()) and never touches a machine workspace, so each region settles its own slice. The advisory lock and the per-region-period claim only de-duplicate pods within a region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runGrantMonthlyRefill',
    file: 'apps/api/src/jobs/grant-monthly-refill.ts',
    reason:
      'Each region refills only the workspaces it is the home-writer for (homeRegionWorkspaceWhere(): workspace.homeRegion === REGION_ID, plus null-homeRegion rows on the primary — the same ownership rule the home-region write router uses). usage_wallets is deliberately excluded from shogo_all_pub (see k8s/cnpg/logical-replication/exclude-region-local-tables.sql), so a wallet exists only in its home region; partitioning keeps every region\'s write set disjoint, which is exactly the guarantee the removed global lock used to provide. All request/webhook wallet writes are home-routed by the billing service (routeWalletProvision / consumeUsage), and the lazy first-call refill inside consumeUsage is home-routed too, so workspace.homeRegion is the sole writer-identity for usage_wallets.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runDiskAddonDaily',
    file: 'apps/api/src/jobs/disk-addon-daily.ts',
    reason:
      'Each region meters only the workspaces it is the home-writer for (homeRegionWorkspaceWhere()). Both rows it writes — the usage_wallets debit and the Workspace.diskAddonBilledThrough watermark — are home-region rows (usage_wallets is excluded from shogo_all_pub), so the per-region write sets are disjoint and a global lock would only serialize peers over rows they cannot see. claimRegionPeriod de-duplicates the pods inside one region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'recalculateAllStorageUsage',
    file: 'apps/api/src/services/storage.service.ts',
    reason:
      'measureStorageForWorkspaces() applies homeRegionWorkspaceWhere(), so each pass measures and upserts storage_usage/storage_usage_daily rows only for workspaces this region homes — and both tables are region-local (excluded from shogo_all_pub). The freshness gate reads this region\'s own slice, so a peer\'s pass says nothing about ours. The advisory lock only stops two pods in one region measuring at once.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runMailSender',
    file: 'apps/api/src/jobs/run-channel-workers.ts',
    reason:
      'sendDueMail and wakeSnoozedThreads both filter on `mailbox: { workspace: homeRegionWorkspaceWhere() }`, so a scheduled send or a snooze wake is only ever performed by the workspace home region; mail_messages replicates, and the claim is a local conditional UPDATE. The advisory lock only serialises the pods inside one region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runMailSync',
    file: 'apps/api/src/jobs/run-channel-workers.ts',
    reason:
      'recheckPendingDomains filters on `workspace: homeRegionWorkspaceWhere()` and syncDueAccounts on `mailbox: { workspace: homeRegionWorkspaceWhere() }`, so each domain recheck and each IMAP pull runs in the workspace home region only; the rows they write (mail_domains, mail_accounts, mail_messages) replicate. The advisory lock only serialises the pods inside one region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
  {
    fn: 'runVmUsageBill',
    file: 'apps/api/src/jobs/vm-usage-bill.ts',
    reason:
      'runVmUsageBill keeps only the pending vm_usage_hours rows whose workspaceId is in homeWorkspaceIds(), so no region consumes usage for a workspace another region bills — the wallet is home-region state. claimRegionPeriod plus the advisory lock only de-duplicate the pods inside one region.',
    partitionKeyColumn: 'Workspace.homeRegion',
  },
]

interface UniqueKeyRule {
  /** `<model>.<col>` or `<model>.(col1,col2,…)` (composite). Sorted alpha for composites. */
  key: string
  category:
    | 'random_secret'
    | 'external_global_id'
    | 'request_scoped'
    | 'single_tenant_upsert'
    | 'cron_locked'
    | 'cron_regional'
    | 'cron_home_partitioned'
  /** One-line justification. */
  reason: string
  /**
   * For `cron_locked`: which `KNOWN_JOB_IDS` entry writes this row.
   * For `cron_regional`: which `INTENTIONALLY_REGIONAL.fn` writes it.
   * For `cron_home_partitioned`: which `HOME_REGION_PARTITIONED.fn` writes it.
   * Unused for other categories.
   */
  writer?: string
}

const ACCEPTED_UNIQUE_KEYS: UniqueKeyRule[] = [
  // --- trial linked identity (SHO-693) ------------------------------------
  {
    key: 'AccountNetworkSighting.(deviceId,ipPrefix,userId)',
    category: 'single_tenant_upsert',
    reason:
      'One sighting per network per account, written by the sign-up / sign-in / checkout request that saw it (and by the primary-region-only replay backfill). Each write is a find-then-create/update for a single user on their own request path, so the two regions never write the same row; the unique key only stops that path recording the same network twice.',
  },
  // --- project object storage (SHO-491) -----------------------------------
  {
    key: 'ProjectBucketObject.(key,projectId,visibility)',
    category: 'single_tenant_upsert',
    reason:
      'One object per key per visibility per project, written by `prisma.projectBucketObject.upsert` on this key from the upload-complete route; a project lives in one workspace and only requests pinned to that project write it, so the two regions never write the same row.',
  },
  // --- native release (SHO-323) -------------------------------------------
  {
    key: 'NativeApp.projectId',
    category: 'single_tenant_upsert',
    reason:
      'One Expo project per Shogo project, created by `ensureNativeApp` which upserts on this key; a project lives in one workspace and its releases are created in that workspace home region.',
  },
  {
    key: 'NativeApp.easAppId',
    category: 'external_global_id',
    reason:
      'Expo assigns the EAS app id and it is globally unique per Expo project; null for a row whose `createApp` has not succeeded yet, and only the row that called `createApp` writes it.',
  },
  {
    key: 'NativeAppCredential.(kind,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'One credential per kind per workspace, written by the settings route and upserted; the workspace is homed to one region, so the two writes cannot cross regions.',
  },
  {
    key: 'NativeRelease.workflowRunId',
    category: 'external_global_id',
    reason:
      'EAS assigns the workflow run id and it identifies exactly one run; it is written once, by the API that created the run, right after `createWorkflowRun` returns.',
  },
  {
    key: 'NativeBuild.easBuildId',
    category: 'external_global_id',
    reason:
      'EAS assigns the build id. It is the join key a redelivered webhook lands on, which is exactly why it is unique: two rows for one build would charge twice.',
  },
  {
    key: 'NativeUsageMonth.(month,nativeAppId)',
    category: 'cron_locked',
    reason:
      'One Updates-MAU row per app per month, written only by the `native-update-monthly` sweep, which runs under `withGlobalJobLock` so exactly one region bills a given month.',
    writer: 'native-update-monthly',
  },
  // --- signup risk / free trial (added with the signup credit rollout) ----
  {
    key: 'SignupRiskAssessment.userId',
    category: 'request_scoped',
    reason:
      'One assessment per new user, written by the signup hook and re-scored by the email-verification hook for that same user; the two requests are sequential and the user is homed to one region.',
  },
  {
    key: 'TrialRedemption.workspaceId',
    category: 'single_tenant_upsert',
    reason:
      'One trial record per workspace; checkout and subscription webhooks for a workspace are routed to that workspace home region and upsert the same row.',
  },
  {
    key: 'TrialRedemption.cardFingerprint',
    category: 'external_global_id',
    reason:
      'Stripe assigns the card fingerprint and it is globally stable per card. The dedupe check is racy only if the same card starts two trials in two regions within the same second; the second is still cancelled by the subscription webhook path.',
  },
  {
    key: 'ShogoCreditGrant.(source,sourceRef)',
    category: 'request_scoped',
    reason:
      'SHO-572, corrected by SHO-639: the ref embeds the workspace id (`signup:<workspaceId>:stage1`, a LinkedIn share ref), so a duplicate key can only ever collide inside one workspace\'s own grants — never across tenants. Every writer now goes to the workspace\'s home region (signup, verification, admin approve/revoke and ban forward through `POST /api/internal/shogo-credit`; debits are home-routed inside the billing transaction that already home-routed the wallet), and `grantShogoCredit` refuses to run outside it, so two regions cannot race the same key at all. Within the home region a repeat insert hits the unique index and `grantShogoCredit` treats it as the same grant (P2002 → existing row) instead of a second payout.',
  },
  // --- random secrets / cryptographically-unique tokens --------------------
  {
    key: 'User.email',
    category: 'request_scoped',
    reason:
      'Better Auth signup writes from one geo-routed region per user; cross-region duplicate signup requires a race during failover. P2 — fix is idempotent signup hook, not leader election.',
  },
  {
    key: 'Session.token',
    category: 'random_secret',
    reason: 'Random session token; collision astronomically improbable.',
  },
  {
    key: 'AgentWake.(agentRef,triggerMessageId)',
    category: 'request_scoped',
    reason:
      'One queued wake per (trigger message, agent): written by the message-post, card-move and chained-hand-off paths in the region serving that conversation. A cross-region duplicate would only queue the same wake twice, which the drain runs serially anyway — dedupe, not leader election.',
  },
  {
    key: 'HuddleWake.(huddleId,itemId)',
    category: 'request_scoped',
    reason:
      'One agent turn per (huddle, transcript item): inserted by the API pod that stored that final, in the region holding the huddle. It is the replay guard, not a lock — a cross-region duplicate would already be stopped by the Huddle.lastWakeAt compare-and-set that runs first, and a lost duplicate only means one wake did not happen.',
  },
  {
    key: 'DeviceVersionEvent.(deviceId,region,version)',
    category: 'request_scoped',
    reason:
      '`region` is part of the unique key, so two regions can never mint the same key: the row written in US is (us-ashburn-1, device, version) and the one in EU is (eu-*, device, version). A peer\'s row is a second tag for the same (device, version) rather than a conflict, and the analytics reader collapses tags through a `Set` (analytics.service.ts adoption series). Before 2026-10-22 the key was (deviceId, version) — an insert/insert there aborts the apply worker, which is exactly what took `sub_from_us` down (SHO-142) and why this is no longer "a conflict is deduped by the unique index".',
  },
  {
    key: 'DeviceActiveDay.(day,deviceId,region)',
    category: 'request_scoped',
    reason:
      '`region` is part of the unique key, so two regions can never mint the same key: a device active in US writes (us-ashburn-1, device, day) and the same device active again from EU writes (eu-*, device, day). A peer row is a second tag for the same (device, day) rather than a conflict, and the analytics reader collapses tags per (device, day), keeping the newest `lastSeenAt` (analytics.service.ts getDeviceActivityTimeseries). Written from the same request paths that gate DeviceVersionEvent — heartbeat proxy touch, resolveApiKey and mint.',
  },
  {
    key: 'Huddle.roomName',
    category: 'random_secret',
    reason: 'LiveKit room name embeds the huddle row\'s random UUID (hd_<workspaceId>_<huddleId>); collision astronomically improbable.',
  },
  {
    key: 'Huddle.activeKey',
    category: 'request_scoped',
    reason:
      'One live huddle per conversation, written by the join/leave request in the workspace\'s home region (LiveKit webhooks forward there via routeToHomeRegion); a cross-region race needs a failover mid-join.',
  },
  {
    key: 'Huddle.linkToken',
    category: 'random_secret',
    reason: 'Random secret in the shareable join link; collision astronomically improbable.',
  },
  {
    key: 'HuddleInvite.(huddleId,userId)',
    category: 'single_tenant_upsert',
    reason:
      'One invite per (huddle, person), upserted by the invite/ring request in the workspace\'s home region; a re-invite just resets the status on the same row.',
  },
  {
    key: 'Account.(accountId,providerId)',
    category: 'request_scoped',
    reason:
      'OAuth link via Better Auth; rare cross-region race during failover.',
  },
  {
    key: 'Workspace.slug',
    category: 'request_scoped',
    reason:
      'Workspace slug from createPersonalWorkspace/createPaidWorkspace, single-source per workspace creation; suffix uses deterministic user prefix or nanoid.',
  },
  {
    key: 'Workspace.personalOwnerId',
    category: 'request_scoped',
    reason:
      'One Personal per account, written by createPersonalWorkspace in the signup hook and claimed at pairing; both are single-request paths for a user homed to one region, so a cross-region conflict needs idempotency work rather than leader election (SHO-285).',
  },
  {
    key: 'WorkspaceAgentProfile.workspaceId',
    category: 'single_tenant_upsert',
    reason:
      'One profile belongs to one workspace; personal signup creation and runtime profile updates are scoped to that workspace and use an upsert.',
  },
  {
    key: 'WorkspaceEvent.(dedupeKey,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'workspace-events.ts deduplicates one emitted event key per workspace before creating the append-only event row and its deliveries.',
  },
  {
    key: 'SocialRelayedEvent.dedupeKey',
    category: 'external_global_id',
    reason:
      '`zernio:<provider event id>` is assigned by Zernio and is the same string on every region; the webhook ingress writes it once and a provider retry re-reads that row instead of inserting.',
  },
  {
    key: 'SocialAutomation.zernioResourceId',
    category: 'external_global_id',
    reason:
      'Zernio assigns a comment-automation id (or a workflow id) globally and echoes it on every `workflow.run.*` webhook, so the row the relay records on create and the row the run webhook resolves are the same one; ownership is still checked against the row\'s workspaceId before any write.',
  },
  {
    key: 'SocialAutomationRun.zernioExecutionId',
    category: 'external_global_id',
    reason:
      'One provider execution has one id on every region, so a redelivered run webhook updates its row instead of counting the run twice — which is what makes `automationRuns` a fact rather than a counter.',
  },
  {
    key: 'SocialConversation.zernioConversationId',
    category: 'external_global_id',
    reason:
      'Zernio assigns the conversation id globally and echoes the same value on every webhook and every list sweep, so both ends of the relay upsert one row instead of racing an insert; ownership is still checked against the row\'s workspaceId before any write.',
  },
  {
    key: 'SocialMessage.zernioMessageId',
    category: 'external_global_id',
    reason:
      'The provider message id is global and is the same on the webhook, the retried delivery and the REST sweep — which is exactly what makes ingestion idempotent across them.',
  },
  {
    key: 'SocialComment.zernioCommentId',
    category: 'external_global_id',
    reason:
      'Zernio assigns the comment id globally and repeats it on the webhook echo, the comment listing and the reply response, so those three converge on one row.',
  },
  {
    key: 'EventSubscription.composioTriggerId',
    category: 'external_global_id',
    reason:
      'The Composio provider assigns this globally unique trigger id; subscription creation and webhook reconciliation reuse that external id.',
  },
  {
    key: 'AppInstallGrant.installId',
    category: 'single_tenant_upsert',
    reason:
      'One marketplace install has one grant; consent, version updates, and revocation address the grant by its install id.',
  },
  {
    key: 'EventDelivery.(eventId,subscriptionId)',
    category: 'request_scoped',
    reason:
      'workspace-events.ts creates at most one delivery for each emitted event/subscription pair and treats a concurrent duplicate as an idempotent race.',
  },
  {
    key: 'Project.publishedSubdomain',
    category: 'request_scoped',
    reason:
      'Publish flow pre-checks then updates; cross-region race possible during failover, P2 follow-up.',
  },
  {
    key: 'CustomDomain.hostname',
    category: 'request_scoped',
    reason:
      'Written by the user-initiated POST /api/projects/:id/domains handler (publish.ts); a globally-unique hostname can only collide if two users add the same domain in different regions during failover, which CF custom-hostname registration would also reject. P2 — idempotent add, not leader election.',
  },
  {
    key: 'AgentConfig.projectId',
    category: 'single_tenant_upsert',
    reason:
      'Per-project upsert keyed on `projectId`; PATCH heartbeat-settings request from one region.',
  },
  {
    key: 'WorkspaceModelVisibility.(modelId,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'workspace-models.service.ts setAllowedModelIds deletes+recreates a workspace\'s allowlist in one transaction from an owner/admin PUT request; per-workspace, not a global/cron writer.',
  },
  {
    key: 'AccessPolicy.(subjectId,subjectType,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'One policy per subject per workspace, upserted by access-policy.service.ts from an owner/admin PUT in the workspace home region; a cross-region duplicate needs a failover mid-write and the upsert is idempotent.',
  },
  {
    key: 'GitHubConnection.projectId',
    category: 'single_tenant_upsert',
    reason: 'github.service.ts:309 upserts on projectId from a user request.',
  },
  {
    key: 'IntegrationCredentialPolicy.(projectId,provider)',
    category: 'single_tenant_upsert',
    reason: 'integration-credentials/store.ts savePolicy upserts one per-project row from a user PUT request.',
  },
  {
    key: 'UserIntegrationConnection.(provider,userId)',
    category: 'single_tenant_upsert',
    reason: 'integration-credentials/store.ts savePersonalConnection upserts the user\'s own row from their OAuth callback or a token refresh.',
  },
  {
    key: 'UserIdentityLink.(externalId,source,userId)',
    category: 'single_tenant_upsert',
    reason: 'identity-links.ts linkIdentity upserts the user\'s own link when they connect an account or the status route runs a Composio who-am-I for them.',
  },
  {
    key: 'UserIntegrationGrant.(projectId,provider,userId)',
    category: 'single_tenant_upsert',
    reason: 'integration-credentials/store.ts grantAccess upserts the user\'s own consent row from their consent POST, OAuth callback, or per-agent settings PUT.',
  },
  {
    key: 'UserIntegrationWorkspaceGrant.(provider,userId,workspaceId)',
    category: 'single_tenant_upsert',
    reason: 'integration-credentials/store.ts setWorkspaceGrant upserts the user\'s own workspace consent row from their consent POST or /api/workspaces/:workspaceId/integrations settings PUT.',
  },
  {
    key: 'StarredProject.(projectId,userId)',
    category: 'request_scoped',
    reason:
      'Mobile star-toggle; double-tap during failover is the race window. P2 — needs idempotent upsert in the route.',
  },
  {
    key: 'MobilePushSubscription.pushToken',
    category: 'single_tenant_upsert',
    reason:
      'The authenticated mobile registration route upserts one globally unique Expo token and transfers ownership when a signed-in account re-registers the same device.',
  },
  {
    key: 'AppInstall.deviceId',
    category: 'single_tenant_upsert',
    reason:
      'The authenticated mobile heartbeat upserts one client-generated install UUID and transfers ownership when a signed-in account reports the same install.',
  },
  {
    key: 'BillingAccount.workspaceId',
    category: 'single_tenant_upsert',
    reason: 'billing.service.ts:900 upserts on workspaceId from Stripe flow.',
  },
  {
    key: 'InviteLink.token',
    category: 'random_secret',
    reason: 'Random UUID; collision impossible in practice.',
  },
  {
    key: 'SlackWorkspaceInstallation.workspaceId',
    category: 'request_scoped',
    reason:
      'slack-agent.ts OAuth callback upserts keyed on slackTeamId (the Slack-assigned id), not workspaceId; a collision on this secondary unique would need the same Shogo workspace installing two different Slack teams concurrently during failover. P2 — rare, not a cron/leader-election writer.',
  },
  {
    key: 'SlackWorkspaceInstallation.slackTeamId',
    category: 'single_tenant_upsert',
    reason:
      'slack-agent.ts OAuth callback: `prisma.slackWorkspaceInstallation.upsert({ where: { slackTeamId: oauth.team.id } })` from a single user-initiated install request.',
  },
  {
    key: 'SlackUserLink.(slackTeamId,slackUserId)',
    category: 'single_tenant_upsert',
    reason:
      'slack-agent.ts account-link callback: `prisma.slackUserLink.upsert({ where: { slackTeamId_slackUserId: {...} } })` from a single user-initiated link request.',
  },
  {
    key: 'SlackChannelSettings.(slackChannelId,slackTeamId)',
    category: 'single_tenant_upsert',
    reason:
      'slack-agent.ts settings/interactivity handler: `prisma.slackChannelSettings.upsert({ where: { slackTeamId_slackChannelId: {...} } })` from a single request-scoped settings update.',
  },
  {
    key: 'SlackProjectRoutingRule.(keyword,slackTeamId)',
    category: 'single_tenant_upsert',
    reason:
      'slack-agent.ts settings handler: `prisma.slackProjectRoutingRule.upsert({ where: { slackTeamId_keyword: {...} } })` from a single request-scoped settings update.',
  },
  {
    key: 'Subscription.stripeSubscriptionId',
    category: 'external_global_id',
    reason:
      'Stripe webhook is single-source per Stripe account; collision needs cross-region webhook redelivery.',
  },
  // --- WhatsApp Embedded Signup (SHO-463) ----------------------------------
  {
    key: 'WhatsAppNumberBinding.phoneNumberId',
    category: 'external_global_id',
    reason:
      'channels-whatsapp.ts connect-link callback: upserts a binding keyed on the Meta-assigned phone_number_id. ' +
      'The id is global and unique within Meta, assigned before the Shogo row is created. ' +
      'Two concurrent inserts for the same number would require the same user to complete two Embedded Signup ' +
      'flows for the same WABA number simultaneously — not a cron writer and not a cross-region leader-election path.',
  },
  // --- Solo Founder course (SHO-428) ---------------------------------------
  {
    key: 'CourseEnrollment.stripeCheckoutSessionId',
    category: 'external_global_id',
    reason:
      'Stripe-assigned checkout session id; the fulfillment write happens only in `checkout.session.completed`, whose one ingest path is the same as `Subscription.stripeSubscriptionId`. The unique is what makes a redelivered event land on the existing enrollment instead of installing the course twice.',
  },
  {
    key: 'CourseEnrollment.(courseId,userId)',
    category: 'single_tenant_upsert',
    reason:
      'One enrollment per user per course, upserted by `soloFounderService.enroll()`; a user is homed to one region and both writers (`checkout.session.completed` and `customer.subscription.created`) resolve to that same home.',
  },
  // --- learn.shogo.ai progress + badges -------------------------------------
  {
    key: 'LearnLessonCompletion.(courseId,lessonId,userId)',
    category: 'request_scoped',
    reason:
      "Written only by the learner's own POST /api/learn/progress (+ /progress/import, /certificate). The route inserts missing rows and treats P2002 as already-done, so a cross-region retry converges on the one row; no cron writes it.",
  },
  {
    key: 'LearnBadge.(badgeId,userId)',
    category: 'request_scoped',
    reason:
      "Awarded inside the learner's own learn request (progress, import, certificate, /me) after recomputing from their rows; insert-if-missing with P2002 ignored, so a duplicate award from a retry is a no-op. No cron writes it.",
  },
  {
    key: 'LearnReward.(courseId,userId)',
    category: 'request_scoped',
    reason:
      "Written only in the wallet workspace's home region, by `grantLearnRewardLocal`: the LinkedIn callback runs it directly when it is served there and otherwise forwards it via `POST /api/internal/shogo-credit` (`routeToHomeRegion`), so a peer region never inserts. One row per learner per course is the payout idempotency key: the second insert gets P2002 and the route reads the existing row instead of paying again. No cron touches it.",
  },
  {
    key: 'LearnReward.(courseId,linkedinMemberHash)',
    category: 'request_scoped',
    reason:
      "Same write path, same home region. One reward per LinkedIn account per course stops a second Shogo account claiming the same share; the hash is keyed on the OIDC sub and the check happens before the post is published, so a race narrows to the one row two callbacks can both read. No cron touches it.",
  },
  {
    key: 'LiveSessionMeter.sessionId',
    category: 'external_global_id',
    reason:
      'OpenAI-assigned Live session id is globally unique; session creation is the single provider-backed writer and retries upsert the same meter.',
  },
  {
    key: 'Subscription.workspaceId',
    category: 'single_tenant_upsert',
    reason: 'billing.service.ts:829 upserts on workspaceId; one webhook ingest.',
  },
  {
    key: 'UsageWallet.workspaceId',
    category: 'cron_home_partitioned',
    reason:
      'Single-writer per workspace.homeRegion. The grant refill cron is home-partitioned (runGrantMonthlyRefill via homeRegionWorkspaceWhere) and every request/webhook wallet write is home-routed by the billing service (routeWalletProvision / consumeUsage), so each region only ever upserts its own home workspaces\' wallets — the workspaceId unique never collides across regions. usage_wallets is excluded from shogo_all_pub for exactly this reason (see k8s/cnpg/logical-replication/exclude-region-local-tables.sql).',
    writer: 'runGrantMonthlyRefill',
  },
  {
    key: 'InstanceSubscription.workspaceId',
    category: 'single_tenant_upsert',
    reason:
      'instance.service.ts:68 upserts on workspaceId from Stripe webhook (single ingest).',
  },
  {
    key: 'InstanceSubscription.stripeSubscriptionId',
    category: 'external_global_id',
    reason:
      'Stripe-assigned; single webhook ingest. Same shape as Subscription.stripeSubscriptionId.',
  },
  {
    key: 'StorageUsage.workspaceId',
    category: 'cron_locked',
    reason:
      'Written by recalculateAllStorageUsage (boot + 6h cron) and only by that cron. Wrapped in withGlobalJobLock (de-dupes pods within a region) and filtered to homeRegionWorkspaceWhere() (PERF-8), so each region upserts only its own home workspaces and the workspaceId unique never collides across regions.',
    writer: 'storage-recalculate-all',
  },
  {
    key: 'StorageUsageDaily.(day,workspaceId)',
    category: 'cron_locked',
    reason:
      'Inserted only by upsertDailyRow inside recalculateAllStorageUsage, the same withGlobalJobLock-ed, homeRegionWorkspaceWhere()-filtered pass as storage_usage; the table is region-local (excluded from shogo_all_pub), so two regions can never insert the same (workspace, day).',
    writer: 'storage-recalculate-all',
  },
  {
    key: 'TaskDependency.(blockingTaskId,dependentTaskId)',
    category: 'request_scoped',
    reason: 'No runtime writers in app code today (eval/test seed only).',
  },
  {
    key: 'ComponentDefinition.implementationRef',
    category: 'request_scoped',
    reason: 'Seed/migration DDL only; no runtime writers.',
  },
  {
    key: 'Registry.name',
    category: 'request_scoped',
    reason: 'Seed/migration DDL only; no runtime writers.',
  },
  {
    key: 'LayoutTemplate.name',
    category: 'request_scoped',
    reason: 'Seed/migration DDL only; no runtime writers.',
  },
  {
    key: 'AnalyticsDigest.(date,period,region)',
    category: 'cron_regional',
    reason:
      'Scheduled daily run is pinned to the main region (us-ashburn-1) via shouldScheduleDigest(), so normally a single region writes. `region` remains in the key as a defense-in-depth backstop against the cross-region INSERT collision because the manual admin trigger can run generateDigest from any region (see INTENTIONALLY_REGIONAL entry + MAIN_REGION_ID comment in analytics-digest-collector.ts).',
    writer: 'generateDigest',
  },
  {
    key: 'SignupAttribution.userId',
    category: 'single_tenant_upsert',
    reason: 'admin.ts:744 upserts on userId from a request.',
  },
  {
    key: 'ApiKey.keyHash',
    category: 'random_secret',
    reason: 'Random key + hash; collision cryptographically impossible.',
  },
  {
    key: 'Instance.(hostname,userId,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'instances.ts upserts on (workspaceId,userId,hostname) from instance heartbeat / WS-auth; one writer per (user,instance), scoped to the registering API key.',
  },
  {
    key: 'PushSubscription.(instanceId,pushToken)',
    category: 'single_tenant_upsert',
    reason: 'remote-audit.ts:108 upserts on (instanceId,pushToken).',
  },
  {
    key: 'CreatorProfile.userId',
    category: 'request_scoped',
    reason:
      'marketplace.service.ts:241 creates; onboarding double-submit race possible. P2 follow-up.',
  },
  {
    key: 'CreatorBadge.(badgeType,creatorId)',
    category: 'request_scoped',
    reason:
      'creator-gamification.service.ts:189 creates; non-atomic check-then-create. P2 follow-up.',
  },
  // --- Abuse detection (SHO-459) -------------------------------------------
  {
    key: 'AbuseFlag.(category,runDate,userId)',
    category: 'cron_locked',
    reason:
      'One flag per user per category per day, written only by runAbuseCheck which runs under withGlobalJobLock(abuse-check-daily); single-region scheduler (shouldScheduleAbuseCheck) pins to the main region.',
    writer: 'abuse-check-daily',
  },
  // --- Native MLM affiliate program -----------------------------------------
  {
    key: 'Affiliate.userId',
    category: 'request_scoped',
    reason:
      'affiliate.service.ts:enrollAffiliate is an opt-in user action with an idempotency early-return on findUnique({userId}); residual cross-region race during failover is P2 (caller surfaces existing row).',
  },
  {
    key: 'Affiliate.code',
    category: 'request_scoped',
    reason:
      'Caller-chosen slug at opt-in (or derived with random-suffix retry on collision); race window narrow because enrollment is an explicit user action surfaced by the mobile dashboard.',
  },
  {
    key: 'AffiliateAttribution.userId',
    category: 'request_scoped',
    reason:
      'Written exactly once by the better-auth user.create.after hook (single-region per signup) inside resolveAttributionForUser, which catches P2002 and returns the existing row.',
  },
  {
    key: 'AffiliateCommission.(affiliateId,level,stripeInvoiceId)',
    category: 'cron_locked',
    reason:
      'Written by recordCommissionsForInvoice from invoice.payment_succeeded webhook AND by runAffiliateInvoiceReconciliation cron. Both go through the same create-with-catch on P2002 path so duplicate webhook delivery or cross-region reconciliation never doubles commissions; the cron itself is lock-wrapped via affiliate-invoice-reconciliation.',
    writer: 'affiliate-invoice-reconciliation',
  },
  {
    key: 'AffiliateCommission.(affiliateId,contentRunId,source)',
    category: 'cron_locked',
    reason:
      'Content-CPM idempotency key. Written only by pollAccount (affiliate-content.service.ts) under withGlobalJobLock(poll-affiliate-content); contentRunId = the originating snapshot id (globally unique cuid), so even without the lock two rows could never collide on this key, and the lock guarantees a single regional writer per tick.',
    writer: 'poll-affiliate-content',
  },
  {
    key: 'AffiliateCommissionTier.level',
    category: 'single_tenant_upsert',
    reason:
      'Seeded by the affiliate_system migration (INSERT ON CONFLICT DO NOTHING); runtime mutations only via a future super-admin route, single ingest per change.',
  },
  {
    key: 'AffiliateSocialAccount.(handle,platform)',
    category: 'request_scoped',
    reason:
      'addSocialAccount (affiliate-content.service.ts) is an opt-in user action with a findUnique idempotency early-return and a P2002 catch; one affiliate connecting a handle at a time. Residual cross-region double-submit during failover is P2 (caller surfaces handle_taken).',
  },
  {
    key: 'AffiliatePost.(platform,providerPostId)',
    category: 'cron_locked',
    reason:
      'Upserted only by pollAccount (affiliate-content.service.ts) under withGlobalJobLock(poll-affiliate-content) via findUnique-then-create inside a $transaction; exactly one region polls a given account per tick.',
    writer: 'poll-affiliate-content',
  },
  {
    key: 'CreatorFollow.(creatorId,followerId)',
    category: 'request_scoped',
    reason:
      'creator-follow.service.ts uses createMany({ skipDuplicates: true }) inside a $transaction (INSERT ... ON CONFLICT DO NOTHING) for in-region idempotency. Residual P2: cross-region double-tap during failover still produces two inserts with different PKs but the same (followerId, creatorId). Structural fix is a deterministic id of `${followerId}_${creatorId}` so collisions resolve via PK last_update_wins instead of poisoning the apply worker.',
  },
  {
    key: 'MarketplaceListing.projectId',
    category: 'request_scoped',
    reason: 'marketplace.service.ts:270 creates per-project; rare race.',
  },
  {
    key: 'MarketplaceListing.slug',
    category: 'request_scoped',
    reason:
      'marketplace.service.ts:270 generates slug with nanoid suffix; collision astronomically improbable in practice.',
  },
  {
    key: 'MarketplaceListingVersion.(listingId,version)',
    category: 'request_scoped',
    reason:
      'marketplace.ts:667 creates on version push; local 409 on P2002, cross-region race during failover is the residual P2.',
  },
  {
    key: 'MarketplaceReview.(listingId,userId)',
    category: 'request_scoped',
    reason: 'marketplace.service.ts:464 creates; double-submit race. P2 follow-up.',
  },
  {
    key: 'VoiceProjectConfig.projectId',
    category: 'single_tenant_upsert',
    reason: 'voice.ts:1238 / :231 upsert on projectId from user requests.',
  },
  {
    key: 'ProjectAuthConfig.projectId',
    category: 'single_tenant_upsert',
    reason:
      'project-auth-config.service.ts upserts on projectId from a Studio PUT request (one project owner saving allowlist settings).',
  },
  {
    key: 'ProjectAuthSignIn.(projectId,userId)',
    category: 'request_scoped',
    reason:
      'project-auth-config.service.ts:recordSignIn writes from the better-auth after-hook on sign-in/sign-up — single user request per signin; cross-region duplicate sign-in is a narrow failover race, recordSignIn catches P2002 by upserting on the unique pair.',
  },
  {
    key: 'ChatSessionProject.(projectId,sessionId)',
    category: 'request_scoped',
    reason:
      'Written when a user attaches a project to a workspace-scoped chat session (generated chat-session-project route). One user request per attach; the unique pair just dedupes a double-attach of the same project to the same session.',
  },
  {
    key: 'ChatSession.directKey',
    category: 'request_scoped',
    reason:
      'agent-chat.service.ts:openAgentChatSession find-or-creates the one chat a person has with an agent, keyed `a:<workspaceId>:<userId>:<projectId|ws>`, from a user-pinned request; a cross-region duplicate insert is caught and resolved to the row that won the index. The boot-time agent-DM migration writes the same key for the same person and agent.',
  },
  {
    key: 'Plan.(filename,projectId)',
    category: 'single_tenant_upsert',
    reason:
      'Runtime plan mirroring upserts one plan filename within its owning project; the runtime capability is scoped to that project/workspace, so this is a single-tenant write rather than a global uniqueness race.',
  },
  {
    key: 'ProjectAttachment.(attachedProjectId,projectId)',
    category: 'single_tenant_upsert',
    reason:
      'project-attachment.service.ts:attachProjectToProject upserts on the (projectId,attachedProjectId) composite from a single Folders-panel attach request (one project owner per region); detach is deleteMany on the same pair.',
  },
  {
    key: 'VoiceCallMeter.conversationId',
    category: 'request_scoped',
    reason:
      'voice-meter.ts:146 EL/Twilio webhook dedupe; cross-region webhook redelivery race. P2 follow-up.',
  },
  {
    key: 'VoiceCallMeter.callSid',
    category: 'request_scoped',
    reason: 'Same as conversationId — Twilio side of the same webhook dedupe.',
  },
  {
    key: 'VoiceCallMeter.usageEventId',
    category: 'random_secret',
    reason: 'Internal usage-event id (UUID); collision impossible.',
  },
  {
    key: 'ProjectAgent.(name,projectId)',
    category: 'request_scoped',
    reason:
      'projectAgentSync.service.ts:384 creates on deploy sync; redeploy race. P2 follow-up.',
  },
  {
    key: 'AgentCostMetric.agentRunId',
    category: 'random_secret',
    reason:
      'agentRunId is a generated unique id per subagent run; fire-and-forget create. P2 idempotency if double-close becomes a problem.',
  },
  {
    key: 'Meeting.(recordingId,workspaceId)',
    category: 'request_scoped',
    reason:
      'Recording session id within the owner\'s workspace; meeting.service upsertRecordingDraft find-then-create retries as an update on P2002.',
  },
  {
    key: 'Meeting.shareToken',
    category: 'random_secret',
    reason: 'randomBytes(18) base64url share link token; collision impossible.',
  },
  {
    key: 'SubagentModelOverride.(agentType,projectId,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'cost-analytics.service.ts:1217 find-then-create/update keyed on the composite; admin request path.',
  },
  {
    key: 'MessageFeedback.(messageId,userId)',
    category: 'single_tenant_upsert',
    reason:
      'chat-message-feedback.ts upserts on (messageId,userId) from the authenticated caller\'s PUT /api/chat-messages/:id/feedback request; one writer (the reacting user) per row, DELETE is a deleteMany on the same pair.',
  },
  {
    key: 'LicenseKey.codeHash',
    category: 'random_secret',
    reason:
      'sha-256 of a ~119-bit random plaintext minted in license-key.service.ts:mintCode; collision cryptographically impossible.',
  },
  {
    key: 'LicenseKey.redeemedByWorkspaceId',
    category: 'request_scoped',
    reason:
      'Set atomically by the redeem route (`updateMany({ where: { codeHash, redeemedAt: null } })` claim) on a single user request; the unique is a defense-in-depth backstop against double-redeem to the same workspace.',
  },
  {
    key: 'LicenseKey.redeemedGrantId',
    category: 'request_scoped',
    reason:
      'Stamped on the redeeming key immediately after `WorkspaceGrant.create` inside the same redeem request; one-to-one with the grant we just minted.',
  },
  {
    key: 'ProxyTurn.(turnKey,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'The proxy capture path upserts one summary per workspace turn key. proxy_turns is region-local (excluded from shogo_all_pub, see k8s/cnpg/logical-replication/exclude-region-local-tables.sql), so the unique is only ever enforced against rows this region wrote; turnKey still hashes in REGION_ID, so a turn served by two regions yields one row in each.',
  },
  {
    key: 'Conversation.(slug,workspaceId)',
    category: 'request_scoped',
    reason:
      'Channel create (POST /api/workspaces/:workspaceId/conversations, path-resolved to the home region) picks a free slug; #general/#activity seeding is find-then-create with a raced-create fallback in the same region.',
  },
  {
    key: 'Board.(slug,workspaceId)',
    category: 'request_scoped',
    reason:
      'Board create (POST /api/workspaces/:workspaceId/boards or system_apply through the internal API, path-resolved to the home region) picks a free slug. No cron writer.',
  },
  {
    key: 'WorkItem.(key,workspaceId)',
    category: 'request_scoped',
    reason:
      'Card keys come from an atomic increment of Board.itemCounter inside the create transaction on the workspace home region. Trigger intake runs in the delivering region for workspaces homed there. No cron writer.',
  },
  {
    key: 'WorkItemLink.(kind,refId,workItemId)',
    category: 'request_scoped',
    reason:
      'Links are upserted by the request (message post, tool call, agent run end) that touches the card, on the workspace home region; a raced duplicate re-reads the existing row.',
  },
  {
    key: 'WorkItemSubscription.(userId,workItemId)',
    category: 'request_scoped',
    reason: 'Follow/unfollow on a card is a user request upsert on the workspace home region. No cron writer.',
  },
  {
    key: 'Conversation.(dmKey,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'DM open (POST /api/workspaces/:workspaceId/dms) is find-then-create on the deterministic participant key, re-reading on conflict; always routed to the workspace home region.',
  },
  {
    key: 'Conversation.(externalId,provider,workspaceId)',
    category: 'external_global_id',
    reason:
      'Shadow conversation for an external chat channel (Slack/Teams/Google Chat channel id). The inbound bridge upserts on this key per webhook delivery; a raced duplicate delivery re-reads the existing row. No cron writer.',
  },
  {
    key: 'ConversationDoc.conversationId',
    category: 'request_scoped',
    reason:
      'One shared doc per channel, created by the user or agent channel request after resolving the conversation; optimistic version checks handle concurrent saves, and a cross-region create race is limited to failover.',
  },
  {
    key: 'ChatInstallation.(provider,workspaceId)',
    category: 'request_scoped',
    reason:
      'chat-providers/installations.ts upsertInstallation, called from a single user-initiated OAuth callback or connect command; one install per provider per Shogo workspace. Not a cron/leader-election writer.',
  },
  {
    key: 'ChatInstallation.(externalTenantId,provider)',
    category: 'single_tenant_upsert',
    reason:
      'upsertInstallation keys on the provider-assigned tenant id (Slack team, Azure AD tenant, Google Chat space owner) from a single user-initiated install request.',
  },
  {
    key: 'ChatIdentityLink.(externalTenantId,externalUserId,provider)',
    category: 'single_tenant_upsert',
    reason:
      'chat-providers/installations.ts linkIdentity upserts on the provider user id from a single user-initiated account-link callback.',
  },
  {
    key: 'MailDomain.(domain,workspaceId)',
    category: 'single_tenant_upsert',
    reason: 'Add-domain under Mail admin routes under /api/workspaces/:workspaceId/mail (resolved to the workspace home region): find-then-create per (workspace, domain).',
  },
  {
    key: 'Mailbox.(domainId,localPart)',
    category: 'single_tenant_upsert',
    reason: 'Create-mailbox under Mail admin routes under /api/workspaces/:workspaceId/mail (resolved to the workspace home region): find-then-create per (domain, local part).',
  },
  {
    key: 'Mailbox.conversationId',
    category: 'request_scoped',
    reason: 'The conversation is created in the same request that creates the mailbox (home region), so its id is fresh.',
  },
  {
    key: 'MailThread.rootMessageId',
    category: 'request_scoped',
    reason: 'Written once when the thread root message is posted; inbound mail is forwarded to the workspace home region before it is stored (services/mail/mail-inbound.ts).',
  },
  {
    key: 'MailMessage.(mailboxId,rfcMessageId)',
    category: 'external_global_id',
    reason: 'RFC Message-IDs are globally unique by construction (ours are <uuid@domain>); inbound replays are create-or-ignore in the home region.',
  },
  {
    key: 'MailMessage.conversationMessageId',
    category: 'request_scoped',
    reason: 'Set in the same home-region request that posts the conversation message it describes.',
  },
  {
    key: 'MailSender.(address,mailboxId)',
    category: 'single_tenant_upsert',
    reason: 'Screener decision upsert under Mail admin routes under /api/workspaces/:workspaceId/mail (resolved to the workspace home region).',
  },
  {
    key: 'MailSuppression.(address,workspaceId)',
    category: 'single_tenant_upsert',
    reason: 'Upserted by the provider event handler after the event is routed to the workspace home region, or by an admin under the mail routes.',
  },
  {
    key: 'MailAccount.(address,mailboxId)',
    category: 'single_tenant_upsert',
    reason: 'Connect-account under Mail admin routes under /api/workspaces/:workspaceId/mail (resolved to the workspace home region): find-then-create per (mailbox, address).',
  },
  {
    key: 'ConversationMember.(conversationId,userId)',
    category: 'single_tenant_upsert',
    reason:
      'Join/add-member under /api/conversations/:id (resolved to the home region by resolve-workspace-id) is find-then-create per (conversation,user).',
  },
  {
    key: 'ConversationMessage.(conversationId,seq)',
    category: 'request_scoped',
    reason:
      'seq comes from an atomic Conversation.lastSeq increment; every post path (/api/conversations/:id/messages, agent-channel internal routes, activity producers) runs in the workspace home region.',
  },
  {
    key: 'ChatUserSettings.(userId,workspaceId)',
    category: 'single_tenant_upsert',
    reason: 'Per-user settings upsert under /api/workspaces/:workspaceId/chat-settings, routed to the workspace home region.',
  },
  {
    key: 'ConversationDraft.(conversationId,threadRootId,userId)',
    category: 'single_tenant_upsert',
    reason: 'The owning user upserts their own draft per composer under /api/conversations/:id (home region).',
  },
  {
    key: 'ConversationMessageEmbedding.messageId',
    category: 'cron_home_partitioned',
    reason: 'Written once per message by the embedding indexer, which only embeds messages in workspaces homed in its own region; create-or-ignore on conflict.',
    writer: 'runChannelIndexer',
  },
  {
    key: 'ConversationPin.messageId',
    category: 'single_tenant_upsert',
    reason: 'Pin toggle under /api/conversation-messages/:id/pin (home region); create-or-ignore / delete on the same message.',
  },
  {
    key: 'CustomEmoji.(name,workspaceId)',
    category: 'request_scoped',
    reason: 'Emoji upload under /api/workspaces/:workspaceId/emoji (home region) rejects a taken name.',
  },
  {
    key: 'SavedMessage.(messageId,userId)',
    category: 'single_tenant_upsert',
    reason: 'Save toggle by the saving user only under /api/conversation-messages/:id/save; create-or-ignore / delete.',
  },
  {
    key: 'ThreadSidebarPin.(threadRootId,userId)',
    category: 'single_tenant_upsert',
    reason: 'Pin toggle by the pinning user only under /api/conversation-messages/:messageId/thread-pin; create-or-ignore / delete, same shape as SavedMessage.',
  },
  {
    key: 'UserGroup.(handle,workspaceId)',
    category: 'request_scoped',
    reason: 'Group create under /api/workspaces/:workspaceId/user-groups (home region) rejects a taken handle.',
  },
  {
    key: 'UserGroupMember.(groupId,userId)',
    category: 'single_tenant_upsert',
    reason: 'Membership replace under /api/user-groups/:id (home region) is delete-then-create per (group,user).',
  },
  {
    key: 'ConversationMessage.(clientMsgId,conversationId)',
    category: 'random_secret',
    reason: 'Client-generated UUID idempotency key for sends; postMessage returns the existing row on repeat. Scheduled sends use `scheduled:<id>` and are posted only by the home region (runChannelScheduler is home-partitioned).',
  },
  {
    key: 'ConversationReaction.(emoji,messageId,userId)',
    category: 'single_tenant_upsert',
    reason:
      'Reaction toggle under /api/conversation-messages/:id/reactions by the reacting user only; create-or-ignore / deleteMany on the same triple.',
  },
  {
    key: 'ConversationVote.(messageId,optionId,userId)',
    category: 'single_tenant_upsert',
    reason:
      'Poll vote / question upvote by the voting user only; create-or-ignore / deleteMany on the same triple.',
  },
  {
    key: 'SocialProfile.(localWorkspaceId,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'One Zernio profile per (workspace, local workspace) scope, created on that scope\'s first connect under /api/workspaces/:workspaceId/social/connect (home region) and adopted by externalId if the create raced.',
  },
  {
    key: 'SocialProfile.zernioProfileId',
    category: 'external_global_id',
    reason:
      'Zernio-assigned profile id; the single create path stores it once per workspace and re-reads by externalId on a conflict.',
  },
  {
    key: 'SocialProfile.externalId',
    category: 'external_global_id',
    reason:
      'The routing key handed to Zernio is derived from the scope (ws_<workspaceId> / lws_<localWorkspaceId>), so a duplicate means the same scope created two profiles — the create path resolves it by re-reading the profile for that externalId.',
  },
  {
    key: 'SocialAccount.zernioAccountId',
    category: 'external_global_id',
    reason:
      'Zernio-assigned account id, written by connect-completion and the account sync/webhook upserts; a cross-region retry upserts the same row.',
  },
  {
    key: 'SocialAccount.(platform,username,workspaceId)',
    category: 'single_tenant_upsert',
    reason:
      'Account sync and the connect redirect upsert by zernioAccountId inside one workspace; this key only rejects a second handle collision in the same workspace.',
  },
  {
    key: 'SocialPost.idempotencyKey',
    category: 'request_scoped',
    reason:
      'SHA-256 of workspace + content + schedule + targets, written only by the composer / publish tool in the workspace\'s home region; a duplicate submit re-reads the existing post.',
  },
  {
    key: 'SocialPostTarget.(accountId,postId)',
    category: 'single_tenant_upsert',
    reason:
      'Target rows are created with their post in one insert (same home region) and only updated afterwards; the pair is unique by construction.',
  },
  {
    key: 'ChatTurnFrame.(seq,turnId)',
    category: 'request_scoped',
    reason:
      'chat-turn-journal.ts appends frame N of one turn from the request that is streaming it; the pair is the idempotency key that lets a retried append detect it already landed, and a turn streams from exactly one region.',
  },
  // --- published apps on Knative (SHO-308) ---------------------------------
  {
    key: 'PublishedEnvironment.subdomain',
    category: 'request_scoped',
    reason:
      'A published subdomain is claimed once by the publish request that owns it (routes/publish.ts claims + releases it) and the row lives in the project workspace home region; a cross-region duplicate claim is rejected by the unique and surfaced back to the user as "subdomain taken", which is the intended outcome rather than a lost write.',
  },
  {
    key: 'PublishedEnvironment.(name,projectId)',
    category: 'single_tenant_upsert',
    reason:
      'At most one production and one staging environment per project. ensureProductionEnvironment/createStagingEnvironment upsert on this exact pair from a request pinned to the project workspace home region, so the second writer of a retry updates the same row instead of creating a duplicate.',
  },
  {
    key: 'PublishedUsageMinute.(environmentId,minute)',
    category: 'cron_home_partitioned',
    reason:
      'Rows are written only by jobs/published-usage.ts, and runPublishedUsageCollect samples only environments whose workspace is homed in the writing region (homeRegionWorkspaceWhere), so the two regions write disjoint (environmentId, minute) sets — the peer never inserts a key the other one already has. Within a region the advisory lock plus the per-region PlatformSetting claim let exactly one pod write each minute. runPublishedUsageBill bills and stamps billedAt only on its own region\'s environments.',
    writer: 'runPublishedUsageCollect',
  },
  // --- workspace root secrets (SHO-384) ------------------------------------
  {
    key: 'WorkspaceRootSecret.runtimeKey',
    category: 'single_tenant_upsert',
    reason:
      'One sealed blob per runtime (`ws:<workspaceId>` or `ws:proj:<anchorProjectId>`), upserted by that runtime\'s own internal PUT. A runtime is homed to one region with its workspace, so the writer for a given key is always the same region and a retry updates the same row instead of duplicating it.',
  },
  // --- workspace compute (SHO-424) ----------------------------------------
  {
    key: 'VmUsageHour.(cause,hostId,hour,memMiB,projectId,vcpus,workspaceId)',
    category: 'request_scoped',
    reason:
      'Inserted only by the metal register heartbeat (/api/internal/metal -> lib/vm-metering/ingest.ts), and `hostId` is in the key: a metal host heartbeats to exactly one region, so in steady state only that region writes a given key and the peer never has one to collide with. The hourly biller only UPDATEs rows it already read (stamping billedAt/chargedUsd by id) and is globally locked, so it cannot insert a duplicate. Residual risk, acknowledged rather than solved: a heartbeat RETRIED into the peer region inside the replication window would insert the same tuple under a different id and halt the apply worker on this unique. The fix is to pin host->region at ingest (reject a heartbeat for a host homed elsewhere) rather than to exclude the table — these rows have to stay fleet-visible, because the biller and the admin panel read the hours of a workspace regardless of which region produced them.',
    writer: 'ingestMetalMeters',
  },
  {
    key: 'VmMeterCursor.(assignedAt,hostId,vmId)',
    category: 'request_scoped',
    reason:
      'Per-VM ingest cursor, written only by the metal register heartbeat, keyed by the same hostId that makes VmUsageHour region-disjoint. Within a region the delta is applied with a compare-and-swap on the (agentMs, appMs, idleMs) triple in the same transaction as the usage row, so two pods ingesting one host cannot both charge the same seconds; a losing insert is caught as P2002 and treated as the peer having got there first. Same residual as VmUsageHour: a heartbeat retried across regions inside the replication window could collide. Excluding this table (the proxy_turns precedent for host-local state) is the escape hatch if that ever bites, but exclusion would re-bill a whole VM lifetime if a host were rehomed, so it stays published.',
    writer: 'ingestMetalMeters',
  },
]

// ===========================================================================
// Schema parser — just enough to enumerate model fields and @unique markers.
// ===========================================================================

interface SchemaUnique {
  /** Canonical `<Model>.<col>` or `<Model>.(col1,col2,…)` key. */
  key: string
  model: string
  /** Columns participating in the unique. Sorted alpha. */
  columns: string[]
}

interface SchemaModel {
  name: string
  /** Field name -> raw type string. */
  fields: Map<string, string>
  uniques: SchemaUnique[]
}

function parseSchema(path: string): Map<string, SchemaModel> {
  const src = readFileSync(path, 'utf-8')
  const lines = src.split('\n')
  const models = new Map<string, SchemaModel>()
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const modelMatch = /^\s*model\s+(\w+)\s*\{/.exec(line)
    if (!modelMatch) {
      i++
      continue
    }
    const name = modelMatch[1]
    const fields = new Map<string, string>()
    const uniques: SchemaUnique[] = []
    i++
    while (i < lines.length && !/^\s*\}/.test(lines[i])) {
      // Strip comments before further inspection so a `// ... @unique ...`
      // comment doesn't false-match.
      const raw = lines[i]
      const trimmed = raw.replace(/\/\/.*$/, '').trim()
      i++
      if (!trimmed) continue

      // @@unique([a, b, c])
      const blockMatch = /^@@unique\s*\(\s*\[\s*([^\]]+)\s*\]\s*\)/.exec(
        trimmed,
      )
      if (blockMatch) {
        const cols = blockMatch[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        const sorted = [...cols].sort()
        const key =
          sorted.length === 1
            ? `${name}.${sorted[0]}`
            : `${name}.(${sorted.join(',')})`
        uniques.push({ key, model: name, columns: sorted })
        continue
      }

      // Skip other @@ block attributes.
      if (trimmed.startsWith('@@')) continue
      // Skip relation-only field lines / etc.

      // field def: `name  Type @attrs...`
      const fieldMatch = /^(\w+)\s+(\S+)(.*)$/.exec(trimmed)
      if (!fieldMatch) continue
      const fieldName = fieldMatch[1]
      const fieldType = fieldMatch[2]
      const rest = fieldMatch[3]
      fields.set(fieldName, fieldType)
      // @unique on the field itself
      if (/\B@unique\b/.test(rest)) {
        const sorted = [fieldName]
        uniques.push({
          key: `${name}.${sorted[0]}`,
          model: name,
          columns: sorted,
        })
      }
    }
    models.set(name, { name, fields, uniques })
  }
  return models
}

// Map model name -> db table name. Falls back to the model name if no @@map.
function buildModelToTable(path: string): Map<string, string> {
  const src = readFileSync(path, 'utf-8')
  const mapping = new Map<string, string>()
  const modelRe = /^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm
  let m: RegExpExecArray | null
  while ((m = modelRe.exec(src))) {
    const name = m[1]
    const body = m[2]
    const mapMatch = /@@map\(\s*"([^"]+)"\s*\)/.exec(body)
    mapping.set(name, mapMatch ? mapMatch[1] : name)
  }
  return mapping
}

// ===========================================================================
// AST walkers
// ===========================================================================

function loadSourceFile(path: string): ts.SourceFile {
  return ts.createSourceFile(
    path,
    readFileSync(path, 'utf-8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
}

interface CronEntry {
  /** Exported function name (e.g. `runGrantMonthlyRefill`). */
  fn: string
  /** Repo-relative file path. */
  file: string
  /** Line number (1-based) of the function declaration, for error msgs. */
  line: number
  node: ts.FunctionDeclaration | ts.VariableDeclaration
}

/**
 * Enumerate every exported async function declared in
 * `apps/api/src/jobs/*.ts` whose name starts with `run` followed by
 * an upper-case letter (the project's cron-entrypoint convention) and
 * the two storage/analytics functions explicitly invoked from
 * `server.ts`'s cron startup blocks.
 */
function enumerateCronEntries(): CronEntry[] {
  const entries: CronEntry[] = []

  // Jobs directory: every `export async function run<Foo>(...)`.
  const jobFiles = walkDir(JOBS_DIR).filter(
    (f) => f.endsWith('.ts') && !f.includes('__tests__'),
  )
  for (const file of jobFiles) {
    const sf = loadSourceFile(file)
    ts.forEachChild(sf, (node) => {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        /^run[A-Z]/.test(node.name.text)
      ) {
        entries.push({
          fn: node.name.text,
          // Normalise to forward slashes so the equality check against
          // the INTENTIONALLY_REGIONAL allowlist (which is hand-written
          // with POSIX paths) passes on Windows, where `relative()`
          // emits `apps\api\...` and would otherwise compare unequal
          // to `apps/api/...`.
          file: relative(REPO_ROOT, file).replace(/\\/g, '/'),
          line:
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          node,
        })
      }
    })
  }

  // Two additional cron bodies invoked directly from server.ts's
  // setInterval startup (not in the jobs/ directory). These are wired
  // into the registry by hand because they don't match the run<Foo>
  // convention.
  const extras: Array<{ fn: string; file: string }> = [
    { fn: 'recalculateAllStorageUsage', file: STORAGE_SERVICE_PATH },
    { fn: 'generateDigest', file: ANALYTICS_DIGEST_PATH },
    { fn: 'runAbuseCheck', file: ABUSE_CHECK_JOB_PATH },
  ]
  for (const extra of extras) {
    if (!existsSync(extra.file)) continue
    const sf = loadSourceFile(extra.file)
    ts.forEachChild(sf, (node) => {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name?.text === extra.fn &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        entries.push({
          fn: extra.fn,
          file: relative(REPO_ROOT, extra.file).replace(/\\/g, '/'),
          line:
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          node,
        })
      }
    })
  }

  return entries
}

function walkDir(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkDir(full))
    else out.push(full)
  }
  return out
}

/**
 * Return the literal argument passed to `withGlobalJobLock(<lit>, ...)`
 * anywhere inside `node`, or null if no such call is found.
 *
 * The plan requires the call to be the outermost await-target — i.e.
 * the function body's top-level statements should contain (in order):
 *   const r = await withGlobalJobLock('name', async () => {...})
 *   ...handle r.acquired branch...
 * We enforce that by walking only the top-level statements of the
 * function block, not arbitrarily nested expressions. This rejects
 * the failure mode where someone wraps `withGlobalJobLock` inside a
 * conditional / try/catch / loop and silently bypasses it.
 */
function findOutermostLockCall(
  fnNode: ts.FunctionDeclaration | ts.VariableDeclaration,
): string | null {
  let body: ts.Block | undefined
  if (ts.isFunctionDeclaration(fnNode)) body = fnNode.body
  else if (
    ts.isVariableDeclaration(fnNode) &&
    fnNode.initializer &&
    (ts.isArrowFunction(fnNode.initializer) ||
      ts.isFunctionExpression(fnNode.initializer))
  ) {
    const init = fnNode.initializer
    if (ts.isBlock(init.body)) body = init.body
  }
  if (!body) return null

  // Allow top-level let/const = await withGlobalJobLock(...) OR
  // bare await withGlobalJobLock(...).
  for (const stmt of body.statements) {
    const call = extractAwaitedLockCall(stmt)
    if (call) return call
  }
  return null
}

function extractAwaitedLockCall(stmt: ts.Statement): string | null {
  // `const x = await withGlobalJobLock('foo', async () => {...})`
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (!decl.initializer) continue
      const inner = unwrapAwait(decl.initializer)
      const arg = matchLockCall(inner)
      if (arg) return arg
    }
    return null
  }
  // `await withGlobalJobLock('foo', async () => {...})`
  if (ts.isExpressionStatement(stmt)) {
    const inner = unwrapAwait(stmt.expression)
    return matchLockCall(inner)
  }
  // `return await withGlobalJobLock(...)`
  if (ts.isReturnStatement(stmt) && stmt.expression) {
    const inner = unwrapAwait(stmt.expression)
    return matchLockCall(inner)
  }
  return null
}

function unwrapAwait(expr: ts.Expression): ts.Expression {
  return ts.isAwaitExpression(expr) ? expr.expression : expr
}

function matchLockCall(expr: ts.Expression): string | null {
  if (!ts.isCallExpression(expr)) return null
  const callee = expr.expression
  let name: string | null = null
  if (ts.isIdentifier(callee)) name = callee.text
  if (name !== 'withGlobalJobLock') return null
  const firstArg = expr.arguments[0]
  if (firstArg && ts.isStringLiteral(firstArg)) return firstArg.text
  return null
}

// ===========================================================================
// `KNOWN_JOB_IDS` extractor — parse the lock helper file for the
// registered job names so the guard's "wrapped" claim is cross-checked
// against the helper itself.
// ===========================================================================

function readKnownJobIds(): Set<string> {
  if (!existsSync(GLOBAL_JOB_LOCK_PATH)) return new Set()
  const sf = loadSourceFile(GLOBAL_JOB_LOCK_PATH)
  const found = new Set<string>()
  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'KNOWN_JOB_IDS' &&
      node.initializer
    ) {
      // Object literal — possibly wrapped in `Object.freeze({...}) as ...`.
      let init: ts.Expression = node.initializer
      if (ts.isAsExpression(init)) init = init.expression
      if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === 'freeze'
      ) {
        init = init.arguments[0]
      }
      if (init && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isStringLiteral(prop.name)
          ) {
            found.add(prop.name.text)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/**
 * One `KNOWN_JOB_IDS` entry as declared in `global-job-lock.ts`: the job name
 * plus the `spec(...)` arguments the scope check reads.
 */
export interface JobScopeSpec {
  name: string
  scope?: string
  reason?: string
  partitionedBy?: string
  /** The lock id literal (first `spec(...)` argument), for error messages. */
  id?: string
}

/**
 * Parse `KNOWN_JOB_IDS` for every entry's `spec(<id>, <scope>, <reason>,
 * <partitionedBy?>)` arguments. A plain `jobNameToLockId(...)` initializer (the
 * pre-SHO-648 shape) yields an entry with no `scope`, which is exactly what
 * `checkJobScopes` must report.
 */
function readKnownJobSpecs(): Map<string, JobScopeSpec> {
  const specs = new Map<string, JobScopeSpec>()
  if (!existsSync(GLOBAL_JOB_LOCK_PATH)) return specs
  const sf = loadSourceFile(GLOBAL_JOB_LOCK_PATH)

  const literal = (node: ts.Expression | undefined): string | undefined =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      ? node.text
      : undefined

  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'KNOWN_JOB_IDS' &&
      node.initializer
    ) {
      let init: ts.Expression = node.initializer
      if (ts.isAsExpression(init)) init = init.expression
      if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === 'freeze'
      ) {
        init = init.arguments[0]
      }
      if (!init || !ts.isObjectLiteralExpression(init)) return
      for (const prop of init.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name)) continue
        const spec: JobScopeSpec = { name: prop.name.text }
        const value = ts.isAsExpression(prop.initializer) ? prop.initializer.expression : prop.initializer
        if (ts.isCallExpression(value)) {
          spec.id = literal(value.arguments[0])
          spec.scope = literal(value.arguments[1])
          spec.reason = literal(value.arguments[2])
          spec.partitionedBy = literal(value.arguments[3])
        }
        specs.set(prop.name.text, spec)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

// ===========================================================================
// Checks
// ===========================================================================

interface Violation {
  where: string
  message: string
}

function checkCronWrappers(
  entries: CronEntry[],
  knownJobIds: Set<string>,
): Violation[] {
  const violations: Violation[] = []
  const regionalIndex = new Map<string, IntentionallyRegional>()
  for (const r of INTENTIONALLY_REGIONAL) regionalIndex.set(r.fn, r)
  const partitionedIndex = new Map<string, HomeRegionPartitioned>()
  for (const r of HOME_REGION_PARTITIONED) partitionedIndex.set(r.fn, r)

  for (const entry of entries) {
    const exempt = regionalIndex.get(entry.fn)
    if (exempt) {
      if (exempt.file !== entry.file) {
        violations.push({
          where: `${entry.file}:${entry.line}`,
          message: `INTENTIONALLY_REGIONAL entry for \`${entry.fn}\` claims file \`${exempt.file}\` but found in \`${entry.file}\`. Fix the allowlist or move the function.`,
        })
      }
      continue
    }

    const partitioned = partitionedIndex.get(entry.fn)
    if (partitioned) {
      if (partitioned.file !== entry.file) {
        violations.push({
          where: `${entry.file}:${entry.line}`,
          message: `HOME_REGION_PARTITIONED entry for \`${entry.fn}\` claims file \`${partitioned.file}\` but found in \`${entry.file}\`. Fix the allowlist or move the function.`,
        })
      }
      continue
    }

    const lockArg = findOutermostLockCall(entry.node)
    if (lockArg === null) {
      violations.push({
        where: `${entry.file}:${entry.line}`,
        message:
          `Cron \`${entry.fn}\` is not wrapped in \`withGlobalJobLock(...)\` at the outermost statement of its body.\n` +
          `       Either wrap it (\`await withGlobalJobLock('<job-name>', async () => { ... })\` and register the name in KNOWN_JOB_IDS in apps/api/src/lib/global-job-lock.ts), ` +
          `or add it to INTENTIONALLY_REGIONAL in scripts/check-multiregion-cron-locks.ts with a regionKeyColumn justification.\n` +
          `       See the file header for the rationale and the 2026-05-21 analytics_digests incident.`,
      })
      continue
    }
    if (!knownJobIds.has(lockArg)) {
      violations.push({
        where: `${entry.file}:${entry.line}`,
        message: `Cron \`${entry.fn}\` calls \`withGlobalJobLock('${lockArg}', ...)\` but '${lockArg}' is not in KNOWN_JOB_IDS in apps/api/src/lib/global-job-lock.ts. Add it there so the CI registry stays in sync.`,
      })
    }
  }

  // Reverse direction: every INTENTIONALLY_REGIONAL entry must
  // actually reference a real cron in `entries` (no stale allowlist).
  const entryNames = new Set(entries.map((e) => e.fn))
  for (const r of INTENTIONALLY_REGIONAL) {
    if (!entryNames.has(r.fn)) {
      violations.push({
        where: r.file,
        message: `INTENTIONALLY_REGIONAL entry \`${r.fn}\` does not match any discovered cron entry. Either remove the allowlist entry or restore the cron.`,
      })
    }
  }
  for (const r of HOME_REGION_PARTITIONED) {
    if (!entryNames.has(r.fn)) {
      violations.push({
        where: r.file,
        message: `HOME_REGION_PARTITIONED entry \`${r.fn}\` does not match any discovered cron entry. Either remove the allowlist entry or restore the cron.`,
      })
    }
  }

  return violations
}

function checkIntentionallyRegionalSchema(
  models: Map<string, SchemaModel>,
  modelToTable: Map<string, string>,
): Violation[] {
  const violations: Violation[] = []
  const tableToModel = new Map<string, string>()
  for (const [model, table] of modelToTable) tableToModel.set(table, model)

  for (const r of INTENTIONALLY_REGIONAL) {
    const [table, col] = r.regionKeyColumn.split('.')
    if (!table || !col) {
      violations.push({
        where: r.file,
        message: `INTENTIONALLY_REGIONAL.\`${r.fn}\`.regionKeyColumn=\`${r.regionKeyColumn}\` must be in \`<table>.<column>\` form.`,
      })
      continue
    }
    const modelName = tableToModel.get(table) ?? table
    const model = models.get(modelName)
    if (!model) {
      violations.push({
        where: r.file,
        message: `INTENTIONALLY_REGIONAL.\`${r.fn}\`.regionKeyColumn=\`${r.regionKeyColumn}\` references unknown model/table.`,
      })
      continue
    }
    if (!model.fields.has(col)) {
      violations.push({
        where: r.file,
        message: `INTENTIONALLY_REGIONAL.\`${r.fn}\`.regionKeyColumn=\`${r.regionKeyColumn}\`: column \`${col}\` is not declared on \`${modelName}\`.`,
      })
      continue
    }
    const partOfUnique = model.uniques.some((u) => u.columns.includes(col))
    if (!partOfUnique) {
      violations.push({
        where: r.file,
        message: `INTENTIONALLY_REGIONAL.\`${r.fn}\`.regionKeyColumn=\`${r.regionKeyColumn}\`: column \`${col}\` is declared on \`${modelName}\` but is NOT part of any @unique / @@unique on that model. Without that, "intentionally regional" is a lie — every region's write will still collide on whatever unique IS on the model.`,
      })
    }
  }
  return violations
}

/**
 * Assert each HOME_REGION_PARTITIONED entry's `partitionKeyColumn` names a
 * real column in the schema. Unlike the INTENTIONALLY_REGIONAL check we do
 * NOT require the column to be part of a @unique — safety comes from the
 * cron's runtime home-region filter producing disjoint write sets, not from a
 * region column in the key — but the column must exist so a schema rename
 * can't silently orphan the partitioning contract.
 */
function checkHomeRegionPartitionedSchema(
  models: Map<string, SchemaModel>,
  modelToTable: Map<string, string>,
): Violation[] {
  const violations: Violation[] = []
  const tableToModel = new Map<string, string>()
  for (const [model, table] of modelToTable) tableToModel.set(table, model)

  for (const r of HOME_REGION_PARTITIONED) {
    const [table, col] = r.partitionKeyColumn.split('.')
    if (!table || !col) {
      violations.push({
        where: r.file,
        message: `HOME_REGION_PARTITIONED.\`${r.fn}\`.partitionKeyColumn=\`${r.partitionKeyColumn}\` must be in \`<table>.<column>\` form.`,
      })
      continue
    }
    const modelName = tableToModel.get(table) ?? table
    const model = models.get(modelName)
    if (!model) {
      violations.push({
        where: r.file,
        message: `HOME_REGION_PARTITIONED.\`${r.fn}\`.partitionKeyColumn=\`${r.partitionKeyColumn}\` references unknown model/table.`,
      })
      continue
    }
    if (!model.fields.has(col)) {
      violations.push({
        where: r.file,
        message: `HOME_REGION_PARTITIONED.\`${r.fn}\`.partitionKeyColumn=\`${r.partitionKeyColumn}\`: column \`${col}\` is not declared on \`${modelName}\`. Without the partition key the "home-region partitioned" claim is unverifiable.`,
      })
    }
  }
  return violations
}

/**
 * Every `KNOWN_JOB_IDS` entry must declare a scope and a reason, because the
 * scope is what decides whether the job runs outside the primary region
 * (SHO-648: `lifecycle-nurture` was `global` in behaviour long before it was
 * `global` in the registry, and EU re-sent 20 emails because of it).
 *
 * A `region` entry must name the `HOME_REGION_PARTITIONED` function that
 * proves its writes are partitioned — otherwise "region scope" is an
 * unverified claim, and a job that in fact writes across the whole table would
 * silently run in both regions.
 */
function checkJobScopes(specs: Map<string, JobScopeSpec>): Violation[] {
  const violations: Violation[] = []
  const partitioned = new Set(HOME_REGION_PARTITIONED.map((r) => r.fn))

  for (const [name, spec] of specs) {
    const where = 'apps/api/src/lib/global-job-lock.ts'
    if (!spec.scope) {
      violations.push({
        where,
        message: `KNOWN_JOB_IDS.\`${name}\` does not declare a scope. Every entry must be \`spec('<id>', 'global' | 'region', '<reason>'\`): the scope decides whether the job runs in the primary region only or in every region.`,
      })
      continue
    }
    if (spec.scope !== 'global' && spec.scope !== 'region') {
      violations.push({
        where,
        message: `KNOWN_JOB_IDS.\`${name}\` declares scope \`${spec.scope}\`; expected \`global\` or \`region\`.`,
      })
      continue
    }
    if (!spec.reason || spec.reason.trim() === '') {
      violations.push({
        where,
        message: `KNOWN_JOB_IDS.\`${name}\` declares scope \`${spec.scope}\` without a reason. Write down why, next to the entry — the next person has to be able to check it against the query.`,
      })
    }
    if (spec.scope === 'region') {
      if (!spec.partitionedBy) {
        violations.push({
          where,
          message: `KNOWN_JOB_IDS.\`${name}\` is scope \`region\` but names no \`partitionedBy\` function, so nothing proves its writes are home-region partitioned. Add the HOME_REGION_PARTITIONED fn, or make the entry \`global\`.`,
        })
      } else if (!partitioned.has(spec.partitionedBy)) {
        violations.push({
          where,
          message: `KNOWN_JOB_IDS.\`${name}\`.partitionedBy=\`${spec.partitionedBy}\` is not a HOME_REGION_PARTITIONED entry in scripts/check-multiregion-cron-locks.ts. A \`region\` job must be backed by a written, schema-checked partition justification.`,
        })
      }
    } else if (spec.partitionedBy) {
      violations.push({
        where,
        message: `KNOWN_JOB_IDS.\`${name}\` is scope \`global\` but names partitionedBy=\`${spec.partitionedBy}\`. A partitioned job should be scope \`region\`; a global one has nothing to point at.`,
      })
    }
  }

  return violations
}

function checkUniqueRegistry(
  models: Map<string, SchemaModel>,
  knownJobIds: Set<string>,
): Violation[] {
  const violations: Violation[] = []
  const allowedByKey = new Map<string, UniqueKeyRule>()
  for (const rule of ACCEPTED_UNIQUE_KEYS) allowedByKey.set(rule.key, rule)

  const schemaUniqueKeys = new Set<string>()
  for (const model of models.values()) {
    for (const u of model.uniques) schemaUniqueKeys.add(u.key)
  }

  // Direction 1: every schema unique must be classified.
  for (const key of schemaUniqueKeys) {
    const rule = allowedByKey.get(key)
    if (!rule) {
      violations.push({
        where: 'prisma/schema.prisma',
        message:
          `Unique constraint \`${key}\` is not classified in ACCEPTED_UNIQUE_KEYS in scripts/check-multiregion-cron-locks.ts.\n` +
          `       Add an entry with one of: random_secret | external_global_id | request_scoped | single_tenant_upsert | cron_locked | cron_regional, plus a one-line justification.\n` +
          `       This is the structural guard that would have caught the storage_usage poison-pill at PR time.`,
      })
      continue
    }
    if (rule.category === 'cron_locked') {
      if (!rule.writer) {
        violations.push({
          where: 'scripts/check-multiregion-cron-locks.ts',
          message: `ACCEPTED_UNIQUE_KEYS.\`${key}\` is category=cron_locked but missing a \`writer\` field referencing a KNOWN_JOB_IDS entry.`,
        })
      } else if (!knownJobIds.has(rule.writer)) {
        violations.push({
          where: 'scripts/check-multiregion-cron-locks.ts',
          message: `ACCEPTED_UNIQUE_KEYS.\`${key}\`.writer=\`${rule.writer}\` is not in KNOWN_JOB_IDS in apps/api/src/lib/global-job-lock.ts. The classification claims a cron-lock writer that doesn't exist.`,
        })
      }
    }
    if (rule.category === 'cron_regional') {
      if (!rule.writer) {
        violations.push({
          where: 'scripts/check-multiregion-cron-locks.ts',
          message: `ACCEPTED_UNIQUE_KEYS.\`${key}\` is category=cron_regional but missing a \`writer\` field referencing an INTENTIONALLY_REGIONAL entry.`,
        })
      } else {
        const regional = INTENTIONALLY_REGIONAL.find(
          (r) => r.fn === rule.writer,
        )
        if (!regional) {
          violations.push({
            where: 'scripts/check-multiregion-cron-locks.ts',
            message: `ACCEPTED_UNIQUE_KEYS.\`${key}\`.writer=\`${rule.writer}\` does not match any INTENTIONALLY_REGIONAL.fn entry.`,
          })
        }
      }
    }
    if (rule.category === 'cron_home_partitioned') {
      if (!rule.writer) {
        violations.push({
          where: 'scripts/check-multiregion-cron-locks.ts',
          message: `ACCEPTED_UNIQUE_KEYS.\`${key}\` is category=cron_home_partitioned but missing a \`writer\` field referencing a HOME_REGION_PARTITIONED entry.`,
        })
      } else {
        const partitioned = HOME_REGION_PARTITIONED.find(
          (r) => r.fn === rule.writer,
        )
        if (!partitioned) {
          violations.push({
            where: 'scripts/check-multiregion-cron-locks.ts',
            message: `ACCEPTED_UNIQUE_KEYS.\`${key}\`.writer=\`${rule.writer}\` does not match any HOME_REGION_PARTITIONED.fn entry.`,
          })
        }
      }
    }
  }

  // Direction 2: no stale allowlist entries (catches schema column
  // renames that orphan an ACCEPTED_UNIQUE_KEYS entry).
  for (const rule of ACCEPTED_UNIQUE_KEYS) {
    if (!schemaUniqueKeys.has(rule.key)) {
      violations.push({
        where: 'scripts/check-multiregion-cron-locks.ts',
        message: `ACCEPTED_UNIQUE_KEYS.\`${rule.key}\` does not match any @unique / @@unique in prisma/schema.prisma. Remove the stale allowlist entry.`,
      })
    }
  }

  return violations
}

// ===========================================================================
// Entry point
// ===========================================================================

function main(argv: string[]): number {
  const quiet = argv.includes('--quiet')

  if (!existsSync(SCHEMA_PATH)) {
    console.error(`[check-multiregion-cron-locks] schema not found at ${SCHEMA_PATH}`)
    return 2
  }
  if (!existsSync(GLOBAL_JOB_LOCK_PATH)) {
    console.error(
      `[check-multiregion-cron-locks] global-job-lock.ts not found at ${GLOBAL_JOB_LOCK_PATH}`,
    )
    return 2
  }
  if (!existsSync(SERVER_PATH)) {
    console.error(`[check-multiregion-cron-locks] server.ts not found at ${SERVER_PATH}`)
    return 2
  }

  const models = parseSchema(SCHEMA_PATH)
  const modelToTable = buildModelToTable(SCHEMA_PATH)
  const knownJobIds = readKnownJobIds()
  const jobSpecs = readKnownJobSpecs()
  const cronEntries = enumerateCronEntries()

  const violations: Violation[] = [
    ...checkIntentionallyRegionalSchema(models, modelToTable),
    ...checkHomeRegionPartitionedSchema(models, modelToTable),
    ...checkCronWrappers(cronEntries, knownJobIds),
    ...checkJobScopes(jobSpecs),
    ...checkUniqueRegistry(models, knownJobIds),
  ]

  if (violations.length === 0) {
    if (!quiet) {
      const regionScoped = [...jobSpecs.values()].filter((s) => s.scope === 'region').length
      console.log(
        `[check-multiregion-cron-locks] OK — ${cronEntries.length} cron entries, ` +
          `${knownJobIds.size} wrapped (${knownJobIds.size - regionScoped} global, ${regionScoped} region), ` +
          `${INTENTIONALLY_REGIONAL.length} intentionally regional, ` +
          `${HOME_REGION_PARTITIONED.length} home-region partitioned, ` +
          `${ACCEPTED_UNIQUE_KEYS.length} classified unique constraints.`,
      )
    }
    return 0
  }

  console.error('[check-multiregion-cron-locks] FAIL')
  for (const v of violations) {
    console.error(`  ${v.where}: ${v.message}`)
  }
  console.error(
    '\nThis check exists because of the 2026-05-21 analytics_digests poison-pill\n' +
      'incident. Background and rationale live in:\n' +
      '  - prisma/migrations/20260521000000_add_region_to_analytics_digest/migration.sql\n' +
      '  - apps/api/src/lib/global-job-lock.ts (header)\n' +
      '  - this script (header).',
  )
  return 1
}

// Allow importing from tests without immediately running.
const isMain = typeof require !== 'undefined'
  ? require.main === module
  : import.meta.main === true

if (isMain) {
  process.exit(main(process.argv.slice(2)))
}

export {
  ACCEPTED_UNIQUE_KEYS,
  INTENTIONALLY_REGIONAL,
  HOME_REGION_PARTITIONED,
  parseSchema,
  buildModelToTable,
  enumerateCronEntries,
  findOutermostLockCall,
  readKnownJobIds,
  readKnownJobSpecs,
  checkCronWrappers,
  checkJobScopes,
  checkIntentionallyRegionalSchema,
  checkHomeRegionPartitionedSchema,
  checkUniqueRegistry,
  main,
}
