// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Loads the membership facts for a principal + scope and resolves them into
 * effective permissions with `@shogo/authz`.
 *
 * Principals mirror `AuthContext.via`:
 *   session       the user's own memberships
 *   apiKey        the key owner's *current* memberships, only inside the
 *                 key's workspace (a key never outlives a demotion)
 *   runtimeToken  fixed project-scoped capability on the token's project
 *   tunnel        trusted: the cloud proxy already authorized the caller
 */

import {
  ALL_PERMISSIONS,
  resolveAccess,
  toProjectRole,
  isWorkspaceRole,
  type AccessFacts,
  type EffectiveAccess,
  type Permission,
  type ProjectVisibility,
} from '@shogo/authz'
import { prisma } from '../prisma'
import { deviceKeyMayReadHostedWorkspace } from '../hosted-usage-attribution'

export interface Principal {
  userId?: string
  isAuthenticated?: boolean
  via?: 'apiKey' | 'session' | 'tunnel' | 'runtimeToken'
  /** API key / runtime token workspace. */
  workspaceId?: string
  /** Runtime token project. */
  projectId?: string
  /** `api_keys.kind` for an `apiKey` principal (`'device'` | `'user'` | …). */
  apiKeyKind?: string
  tunnelAuthenticated?: boolean
}

export type AccessScope = { workspaceId: string; projectId?: undefined } | { projectId: string; workspaceId?: undefined }

export interface AccessOptions {
  /**
   * The one action for which an `apiKey` principal may act on a workspace other
   * than the one its key was minted in (SHO-695).
   *
   * A move is driven by the desktop's device key, but the workspace it lands in
   * is the user's cloud workspace B, not the workspace A the key was minted in.
   * Only this permission survives from the target's membership — everything else
   * stays pinned to the key's own workspace, so this is not a general widening.
   */
  deviceKeyCrossWorkspaceAction?: Permission
}

export interface AccessContext extends EffectiveAccess {
  /** Workspace the scope resolves to (null when the project does not exist). */
  workspaceId: string | null
  projectId: string | null
  /** False when a project scope names a project that does not exist. */
  exists: boolean
  visibility: ProjectVisibility | null
  /**
   * What the pre-RBAC checks would have answered: super admin, tunnel,
   * matching token/key, or any workspace-scoped membership. Used by shadow
   * mode. Project-only (guest) rows never counted, so guest isolation is
   * enforced regardless of mode.
   */
  legacyAllowed: boolean
}

export type AccessCache = Map<string, Promise<AccessContext>>

export const RUNTIME_TOKEN_PROJECT_PERMISSIONS: readonly Permission[] = ['project:read', 'project:update']
export const RUNTIME_TOKEN_WORKSPACE_PERMISSIONS: readonly Permission[] = ['workspace:read', 'workspace.members:read']

function cacheKey(principal: Principal, scope: AccessScope, options?: AccessOptions): string {
  const who = `${principal.via ?? 'anon'}:${principal.userId ?? ''}:${principal.workspaceId ?? ''}:${principal.projectId ?? ''}`
  const cross = options?.deviceKeyCrossWorkspaceAction ? `|x:${options.deviceKeyCrossWorkspaceAction}` : ''
  return scope.projectId ? `${who}|p:${scope.projectId}${cross}` : `${who}|w:${scope.workspaceId}${cross}`
}

/**
 * May this `apiKey` principal act on `workspaceId` when it is not the key's own
 * workspace? Only when it is a device key and the workspace is hosted by a
 * machine registered to that key's user in the key's workspace — the binding in
 * `lib/hosted-usage-attribution.ts`, which memoises the proof. Anything else is
 * the plain "a key never reaches past its workspace" rule.
 */
async function deviceKeyMayActOnHostedWorkspace(
  principal: Principal,
  workspaceId: string,
): Promise<boolean> {
  if (!principal.userId) return false
  return deviceKeyMayReadHostedWorkspace(
    {
      workspaceId: principal.workspaceId!,
      userId: principal.userId,
      kind: principal.apiKeyKind ?? 'user',
    },
    workspaceId,
  )
}

