// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Auto-growing a workspace drive (SHO-697).
 *
 * A drive that fills up should grow by itself and be charged, the way Supabase
 * does — not fail an agent with ENOSPC and wait for someone to click Settings.
 * The API owns the decision (it holds the wallet and the plan); the guest only
 * samples its own `statfs` and asks.
 *
 * Two properties matter more than the happy path:
 *
 *   - **One apply path.** `applyDiskSize` is what the PUT routes and the
 *     auto-grow both call, so the column write, the live grow and `growError`
 *     can never disagree about what a grow means.
 *   - **Never a surprise bill.** A grow is free inside the tier's included GiB.
 *     Growth into the paid add-on needs `canBuyAddon` and passes the same
 *     `diskSpendPreflight` a click does; a refused grow notifies the people
 *     who can fix it at most once a day.
 */

import { prisma } from '../lib/prisma'
import {
  resolveWorkspaceDiskMiB,
  workspaceDiskCeilingGiB,
  workspaceDiskIncludedGiB,
  type InstanceSizeName,
} from '../config/instance-sizes'
import { diskAddonMonthlyUsd } from '../config/disk-pricing'
import {
  diskSpendPreflight,
  instanceMinScale,
  resolveDiskAddonEligibility,
  type DiskSubstrate,
} from './project-disk.service'
import { notifyWorkspaceBillingAdmins } from './notification.service'

/** Grow when the drive is this full. */
export const DISK_AUTO_GROW_PERCENT = 90
/** The new size is at least the old one × this. */
export const DISK_AUTO_GROW_FACTOR = 1.5
/** …and at least this much headroom above what is used. */
export const DISK_AUTO_GROW_HEADROOM_GIB = 5
/** One grow per drive per hour, so a burst cannot ratchet a drive upward. */
export const DISK_AUTO_GROW_COOLDOWN_MS = 60 * 60 * 1000
/** ENOSPC is urgent, but still not more than one grow per ten minutes. */
export const DISK_AUTO_GROW_ENOSPC_COOLDOWN_MS = 10 * 60 * 1000
/** A refused grow is worth telling someone about once a day, from here up. */
export const DISK_AUTO_GROW_NOTIFY_PERCENT = 95

/** Which drive is being sized. `id` is a project id or a workspace id. */
export type DiskAutoGrowScope = { kind: 'project'; id: string } | { kind: 'workspace'; id: string }

export function diskScopeKey(scope: DiskAutoGrowScope): string {
  return `${scope.kind}:${scope.id}`
}

export interface PlanAutoGrowInput {
  currentGiB: number
  usedBytes: number
  totalBytes: number
  /** Hard ceiling for this tier + the fleet cap (`workspaceDiskCeilingGiB`). */
  ceilingGiB: number
  /** `Workspace.diskAutoGrowMaxGiB`, when the person set one. */
  maxGiB?: number | null
  lastGrewAt?: Date | null
  now?: Date
  /** The guest hit ENOSPC — grow now, not at the 90% threshold. */
  enospc?: boolean
  /** `Workspace.diskAutoGrow` (off means every drive in it stays put). */
  enabled?: boolean
}

export type PlanAutoGrowResult =
  | { grow: true; toGiB: number; usedPercent: number }
  | {
      grow: false
      reason: 'disabled' | 'below_threshold' | 'at_ceiling' | 'cooldown'
      usedPercent: number
    }

/**
 * The pure decision: should this drive grow, and to what?
 *
 * Kept separate from the writes so every rule — the 90% threshold, the ×1.5
 * growth, the +5 GiB headroom floor, the tier and per-drive caps, and the
 * cooldown — is unit-testable without a VM or a database.
 */
export function planAutoGrow(input: PlanAutoGrowInput): PlanAutoGrowResult {
  const now = input.now ?? new Date()
  const totalBytes = input.totalBytes > 0 ? input.totalBytes : 0
  const usedPercent = totalBytes > 0 ? (input.usedBytes / totalBytes) * 100 : 0

  if (input.enabled === false) return { grow: false, reason: 'disabled', usedPercent }
  if (usedPercent < DISK_AUTO_GROW_PERCENT && !input.enospc) {
    return { grow: false, reason: 'below_threshold', usedPercent }
  }

  const cooldownMs = input.enospc ? DISK_AUTO_GROW_ENOSPC_COOLDOWN_MS : DISK_AUTO_GROW_COOLDOWN_MS
  if (input.lastGrewAt && now.getTime() - input.lastGrewAt.getTime() < cooldownMs) {
    return { grow: false, reason: 'cooldown', usedPercent }
  }

  const usedGiB = usedPercent > 0 ? input.usedBytes / 1024 ** 3 : 0
  const cap = Math.min(
    input.ceilingGiB,
    typeof input.maxGiB === 'number' && input.maxGiB > 0 ? input.maxGiB : Number.POSITIVE_INFINITY,
  )
  const wanted = Math.ceil(
    Math.max(input.currentGiB * DISK_AUTO_GROW_FACTOR, usedGiB + DISK_AUTO_GROW_HEADROOM_GIB),
  )
  const toGiB = Math.min(wanted, cap)
  if (toGiB <= input.currentGiB) return { grow: false, reason: 'at_ceiling', usedPercent }
  return { grow: true, toGiB, usedPercent }
}

