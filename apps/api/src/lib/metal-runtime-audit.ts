// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Production detector for the runtime placement invariant:
 *
 *   one live runtime per project, in the workspace's home region.
 *
 * #1232, #1233, #1236 and #1238 were all the same failure — a project running
 * on two hosts, or in the wrong region — and each was found by a user seeing
 * the starter template, or by someone counting VMs by hand (29 projects).
 * This audit asks the fleet instead, every reconcile tick, and exposes the
 * answer as metrics plus an error log line to alert on.
 *
 * Two violations, both scoped to the runtimes THIS region's hosts report (hosts
 * heartbeat only to their own region's control plane, so each region audits
 * itself; a project in the wrong region shows up in the region it wrongly runs
 * in):
 *
 *   duplicate_host        the same runtime key is held by more than one host.
 *                         `split` when two hosts are RUNNING it (both can write
 *                         state), `stale_copy` when the extra one is a snapshot.
 *   outside_home_region   a project's runtime exists in a region other than its
 *                         workspace's `homeRegion` (a stale tree there backs up
 *                         over the real one).
 *
 * `published:{id}` keys are skipped: since #1241 a published VM never writes
 * durable source, and a regional copy of it is not a violation. Workspace keys
 * (`ws:{workspaceId}`) have no single project to compare, so are skipped for
 * the home-region check but still checked for duplicates.
 */

import { metrics } from '@opentelemetry/api'

export interface RuntimeRow {
  projectId: string
  ready: boolean
  host?: string
  region?: string
}

export type RuntimeViolation =
  | {
      kind: 'duplicate_host'
      key: string
      severity: 'split' | 'stale_copy'
      hosts: string[]
    }
  | {
      kind: 'outside_home_region'
      key: string
      projectId: string
      region: string
      homeRegion: string
      hosts: string[]
    }
  | {
      kind: 'orphaned'
      key: string
      ownerKind: 'project' | 'workspace'
      ownerId: string
      hosts: string[]
    }

export interface RuntimeAuditReport {
  at: number
  runtimes: number
  violations: RuntimeViolation[]
}

const meter = metrics.getMeter('shogo-metal-audit')
const violationGauge = meter.createObservableGauge('metal.runtime.invariant_violations', {
  description:
    'Runtimes violating the placement invariant at the last audit, labelled by kind ' +
    '(duplicate_split|duplicate_stale_copy|outside_home_region). Alert on > 0.',
})
const auditErrors = meter.createCounter('metal.runtime.audit_errors', {
  description: 'Runtime placement audits that failed to run',
})
const splitRepairs = meter.createCounter('metal.runtime.split_repairs', {
  description:
    'Split-brain audits by outcome: `repaired` (the extra copy was discarded) or `needs_person` ' +
    '(left alone — no placement, busy, or holding work durable does not have)',
})
const orphansDestroyed = meter.createCounter('metal.orphan.reaped', {
  description:
    'Runtimes destroyed because the project/workspace they belong to no longer exists, labelled ' +
    'by kind (project|workspace). A counter, not a gauge: #2470 measured that `metal.host.gauge` ' +
    'never reaches SigNoz, so a gauge read at scrape time reads 0. Named `metal.orphan.reaped` by ' +
    'SHO-743 (was `metal.runtime.orphans_destroyed`): a reap that a host did not confirm is NOT ' +
    'counted here — see `metal.orphan.reap_failed`.',
})
const orphanReapFailures = meter.createCounter('metal.orphan.reap_failed', {
  description:
    'Orphan reaps a host did not confirm (network error, 5xx, or a non-ok /destroy), labelled by ' +
    'kind (project|workspace). The key keeps its first sighting and is retried after the gap; a ' +
    'sustained rate here is a host that cannot be reached, not a reap in progress.',
})

let last: RuntimeAuditReport | null = null

violationGauge.addCallback((obs) => {
  const counts = { duplicate_split: 0, duplicate_stale_copy: 0, outside_home_region: 0, orphaned: 0 }
  for (const v of last?.violations ?? []) {
    if (v.kind === 'outside_home_region') counts.outside_home_region++
    else if (v.kind === 'orphaned') counts.orphaned++
    else if (v.severity === 'split') counts.duplicate_split++
    else counts.duplicate_stale_copy++
  }
  for (const [kind, n] of Object.entries(counts)) obs.observe(n, { kind })
})

