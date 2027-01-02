// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What a workspace delete would destroy, and what has to happen before it —
 * one service for both surfaces.
 *
 * The preview's file part comes from `workspace-files.service.ts` (desktop:
 * real directories and sizes; cloud: none, the DB counts only). The billing
 * part is the same subscription list the delete cancels (SHO-688): the confirm
 * dialog has to say "Business plan · annual · renews Dec 3, 2027" *before* the
 * owner types the name, not after the plan is gone.
 *
 * `prepareWorkspaceDeletion` is the delete itself, minus the row: the cloud
 * user hook and the ops route (`DELETE /api/admin/workspaces/:id`) both call
 * it, so no delete path can skip the child guard, the Stripe cancel or the
 * bucket purge (SHO-690).
 */

import { workspaceFileInventory, type WorkspaceFileInventory } from './workspace-files.service'
import type { WorkspaceRuntimeTeardown } from '../lib/substrate/router'
import {
  billingCancelFailedMessage,
  blockedMessage,
  cancelWorkspaceSubscriptionsForDeletion,
  listWorkspaceSubscriptions,
  type WorkspaceBillingSubscription,
} from './workspace-billing-teardown.service'

export interface WorkspaceDeletionBillingPreview {
  /** Live Stripe subscriptions a delete cancels, deduped by subscription id. */
  subscriptions: WorkspaceBillingSubscription[]
  /**
   * Whether this process has a Stripe key at all. A desktop with live rows and
   * no key refuses the delete (`409 billing_active`), so the dialog can say so
   * before the owner types the name.
   */
  stripeConfigured: boolean
}

export interface WorkspaceDeletionPreview extends WorkspaceFileInventory {
  billing: WorkspaceDeletionBillingPreview
}

export interface BuildWorkspaceDeletionPreviewOptions {
  prisma: any
  workspacesDir?: string
  /**
   * `false` on cloud, where the workspace's files are not on this host: the
   * inventory then skips the disk walk and reports no directories.
   */
  includeFiles?: boolean
}

/** `null` when the workspace does not exist. */
export async function buildWorkspaceDeletionPreview(
  workspaceId: string,
  options: BuildWorkspaceDeletionPreviewOptions,
): Promise<WorkspaceDeletionPreview | null> {
  const inventory = await workspaceFileInventory(workspaceId, {
    prisma: options.prisma,
    workspacesDir: options.workspacesDir,
    includeFiles: options.includeFiles,
  })
  if (!inventory) return null

  const subscriptions = await listWorkspaceSubscriptions(workspaceId, options.prisma)
  return {
    ...inventory,
    billing: {
      subscriptions,
      stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
    },
  }
}

export interface PrepareWorkspaceDeletionOptions {
  prisma: any
  /**
   * Final overage invoice, run while the rows still resolve. Defaults to
   * `billing.service.chargeOverage`; injected in tests.
   */
  chargeOverage?: (workspaceId: string, reason: 'final') => Promise<number>
  /** Injected in tests; defaults to `purgeWorkspaceBuckets`. */
  purgeBuckets?: (workspaceId: string) => Promise<{ deleted: number; projects: number }>
  /**
   * Injected in tests; defaults to `destroyWorkspaceRuntimes` (the substrate
   * router), which tears down every runtime the workspace's projects hold.
   */
  teardownRuntimes?: (
    workspaceId: string,
    projectIds: string[],
  ) => Promise<WorkspaceRuntimeTeardown>
}

export interface WorkspaceDeletionTeardown {
  /** Stripe subscriptions canceled (already-gone counts as canceled). */
  canceled: WorkspaceBillingSubscription[]
  /** Bucket purge result, or `null` when the purge failed (it only warns). */
  purged: { deleted: number; projects: number } | null
  /** Runtimes the delete destroyed, or `null` when the teardown threw. */
  runtimes: { keys: number; failures: number } | null
}

export type PrepareWorkspaceDeletionResult =
  | ({ ok: true } & WorkspaceDeletionTeardown)
  | { ok: false; error: { code: string; message: string; status: number } }

/**
 * Everything that must happen before a workspace row is deleted, in one place:
 * the child-workspace guard, the fail-closed Stripe cancel and the bucket purge.
 *
 * Three delete paths exist and none of them may drift: the cloud user delete
 * (`workspace.beforeDelete`), the ops delete (`DELETE /api/admin/workspaces/:id`)
 * and — separately, because it also has files, runtimes and Zernio to tear down
 * — the desktop delete in `local-workspaces.ts`, which calls the billing service
 * itself.
 *
 * "Fails closed" (SHO-688): a live Stripe subscription that could not be
 * canceled — or that there is no Stripe key to cancel with — refuses the delete.
 * The bucket purge only warns: an orphaned prefix is recoverable, an orphaned
 * subscription is not.
 *
 * `status` is the HTTP status the caller should answer with, so every surface
 * reports a billing refusal as 409/502 rather than a generic 400.
 */
