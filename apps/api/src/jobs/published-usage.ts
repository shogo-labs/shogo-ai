// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Published-app metering + billing (SHO-308 §9, fixed by SHO-345).
 *
 * Two steps, both **home-region partitioned** (see `homeRegionWorkspaceWhere`)
 * and behind a region-local claim so a minute is collected once:
 *
 *  1. `runPublishedUsageCollect` samples the pods of each published
 *     environment once a minute and writes one `PublishedUsageMinute` row
 *     (pod-seconds). Only environments whose project's workspace is homed in
 *     this region are sampled — published traffic is pinned to the home region
 *     (`pinPublishedToHomeRegion`), so the home region's ksvc is the serving
 *     copy and the only one that can see the real replica count.
 *  2. `runPublishedUsageBill` turns a batch of unbilled rows into ONE
 *     `consumeUsage` call per environment per hour with
 *     `actionType: "published_hosting"`, then stamps `billedAt`. Because it only
 *     reads rows where `billedAt` is null, a rerun never double-charges.
 *
 * Why the old shape broke replication (SHO-345): `withGlobalJobLock` takes a
 * `pg_try_advisory_lock` on the *local* database, so it only serialises pods
 * inside a region — US and EU each held their own lock and both ran the job.
 * Both then inserted the same `(environmentId, minute)` unique key with
 * different ids, which is an `insert_exists` conflict on apply: logical
 * replication disabled both directions (same outage class as SHO-344).
 * Partitioning by workspace home region makes the two regions' write sets
 * disjoint, so no global lock is needed. The advisory lock is kept only as a
 * region-local serialiser against the several pods in one region.
 *
 * Out of funds: `consumeUsage` reports the wallet is exhausted → the environment
 * enters a refused stretch (SHO-670). "Exhausted" is every reason that means
 * this wallet cannot pay now (`isWalletExhaustedReason`) — an empty window, a
 * spent overage cap, a declined card whose overage block is unpaid or not
 * billable — not just the two the job used to test by hand, which is how a
 * `overage_payment_pending` site served for free for months (SHO-750). It keeps
 * no warm pod (`min 0`, so it cold-starts on traffic), the transition writes
 * exactly one `refused` `UsageEvent`, and later hourly ticks probe the wallet
 * read-only until it can pay the backlog in one debit; a retry debit carries
 * `refusalAlreadyRecorded` so a stretch can never accrue a second row. Once the
 * stretch outlives `PUBLISHED_REFUSED_GRACE_MS` the edge serves the "paused,
 * billing" page; a successful charge restores the pre-refusal scale and clears
 * that page. A refused environment with nothing left to charge is probed for a
 * real amount — its priced backlog, or the gate's own minimum — so a drained
 * wallet stays paused instead of flapping restored → refused every hour
 * (SHO-751).
 */

import { prisma } from '../lib/prisma'
import { withGlobalJobLock } from '../lib/global-job-lock'
import { claimRegionPeriod } from '../lib/region-period-claim'
import { homeRegionWorkspaceWhere } from '../lib/region'
import { PUBLISHED_PRICING, computePublishedCost, roundUsd } from '../config/published-pricing'
import { scaleSettingsOf } from '../services/published-environments.service'
import { isWalletExhaustedReason, USAGE_GATE_MINIMUM_USD } from '../services/usage-limits'
import type { PublishedEnvironmentName, PublishedSize } from '../lib/published-scale'

function isKubernetes(): boolean {
  return !!process.env.KUBERNETES_SERVICE_HOST
}

function truncateToMinute(d: Date): Date {
  return new Date(Math.floor(d.getTime() / 60_000) * 60_000)
}

export interface CollectSummary {
  environments: number
  rowsWritten: number
  skipped: boolean
}

/**
 * The published environments this region owns: those whose project's workspace
 * is homed here (`homeRegionWorkspaceWhere()`), i.e. the ones whose Knative
 * service actually runs in this region (published traffic is pinned to the home
 * region). Returns every environment in single-region / local mode.
 *
 * `PublishedEnvironment` has no relation to `Project`, so the ownership filter
 * is applied one hop out: resolve the distinct projects in the home partition
 * and keep the environments that belong to them.
 */