/** The last audit's report (tests, admin surfaces). */
export function getLastRuntimeAudit(): RuntimeAuditReport | null {
  return last
}

/** @internal */
export function _resetRuntimeAudit(): void {
  last = null
}

/** The project a runtime key belongs to, or null when it has no single project. */
export function projectIdOfRuntimeKey(key: string): string | null {
  if (key.startsWith('published:')) return null
  if (key.startsWith('ws:proj:')) return key.slice('ws:proj:'.length) || null
  if (key.startsWith('ws:')) return null
  return key
}

/** Runtime keys held by more than one host. Pure. */
export function findDuplicateRuntimes(rows: RuntimeRow[]): RuntimeViolation[] {
  const byKey = new Map<string, Map<string, boolean>>()
  for (const r of rows) {
    if (r.projectId.startsWith('published:') || !r.host) continue
    const hosts = byKey.get(r.projectId) ?? new Map<string, boolean>()
    // A host listing the key both as running and cached counts as running.
    hosts.set(r.host, (hosts.get(r.host) ?? false) || r.ready)
    byKey.set(r.projectId, hosts)
  }
  const out: RuntimeViolation[] = []
  for (const [key, hosts] of byKey) {
    if (hosts.size < 2) continue
    const running = [...hosts.values()].filter(Boolean).length
    out.push({
      kind: 'duplicate_host',
      key,
      severity: running >= 2 ? 'split' : 'stale_copy',
      hosts: [...hosts.keys()].sort(),
    })
  }
  return out
}

/**
 * Projects whose runtime exists in `region` although their workspace is homed
 * elsewhere. Pure: `homeRegions` maps projectId -> workspace homeRegion (null
 * or absent = unknown/legacy, never a violation). `peerIds` are the configured
 * peer regions: a home region that isn't a peer has nowhere else to run.
 */
export function findOutsideHomeRuntimes(
  rows: RuntimeRow[],
  region: string,
  homeRegions: Map<string, string | null>,
  peerIds: string[],
): RuntimeViolation[] {
  const hostsByProject = new Map<string, Set<string>>()
  const keyByProject = new Map<string, string>()
  for (const r of rows) {
    const projectId = projectIdOfRuntimeKey(r.projectId)
    if (!projectId) continue
    const hosts = hostsByProject.get(projectId) ?? new Set<string>()
    if (r.host) hosts.add(r.host)
    hostsByProject.set(projectId, hosts)
    keyByProject.set(projectId, r.projectId)
  }
  const out: RuntimeViolation[] = []
  for (const [projectId, hosts] of hostsByProject) {
    const homeRegion = homeRegions.get(projectId)
    if (!homeRegion || homeRegion === region || !peerIds.includes(homeRegion)) continue
    out.push({
      kind: 'outside_home_region',
      key: keyByProject.get(projectId)!,
      projectId,
      region,
      homeRegion,
      hosts: [...hosts].sort(),
    })
  }
  return out
}

export interface RuntimeAuditDeps {
  listRuntimes: () => Promise<RuntimeRow[]>
  /** This control plane's region id; null in single-region/local (no home-region check). */
  region?: string | null
  peerIds?: string[]
  /** projectId -> workspace homeRegion. Defaults to a batched database lookup. */
  loadHomeRegions?: (projectIds: string[]) => Promise<Map<string, string | null>>
  /** Which of these ids still have a row. Defaults to a batched database lookup. */
  loadExistence?: RuntimeExistenceLoader
  now?: () => number
}

// ---------------------------------------------------------------------------
// Orphans (SHO-554)
//
// A runtime whose project (or workspace) row is gone keeps running forever:
// deleting a project tears its runtime down, but a workspace delete, the ops
// delete and a user delete only cascade rows, and a destroy the host missed is
// never retried. Nothing reconciled the fleet against the database, so a
// deleted staging project's VM failed every LFS push for 14 days (`401`, because
// a verified runtime token for a missing project fell through to session auth)
// and was refused idle suspend for an equally long time.
//
// `findOrphanedRuntimes` answers "which runtime keys have no owner left" from
// ONE batched lookup per table; `repairOrphanedRuntimes` reaps them through the
// same teardown a project DELETE runs, but only after two sightings at least
// 15 minutes apart.
// ---------------------------------------------------------------------------

