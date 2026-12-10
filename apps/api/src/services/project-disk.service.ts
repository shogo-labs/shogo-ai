// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Per-project workspace-drive sizing (SHO-349).
 *
 * A metal project's files live on its own sparse ext4 drive (label `shogo-ws`,
 * mounted at /data, bind-mounted onto /app/workspace). This service answers two
 * questions for `GET/PUT /api/projects/:id/disk`:
 *
 *   - what size is in force, and may this plan ask for more?
 *   - what does the guest actually have on it right now?
 *
 * The plan ceiling and the never-shrink rule live in
 * `apps/api/src/config/instance-sizes.ts` (`resolveWorkspaceDiskMiB`) so the
 * env builder that ships `SHOGO_VM_DISK_MIB` to the host and this route can
 * never disagree. Kept pure here so both are unit-testable without a VM.
 */

import {
  DEFAULT_WORKSPACE_DISK_GIB,
  INSTANCE_SIZES,
  resolveWorkspaceDiskMiB,
  workspaceDiskCeilingGiB,
  workspaceDiskIncludedGiB,
  type InstanceSizeName,
} from '../config/instance-sizes'
import {
  DISK_ADDON_USD_PER_GIB_MONTH,
  diskAddonDailyUsd,
  diskAddonMonthlyUsd,
} from '../config/disk-pricing'
import type { UsageBlockReason } from './usage-limits'

export type DiskSubstrate = 'metal' | 'knative' | 'local'

export interface RuntimeDiskUsage {
  usedBytes: number
  totalBytes: number
}

export interface ProjectDiskDescription {
  /** What the project asked for; null = never set (fleet default). */
  requestedGiB: number | null
  /** The size actually in force (clamped to the ceiling, never below default). */
  effectiveGiB: number
  defaultGiB: number
  /** GiB this tier includes before the paid add-on. */
  includedGiB: number
  /** Largest size this workspace may ask for (200 when it can buy the add-on). */
  maxGiB: number
  /** GiB above the tier's included amount — the part that is billed. */
  addonGiB: number
  /** USD per GiB-month for the add-on. */
  pricePerGiBMonthUsd: number
  /** Monthly price of the current add-on GiB. */
  addonMonthlyUsd: number
  /** True when `effectiveGiB` is below `maxGiB`. */
  canIncrease: boolean
  /** Why not, when `canIncrease` is false. */
  reason?: 'plan_ceiling' | 'plan_required'
  /** True when this workspace may buy disk above what its tier includes. */
  canBuyAddon: boolean
  /** Why not, when `canBuyAddon` is false. */
  buyBlockedReason?: 'plan_required' | 'usage_limit_reached'
  /** Live usage from the guest; null when the runtime is down (never wakes it). */
  usage: (RuntimeDiskUsage & { measuredAt: string }) | null
  substrate: DiskSubstrate
  /** Auto-grow (SHO-697): drives grow themselves at 90% full. */
  autoGrow: boolean
  /** Optional per-drive cap on auto-grow, in GiB; null = no extra cap. */
  autoGrowMaxGiB: number | null
  /** Last time auto-grow raised this drive; null when it never has. */
  lastGrewAt: string | null
  /** The workspace whose wallet pays for the add-on, when it differs. */
  billedTo: { workspaceId: string; name: string | null } | null
  /** The workspace that owns this drive (auto-grow is set per workspace). */
  workspaceId: string | null
}

/** Trim a byte count to a whole GiB, for the numbers shown in the UI. */
export function giB(bytes: number): number {
  return Math.round((bytes / 1024 ** 3) * 10) / 10
}