/** Which substrate owns a drive, for the grow call and the panel. */
export async function diskSubstrateFor(scope: DiskAutoGrowScope): Promise<DiskSubstrate> {
  if (process.env.SHOGO_LOCAL_MODE === 'true' || !process.env.KUBERNETES_SERVICE_HOST) return 'local'
  try {
    if (scope.kind === 'project') {
      const { getProjectSubstrate } = await import('../lib/substrate/router')
      const substrate = await getProjectSubstrate(scope.id)
      return substrate.kind === 'metal' ? 'metal' : 'knative'
    }
    const { isMetalEnabled } = await import('../lib/metal-eligibility')
    return isMetalEnabled() ? 'metal' : 'knative'
  } catch (err: any) {
    console.warn(`[DiskAutoGrow] substrate probe failed for ${diskScopeKey(scope)}:`, err?.message ?? err)
    return 'knative'
  }
}

export interface ApplyDiskSizeResult {
  growError?: string
  /**
   * Nothing was live to grow, so the saved size applies on the next open. The
   * API returns it so Settings says "applies the next time it opens" instead of
   * showing a success that did not happen (SHO-701).
   */
  pending?: 'next_open'
}

/**
 * Write the new size, grow the live drive, and report whether the guest
 * actually saw it. The one place a size change is applied — the PUT routes and
 * auto-grow both come through here.
 */
export async function applyDiskSize(
  scope: DiskAutoGrowScope,
  opts: {
    sizeGiB: number
    instanceSize: InstanceSizeName
    substrate: DiskSubstrate
    /** Set when auto-grow made the change, for the "Last grew" line. */
    grewAt?: Date
  },
): Promise<ApplyDiskSizeResult> {
  if (scope.kind === 'project') {
    await prisma.project.update({
      where: { id: scope.id },
      data: {
        workspaceDiskGiB: opts.sizeGiB,
        ...(opts.grewAt ? { diskAutoGrewAt: opts.grewAt } : {}),
      },
    })
  } else {
    await prisma.workspace.update({
      where: { id: scope.id },
      data: {
        runtimeDiskGiB: opts.sizeGiB,
        ...(opts.grewAt ? { runtimeDiskAutoGrewAt: opts.grewAt } : {}),
      },
    })
  }

  // A project that isn't running picks the size up on its next open (the
  // assign env carries it). `minScale` is passed through so this never
  // downgrades an always-on project's runtime.
  if (opts.substrate !== 'metal') return {}
  try {
    const { resizeProjectRuntime, resizeWorkspaceRuntime } = await import('../lib/substrate/router')
    if (scope.kind === 'project') {
      const outcomes = await resizeProjectRuntime(scope.id, {
        disk: `${opts.sizeGiB}Gi`,
        minScale: instanceMinScale(opts.instanceSize),
      })
      const failed = (outcomes ?? []).find((o) => o.error || o.disk === 'unsupported')
      if (failed) {
        const growError = failed.error ?? `the live runtime did not grow (${failed.disk})`
        console.warn(`[DiskAutoGrow] live grow for ${scope.id} did not apply:`, growError)
        return { growError }
      }
      // Nothing live to grow: saved, and applied the next time the project opens.
      if ((outcomes ?? []).some((o) => o.pending === 'next_open')) return { pending: 'next_open' }
      return {}
    }
    const outcomes = await resizeWorkspaceRuntime(scope.id, { disk: `${opts.sizeGiB}Gi` })
    const failed = outcomes.find((o) => o.error || o.disk === 'unsupported')
    if (failed) {
      const growError = failed.error ?? `the live runtime did not grow (${failed.disk})`
      console.warn(`[DiskAutoGrow] live grow for ${diskScopeKey(scope)} did not apply:`, growError)
      return { growError }
    }
    if (outcomes.some((o) => o.pending === 'next_open')) return { pending: 'next_open' }
    return {}
  } catch (err: any) {
    const growError = err?.message ?? String(err)
    console.warn(`[DiskAutoGrow] live grow for ${diskScopeKey(scope)} failed:`, growError)
    return { growError }
  }
}