/** The row a runtime key belongs to: a project, or a whole workspace. */
export interface RuntimeOwner {
  kind: 'project' | 'workspace'
  id: string
}

/** Project and workspace ids that still have a row. */
export interface RuntimeExistence {
  projects: Set<string>
  workspaces: Set<string>
}

export type RuntimeExistenceLoader = (ids: {
  projectIds: string[]
  workspaceIds: string[]
}) => Promise<RuntimeExistence>

/**
 * Below this many keys, "none of them exist" is plausible (a region whose last
 * projects were just deleted). At or above it, zero rows found means the
 * lookup is asking the wrong database or an empty replica, so the check
 * refuses to call anything an orphan.
 */
export const ORPHAN_MIN_BATCH = 10

/** Project and workspace ids are `uuid()`; anything else is not a key we own. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The project or workspace a runtime key belongs to, or null when it names
 * neither. Covers every key form the control plane assigns:
 *
 *   ws:proj:<projectId>   a project's dev/preview runtime
 *   published:<projectId> a live published site's microVM
 *   <projectId>           a bare legacy project key
 *   ws:<workspaceId>      a workspace session runtime (root repo lives here)
 *
 * A non-uuid id is never treated as an owner: `__POOL__` and any future
 * placeholder key must not be reaped, and skipping them only leaks a VM where
 * destroying one we cannot identify would be a real incident.
 */
export function runtimeOwnerOfKey(key: string): RuntimeOwner | null {
  if (key.startsWith('ws:proj:')) {
    const id = key.slice('ws:proj:'.length)
    return UUID_RE.test(id) ? { kind: 'project', id } : null
  }
  if (key.startsWith('published:')) {
    const id = key.slice('published:'.length)
    return UUID_RE.test(id) ? { kind: 'project', id } : null
  }
  if (key.startsWith('ws:')) {
    const id = key.slice('ws:'.length)
    return UUID_RE.test(id) ? { kind: 'workspace', id } : null
  }
  return UUID_RE.test(key) ? { kind: 'project', id: key } : null
}

/**
 * Runtime keys whose owning row no longer exists. Throws if the lookup throws —
 * the caller must then skip the whole repair (a database blip is not proof that
 * a project was deleted).
 */
export async function findOrphanedRuntimes(
  rows: RuntimeRow[],
  exists: RuntimeExistenceLoader,
): Promise<RuntimeViolation[]> {
  const byKey = new Map<string, { owner: RuntimeOwner; hosts: Set<string> }>()
  for (const r of rows) {
    const owner = runtimeOwnerOfKey(r.projectId)
    if (!owner) continue
    const entry = byKey.get(r.projectId) ?? { owner, hosts: new Set<string>() }
    if (r.host) entry.hosts.add(r.host)
    byKey.set(r.projectId, entry)
  }
  if (byKey.size === 0) return []

  const owners = [...byKey.values()].map((e) => e.owner)
  const projectIds = [...new Set(owners.filter((o) => o.kind === 'project').map((o) => o.id))]
  const workspaceIds = [...new Set(owners.filter((o) => o.kind === 'workspace').map((o) => o.id))]
  const found = await exists({ projectIds, workspaceIds })

  const asked = projectIds.length + workspaceIds.length
  const answered =
    projectIds.filter((id) => found.projects.has(id)).length +
    workspaceIds.filter((id) => found.workspaces.has(id)).length
  if (asked >= ORPHAN_MIN_BATCH && answered === 0) {
    console.error(
      `[metal-audit] REFUSED orphan check: all ${asked} runtime keys came back with no row — ` +
        'the lookup is reading an empty or wrong database, so none of them is treated as orphaned',
    )
    return []
  }

  const out: RuntimeViolation[] = []
  for (const [key, { owner, hosts }] of byKey) {
    const present = owner.kind === 'project' ? found.projects.has(owner.id) : found.workspaces.has(owner.id)
    if (present) continue
    out.push({ kind: 'orphaned', key, ownerKind: owner.kind, ownerId: owner.id, hosts: [...hosts].sort() })
  }
  return out
}

