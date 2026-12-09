// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Invitation Hooks
 *
 * Customize business logic for CRUD operations.
 * This file is safe to edit - it will not be overwritten.
 */

import { sendInvitationEmail, sendProjectInviteEmail } from "../services/email.service"
import { createNotification } from "../services/notification.service"
import { sendPushToUser } from "../lib/push-notifications"
import { INVITATION_ACCEPT_PATH } from "../lib/invitation-path"
import { getFrontendUrl } from "../lib/cloud-urls"
import { canAssignProjectRole, canAssignWorkspaceRole, isWorkspaceRole, toProjectRole } from "@shogo/authz"
import type { Principal } from "../lib/authz"
import { hookAccess, hookCan, hookRequire } from "../lib/authz/hooks"
import { canGrantWorkspaceRole, canInviteToWorkspace } from "../lib/workspace-invite-policy"
import { assertTrialSeatRoom } from "../services/billing.service"
import { trialSeatLimitMessage } from "../config/usage-plans"
import { INVITE_EVENTS, trackInviteEvent } from "../lib/product-events"

/**
 * Result from a hook that can modify or reject the operation
 */
export interface HookResult<T = any> {
  ok: boolean
  error?: { code: string; message: string }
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
 * Hooks for Invitation routes
 */
export interface InvitationHooks {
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

async function getUserEmail(prisma: any, userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  })
  return user?.email?.toLowerCase() ?? null
}

/**
 * Whether the caller may invite (or manage invitations) at this scope, and,
 * when `role` is given, grant that role without escalating past their own.
 *
 * This is the *manager* rule: changing roles, removing members and revoking
 * other people's invitations. Inviting itself is looser for a workspace — see
 * `canInviteHere`, which also lets an Editor invite under the default policy.
 */
async function canManageInvite(
  ctx: HookContext,
  opts: { workspaceId?: string | null; projectId?: string | null },
  role?: string,
): Promise<boolean> {
  if (opts.projectId) {
    const access = await hookAccess(ctx, { projectId: opts.projectId })
    if (role === undefined) return access.permissions.has('project.members:manage')
    const projectRole = toProjectRole(role)
    return !!projectRole && canAssignProjectRole(access, projectRole)
  }
  if (opts.workspaceId) {
    const access = await hookAccess(ctx, { workspaceId: opts.workspaceId })
    if (role === undefined) return access.permissions.has('workspace.members:manage')
    return canGrantWorkspaceRole(access, role)
  }
  return false
}

/**
 * Whether the caller may create an invitation at this scope (SHO-454).
 *
 * A project invitation keeps the manager rule. A workspace invitation goes
 * through `canInviteToWorkspace`, so an Editor can invite as Editor or Viewer
 * while the workspace's `invitePolicy` allows it, and a Viewer never can.
 */
async function canInviteHere(
  ctx: HookContext,
  opts: { workspaceId?: string | null; projectId?: string | null },
  role?: string,
): Promise<boolean> {
  if (opts.projectId) return canManageInvite(ctx, opts, role)
  if (!opts.workspaceId) return false
  const access = await hookAccess(ctx, { workspaceId: opts.workspaceId })
  const workspace = await ctx.prisma.workspace.findUnique({
    where: { id: opts.workspaceId },
    select: { invitePolicy: true },
  })
  return canInviteToWorkspace(access, workspace, role)
}

/**
 * Tell an invitee who already has an account: an in-app `invitation_pending`
 * row for the bell plus one push. An email with no account gets nothing — a
 * `userId`-keyed notification cannot exist before the user does, and the
 * invitee lists are email-keyed, so the switcher covers them on first sign-in.
 * Both writes are best-effort so a notification failure never breaks the
 * invitation or its email.
 */
async function notifyInvitee(args: {
  ctx: HookContext
  invitation: {
    id: string
    email: string
    workspaceId?: string | null
    projectId?: string | null
    role?: string | null
  }
  resourceName: string
  inviterName: string
}): Promise<void> {
  const { ctx, invitation, resourceName, inviterName } = args
  try {
    const invitee = await ctx.prisma.user.findFirst({
      where: { email: invitation.email },
      select: { id: true },
    })
    if (!invitee?.id) return

    const actionUrl = INVITATION_ACCEPT_PATH(invitation.id)
    const title = `${inviterName} invited you to ${resourceName}`
    const message = `You were invited to join ${resourceName} as ${invitation.role}`

    await createNotification({
      userId: invitee.id,
      type: 'invitation_pending',
      title,
      message,
      metadata: {
        invitationId: invitation.id,
        workspaceId: invitation.workspaceId ?? null,
        projectId: invitation.projectId ?? null,
        role: invitation.role ?? null,
      },
      actionUrl,
      dedupeKey: invitation.id,
    })

    await sendPushToUser(invitee.id, {
      title,
      body: message,
      type: 'invitation',
      channelId: 'chat-complete',
      data: {
        notificationType: 'invitation_pending',
        invitationId: invitation.id,
        actionUrl,
      },
    })
  } catch (err) {
    console.error('[Invitation] Failed to notify invitee:', err)
  }
}