/**
 * May this `apiKey` principal reach `workspaceId` for the move routes only
 * (SHO-695)?
 *
 * The driver of every move is a desktop, and its credential is the device key
 * minted in whatever workspace it last signed in to — not the destination. The
 * destination picker already offers the workspaces the key's user owns or
 * administers (`listMoveTargets`), so without this every offer came back 403:
 * the picker listed 21 cloud workspaces and no move could land in any of them.
 *
 * The bar is the picker's own rule — a workspace-scoped `owner`/`admin` row —
 * and the caller keeps only the action it asked for (see `AccessOptions`), so a
 * member, a stranger, or any other action is still refused exactly as before.
 */
async function deviceKeyMayMoveInto(principal: Principal, workspaceId: string): Promise<boolean> {
  if (principal.apiKeyKind !== 'device' || !principal.userId) return false
  if (!principal.workspaceId || principal.workspaceId === workspaceId) return false
  const member = await prisma.member.findFirst({
    where: { userId: principal.userId, workspaceId, projectId: null, role: { in: ['owner', 'admin'] } },
    select: { id: true },
  })
  return !!member
}

function none(base: Partial<AccessContext>): AccessContext {
  return {
    permissions: new Set(),
    workspaceRole: null,
    projectRole: null,
    isGuest: false,
    isSuperAdmin: false,
    workspaceId: null,
    projectId: null,
    exists: true,
    visibility: null,
    legacyAllowed: false,
    ...base,
  }
}

function normalizeVisibility(v: unknown): ProjectVisibility {
  return v === 'restricted' ? 'restricted' : 'workspace'
}

async function loadProject(projectId: string) {
  return prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, workspaceId: true, visibility: true },
  }) as Promise<{ id: string; workspaceId: string; visibility: string } | null>
}

export interface MembershipFacts {
  isSuperAdmin: boolean
  /** Workspace-scoped rows (`projectId IS NULL`) by workspace id. */
  workspaceRows: Map<string, { role: string; isBillingAdmin: boolean }>
  /** Project-scoped roles by project id. */
  projectRoles: Map<string, string>
}

/**
 * The membership rows that decide a user's access to `workspaceIds` and
 * `projectIds`, plus their super-admin flag, in two parallel queries.
 */
export async function loadMembershipFacts(
  userId: string,
  scope: { workspaceIds: string[]; projectIds: string[] },
): Promise<MembershipFacts> {
  const { workspaceIds, projectIds } = scope
  const or: Record<string, unknown>[] = workspaceIds.map((workspaceId) => ({ workspaceId, projectId: null }))
  if (projectIds.length === 1) or.push({ projectId: projectIds[0] })
  else if (projectIds.length > 1) or.push({ projectId: { in: projectIds } })

  const [user, rows] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { role: true } }) as Promise<{ role: string } | null>,
    or.length
      ? (prisma.member.findMany({
          where: { userId, OR: or },
          select: { role: true, workspaceId: true, projectId: true, isBillingAdmin: true },
        }) as Promise<MembershipRow[]>)
      : Promise.resolve([] as MembershipRow[]),
  ])

  const wanted = new Set(workspaceIds)
  const onlyWorkspace = workspaceIds.length === 1 ? workspaceIds[0] : null
  const workspaceRows = new Map<string, { role: string; isBillingAdmin: boolean }>()
  const projectRoles = new Map<string, string>()
  for (const r of rows) {
    if (r.projectId) {
      projectRoles.set(r.projectId, r.role)
      continue
    }
    const ws = r.workspaceId ?? onlyWorkspace
    if (ws && wanted.has(ws)) workspaceRows.set(ws, { role: r.role, isBillingAdmin: !!r.isBillingAdmin })
  }
  return { isSuperAdmin: user?.role === 'super_admin', workspaceRows, projectRoles }
}

type MembershipRow = { role: string; workspaceId?: string | null; projectId: string | null; isBillingAdmin?: boolean }

/** `resolveAccess` input for one workspace (and optionally one of its projects). */
export function accessFacts(
  facts: MembershipFacts,
  workspaceId: string,
  project: { id: string; visibility: ProjectVisibility } | null,
): AccessFacts {
  const wsRow = facts.workspaceRows.get(workspaceId)
  return {
    isSuperAdmin: facts.isSuperAdmin,
    workspaceRole: wsRow && isWorkspaceRole(wsRow.role) ? wsRow.role : null,
    isBillingAdmin: !!wsRow?.isBillingAdmin,
    project: project
      ? { visibility: project.visibility, projectRole: toProjectRole(facts.projectRoles.get(project.id)) }
      : null,
  }
}