/** Batched `projects` + `workspaces` existence lookup (ids we actually own). */
async function defaultLoadExistence(ids: {
  projectIds: string[]
  workspaceIds: string[]
}): Promise<RuntimeExistence> {
  const projects = new Set<string>()
  const workspaces = new Set<string>()
  if (ids.projectIds.length === 0 && ids.workspaceIds.length === 0) return { projects, workspaces }
  const { prisma } = await import('./prisma')
  for (let i = 0; i < ids.projectIds.length; i += 500) {
    const rows = await prisma.project.findMany({
      where: { id: { in: ids.projectIds.slice(i, i + 500) } },
      select: { id: true },
    })
    for (const r of rows as Array<{ id: string }>) projects.add(r.id)
  }
  for (let i = 0; i < ids.workspaceIds.length; i += 500) {
    const rows = await prisma.workspace.findMany({
      where: { id: { in: ids.workspaceIds.slice(i, i + 500) } },
      select: { id: true },
    })
    for (const r of rows as Array<{ id: string }>) workspaces.add(r.id)
  }
  return { projects, workspaces }
}

async function defaultLoadHomeRegions(projectIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  if (projectIds.length === 0) return out
  const { prisma } = await import('./prisma')
  const projects = await prisma.project.findMany({
    where: { id: { in: projectIds } },
    select: { id: true, workspaceId: true },
  })
  const workspaceIds = [...new Set(projects.map((p: { workspaceId: string }) => p.workspaceId))]
  const workspaces = await prisma.workspace.findMany({
    where: { id: { in: workspaceIds } },
    select: { id: true, homeRegion: true },
  })
  const home = new Map<string, string | null>(
    workspaces.map((w: { id: string; homeRegion: string | null }) => [w.id, w.homeRegion ?? null]),
  )
  for (const p of projects as Array<{ id: string; workspaceId: string }>) {
    out.set(p.id, home.get(p.workspaceId) ?? null)
  }
  return out
}

/**
 * Run one audit: list what the fleet runs, find violations, publish metrics and
 * log each one at error level (`[metal-audit] INVARIANT VIOLATION ...`).
 * Never throws — a detector must not take down the reconcile loop.
 */
export async function auditMetalRuntimes(deps: RuntimeAuditDeps): Promise<RuntimeAuditReport | null> {
  try {
    const rows = await deps.listRuntimes()
    const violations = findDuplicateRuntimes(rows)

    // Orphans are checked whatever the region setup: staging is single-region,
    // and its deleted projects are exactly where the leak lives.
    try {
      violations.push(...(await findOrphanedRuntimes(rows, deps.loadExistence ?? defaultLoadExistence)))
    } catch (err: any) {
      auditErrors.add(1)
      console.warn('[metal-audit] orphan check skipped:', err?.message ?? err)
    }

    const { RAW_REGION_ID, REGION_PEERS } = await import('./region')
    const region = 'region' in deps ? deps.region : RAW_REGION_ID
    const peerIds = deps.peerIds ?? REGION_PEERS.map((p) => p.id)
    if (region && peerIds.length > 0) {
      // A failed home-region lookup (database blip) must not hide duplicates.
      try {
        const projectIds = [
          ...new Set(rows.map((r) => projectIdOfRuntimeKey(r.projectId)).filter((id): id is string => !!id)),
        ]
        const homeRegions = await (deps.loadHomeRegions ?? defaultLoadHomeRegions)(projectIds)
        violations.push(...findOutsideHomeRuntimes(rows, region, homeRegions, peerIds))
      } catch (err: any) {
        auditErrors.add(1)
        console.warn('[metal-audit] home-region check skipped:', err?.message ?? err)
      }
    }

    const report: RuntimeAuditReport = { at: (deps.now ?? Date.now)(), runtimes: rows.length, violations }
    last = report
    for (const v of violations) {
      if (v.kind === 'duplicate_host') {
        console.error(
          `[metal-audit] INVARIANT VIOLATION duplicate_host (${v.severity}): ${v.key} is held by ${v.hosts.join(', ')}`,
        )
      } else if (v.kind === 'orphaned') {
        console.error(
          `[metal-audit] INVARIANT VIOLATION orphaned: ${v.key} runs on ${v.hosts.join(', ')} but no ` +
            `${v.ownerKind} row ${v.ownerId} exists`,
        )
      } else {
        console.error(
          `[metal-audit] INVARIANT VIOLATION outside_home_region: ${v.projectId} runs in ${v.region} on ` +
            `${v.hosts.join(', ')} but its workspace is homed in ${v.homeRegion}`,
        )
      }
    }
    return report
  } catch (err: any) {
    auditErrors.add(1)
    console.warn('[metal-audit] audit failed:', err?.message ?? err)
    return null
  }
}