export async function prepareWorkspaceDeletion(
  workspaceId: string,
  options: PrepareWorkspaceDeletionOptions,
): Promise<PrepareWorkspaceDeletionResult> {
  const workspace = await options.prisma.workspace.findUnique({
    where: { id: workspaceId },
    include: { children: { select: { id: true } } },
  })
  if (!workspace) {
    return { ok: false, error: { code: 'not_found', message: 'Workspace not found', status: 404 } }
  }

  // A parent workspace can't be deleted while it still has child workspaces
  // pooling its plan — those children would be orphaned onto the free tier.
  // This guard applies to super admins too (deletion would silently downgrade
  // every child); detach or delete the children first.
  if (workspace.children && workspace.children.length > 0) {
    return {
      ok: false,
      error: {
        code: 'has_child_workspaces',
        message: 'This workspace has child workspaces. Delete or detach them before deleting it.',
        status: 409,
      },
    }
  }

  const chargeOverage: PrepareWorkspaceDeletionOptions['chargeOverage'] =
    options.chargeOverage ?? (await import('./billing.service')).chargeOverage

  const teardown = await cancelWorkspaceSubscriptionsForDeletion(workspaceId, {
    prisma: options.prisma,
    chargeOverage,
  })
  if (teardown.blocked.length > 0) {
    return {
      ok: false,
      error: { code: 'billing_active', message: blockedMessage(teardown.blocked), status: 409 },
    }
  }
  if (teardown.failed.length > 0) {
    console.error('[workspace-deletion] billing cancel failed', {
      workspaceId,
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
      `[workspace-deletion] canceled ${teardown.canceled.length} Stripe subscription(s) for ${workspaceId}`,
    )
  }

  // Metal runtimes (SHO-743): every runtime the workspace's projects hold, plus
  // the workspace session runtime. A workspace delete cascades its project rows
  // through Prisma, so the project DELETE hook — the only thing that destroys a
  // project's runtime — never runs, and every microVM the workspace had assigned
  // outlived it (staging's host carried 14 of them). Runs before the row delete
  // because the project ids it walks are still present. A failure is logged and
  // counted, not fatal: the owner asked for the delete, and the orphan reaper
  // reaps whatever a host keeps (SHO-554).
  let runtimes: WorkspaceDeletionTeardown['runtimes'] = null
  try {
    const projectRows = await options.prisma.project.findMany({
      where: { workspaceId },
      select: { id: true },
    })
    const projectIds: string[] = (projectRows ?? []).map((p: { id: string }) => p.id)
    const teardownRuntimes =
      options.teardownRuntimes ??
      (await import('../lib/substrate/router')).destroyWorkspaceRuntimes
    const report: WorkspaceRuntimeTeardown = await teardownRuntimes(workspaceId, projectIds)
    runtimes = { keys: report.keys.length, failures: report.failures.length }
    if (report.failures.length > 0) {
      console.error(
        `[workspace-deletion] ${report.failures.length} runtime teardown step(s) for ${workspaceId} ` +
          'were not confirmed — the orphan reaper retries them:',
        report.failures.map((f) => `${f.key} on ${f.hostId || 'substrate'} (${f.error})`).join('; '),
      )
    } else if (report.keys.length > 0) {
      console.log(
        `[workspace-deletion] destroyed ${report.keys.length} runtime(s) for ${workspaceId} ` +
          `across ${projectIds.length} project(s)`,
      )
    }
  } catch (err: any) {
    console.error(
      `[workspace-deletion] runtime teardown for ${workspaceId} failed:`,
      err?.message ?? err,
    )
  }

  // Project buckets (SHO-491): every object of every project in this workspace,
  // plus the index rows. Runs before the row delete because the project rows
  // the purge walks are still present — a cascade would take them first. A
  // failure is logged, not fatal: the delete must still happen, and an orphaned
  // prefix is recoverable (the operator runbook sweeps it).
  let purged: WorkspaceDeletionTeardown['purged'] = null
  try {
    const purge =
      options.purgeBuckets ?? (await import('./project-bucket.service')).purgeWorkspaceBuckets
    purged = await purge(workspaceId)
    if (purged.deleted > 0) {
      console.log(
        `[workspace-deletion] purged ${purged.deleted} bucket object(s) across ${purged.projects} project(s)`,
      )
    }
  } catch (err: any) {
    console.warn(`[workspace-deletion] bucket purge for ${workspaceId} failed:`, err?.message ?? err)
  }

  return { ok: true, canceled: teardown.canceled, purged, runtimes }
}