export const invitationHooks: InvitationHooks = {
  /**
   * Filter invitations based on context:
   * - ?email=X        → invitees see their own invitations
   * - ?workspaceId=X  → workspace members see workspace invitations
   * - ?projectId=X    → project/workspace members see project invitations
   * - (neither)       → invitations from all accessible workspaces
   */
  beforeList: async (ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
    }

    const emailFilter = ctx.query.email
    const workspaceId = ctx.query.workspaceId
    const projectId = ctx.query.projectId

    if (emailFilter) {
      const userEmail = await getUserEmail(ctx.prisma, userId)
      if (userEmail && userEmail === emailFilter.toLowerCase()) {
        return {
          ok: true,
          data: {
            where: { email: userEmail },
            include: { workspace: true },
          },
        }
      }
      return { ok: false, error: { code: "forbidden", message: "Cannot view invitations for other users" } }
    }

    if (projectId) {
      const denied = await hookRequire(ctx, "project:read", { projectId })
      if (denied) return denied
      return { ok: true, data: { where: { projectId }, include: { workspace: true } } }
    }

    if (workspaceId) {
      const denied = await hookRequire(ctx, "workspace.members:read", { workspaceId })
      if (denied) return denied
      return { ok: true, data: { where: { workspaceId }, include: { workspace: true } } }
    }

    // No filter: return invitations from all accessible workspaces
    return {
      ok: true,
      data: {
        where: {
          workspace: { members: { some: { userId, projectId: null } } },
        },
        include: { workspace: true },
      },
    }
  },

  beforeGet: async (id, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
    }

    const invitation = await ctx.prisma.invitation.findUnique({
      where: { id },
      select: { email: true, workspaceId: true, projectId: true },
    })
    if (!invitation) {
      return { ok: false, error: { code: "not_found", message: "Invitation not found" } }
    }

    const userEmail = await getUserEmail(ctx.prisma, userId)
    if (userEmail && userEmail === invitation.email.toLowerCase()) return { ok: true }

    if (invitation.projectId && (await hookCan(ctx, "project:read", { projectId: invitation.projectId }))) {
      return { ok: true }
    }
    if (invitation.workspaceId && (await hookCan(ctx, "workspace.members:read", { workspaceId: invitation.workspaceId }))) {
      return { ok: true }
    }
    return { ok: false, error: { code: "forbidden", message: "Access denied" } }
  },

  /**
   * Create invitation for workspace or project.
   * Requires workspaceId OR projectId (or both).
   */
  beforeCreate: async (input, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
    }

    const workspaceId = input.workspaceId
    const projectId = input.projectId

    if (!workspaceId && !projectId) {
      return { ok: false, error: { code: "bad_request", message: "workspaceId or projectId is required" } }
    }

    // For project invitations, the workspace always comes from the project.
    if (projectId) {
      const project = await ctx.prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } })
      if (!project) {
        return { ok: false, error: { code: "not_found", message: "Project not found" } }
      }
      input.workspaceId = project.workspaceId
      if (input.role === 'owner') input.role = 'admin'
    }
    if (!input.role) input.role = 'member'

    if (!(await canInviteHere(ctx, { workspaceId: input.workspaceId, projectId }, input.role))) {
      return { ok: false, error: { code: "forbidden", message: "You cannot invite with this role" } }
    }

    // A trialing workspace never holds more than TRIAL_MAX_SEATS seats
    // (SHO-422). Refuse the invite here so the owner hears about it when they
    // invite, not when the invitee hits a wall. Acceptance is re-checked in
    // `member.hooks.beforeCreate` (pending invites created before the cap).
    // Project guests do not use a seat.
    if (!projectId) {
      const room = await assertTrialSeatRoom(input.workspaceId)
      if (!room.ok) {
        return { ok: false, error: { code: room.code!, message: trialSeatLimitMessage(room.maxSeats) } }
      }
    }

    if (!input.expiresAt) {
      input.expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    } else if (typeof input.expiresAt === 'number') {
      input.expiresAt = new Date(input.expiresAt)
    }

    if (!input.status) input.status = "pending"
    if (!input.invitedBy && userId) input.invitedBy = userId

    if (input.email) input.email = input.email.toLowerCase()

    // Inviting someone who is already in the scope creates a dead invite: the
    // accept path refuses with `already_member` and the link can never be used
    // (SHO-455). Refuse it here, where the inviter can see why.
    if (input.email) {
      const invitee = await ctx.prisma.user.findUnique({
        where: { email: input.email },
        select: { id: true },
      })
      if (invitee) {
        const alreadyMember = await ctx.prisma.member.findFirst({
          where: projectId
            ? { userId: invitee.id, projectId }
            : { userId: invitee.id, workspaceId: input.workspaceId, projectId: null },
          select: { id: true },
        })
        if (alreadyMember) {
          return { ok: false, error: { code: "already_member", message: `${input.email} is already a member` } }
        }
      }
    }

    // Duplicate check. Only an active (non-expired) pending invite blocks a
    // re-invite; a pending row whose expiresAt is in the past is treated as
    // expired (consistent with the UI and project-auth allowlist).
    const now = new Date()
    const scopeWhere: any = { email: input.email }
    if (projectId) {
      scopeWhere.projectId = projectId
    } else {
      scopeWhere.workspaceId = input.workspaceId
    }

    const existing = await ctx.prisma.invitation.findFirst({
      where: { ...scopeWhere, status: "pending", expiresAt: { gt: now } },
    })
    if (existing) {
      return { ok: false, error: { code: "invitation_exists", message: "An invitation for this email is already pending" } }
    }

    // Clean up stale pending-but-expired rows for this email + scope so we
    // don't accumulate duplicate invitations (no DB unique constraint exists).
    await ctx.prisma.invitation.deleteMany({
      where: { ...scopeWhere, status: "pending", expiresAt: { lte: now } },
    })

    return { ok: true, data: input }
  },

  afterCreate: async (invitation, ctx) => {
    void trackInviteEvent(invitation.invitedBy ?? ctx.userId, INVITE_EVENTS.SENT, {
      method: 'email',
      workspaceId: invitation.workspaceId,
      projectId: invitation.projectId,
      role: invitation.role,
      invitationId: invitation.id,
    })

    const [workspace, project, inviter] = await Promise.all([
      invitation.workspaceId
        ? ctx.prisma.workspace.findUnique({ where: { id: invitation.workspaceId }, select: { name: true } })
        : null,
      invitation.projectId
        ? ctx.prisma.project.findUnique({ where: { id: invitation.projectId }, select: { name: true } })
        : null,
      invitation.invitedBy
        ? ctx.prisma.user.findUnique({ where: { id: invitation.invitedBy }, select: { name: true, email: true } })
        : null,
    ])

    const resourceName = project?.name || workspace?.name
    if (!resourceName) return

    const baseUrl = getFrontendUrl()
    const acceptUrl = `${baseUrl}${INVITATION_ACCEPT_PATH(invitation.id)}`

    const inviterName = inviter?.name || inviter?.email || 'A team member'

    const emailResult = invitation.projectId && project?.name
      ? await sendProjectInviteEmail({
          to: invitation.email,
          inviterName,
          projectName: project.name,
          workspaceName: workspace?.name,
          role: invitation.role,
          acceptUrl,
        })
      : await sendInvitationEmail({
          to: invitation.email,
          inviterName,
          workspaceName: workspace?.name || resourceName,
          role: invitation.role,
          acceptUrl,
        })

    await ctx.prisma.invitation.update({
      where: { id: invitation.id },
      data: {
        emailStatus: emailResult.success ? 'sent' : 'failed',
        emailSentAt: emailResult.success ? new Date() : null,
        emailError: emailResult.error || null,
      },
    })

    await notifyInvitee({ ctx, invitation, resourceName, inviterName })
  },

  afterUpdate: async (record, ctx) => {
    // The invite is answered: clear the bell entry that pointed at it, so a
    // stale "you're invited" cannot sit there and dead-end on tap.
    if (record.status === 'accepted' || record.status === 'declined') {
      try {
        await ctx.prisma.notification.updateMany({
          where: {
            type: 'invitation_pending',
            actionUrl: INVITATION_ACCEPT_PATH(record.id),
          },
          data: { readAt: new Date() },
        })
      } catch (err) {
        console.error('[Notification] Failed to mark invitation read:', err)
      }
    }

    if (record.status === 'accepted') {
      void trackInviteEvent(ctx.userId, INVITE_EVENTS.ACCEPTED, {
        method: 'email',
        workspaceId: record.workspaceId,
        projectId: record.projectId,
        role: record.role,
        invitationId: record.id,
        invitedBy: record.invitedBy,
      })
    }

    if (record.status !== 'accepted' || !record.invitedBy) return
    // Join mail lives in services/join-notifications.ts: workspace joins are
    // notified once from the membership chokepoint (the duplicate SHO-51 fixed),
    // and a project invitation has no member-joined mail, so it sends its one
    // "accepted" through the same seam.
    if (!record.projectId) return

    try {
      const { notifyProjectInvitationAccepted } = await import('../services/join-notifications')
      await notifyProjectInvitationAccepted(
        { invitedBy: record.invitedBy, projectId: record.projectId, email: record.email },
        ctx.prisma,
      )
    } catch (err) {
      console.error('[Email] afterUpdate hook error:', err)
    }
  },

  beforeUpdate: async (id, input, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
    }

    const invitation = await ctx.prisma.invitation.findUnique({
      where: { id },
    })
    if (!invitation) {
      return { ok: false, error: { code: "not_found", message: "Invitation not found" } }
    }

    // Invitees can accept or decline
    const userEmail = await getUserEmail(ctx.prisma, userId)
    if (userEmail && userEmail === invitation.email.toLowerCase()) {
      if (input.status === 'declined') {
        if (invitation.status === 'accepted') {
          return { ok: false, error: { code: "bad_request", message: "Accepted invitations cannot be declined" } }
        }
        if (['pending', 'expired', 'declined'].includes(invitation.status)) {
          return { ok: true, data: { status: 'declined' } }
        }
        return { ok: false, error: { code: "bad_request", message: "Invitation can no longer be modified" } }
      }

      if (input.status === 'accepted') {
        if (invitation.status !== 'pending') {
          return { ok: false, error: { code: "bad_request", message: "Invitation can no longer be accepted" } }
        }
        if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
          return { ok: false, error: { code: "expired", message: "Invitation has expired" } }
        }
        return { ok: true, data: { status: 'accepted' } }
      }

      return { ok: false, error: { code: "bad_request", message: "Unsupported invitation update" } }
    }

    // An accept is only ever the invitee's own action. A caller whose email is
    // not the invited address — typically an admin signed in as themselves while
    // opening someone else's link — must not be told "Admins can only cancel or
    // reopen invitations": that is the wrong diagnosis, and it is the raw text
    // the accept page used to show (SHO-455).
    if (input.status === 'accepted') {
      return {
        ok: false,
        error: { code: "wrong_account", message: "This invitation was sent to a different email address." },
      }
    }

    // Admin operations: never let a role change escalate past the caller.
    const scope = { workspaceId: invitation.workspaceId, projectId: invitation.projectId }
    if (!(await canManageInvite(ctx, scope, invitation.role))) {
      return { ok: false, error: { code: "forbidden", message: "Access denied" } }
    }
    if (input.role !== undefined && !(await canManageInvite(ctx, scope, input.role))) {
      return { ok: false, error: { code: "forbidden", message: "You cannot grant this role" } }
    }

    const data: Record<string, unknown> = {}
    for (const key of ['role', 'status', 'expiresAt'] as const) {
      if (input[key] !== undefined) data[key] = input[key]
    }
    if (data.status !== undefined && data.status !== 'cancelled' && data.status !== 'pending') {
      return { ok: false, error: { code: "bad_request", message: "Admins can only cancel or reopen invitations" } }
    }
    return { ok: true, data }
  },

  beforeDelete: async (id, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
    }

    const invitation = await ctx.prisma.invitation.findUnique({
      where: { id },
    })
    if (!invitation) {
      return { ok: false, error: { code: "not_found", message: "Invitation not found" } }
    }

    if (!(await canManageInvite(ctx, { workspaceId: invitation.workspaceId, projectId: invitation.projectId }))) {
      // An Editor may revoke an invitation they created themselves, while the
      // workspace's policy still lets them invite (SHO-454). Revoking anyone
      // else's stays a manager action.
      const ownInvite = !!invitation.invitedBy && invitation.invitedBy === userId
      if (!ownInvite || !(await canInviteHere(ctx, { workspaceId: invitation.workspaceId, projectId: invitation.projectId }))) {
        return { ok: false, error: { code: "forbidden", message: "Only admins and owners can delete invitations" } }
      }
    }

    return { ok: true }
  },
}