export function describeProjectDisk(args: {
  requestedGiB: number | null | undefined
  instanceSize: InstanceSizeName
  substrate: DiskSubstrate
  /** Whether this workspace may buy the disk add-on (paid plan, wallet funded). */
  canBuyAddon?: boolean
  /** Why the add-on is blocked, when `canBuyAddon` is false. */
  buyBlockedReason?: 'plan_required' | 'usage_limit_reached'
  usage?: RuntimeDiskUsage | null
  measuredAt?: Date
  autoGrow?: boolean
  autoGrowMaxGiB?: number | null
  lastGrewAt?: Date | null
  billedTo?: { workspaceId: string; name: string | null } | null
  workspaceId?: string | null
}): ProjectDiskDescription {
  const requested = typeof args.requestedGiB === 'number' ? args.requestedGiB : null
  const canBuyAddon = args.canBuyAddon ?? false
  const effectiveGiB = resolveWorkspaceDiskMiB(requested, args.instanceSize) / 1024
  const includedGiB = workspaceDiskIncludedGiB(args.instanceSize)
  const maxGiB = workspaceDiskCeilingGiB(args.instanceSize, { canBuyAddon })
  const addonGiB = Math.max(0, effectiveGiB - includedGiB)
  const usage = args.usage
    ? { ...args.usage, measuredAt: (args.measuredAt ?? new Date()).toISOString() }
    : null
  const canIncrease = effectiveGiB < maxGiB
  return {
    requestedGiB: requested,
    effectiveGiB,
    defaultGiB: DEFAULT_WORKSPACE_DISK_GIB,
    includedGiB,
    maxGiB,
    addonGiB,
    pricePerGiBMonthUsd: DISK_ADDON_USD_PER_GIB_MONTH,
    addonMonthlyUsd: diskAddonMonthlyUsd(addonGiB),
    canIncrease,
    ...(canIncrease ? {} : { reason: canBuyAddon ? ('plan_ceiling' as const) : ('plan_required' as const) }),
    canBuyAddon,
    ...(canBuyAddon ? {} : { buyBlockedReason: args.buyBlockedReason ?? ('plan_required' as const) }),
    usage,
    substrate: args.substrate,
    autoGrow: args.autoGrow ?? true,
    autoGrowMaxGiB: typeof args.autoGrowMaxGiB === 'number' ? args.autoGrowMaxGiB : null,
    lastGrewAt: args.lastGrewAt ? args.lastGrewAt.toISOString() : null,
    billedTo: args.billedTo ?? null,
    workspaceId: args.workspaceId ?? null,
  }
}

export type DiskChangePlan =
  | { ok: true; sizeGiB: number }
  | { ok: false; status: 400 | 402 | 422; code: string; message: string }

/**
 * Validate a requested new size against the ceiling. Does NOT check the
 * caller's role — that is the route's job (workspace admin/owner).
 *
 * Disks never shrink: a request below the size already in force is refused
 * with 422 `cannot_shrink` (ext4 cannot shrink online, and the drive is sparse
 * anyway). A request above what the tier includes is refused with 402
 * `plan_required` when the workspace may not buy the add-on, and 422
 * `plan_ceiling` when it may but asked for more than the hard cap.
 */
export function planDiskChange(
  sizeGiB: unknown,
  instanceSize: InstanceSizeName,
  opts: { canBuyAddon?: boolean; currentEffectiveGiB?: number } = {},
): DiskChangePlan {
  const size = typeof sizeGiB === 'string' ? Number(sizeGiB) : sizeGiB
  if (typeof size !== 'number' || !Number.isFinite(size)) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'sizeGiB must be a number' }
  }
  const whole = Math.floor(size)
  if (whole < 1) {
    return { ok: false, status: 400, code: 'invalid_request', message: 'sizeGiB must be at least 1' }
  }
  const canBuyAddon = opts.canBuyAddon ?? false
  const current = opts.currentEffectiveGiB
  if (typeof current === 'number' && whole < current) {
    return {
      ok: false,
      status: 422,
      code: 'cannot_shrink',
      message: `Disks can't shrink — this drive is already ${current} GiB.`,
    }
  }
  const maxGiB = workspaceDiskCeilingGiB(instanceSize, { canBuyAddon })
  if (whole > maxGiB) {
    if (!canBuyAddon) {
      return {
        ok: false,
        status: 402,
        code: 'plan_required',
        message: `This workspace's plan includes ${workspaceDiskIncludedGiB(instanceSize)} GiB. Upgrade to buy more disk.`,
      }
    }
    return {
      ok: false,
      status: 422,
      code: 'plan_ceiling',
      message: `Workspace disks can be at most ${maxGiB} GiB.`,
    }
  }
  return { ok: true, sizeGiB: Math.max(whole, DEFAULT_WORKSPACE_DISK_GIB) }
}

/** The tier's min-scale, so a disk change never clobbers always-on on metal. */
export function instanceMinScale(instanceSize: InstanceSizeName): number {
  return (INSTANCE_SIZES as Record<string, { minScale?: number }>)[instanceSize]?.minScale ?? 0
}

/**
 * Who pays for this workspace's disk, and what the next size would cost.
 *
 * A child workspace has no wallet of its own — it pools its parent's
 * (`resolveBillingWorkspaceId`) — so every spend decision about a drive has to
 * name the workspace that pays, not the one that owns the drive (SHO-697).
 */
export interface DiskSpendTicket {
  /** The workspace whose wallet is charged (the parent for a sub-team). */
  billingWorkspaceId: string
  /** The paying workspace's name, when it differs from the drive's owner. */
  billingWorkspaceName: string | null
  /** Monthly USD the add-on delta costs — what the panel shows. */
  requiredUsd: number
  /** One day's accrual of the delta — the amount the pre-flight gates on. */
  dailyUsd: number
}

export type DiskSpendPreflight =
  | ({ ok: true } & DiskSpendTicket)
  | ({ ok: false; status: 402; code: string; message: string } & DiskSpendTicket)

