// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Is the runtime behind a verified token owned by a banned account?
 *
 * Runtime tokens are HMACs over a project or workspace id: they carry no expiry
 * and cannot be revoked one by one. A ban deletes sessions and API keys, so
 * without this check a token copied out of a runtime outlives the ban.
 *
 * Only `account_banned` refuses a runtime. The other signup holds gate spending
 * and must not cut a runtime off from its own API. Lookup errors fail open, the
 * same rule `signup-trust` applies everywhere else.
 */

import { getBillingWorkspaceTrustHold } from './signup-trust'

export type RuntimeTokenScope = { workspaceId: string } | { projectId: string }

export async function isRuntimeOwnerBanned(scope: RuntimeTokenScope): Promise<boolean> {
  if (process.env.SHOGO_LOCAL_MODE === 'true') return false
  let workspaceId: string | null
  if ('workspaceId' in scope) {
    workspaceId = scope.workspaceId
  } else {
    const { resolveProjectWorkspaceId } = await import('./project-runtime-token')
    workspaceId = await resolveProjectWorkspaceId(scope.projectId)
  }
  if (!workspaceId) return false
  return (await getBillingWorkspaceTrustHold(workspaceId)) === 'account_banned'
}