async function ownedEnvironments(): Promise<
  Array<{ id: string; projectId: string; name: string }>
> {
  const envs = await prisma.publishedEnvironment.findMany({
    select: { id: true, projectId: true, name: true },
  })
  const home = homeRegionWorkspaceWhere()
  if (!home || envs.length === 0) return envs
  const projectIds = Array.from(new Set(envs.map((e) => e.projectId)))
  const owned = await prisma.project.findMany({
    where: { id: { in: projectIds }, workspace: home },
    select: { id: true },
  })
  const ownedIds = new Set(owned.map((p) => p.id))
  return envs.filter((e) => ownedIds.has(e.projectId))
}

interface CollectBody {
  environments: number
  rowsWritten: number
  claimed: boolean
}

interface PricedMinutes {
  /** What the hourly charge debits: per-second compute + egress. */
  billedUsd: number
  podSecondsBySize: Partial<Record<PublishedSize, number>>
  egressBytes: number
  dbStorageBytes: number
}

/**
 * Price a set of collected minutes exactly the way the hourly charge does, so a
 * probe that asks "can this wallet pay for these?" asks for what the debit will
 * really take. Only per-second compute + egress are charged from a minute
 * window; DB storage is charged by the daily rollup, so a 60s slice isn't billed
 * as a month of storage.
 */
function priceMinuteRows(
  rows: ReadonlyArray<{ podSeconds: number; egressBytes?: unknown; dbStorageBytes?: unknown }>,
  size: PublishedSize,
): PricedMinutes {
  const podSecondsBySize: Partial<Record<PublishedSize, number>> = {}
  let egressBytes = 0
  let dbStorageBytes = 0
  for (const row of rows) {
    podSecondsBySize[size] = (podSecondsBySize[size] ?? 0) + row.podSeconds
    egressBytes += Number(row.egressBytes ?? 0)
    dbStorageBytes = Math.max(dbStorageBytes, Number(row.dbStorageBytes ?? 0))
  }
  const cost = computePublishedCost({ podSeconds: podSecondsBySize, egressBytes, dbStorageBytes, monthFraction: 0 })
  return { billedUsd: roundUsd(cost.podUsd + cost.egressUsd), podSecondsBySize, egressBytes, dbStorageBytes }
}

/**
 * The amount the restore sweep must ask the gate for before it puts a refused
 * environment back (SHO-751).
 *
 * Never `0`: the gate admits any window room at or above the amount asked for,
 * and a drained window's room is exactly `0`, so a `0` probe answers `ok` for a
 * wallet that cannot pay a single cent — the sweep then restores the site, the
 * next tick refuses its minutes, and the site flaps restored → refused every
 * hour while serving for free.
 *
 * Ask for the backlog the wallet would have to pay: this environment's own
 * unbilled minutes at the same price the charge uses, or the gate's own minimum
 * when it has none (its backlog was already stamped by a charge whose restore
 * failed, or it served nothing while paused).
 */
export function restoreProbeUsd(
  rows: ReadonlyArray<{ podSeconds: number; egressBytes?: unknown; dbStorageBytes?: unknown }>,
  size: PublishedSize,
): number {
  const { billedUsd } = priceMinuteRows(rows, size)
  return billedUsd > 0 ? billedUsd : USAGE_GATE_MINIMUM_USD
}