// ---------------------------------------------------------------------------
// Repair (SHO-666)
//
// The audit used to only log a `split`, and a split outlived every release
// because agent self-update adopted BOTH live VMs. So the reconciler leader now
// repairs what it can prove is safe, and says out loud what it cannot.
//
// A split is repairable when all of these hold:
//   - the placement exists and names one of the two holders (that copy is the
//     one the control plane routes to, and the one that keeps the durable keys),
//   - the OTHER copy is not busy, has no active stream, and holds nothing
//     durable does not (the agent refuses a discard in exactly those cases too,
//     so this is a pre-check that produces a legible log line, not a safety
//     guard),
//   - the key has not been attempted in the last SPLIT_REPAIR_INTERVAL_MS.
// Anything else is logged as `SPLIT NEEDS A PERSON` with the reason, and the
// alert rules page for it. `stale_copy` is never repaired here: only one copy
// is running, so nothing is being written twice, and the alert covers it.
// ---------------------------------------------------------------------------

/** The per-key outcome of a repair attempt. */
export type SplitRepairOutcome =
  | { key: string; outcome: 'repaired'; kept: string; discarded: string; harvested?: string[] }
  | { key: string; outcome: 'needs_person'; reason: string; hosts: string[] }

export interface SplitRepairDeps {
  /** Placement owner of a runtime key (the registry's view). */
  getPlacement: (key: string) => Promise<{ hostId: string } | null>
  /** `/status` for one key on one host. `undefined` = the host did not answer. */
  hostStatus: (
    key: string,
    hostId: string,
  ) => Promise<{ state?: string; busy?: boolean; activeStreams?: number; durability?: { state?: string } } | undefined>
  /** Stop one host's copy, writing nothing durable. */
  discardCopy: (
    key: string,
    hostId: string,
  ) => Promise<{ discarded: boolean; alreadyStopped?: boolean; refused?: boolean; reason?: string; harvested?: string[] }>
  now?: () => number
  /** Minimum gap between attempts for one key. Default 10 minutes. */
  minIntervalMs?: number
}

export const SPLIT_REPAIR_INTERVAL_MS = 10 * 60_000

/** Last repair attempt per key, so a key that needs a person is not re-probed every tick. */
const lastRepairAt = new Map<string, number>()

/** @internal — tests start from a clean slate. */
export function _resetSplitRepairState(): void {
  lastRepairAt.clear()
}

/**
 * Repair the splits in `report` that are provably safe to repair. Never throws:
 * a repair must not take down the reconcile loop, and the next tick retries.
 */
