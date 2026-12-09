// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace Hooks
 *
 * Customize business logic for CRUD operations.
 * This file is safe to edit - it will not be overwritten.
 */

import { customAlphabet } from 'nanoid'
import { checkWorkspaceCreateAllowance, checkIncludedWorkspaceAllowance, normaliseWorkspaceKind } from '../services/workspace-create-limit.service'
import { getEffectivePlanId } from '../services/billing.service'
import { homeRegionForNewWorkspace } from '../lib/region'
import { clearConsentCache } from '../lib/proxy-capture'
import type { Principal } from '../lib/authz'
import { hookAccess, hookCan, hookPrincipal } from '../lib/authz/hooks'

const nanoid = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 6)

/** Read per-call so tests can toggle `SHOGO_LOCAL_MODE` without re-importing (matches receive.ts). */
function isLocalMode(): boolean {
  return process.env.SHOGO_LOCAL_MODE === 'true'
}

/**
 * Fields only a dedicated route may write. `runtimeDiskGiB` is plan-limited
 * (and may be billed), so it goes through PUT /api/workspaces/:id/disk, which
 * validates the workspace role and the ceiling (SHO-401). `diskAddonBilledThrough`
 * is the billing job's watermark and must never be set by a client.
 */
const ROUTE_ONLY_FIELDS = ['runtimeDiskGiB', 'diskAddonBilledThrough'] as const

/**
 * Validate a request to create a "child" workspace under `parentWorkspaceId`.
 *
 * Child workspaces are free and pool the parent's plan/wallet/seats. They are
 * only allowed when:
 *   - the parent exists and is itself top-level (single-level hierarchy),
 *   - the caller is an owner/admin/billing-admin of the parent (or a super admin), and
 *   - the parent's effective plan is Business or Enterprise.
 *
 * Returns a `HookResult` error to reject, or `{ ok: true }` to allow.
 */
async function validateChildWorkspaceCreation(
  parentWorkspaceId: string,
  userId: string | undefined,
  ctx: HookContext,
): Promise<HookResult> {
  if (!userId) {
    return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
  }

  const parent = await ctx.prisma.workspace.findUnique({
    where: { id: parentWorkspaceId },
    select: { parentWorkspaceId: true },
  })
  if (!parent) {
    return { ok: false, error: { code: "not_found", message: "Parent workspace not found" } }
  }
  // Single-level hierarchy: a child cannot itself be a parent.
  if (parent.parentWorkspaceId) {
    return {
      ok: false,
      error: { code: "invalid_parent", message: "Cannot nest workspaces more than one level deep" },
    }
  }

  const access = await hookAccess(ctx, { workspaceId: parentWorkspaceId })
  if (!access.permissions.has('workspace:update') && !access.permissions.has('workspace.billing:manage')) {
    return {
      ok: false,
      error: {
        code: "forbidden",
        message: "Only owners or admins of the parent workspace can create child workspaces",
      },
    }
  }

  // Local mode unlocks all plan-gated features for development (SHO-43).
  if (!isLocalMode()) {
    const plan = await getEffectivePlanId(parentWorkspaceId)
    const allowance = await checkIncludedWorkspaceAllowance(parentWorkspaceId, plan)
    if (!allowance.ok) return allowance
  }

  return { ok: true }
}

/**
 * Result from a hook that can modify or reject the operation
 */
export interface HookResult<T = any> {
  ok: boolean
  /**
   * `status` is the HTTP status the generated route answers with. Set it when
   * the rejection is not the generic 400 — e.g. 409 for a conflict the hook
   * owns, 502 for a dependency that refused.
   */
  error?: { code: string; message: string; status?: number }
  data?: T
}

/**
 * Hook context with Prisma client
 */
export interface HookContext {
  body: any
  params: Record<string, string>
  query: Record<string, string>
  userId?: string
  tunnelAuthenticated?: boolean
  auth?: Principal
  prisma: any
}