async function resolveDiskBillingTarget(
  workspaceId: string,
): Promise<{ billingWorkspaceId: string; billingWorkspaceName: string | null }> {
  try {
    const { resolveBillingWorkspaceId } = await import('./billing.service')
    const { prisma } = await import('../lib/prisma')
    const billingWorkspaceId = await resolveBillingWorkspaceId(workspaceId)
    if (billingWorkspaceId === workspaceId) return { billingWorkspaceId, billingWorkspaceName: null }
    const payer = await prisma.workspace.findUnique({
      where: { id: billingWorkspaceId },
      select: { name: true },
    })
    return { billingWorkspaceId, billingWorkspaceName: payer?.name ?? null }
  } catch (err: any) {
    console.warn(`[ProjectDisk] billing lookup failed for ${workspaceId}:`, err?.message ?? err)
    return { billingWorkspaceId: workspaceId, billingWorkspaceName: null }
  }
}

/**
 * The workspace whose wallet pays for `workspaceId`'s disk, when that is not
 * the workspace itself (a sub-team's parent). Used by the Settings panel to say
 * who gets the bill.
 */
export async function diskBilledTo(
  workspaceId: string,
): Promise<{ workspaceId: string; name: string | null } | null> {
  const target = await resolveDiskBillingTarget(workspaceId)
  if (target.billingWorkspaceId === workspaceId) return null
  return { workspaceId: target.billingWorkspaceId, name: target.billingWorkspaceName }
}

/**
 * The one-line reason a disk purchase is refused, with the fix that actually
 * applies. Never "add funds or upgrade": a sub-team on Enterprise is uncapped,
 * and the workspace that has a spend cap or has never paid is the parent.
 */
function diskSpendRefusal(reason: UsageBlockReason | undefined): { code: string; message: string } {
  switch (reason) {
    case 'overage_cap_reached':
      return {
        code: 'overage_cap_reached',
        message: "Your spend limit is reached. Raise it in Billing to buy more disk.",
      }
    case 'overage_payment_pending':
      return {
        code: 'overage_payment_pending',
        message: "Your latest on-demand charge hasn't been paid. Pay the open invoice in Billing to buy more disk.",
      }
    case 'entitlement_expired':
    case 'overage_requires_paid_plan':
    case 'overage_requires_payment':
    case 'usage_limit_reached':
      return {
        code: 'usage_limit_reached',
        message: 'Turn on usage-based pricing in Billing to buy more disk.',
      }
    default:
      return {
        code: reason ?? 'usage_limit_reached',
        message: 'Turn on usage-based pricing in Billing to buy more disk.',
      }
  }
}

/**
 * Can the workspace that actually pays for this drive afford the size change?
 * (SHO-697)
 *
 * The old pre-flight read `getUsdBalance(workspaceId)` — the *drive's* owner's
 * wallet — which is always $0 for a sub-team, so an Enterprise child could
 * never buy disk. This asks the same question `checkUsageBalance` answers for
 * every other spend: the billing workspace's wallet, an uncapped Enterprise
 * plan passing outright, usage-based pricing allowed to cover it, and the
 * overage hard limit respected.
 *
 * It gates on **one day's accrual**, not a month: the add-on is charged daily
 * by `jobs/disk-addon-daily.ts`, so a month of free balance is not required.
 * `requiredUsd` still carries the monthly delta for the Settings panel.
 */
export async function diskSpendPreflight(
  workspaceId: string,
  args: { fromGiB: number; toGiB: number; instanceSize: InstanceSizeName },
): Promise<DiskSpendPreflight> {
  const billed = await resolveDiskBillingTarget(workspaceId)
  const includedGiB = workspaceDiskIncludedGiB(args.instanceSize)
  const deltaAddonGiB = Math.max(
    0,
    Math.max(0, args.toGiB - includedGiB) - Math.max(0, args.fromGiB - includedGiB),
  )
  const requiredUsd = diskAddonMonthlyUsd(deltaAddonGiB)
  const dailyUsd = diskAddonDailyUsd(deltaAddonGiB)
  const ticket: DiskSpendTicket = { ...billed, requiredUsd, dailyUsd }

  // Free growth (inside the tier's included GiB), or a desktop install with no
  // wallet and no charge.
  if (!(deltaAddonGiB > 0)) return { ok: true, ...ticket }
  if (process.env.SHOGO_LOCAL_MODE === 'true') return { ok: true, ...ticket }

  let reason: UsageBlockReason | undefined
  try {
    const { checkUsageBalance } = await import('./billing.service')
    const check = await checkUsageBalance(workspaceId, Math.max(dailyUsd, 0.001))
    if (check.ok) return { ok: true, ...ticket }
    reason = check.reason
  } catch (err: any) {
    // A lookup failure must not read as "you cannot pay" — the daily job and
    // the overage gate still hold the line on an unaffordable drive.
    console.warn(`[ProjectDisk] spend pre-flight failed for ${workspaceId}:`, err?.message ?? err)
    return { ok: true, ...ticket }
  }

  const refusal = diskSpendRefusal(reason)
  const payer = billed.billingWorkspaceName
  return {
    ok: false,
    status: 402,
    ...ticket,
    code: refusal.code,
    message: payer ? `${refusal.message} (Billed to ${payer}.)` : refusal.message,
  }
}