export async function repairSplitViolations(
  report: RuntimeAuditReport,
  deps: SplitRepairDeps,
): Promise<SplitRepairOutcome[]> {
  const now = deps.now ?? Date.now
  const minIntervalMs = deps.minIntervalMs ?? SPLIT_REPAIR_INTERVAL_MS
  const out: SplitRepairOutcome[] = []

  for (const v of report.violations) {
    if (v.kind !== 'duplicate_host' || v.severity !== 'split') continue
    const at = now()
    const prev = lastRepairAt.get(v.key)
    if (prev !== undefined && at - prev < minIntervalMs) continue
    lastRepairAt.set(v.key, at)

    const needsPerson = (reason: string) => {
      out.push({ key: v.key, outcome: 'needs_person', reason, hosts: v.hosts })
      splitRepairs.add(1, { outcome: 'needs_person' })
      console.error(`[metal-audit] SPLIT NEEDS A PERSON ${v.key}: ${reason} (hosts: ${v.hosts.join(', ')})`)
    }

    let placement: { hostId: string } | null = null
    try {
      placement = await deps.getPlacement(v.key)
    } catch (err: any) {
      needsPerson(`the placement could not be read (${err?.message ?? err})`)
      continue
    }
    if (!placement?.hostId) {
      needsPerson('no placement — the control plane cannot say which copy is the real one')
      continue
    }
    if (!v.hosts.includes(placement.hostId)) {
      needsPerson(`the placement names ${placement.hostId}, which holds neither copy`)
      continue
    }
    const extra = v.hosts.filter((h) => h !== placement.hostId)
    if (extra.length !== 1) {
      needsPerson(`${extra.length} copies besides the owner — not a single extra copy to drop`)
      continue
    }
    const victim = extra[0]

    let status: Awaited<ReturnType<SplitRepairDeps['hostStatus']>>
    try {
      status = await deps.hostStatus(v.key, victim)
    } catch (err: any) {
      needsPerson(`${victim} did not answer /status (${err?.message ?? err})`)
      continue
    }
    if (!status) {
      needsPerson(`${victim} did not answer /status`)
      continue
    }
    if (status.state === 'assigning') {
      needsPerson(`${victim} is still booting the copy — nothing to discard yet`)
      continue
    }
    if (status.busy === true || (status.activeStreams ?? 0) > 0) {
      needsPerson(`${victim} is busy (busy=${status.busy === true}, streams=${status.activeStreams ?? 0})`)
      continue
    }
    if (status.durability?.state && status.durability.state !== 'ok') {
      // Often the owner is the copy that just booted and saved, so the work is
      // on the copy we would otherwise drop. Say so plainly: the repair is a
      // swap, which needs a person to name the copy to keep.
      needsPerson(
        `${victim} holds work durable does not (durability=${status.durability.state}) — ` +
          `if ${placement.hostId} is the empty copy, discard the OWNER instead: ` +
          `discardCopy(${v.key}, ${placement.hostId}, { keepHostId: '${victim}' })`,
      )
      continue
    }

    let r: Awaited<ReturnType<SplitRepairDeps['discardCopy']>>
    try {
      r = await deps.discardCopy(v.key, victim)
    } catch (err: any) {
      needsPerson(`discarding ${victim} failed (${err?.message ?? err})`)
      continue
    }
    if (!r.discarded) {
      needsPerson(`discarding ${victim} was refused (${r.reason ?? 'unknown reason'})`)
      continue
    }
    out.push({
      key: v.key,
      outcome: 'repaired',
      kept: placement.hostId,
      discarded: victim,
      ...(r.harvested?.length ? { harvested: r.harvested } : {}),
    })
    splitRepairs.add(1, { outcome: 'repaired' })
    console.log(
      `[metal-audit] REPAIRED split ${v.key}: kept ${placement.hostId}, discarded ${victim}` +
        (r.harvested?.length ? ` (harvested to ${r.harvested.join(', ')})` : ''),
    )
  }

  return out
}

// ---------------------------------------------------------------------------
// Reaping orphans (SHO-554)
//
// An orphaned runtime is destroyed through `destroyProject(key)`, the same
// teardown a project DELETE runs: it stops the VM and drops the local and
// durable snapshot. There is nothing left to lose — the owning row is gone.
//
// It still has to be cautious, because a wrong answer deletes a live user's VM:
//   - the audit's existence lookup is batched and read-only; if it throws, there
//     are no orphan violations and nothing is touched;
//   - a key must be seen missing in TWO audits at least 15 minutes apart. A
//     leader change, a database blip, a half-applied delete all resolve inside
//     that window and reset the clock instead of starting a destroy;
//   - at most 20 destroys per tick, so the staging backlog of ~130 drains over
//     a few ticks rather than in one burst.
// ---------------------------------------------------------------------------

/** Time between the two sightings a key must survive before it is reaped. */
export const ORPHAN_RESIGHT_GAP_MS = 15 * 60_000

/** Maximum destroys per reconcile tick. */
export const ORPHAN_MAX_DESTROYS_PER_TICK = 20

export type OrphanRepairOutcome =
  | {
      key: string
      outcome: 'destroyed'
      ownerKind: 'project' | 'workspace'
      firstSeen: number
      hosts: string[]
    }
  | { key: string; outcome: 'awaiting_second_sighting'; firstSeen: number }
  | { key: string; outcome: 'deferred_cap' }
  | { key: string; outcome: 'failed'; error: string }

export interface OrphanRepairDeps {
  /**
   * Tear a runtime down (the controller's `destroyProject`: VM + snapshots).
   * `hosts` is where the audit SAW the key, which is the only way to reach it
   * once its placement was cleared with the owning row. The returned report's
   * `failures` are hosts that did not confirm — the VM is still there, so the
   * reap counts as failed and is retried (SHO-743).
   */
  destroyProject: (
    key: string,
    opts: { hosts: string[] },
  ) => Promise<{ failures?: Array<{ hostId: string; error: string }> } | void>
  now?: () => number
  /** Minimum gap between the two sightings. Default 15 minutes. */
  minSightingGapMs?: number
  /** Maximum destroys per call. Default 20. */
  maxDestroys?: number
}