interface DriveState {
  workspaceId: string
  /** The workspace whose wallet pays (the parent, for a sub-team). */
  billingWorkspaceId: string
  instanceSize: InstanceSizeName
  label: string
  currentGiB: number
  lastGrewAt: Date | null
  autoGrow: boolean
  autoGrowMaxGiB: number | null
}

async function loadDrive(scope: DiskAutoGrowScope): Promise<DriveState | null> {
  if (scope.kind === 'project') {
    const project = await prisma.project.findUnique({
      where: { id: scope.id },
      select: {
        name: true,
        workspaceDiskGiB: true,
        diskAutoGrewAt: true,
        workspace: {
          select: {
            id: true,
            instanceSize: true,
            diskAutoGrow: true,
            diskAutoGrowMaxGiB: true,
          },
        },
      },
    })
    if (!project?.workspace) return null
    const instanceSize = (project.workspace.instanceSize ?? 'micro') as InstanceSizeName
    const { resolveBillingWorkspaceId } = await import('./billing.service')
    return {
      workspaceId: project.workspace.id,
      billingWorkspaceId: await resolveBillingWorkspaceId(project.workspace.id),
      instanceSize,
      label: project.name ?? 'this project',
      currentGiB: resolveWorkspaceDiskMiB(project.workspaceDiskGiB, instanceSize) / 1024,
      lastGrewAt: project.diskAutoGrewAt,
      autoGrow: project.workspace.diskAutoGrow !== false,
      autoGrowMaxGiB: project.workspace.diskAutoGrowMaxGiB ?? null,
    }
  }
  const workspace = await prisma.workspace.findUnique({
    where: { id: scope.id },
    select: {
      name: true,
      runtimeDiskGiB: true,
      runtimeDiskAutoGrewAt: true,
      instanceSize: true,
      diskAutoGrow: true,
      diskAutoGrowMaxGiB: true,
    },
  })
  if (!workspace) return null
  const instanceSize = (workspace.instanceSize ?? 'micro') as InstanceSizeName
  const { resolveBillingWorkspaceId } = await import('./billing.service')
  return {
    workspaceId: scope.id,
    billingWorkspaceId: await resolveBillingWorkspaceId(scope.id),
    instanceSize,
    label: workspace.name ? `${workspace.name} (workspace runtime)` : 'the workspace runtime',
    currentGiB: resolveWorkspaceDiskMiB(workspace.runtimeDiskGiB, instanceSize) / 1024,
    lastGrewAt: workspace.runtimeDiskAutoGrewAt,
    autoGrow: workspace.diskAutoGrow !== false,
    autoGrowMaxGiB: workspace.diskAutoGrowMaxGiB ?? null,
  }
}

async function notifyDrive(
  drive: DriveState,
  scope: DiskAutoGrowScope,
  payload: { title: string; message: string; dedupeKey: string; actionUrl: string },
): Promise<void> {
  const metadata = { diskScope: scope.kind, diskId: scope.id }
  const targets = [drive.workspaceId]
  if (drive.billingWorkspaceId !== drive.workspaceId) targets.push(drive.billingWorkspaceId)
  for (const workspaceId of new Set(targets)) {
    await notifyWorkspaceBillingAdmins(workspaceId, {
      type: 'usage_threshold',
      title: payload.title,
      message: payload.message,
      dedupeKey: payload.dedupeKey,
      actionUrl: payload.actionUrl,
      metadata,
    })
  }
}

export interface AutoGrowRequest {
  usedBytes: number
  totalBytes: number
  /** The guest hit ENOSPC on a write. */
  enospc?: boolean
  now?: Date
}

export interface AutoGrowResult {
  grew: boolean
  fromGiB: number
  toGiB: number
  reason?: string
}

function startOfUtcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/**
 * Grow `scope` if it is full enough, affordable and not cooling down. The
 * guest's request is untrusted input: only the numbers it measured are used,
 * and every decision here is the API's.
 */