/**
 * Resolve effective access. Pass a per-request `cache` so repeated checks in
 * one request share a single round-trip.
 */
export function loadAccess(
  principal: Principal | null | undefined,
  scope: AccessScope,
  cache?: AccessCache,
  options?: AccessOptions,
): Promise<AccessContext> {
  const p = principal ?? {}
  if (!cache) return computeAccess(p, scope, options)
  const key = cacheKey(p, scope, options)
  let hit = cache.get(key)
  if (!hit) {
    hit = computeAccess(p, scope, options)
    cache.set(key, hit)
  }
  return hit
}

async function computeAccess(
  principal: Principal,
  scope: AccessScope,
  options?: AccessOptions,
): Promise<AccessContext> {
  let workspaceId: string | null = scope.workspaceId ?? null
  const projectId: string | null = scope.projectId ?? null
  let visibility: ProjectVisibility | null = null

  if (projectId) {
    const project = await loadProject(projectId)
    if (!project) return none({ projectId, exists: false })
    workspaceId = project.workspaceId
    visibility = normalizeVisibility(project.visibility)
  }
  const base = { workspaceId, projectId, visibility, exists: true }

  if (!principal.userId && principal.via !== 'tunnel') return none(base)

  if (principal.via === 'tunnel' || principal.tunnelAuthenticated) {
    return {
      ...none(base),
      permissions: new Set(ALL_PERMISSIONS),
      projectRole: projectId ? 'admin' : null,
      legacyAllowed: true,
    }
  }

  if (principal.via === 'runtimeToken') {
    const inScope = projectId
      ? principal.projectId === projectId
      : !!workspaceId && principal.workspaceId === workspaceId
    if (!inScope) return none(base)
    return {
      ...none(base),
      permissions: new Set(projectId ? RUNTIME_TOKEN_PROJECT_PERMISSIONS : RUNTIME_TOKEN_WORKSPACE_PERMISSIONS),
      projectRole: projectId ? 'member' : null,
      legacyAllowed: true,
    }
  }

  let crossWorkspaceAction: Permission | null = null
  if (principal.via === 'apiKey') {
    if (!principal.workspaceId || !workspaceId) return none(base)
    if (principal.workspaceId !== workspaceId) {
      // A device key stands for the machine that holds it, and a hosted
      // workspace's rows are that machine's own (SHO-285: it pushes every one
      // of them through this same key). So the key may act on a workspace its
      // machine provably hosts — `resolveHostedUsageAttribution` runs the same
      // binding the wallet already trusts. What the key's *user* may do there is
      // still decided by their membership below, so this is not a bypass.
      //
      // A move is the one action a key may also reach for elsewhere (SHO-695):
      // it lands in a workspace its user administers, on the same bar the
      // destination picker uses. Only the requested action survives below.
      if (!(await deviceKeyMayActOnHostedWorkspace(principal, workspaceId))) {
        const crossAction = options?.deviceKeyCrossWorkspaceAction
        if (!crossAction || !(await deviceKeyMayMoveInto(principal, workspaceId))) return none(base)
        crossWorkspaceAction = crossAction
      }
    }
  }

  const userId = principal.userId!
  const facts = await loadMembershipFacts(userId, {
    workspaceIds: [workspaceId!],
    projectIds: projectId ? [projectId] : [],
  })
  const wsRow = facts.workspaceRows.get(workspaceId!)
  const isSuperAdmin = facts.isSuperAdmin

  const access = resolveAccess(
    accessFacts(facts, workspaceId!, projectId ? { id: projectId, visibility: visibility! } : null),
  )

  if (isSuperAdmin && !wsRow) {
    console.info('[rbac] super_admin access without membership', { userId, workspaceId, projectId })
  }

  return {
    ...access,
    // A key that reached another workspace for one action gets that action and
    // nothing else: its owner role there must not turn into a general lease.
    ...(crossWorkspaceAction
      ? { permissions: new Set([...access.permissions].filter((p) => p === crossWorkspaceAction)) }
      : {}),
    ...base,
    legacyAllowed: isSuperAdmin || !!wsRow,
  }
}