/** First sighting (epoch ms) per runtime key that had no owner row. */
const orphanFirstSeen = new Map<string, number>()

/** @internal — tests start from a clean slate. */
export function _resetOrphanRepairState(): void {
  orphanFirstSeen.clear()
}

/**
 * Reap the orphans in `report`, subject to the guards above. Never throws: the
 * next tick retries. A key whose destroy fails keeps its first sighting, so it
 * is retried on a later tick.
 */
export async function repairOrphanedRuntimes(
  report: RuntimeAuditReport,
  deps: OrphanRepairDeps,
): Promise<OrphanRepairOutcome[]> {
  const now = deps.now ?? Date.now
  const minSightingGapMs = deps.minSightingGapMs ?? ORPHAN_RESIGHT_GAP_MS
  const maxDestroys = deps.maxDestroys ?? ORPHAN_MAX_DESTROYS_PER_TICK
  const out: OrphanRepairOutcome[] = []

  const orphans = report.violations.filter(
    (v): v is Extract<RuntimeViolation, { kind: 'orphaned' }> => v.kind === 'orphaned',
  )
  // Forget keys that are owned again: an id that comes back must earn two fresh
  // sightings before it can be reaped.
  const present = new Set(orphans.map((o) => o.key))
  for (const key of [...orphanFirstSeen.keys()]) {
    if (!present.has(key)) orphanFirstSeen.delete(key)
  }
  if (orphans.length === 0) return out

  const at = now()
  let destroyed = 0
  for (const v of orphans) {
    const firstSeen = orphanFirstSeen.get(v.key)
    if (firstSeen === undefined) {
      orphanFirstSeen.set(v.key, at)
      out.push({ key: v.key, outcome: 'awaiting_second_sighting', firstSeen: at })
      continue
    }
    if (at - firstSeen < minSightingGapMs) {
      out.push({ key: v.key, outcome: 'awaiting_second_sighting', firstSeen })
      continue
    }
    if (destroyed >= maxDestroys) {
      out.push({ key: v.key, outcome: 'deferred_cap' })
      continue
    }
    let report: { failures?: Array<{ hostId: string; error: string }> } | void
    try {
      report = await deps.destroyProject(v.key, { hosts: v.hosts })
    } catch (err: any) {
      out.push({ key: v.key, outcome: 'failed', error: err?.message ?? String(err) })
      orphanReapFailures.add(1, { kind: v.ownerKind })
      // Back off one gap before the next attempt: a host that cannot be reached
      // must not be hammered on every tick, once per orphan.
      orphanFirstSeen.set(v.key, at)
      console.error(`[metal-audit] failed to destroy orphaned runtime ${v.key}: ${err?.message ?? err}`)
      continue
    }
    const failures = report?.failures ?? []
    if (failures.length > 0) {
      // The VM is still assigned on those hosts. Never count it as reaped, and
      // back off a gap before retrying: staging's 14 orphans survived precisely
      // because a swallowed host error read as success here (SHO-743).
      const reason = failures.map((f) => `${f.hostId} (${f.error})`).join(', ')
      out.push({ key: v.key, outcome: 'failed', error: reason })
      orphanReapFailures.add(1, { kind: v.ownerKind })
      orphanFirstSeen.set(v.key, at)
      console.error(`[metal-audit] orphan reap NOT confirmed for ${v.key}: ${reason}`)
      continue
    }
    // Start the clock over: if the VM survives the destroy (a host missed it),
    // the next attempt is at least another gap away instead of every tick.
    orphanFirstSeen.delete(v.key)
    destroyed++
    orphansDestroyed.add(1, { kind: v.ownerKind })
    console.log(
      `[metal-audit] destroyed orphaned runtime ${v.key} on ${v.hosts.join(', ')} ` +
        `(no ${v.ownerKind} row since ${new Date(firstSeen).toISOString()})`,
    )
    out.push({ key: v.key, outcome: 'destroyed', ownerKind: v.ownerKind, firstSeen, hosts: v.hosts })
  }

  return out
}