export async function runPublishedUsageCollect(now: Date = new Date()): Promise<CollectSummary> {
  if (!isKubernetes()) return { environments: 0, rowsWritten: 0, skipped: true }
  const lock = await withGlobalJobLock<CollectBody>('published-usage-collect', async () => {
    const minute = truncateToMinute(now)
    // One collection per region-minute: `claimRegionPeriod` writes this
    // region's own `PlatformSetting` row, so the PK survives logical
    // replication as `last_update_wins` and the two regions never touch each
    // other's key. Taken before the pod list, so a pod that dies mid-tick
    // loses that single minute rather than letting the next pod re-write it.
    if (!(await claimRegionPeriod('published-usage-collect', 60_000, now))) {
      return { environments: 0, rowsWritten: 0, claimed: false }
    }

    const envs = await ownedEnvironments()
    if (envs.length === 0) return { environments: 0, rowsWritten: 0, claimed: true }

    const { getKnativeProjectManager } = await import('../lib/knative-project-manager')
    const { publishedServiceName } = await import('../lib/published-scale')

    let readyByService: Map<string, number>
    try {
      // One namespace-wide pod list for the whole tick, not one call per
      // environment.
      readyByService = await getKnativeProjectManager().listPublishedPodCounts()
    } catch (err: any) {
      console.warn('[published-usage] pod list failed:', err?.message ?? err)
      return { environments: envs.length, rowsWritten: 0, claimed: true }
    }

    const rows: Array<{ environmentId: string; minute: Date; podSeconds: number }> = []
    for (const env of envs) {
      const service = publishedServiceName(env.projectId, env.name as PublishedEnvironmentName)
      const running = readyByService.get(service) ?? 0
      // A scaled-to-zero environment contributes nothing to compute or egress;
      // writing a 0 row costs a replicated row and bills nothing.
      if (running <= 0) continue
      rows.push({ environmentId: env.id, minute, podSeconds: running * 60 })
    }
    if (rows.length > 0) {
      await prisma.publishedUsageMinute.createMany({ data: rows, skipDuplicates: true })
    }
    return { environments: envs.length, rowsWritten: rows.length, claimed: true }
  })
  if (!lock.acquired) return { environments: 0, rowsWritten: 0, skipped: true }
  return {
    environments: lock.result.environments,
    rowsWritten: lock.result.rowsWritten,
    skipped: !lock.result.claimed,
  }
}

export interface BillSummary {
  environmentsCharged: number
  rowsBilled: number
  totalUsd: number
  clamped: number
  /** Environments whose charge was refused again this run (no debit, no new row). */
  refused: number
  /** Environments taken off the paused page because the wallet paid. */
  restored: number
  skipped: boolean
}