export async function autoGrowDisk(
  scope: DiskAutoGrowScope,
  request: AutoGrowRequest,
): Promise<AutoGrowResult> {
  const now = request.now ?? new Date()
  const drive = await loadDrive(scope)
  if (!drive) return { grew: false, fromGiB: 0, toGiB: 0, reason: 'not_found' }

  if (process.env.SHOGO_LOCAL_MODE === 'true') {
    return { grew: false, fromGiB: drive.currentGiB, toGiB: drive.currentGiB, reason: 'disabled' }
  }

  // Cheap pass first: threshold, cooldown and the off switch need no plan or
  // wallet lookup. The sampler asks every minute, so the common "not full yet"
  // path must stay one row read.
  const near = planAutoGrow({
    currentGiB: drive.currentGiB,
    usedBytes: request.usedBytes,
    totalBytes: request.totalBytes,
    ceilingGiB: drive.currentGiB,
    maxGiB: drive.autoGrowMaxGiB,
    lastGrewAt: drive.lastGrewAt,
    now,
    enospc: request.enospc,
    enabled: drive.autoGrow,
  })
  if (!near.grow && near.reason !== 'at_ceiling') {
    return { grew: false, fromGiB: drive.currentGiB, toGiB: drive.currentGiB, reason: near.reason }
  }

  const eligibility = await resolveDiskAddonEligibility(drive.workspaceId)
  const ceilingGiB = workspaceDiskCeilingGiB(drive.instanceSize, {
    canBuyAddon: eligibility.canBuyAddon,
  })
  const plan = planAutoGrow({
    currentGiB: drive.currentGiB,
    usedBytes: request.usedBytes,
    totalBytes: request.totalBytes,
    ceilingGiB,
    maxGiB: drive.autoGrowMaxGiB,
    lastGrewAt: drive.lastGrewAt,
    now,
    enospc: request.enospc,
    enabled: drive.autoGrow,
  })
  if (!plan.grow) {
    // Only a real blocker is worth a notification. A cooldown means a grow just
    // happened, so "it can't grow" would be alarming and wrong.
    if (plan.reason === 'at_ceiling' && plan.usedPercent >= DISK_AUTO_GROW_NOTIFY_PERCENT) {
      await notifyDrive(drive, scope, {
        title: `${drive.label} disk is full`,
        message:
          `Disk for ${drive.label} is ${Math.round(plan.usedPercent)}% full and can't grow` +
          ` automatically (it is at its ${ceilingGiB} GiB limit). Free space or raise the size in Settings → Disk.`,
        dedupeKey: `disk-grow-blocked:${diskScopeKey(scope)}:${startOfUtcDay(now)}`,
        actionUrl: '/settings?tab=disk',
      }).catch(() => {})
    }
    return { grew: false, fromGiB: drive.currentGiB, toGiB: drive.currentGiB, reason: plan.reason }
  }

  const spend = await diskSpendPreflight(drive.workspaceId, {
    fromGiB: drive.currentGiB,
    toGiB: plan.toGiB,
    instanceSize: drive.instanceSize,
  })
  if (!spend.ok) {
    await notifyDrive(drive, scope, {
      title: `${drive.label} disk is full`,
      message: `${spend.message} Disk for ${drive.label} is ${Math.round(plan.usedPercent)}% full.`,
      dedupeKey: `disk-grow-blocked:${diskScopeKey(scope)}:${startOfUtcDay(now)}`,
      actionUrl: '/settings?tab=billing',
    }).catch(() => {})
    return { grew: false, fromGiB: drive.currentGiB, toGiB: drive.currentGiB, reason: spend.code }
  }

  const substrate = await diskSubstrateFor(scope)
  const { growError } = await applyDiskSize(scope, {
    sizeGiB: plan.toGiB,
    instanceSize: drive.instanceSize,
    substrate,
    grewAt: now,
  })

  const includedGiB = workspaceDiskIncludedGiB(drive.instanceSize)
  const monthlyUsd = diskAddonMonthlyUsd(
    Math.max(0, plan.toGiB - includedGiB) - Math.max(0, drive.currentGiB - includedGiB),
  )
  if (!growError) {
    await notifyDrive(drive, scope, {
      title: `${drive.label} disk grew to ${plan.toGiB} GiB`,
      message:
        `Disk for ${drive.label} grew from ${drive.currentGiB} to ${plan.toGiB} GiB` +
        ` (${Math.round(plan.usedPercent)}% full).` +
        (monthlyUsd > 0 ? ` +$${monthlyUsd.toFixed(2)}/mo, billed daily.` : ''),
      dedupeKey: `disk-grown:${diskScopeKey(scope)}:${plan.toGiB}`,
      actionUrl: '/settings?tab=disk',
    }).catch(() => {})
  }

  return {
    grew: true,
    fromGiB: drive.currentGiB,
    toGiB: plan.toGiB,
    ...(growError ? { reason: growError } : {}),
  }
}
