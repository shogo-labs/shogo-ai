// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * User Hooks
 *
 * Customize business logic for CRUD operations.
 * This file is safe to edit - it will not be overwritten.
 */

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
  prisma: any
}

/**
 * Hooks for User routes
 */
export interface UserHooks {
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
 * Check if the current user is a super admin.
 * Super admins bypass normal access restrictions.
 */
async function isSuperAdmin(ctx: HookContext): Promise<boolean> {
  if (!ctx.userId) return false
  const user = await ctx.prisma.user.findUnique({
    where: { id: ctx.userId },
    select: { role: true },
  })
  return user?.role === 'super_admin'
}

import { sendAccountDeletedEmail } from "../services/email.service"

/** The only User columns a person may change on their own row through this route. */
export const SELF_EDITABLE_USER_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "image",
  "onboardingCompleted",
  "onboardingIntent",
  "buddyLook",
  "lastSeenAnnouncementVersion",
  "lifecycleEmailOptOutAt",
])

export const userHooks: UserHooks = {
  /** Accounts are created by sign-up; this route is for super admins only. */
  beforeCreate: async (_input, ctx) => {
    if (!ctx.userId) {
      return { ok: false, error: { code: "unauthorized", message: "Authentication required" } }
    }
    if (!await isSuperAdmin(ctx)) {
      return { ok: false, error: { code: "forbidden", message: "Users are created by sign-up" } }
    }
    return { ok: true }
  },

  /**
   * Restrict listing users - only return users in shared workspaces.
   * Super admins can see all users.
   */
  beforeList: async (ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    // Super admins can list all users
    if (await isSuperAdmin(ctx)) {
      return { ok: true, data: { where: {} } }
    }

    // Only show users who are in the same workspaces as the current user.
    // Workspace-scoped rows only: project guests carry workspaceId too but
    // must not see (or be seen by) the rest of the workspace.
    return {
      ok: true,
      data: {
        where: {
          memberships: {
            some: {
              projectId: null,
              workspace: {
                members: {
                  some: { userId, projectId: null },
                },
              },
            },
          },
        },
      },
    }
  },

  /**
   * Users can view their own profile or profiles of users in shared workspaces.
   * Super admins can view any user.
   */
  beforeGet: async (id, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    // Allow viewing own profile
    if (id === userId) {
      return { ok: true }
    }

    // Super admins can view any user
    if (await isSuperAdmin(ctx)) {
      return { ok: true }
    }

    // Check if the target user is in any shared workspaces (workspace-scoped
    // membership for both; project guest rows don't count)
    const sharedWorkspace = await ctx.prisma.workspace.findFirst({
      where: {
        AND: [
          { members: { some: { userId, projectId: null } } },
          { members: { some: { userId: id, projectId: null } } },
        ],
      },
      select: { id: true },
    })

    if (!sharedWorkspace) {
      return {
        ok: false,
        error: { code: "forbidden", message: "Access denied" },
      }
    }

    return { ok: true }
  },

  /**
   * Users can only update their own profile.
   * Super admins can update any user.
   */
  beforeUpdate: async (id, input, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    if (await isSuperAdmin(ctx)) return { ok: true }

    if (id !== userId) {
      return {
        ok: false,
        error: { code: "forbidden", message: "Can only update your own profile" },
      }
    }

    // Role, admin scopes, ban state, email and region are set by admin and
    // auth routes only. Without this, any account could PATCH itself to
    // super_admin (exploited in production on 2026-11-23).
    const refused = Object.keys(input ?? {}).filter((key) => !SELF_EDITABLE_USER_FIELDS.has(key))
    if (refused.length) {
      return {
        ok: false,
        error: { code: "forbidden", message: `These fields cannot be changed here: ${refused.join(", ")}` },
      }
    }

    return { ok: true }
  },

  /**
   * Users can only delete their own account.
   * Super admins can delete any account (except their own via this route).
   */
  beforeDelete: async (id, ctx) => {
    const userId = ctx.userId
    if (!userId) {
      return {
        ok: false,
        error: { code: "unauthorized", message: "Authentication required" },
      }
    }

    if (id !== userId && !await isSuperAdmin(ctx)) {
      return {
        ok: false,
        error: { code: "forbidden", message: "Can only delete your own account" },
      }
    }

    // Check if user is the last owner of any workspace
    const ownedWorkspaces = await ctx.prisma.workspace.findMany({
      where: {
        members: {
          some: {
            userId: id,
            role: 'owner',
            projectId: null,
          },
        },
      },
      include: {
        members: {
          where: { role: 'owner', projectId: null },
        },
        subscriptions: {
          where: {
            status: { in: ['active', 'past_due', 'trialing'] },
          },
        },
      },
    })

    const isLastOwner = ownedWorkspaces.some((ws: any) => ws.members.length === 1)
    if (isLastOwner) {
      return {
        ok: false,
        error: {
          code: "last_owner",
          message: "Cannot delete account while being the last owner of workspaces. Transfer ownership first.",
        },
      }
    }

    const wsWithActiveSub = ownedWorkspaces.find((ws: any) => ws.subscriptions.length > 0)
    if (wsWithActiveSub) {
      const sub = wsWithActiveSub.subscriptions[0]
      return {
        ok: false,
        error: {
          code: "active_subscription",
          message: `Cannot delete account while workspace "${wsWithActiveSub.name}" has an active subscription (${sub.planId}). Cancel the subscription first.`,
        },
      }
    }

    // Stash user data for afterDelete email
    const user = await ctx.prisma.user.findUnique({
      where: { id },
      select: { email: true, name: true },
    })
    if (user) (ctx as any)._deletedUser = user

    return { ok: true }
  },

  afterDelete: async (id, ctx) => {
    const user = (ctx as any)._deletedUser
    if (!user?.email) return

    sendAccountDeletedEmail({
      to: user.email,
      name: user.name,
    }).catch((err) => console.error('[Email] account-deleted failed:', err))
  },
}