/**
 * Hooks for Workspace routes
 */
export interface WorkspaceHooks {
  /** Called before listing records. Can modify where/include. */
  beforeList?: (ctx: HookContext) => Promise<HookResult<{ where?: any; include?: any; orderBy?: any }> | void>
  /** Called before getting a single record. Can reject access. */
  beforeGet?: (id: string, ctx: HookContext) => Promise<HookResult | void>
  /** Called before creating a record. Can modify input or reject. */
  beforeCreate?: (input: any, ctx: HookContext) => Promise<HookResult<any> | void>
  /** Called after creating a record. Can perform side effects. */
  afterCreate?: (record: any, ctx: HookContext) => Promise<void>
  /** Called before updating a record. Can modify input or reject. */
  beforeUpdate?: (id: string, input: any, ctx: HookContext) => Promise<HookResult<any> | void>
  /** Called after updating a record. Can perform side effects. */
  afterUpdate?: (record: any, ctx: HookContext) => Promise<void>
  /** Called before deleting a record. Can reject deletion. */
  beforeDelete?: (id: string, ctx: HookContext) => Promise<HookResult | void>
  /** Called after deleting a record. Can perform cleanup. */
  afterDelete?: (id: string, ctx: HookContext) => Promise<void>
}

/**
 * Default Workspace hooks (customize as needed)
 */