export async function runPublishedUsageBill(now: Date = new Date()): Promise<BillSummary> {
  const lock = await withGlobalJobLock<BillSummary>(
    'published-usage-bill',
    async () => {
      // One bill run per region-hour. The advisory lock only *queues* the pods
      // in a region: pod A bills and releases, pod B then re-reads the same
      // unbilled rows a second later and is refused all over again (SHO-670).
      // The claim is the authority, and it is region-scoped like `collect`.
      if (!(await claimRegionPeriod('published-usage-bill', 60 * 60_000, now))) {
        return {
          environmentsCharged: 0,
          rowsBilled: 0,
          totalUsd: 0,
          clamped: 0,
          refused: 0,
          restored: 0,
          skipped: true,
        }
      }

      const home = homeRegionWorkspaceWhere()
      // Only bill environments this region collected: the write sets are
      // disjoint, so the peer's rows stay unbilled until its own hour tick.
      const ownedEnvIds = home ? (await ownedEnvironments()).map((e) => e.id) : null

      const pending = await prisma.publishedUsageMinute.findMany({
        where: {
          billedAt: null,
          minute: { lt: truncateToMinute(now) },
          ...(ownedEnvIds ? { environmentId: { in: ownedEnvIds } } : {}),
        },
        orderBy: { minute: 'asc' },
      })

      const byEnv = new Map<string, typeof pending>()
      for (const row of pending) {
        const list = byEnv.get(row.environmentId) ?? []
        list.push(row)
        byEnv.set(row.environmentId, list)
      }

      const { consumeUsage, checkUsageBalance } = await import('../services/billing.service')
      const { applyExhaustedWalletClamp, applyWalletRestore } = await import('../services/published-ops.service')
      const { getProjectOwnerUserId } = await import('../lib/project-user-context')

      let environmentsCharged = 0
      let rowsBilled = 0
      let totalUsd = 0
      let clamped = 0
      let refused = 0
      let restored = 0

      // Run the refusal state machine end to end: write the clamp, push the
      // scale, and (re-)write the edge marker. Called on the transition AND on
      // every later tick of the same stretch, because both the grace-period
      // pause and a marker whose KV write failed are only healed by the next
      // tick that runs it (SHO-670 QA D1).
      const clampRefused = async (projectId: string, refusedSince?: Date | null) => {
        const changes = await applyExhaustedWalletClamp(projectId, { refusedSince, now })
        clamped += changes.filter((c) => c.scaleDirty).length
        const notApplied = changes.filter((c) => c.scaleDirty && !c.applied)
        if (notApplied.length > 0) {
          console.error(
            `[published-usage] clamp persisted but NOT applied for ${projectId}: ` +
              notApplied.map((c) => c.environment.name).join(', '),
          )
        }
        return changes
      }

      const seen = new Set<string>()
      for (const [environmentId, rows] of byEnv) {
        seen.add(environmentId)
        const env = await prisma.publishedEnvironment.findUnique({ where: { id: environmentId } })
        if (!env) continue
        const project = await prisma.project.findUnique({
          where: { id: env.projectId },
          select: { workspaceId: true },
        })
        if (!project?.workspaceId) continue

        const size = scaleSettingsOf(env as any).size
        const { billedUsd, podSecondsBySize, egressBytes, dbStorageBytes } = priceMinuteRows(rows, size)
        if (billedUsd <= 0) {
          await prisma.publishedUsageMinute.updateMany({
            where: { id: { in: rows.map((r) => r.id) } },
            data: { billedAt: now },
          })
          rowsBilled += rows.length
          continue
        }

        const memberId = await getProjectOwnerUserId(env.projectId).catch(() => 'system')
        const midStretch = env.walletRefusedAt != null
        if (midStretch) {
          // The stretch already wrote its one `refused` row when the charge was
          // first turned down. Probing is read-only — no UsageEvent — so an
          // hourly retry cannot bill the backlog again on paper (SHO-670). The
          // probe asks for the same amount the debit would charge (the whole
          // backlog), so "the wallet has room" means "it can pay what it owes".
          const probe = await checkUsageBalance(project.workspaceId, billedUsd, memberId)
          if (!probe.ok) {
            refused++
            // Still run the state machine: this is the tick that may reach the
            // end of the grace period (pause the site) or repair a paused marker
            // whose KV write failed last hour.
            await clampRefused(env.projectId)
            continue
          }
        }

        const result = await consumeUsage({
          workspaceId: project.workspaceId,
          projectId: env.projectId,
          memberId,
          actionType: 'published_hosting',
          billedUsd,
          // This tick is a retry inside a stretch that already wrote its one
          // `refused` row. If the debit refuses again (the read-only probe and
          // the debit can disagree at the boundary) it must not write a second
          // one, or the stretch accrues a row per hour (SHO-750).
          refusalAlreadyRecorded: midStretch,
          actionMetadata: {
            environment: env.name,
            podSeconds: podSecondsBySize,
            egressGB: egressBytes / 1024 ** 3,
            dbGB: dbStorageBytes / 1024 ** 3,
            rates: PUBLISHED_PRICING,
          },
        })

        if (!result.success) {
          // Only a wallet that cannot pay refuses a stretch. A transient failure
          // (peer call, DB hiccup, unknown reason) must leave the site at full
          // scale and the rows unbilled so the next tick retries the charge.
          // `isWalletExhaustedReason` is the single classification of "cannot
          // pay now", so a declined card latches the stretch exactly like an
          // empty window does (SHO-750) — a hand-written pair here is how
          // `overage_payment_pending` hosted a site for free for months.
          if (isWalletExhaustedReason(result.reason)) {
            refused++
            // The stretch started at the OLDEST unbilled minute, not now: that is
            // when charging really began to fail, so the grace period is honest
            // about how long the owner has been unpaid.
            await clampRefused(env.projectId, rows[0]?.minute ?? now)
          }
          console.warn(
            `[published-usage] charge refused for ${env.projectId}/${env.name} ` +
              `(${result.reason ?? result.error ?? 'unknown'}): ${result.error ?? ''}`,
          )
          continue
        }

        await prisma.publishedUsageMinute.updateMany({
          where: { id: { in: rows.map((r) => r.id) } },
          data: { billedAt: now },
        })
        environmentsCharged++
        rowsBilled += rows.length
        totalUsd += billedUsd

        if (midStretch) {
          // Paid, so the site comes back at the scale it had before the refusal.
          const back = await applyWalletRestore(env.projectId)
          if (back.length > 0) restored++
        }
      }

      // A refused environment with nothing left to charge (its backlog was
      // stamped by a charge whose restore failed, or it served no minutes while
      // paused) would otherwise stay cut off for good. Probe it; if the wallet
      // can pay for what it would owe, put it back.
      const refusedEnvs = await prisma.publishedEnvironment.findMany({
        where: {
          walletRefusedAt: { not: null },
          ...(ownedEnvIds ? { id: { in: ownedEnvIds } } : {}),
        },
      })
      for (const env of refusedEnvs) {
        if (seen.has(env.id)) continue
        const project = await prisma.project.findUnique({
          where: { id: env.projectId },
          select: { workspaceId: true },
        })
        if (!project?.workspaceId) continue
        const memberId = await getProjectOwnerUserId(env.projectId).catch(() => 'system')
        // Ask for a real amount, never `0` (SHO-751): the gate admits any window
        // room at or above the amount asked for, and a drained window's room is
        // exactly 0 — so a `0` probe says `ok` to a wallet that cannot pay a
        // cent, the restore clears the latch, and the site flaps
        // restored → refused every hour while serving for free. Ask for this
        // environment's own unbilled backlog (empty in the usual case, since a
        // refused environment with unbilled minutes was charged above), or the
        // gate's minimum when it has none.
        const backlog = await prisma.publishedUsageMinute.findMany({
          where: {
            environmentId: env.id,
            billedAt: null,
            minute: { lt: truncateToMinute(now) },
          },
        })
        const probe = await checkUsageBalance(
          project.workspaceId,
          restoreProbeUsd(backlog, scaleSettingsOf(env as any).size),
          memberId,
        )
        if (!probe.ok) {
          // Still refused and nothing left to charge: this tick is the only
          // thing that can re-assert a paused marker whose KV write failed.
          await clampRefused(env.projectId)
          continue
        }
        const back = await applyWalletRestore(env.projectId)
        if (back.length > 0) restored++
      }

      return {
        environmentsCharged,
        rowsBilled,
        totalUsd: roundUsd(totalUsd),
        clamped,
        refused,
        restored,
        skipped: false,
      }
    },
  )
  if (!lock.acquired) {
    return {
      environmentsCharged: 0,
      rowsBilled: 0,
      totalUsd: 0,
      clamped: 0,
      refused: 0,
      restored: 0,
      skipped: true,
    }
  }
  return lock.result
}

/** Hourly: collect every minute, bill the completed rows once an hour. */
export function startPublishedUsageCron() {
  if (process.env.SHOGO_PUBLISHED_BILLING === 'false') {
    console.log('[published-usage] disabled via SHOGO_PUBLISHED_BILLING=false')
    return
  }
  let lastBilledHour = -1
  setTimeout(() => {
    const tick = () => {
      runPublishedUsageCollect().catch((err) => console.error('[published-usage] collect failed:', err))
      const hour = new Date().getUTCHours()
      if (hour !== lastBilledHour) {
        lastBilledHour = hour
        runPublishedUsageBill().catch((err) => console.error('[published-usage] bill failed:', err))
      }
    }
    tick()
    setInterval(tick, 60_000)
  }, 90_000)
  console.log('[published-usage] cron scheduled (collect every 60s, bill hourly)')
}