/**
 * Whether a workspace may buy disk above what its tier includes (SHO-401).
 *
 * Paid plans only (the default Russell was asked about): a `free` workspace is
 * capped at its included GiB. Local/desktop is unlimited — no charge, no job —
 * so it may always grow.
 *
 * The wallet half of the answer is `diskSpendPreflight` (SHO-697): it asks the
 * workspace that actually pays, so a sub-team whose parent is Enterprise reads
 * as able to buy, and one whose parent is out of room reads as blocked before
 * the click.
 */
export async function resolveDiskAddonEligibility(
  workspaceId: string,
): Promise<{ canBuyAddon: boolean; buyBlockedReason?: 'plan_required' | 'usage_limit_reached' }> {
  if (process.env.SHOGO_LOCAL_MODE === 'true') return { canBuyAddon: true }
  try {
    const { getEffectivePlanId } = await import('./billing.service')
    const plan = await getEffectivePlanId(workspaceId)
    if (plan === 'free') return { canBuyAddon: false, buyBlockedReason: 'plan_required' }
    // One GiB of add-on, i.e. the smallest purchase the panel can offer.
    const spend = await diskSpendPreflight(workspaceId, {
      fromGiB: workspaceDiskIncludedGiB('micro'),
      toGiB: workspaceDiskIncludedGiB('micro') + 1,
      instanceSize: 'micro',
    })
    if (!spend.ok) return { canBuyAddon: true, buyBlockedReason: 'usage_limit_reached' }
    return { canBuyAddon: true }
  } catch (err: any) {
    console.warn(`[ProjectDisk] plan lookup failed for ${workspaceId}:`, err?.message ?? err)
    return { canBuyAddon: false, buyBlockedReason: 'plan_required' }
  }
}

/**
 * Read the guest's own statfs for a bare `ws:<workspaceId>` workspace runtime
 * (SHO-401). Same passive contract as `readRuntimeDiskUsage`: it only talks to
 * a runtime that is already up, never waking one.
 */
export async function readWorkspaceRuntimeDiskUsage(
  workspaceId: string,
  deps: {
    peekUrl?: (key: string) => string | null | undefined
    token?: (workspaceId: string) => string
    fetchImpl?: typeof fetch
  } = {},
): Promise<RuntimeDiskUsage | null> {
  const { workspaceRuntimeKey } = await import('../lib/metal-warm-pool-controller')
  return readRuntimeDiskUsage(workspaceRuntimeKey(workspaceId), workspaceId, deps)
}

/**
 * Read the guest's own statfs for the workspace drive. Best-effort and
 * **passive**: it only talks to a runtime that is already up, never resolving a
 * placement or waking a VM (AC 8 — opening Settings must not cold-boot a
 * project). A stopped project answers null and the panel says usage appears
 * while the project is running. Guest endpoints sit under the auth-gated
 * `/pool` prefix, so the workspace runtime token is required.
 */
export async function readRuntimeDiskUsage(
  projectId: string,
  workspaceId: string,
  deps: {
    /** Already-running URL, or null when nothing is up. Must never wake a VM. */
    peekUrl?: (projectId: string) => string | null | undefined
    token?: (workspaceId: string) => string
    fetchImpl?: typeof fetch
  } = {},
): Promise<RuntimeDiskUsage | null> {
  try {
    const peekUrl =
      deps.peekUrl ??
      (await (async () => {
        const { peekMetalProjectUrl } = await import('../lib/metal-warm-pool-controller')
        return (id: string) => peekMetalProjectUrl(id) ?? null
      })())
    const url = peekUrl(projectId)
    if (!url) return null
    const token =
      deps.token ?? (await import('../lib/workspace-runtime-token')).deriveWorkspaceRuntimeToken
    const fetchImpl = deps.fetchImpl ?? fetch
    const base = url.replace(/\/+$/, '')
    const res = await fetchImpl(`${base}/pool/workspace-drive`, {
      headers: { 'x-runtime-token': token(workspaceId) },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) return null
    const body = (await res.json().catch(() => ({}))) as Partial<RuntimeDiskUsage>
    if (typeof body.usedBytes !== 'number' || typeof body.totalBytes !== 'number') return null
    return { usedBytes: body.usedBytes, totalBytes: body.totalBytes }
  } catch {
    return null
  }
}