export const workspaceHooks: WorkspaceHooks = {
  /**
   * Filter workspaces by the caller's workspace-scoped membership.
   */
  beforeList: async (ctx) => {
    const requestedUserId = ctx.query.userId
    const currentUserId = ctx.userId

    if (!currentUserId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    // Super admins can view any user's workspaces when an explicit userId is provided.
    if (requestedUserId && requestedUserId !== currentUserId) {
      const principal = hookPrincipal(ctx)
      const user = await ctx.prisma.user.findUnique({ where: { id: currentUserId }, select: { role: true } })
      if (user?.role !== 'super_admin' || principal.via === 'runtimeToken') {
        return {
          ok: false,
          error: { code: "forbidden", message: "Can only view your own workspaces" },
        }
      }
    }

    // Workspace-scoped memberships only: project guests reach their projects
    // through "Shared with me", not the workspace list.
    //
    // A workspace hosted on a paired desktop is listed like any other
    // (SHO-285): it is a normal workspace whose compute is the desktop, and the
    // switcher badges it from `hostInstanceId`. `?hostInstanceId=<id>` narrows
    // the list to one machine's workspaces (Settings → Remote control).
    return {
      ok: true,
      data: {
        where: {
          members: { some: { userId: requestedUserId || currentUserId, projectId: null } },
          ...(ctx.query.hostInstanceId ? { hostInstanceId: String(ctx.query.hostInstanceId) } : {}),
        },
      },
    }
  },

  /**
   * Require workspace:read.
   */
  beforeGet: async (id, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    const exists = await ctx.prisma.workspace.findUnique({ where: { id }, select: { id: true } })
    if (!exists) {
      return { ok: false, error: { code: "not_found", message: "Workspace not found" } }
    }
    if (!(await hookCan(ctx, 'workspace:read', { workspaceId: id }))) {
      return { ok: false, error: { code: "forbidden", message: "Access denied to this workspace" } }
    }
    return { ok: true }
  },

  /**
   * Generate unique slug before creating workspace
   * Fixes: Workspace creation failures (5.9% rate) from slug collisions
   */
  beforeCreate: async (input, ctx) => {
    if (
      input.trainingDataMode !== undefined &&
      !['default', 'enabled', 'disabled'].includes(input.trainingDataMode)
    ) {
      return {
        ok: false,
        error: {
          code: "invalid_training_data_mode",
          message: "trainingDataMode must be default, enabled, or disabled",
        },
      }
    }

    const userId = ctx.body.ownerId || ctx.userId
    const parentWorkspaceId: string | null = input.parentWorkspaceId ?? ctx.body.parentWorkspaceId ?? null

    if (parentWorkspaceId) {
      // Free "child" workspace under a Business/Enterprise parent. Bypasses the
      // one-free-workspace limit; the link itself is persisted in afterCreate
      // (the generated create allowlist doesn't include parentWorkspaceId).
      const childCheck = await validateChildWorkspaceCreation(parentWorkspaceId, userId, ctx)
      if (!childCheck.ok) return childCheck
    } else if (userId) {
      // Every account gets one free workspace of EACH kind — the rule lives in
      // `workspace-create-limit.service.ts` so a move's `/receive/init` cannot
      // create workspaces this hook would refuse (SHO-256).
      const allowance = await checkWorkspaceCreateAllowance(userId, normaliseWorkspaceKind(input.kind))
      if (!allowance.ok) return allowance
    }

    if (!input.slug && input.name) {
      const baseSlug = input.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
      
      // Add random suffix to avoid collisions
      input.slug = `${baseSlug}-${nanoid()}`
    }
    
    // If slug already provided, verify it's unique
    if (input.slug) {
      const existing = await ctx.prisma.workspace.findUnique({
        where: { slug: input.slug }
      })
      
      if (existing) {
        // Regenerate with random suffix
        const baseSlug = input.slug.replace(/-[a-z0-9]{6}$/, '')
        input.slug = `${baseSlug}-${nanoid()}`
      }
    }

    // Pin write-ownership to the creating region unless the caller already set
    // one (e.g. a proxied write from the workspace's home region). This keeps
    // every workspace single-writer so its rows never conflict across regions.
    if (input.homeRegion == null) {
      input.homeRegion = homeRegionForNewWorkspace()
    }

    return { ok: true, data: input }
  },

  /**
   * After creating a workspace, create the owner membership
   */
  afterCreate: async (workspace, ctx) => {
    // Persist the parent link for child workspaces. beforeCreate has already
    // validated eligibility; the generated create allowlist strips
    // parentWorkspaceId, so we set it here with an explicit update.
    const parentWorkspaceId: string | null = ctx.body.parentWorkspaceId ?? null
    if (parentWorkspaceId && parentWorkspaceId !== workspace.id) {
      await ctx.prisma.workspace.update({
        where: { id: workspace.id },
        data: { parentWorkspaceId },
      })
    }

    const ownerId = ctx.body.ownerId || ctx.userId
    if (!ownerId) {
      console.warn("[Workspace] No ownerId provided, skipping owner membership creation")
      return
    }

    await ctx.prisma.member.create({
      data: {
        userId: ownerId,
        workspaceId: workspace.id,
        role: "owner",
      },
    })
  },

  /**
   * Require workspace:update.
   */
  beforeUpdate: async (id, input, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    const exists = await ctx.prisma.workspace.findUnique({ where: { id }, select: { id: true } })
    if (!exists) {
      return { ok: false, error: { code: "not_found", message: "Workspace not found" } }
    }
    const access = await hookAccess(ctx, { workspaceId: id })
    if (!access.permissions.has('workspace:update')) {
      return {
        ok: false,
        error: {
          code: "forbidden",
          message: access.permissions.has('workspace:read')
            ? "Only workspace owners and admins can update workspace settings"
            : "Access denied to this workspace",
        },
      }
    }

    if (
      input.trainingDataMode !== undefined &&
      !['default', 'enabled', 'disabled'].includes(input.trainingDataMode)
    ) {
      return {
        ok: false,
        error: {
          code: "invalid_training_data_mode",
          message: "trainingDataMode must be default, enabled, or disabled",
        },
      }
    }

    // Route-only fields: only PUT /api/workspaces/:id/disk may write these.
    for (const field of ROUTE_ONLY_FIELDS) {
      if (input[field] !== undefined) delete input[field]
    }

    return { ok: true }
  },

  afterUpdate: async (workspace) => {
    clearConsentCache(workspace.id)
  },

  /**
   * Require workspace:delete (owners; super admins via the engine).
   */
  beforeDelete: async (id, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    const workspace = await ctx.prisma.workspace.findUnique({
      where: { id },
      include: { children: { select: { id: true } } },
    })

    if (!workspace) {
      return {
        ok: false,
        error: { code: "not_found", message: "Workspace not found" },
      }
    }

    // A parent workspace can't be deleted while it still has child workspaces
    // pooling its plan — those children would be orphaned onto the free tier.
    // This guard applies to super admins too (deletion would silently downgrade
    // every child); detach or delete the children first.
    if (workspace.children && workspace.children.length > 0) {
      return {
        ok: false,
        error: {
          code: "has_child_workspaces",
          message: "This workspace has child workspaces. Delete or detach them before deleting it.",
        },
      }
    }

    const access = await hookAccess(ctx, { workspaceId: id })
    if (!access.permissions.has('workspace:delete')) {
      return {
        ok: false,
        error: {
          code: "forbidden",
          message: access.permissions.has('workspace:read')
            ? "Only workspace owners can delete workspaces"
            : "Access denied to this workspace",
        },
      }
    }

    // Billing first (SHO-688): the Stripe subscriptions behind this workspace's
    // own `subscriptions` / `instance_subscriptions` / `course_enrollments` /
    // marketplace-install rows keep renewing after the cascade drops them, with
    // no workspace to bill. Cancel them while the rows still resolve, and bill
    // the final overage the webhook can no longer see.
    //
    // Unlike the bucket purge below, this **fails closed**: if a cancel fails —
    // or Stripe is not configured and a live subscription exists — nothing is
    // deleted and the client gets the reason. Money is involved.
    {
      const {
        cancelWorkspaceSubscriptionsForDeletion,
        billingCancelFailedMessage,
        blockedMessage,
      } = await import('../services/workspace-billing-teardown.service')
      const billingService = await import('../services/billing.service')
      const teardown = await cancelWorkspaceSubscriptionsForDeletion(id, {
        prisma: ctx.prisma,
        chargeOverage: (workspaceId, reason) => billingService.chargeOverage(workspaceId, reason),
      })
      if (teardown.blocked.length > 0) {
        return {
          ok: false,
          error: { code: 'billing_active', message: blockedMessage(teardown.blocked), status: 409 },
        }
      }
      if (teardown.failed.length > 0) {
        console.error('[workspace.beforeDelete] billing cancel failed', {
          workspaceId: id,
          failed: teardown.failed.map((failure) => ({
            subscriptionId: failure.subscription.stripeSubscriptionId,
            kind: failure.subscription.kind,
            message: failure.message,
          })),
        })
        return {
          ok: false,
          error: {
            code: 'billing_cancel_failed',
            message: billingCancelFailedMessage(teardown.failed),
            status: 502,
          },
        }
      }
      if (teardown.canceled.length > 0) {
        console.log(
          `[workspace.beforeDelete] canceled ${teardown.canceled.length} Stripe subscription(s) for ${id}`,
        )
      }
    }

    // Project buckets (SHO-491): every object of every project in this
    // workspace, plus the index rows. Runs here because the project rows the
    // purge walks are still present — a cascade would take them first. A
    // failure is logged, not fatal: the workspace delete must still happen, and
    // an orphaned prefix is recoverable (the operator runbook sweeps it).
    try {
      const { purgeWorkspaceBuckets } = await import('../services/project-bucket.service')
      const purged = await purgeWorkspaceBuckets(id)
      if (purged.deleted > 0) {
        console.log(
          `[workspace.beforeDelete] purged ${purged.deleted} bucket object(s) across ${purged.projects} project(s)`,
        )
      }
    } catch (err: any) {
      console.warn(`[workspace.beforeDelete] bucket purge for ${id} failed:`, err?.message ?? err)
    }

    return { ok: true }
  },
}
