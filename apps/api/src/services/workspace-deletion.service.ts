// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What a workspace delete would destroy — one payload for both surfaces.
 *
 * The file part comes from `workspace-files.service.ts` (desktop: real
 * directories and sizes; cloud: none, the DB counts only). The billing part is
 * the same subscription list the delete cancels (SHO-688): the confirm dialog
 * has to say "Business plan · annual · renews Dec 3, 2027" *before* the owner
 * types the name, not after the plan is gone.
 */

import { workspaceFileInventory, type WorkspaceFileInventory } from './workspace-files.service'
import {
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
