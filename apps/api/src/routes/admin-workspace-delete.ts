// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `DELETE /api/admin/workspaces/:id` — the ops delete, with the user delete's
 * teardown (SHO-690).
 *
 * `createAdminRoutes` emits a bare `prisma.workspace.delete` for every model:
 * it runs no model hooks, so the generated ops delete skipped the child-workspace
 * guard, the Stripe cancel and the bucket purge that `workspace.beforeDelete`
 * runs. A super admin deleting a paid workspace then left Stripe billing a
 * workspace that no longer existed (the Dec 3 incident, and SHO-688 fixed only
 * the user-facing path).
 *
 * Registered **before** `app.route('/api/admin', createAdminRoutes(...))` in
 * `server.ts` — Hono's first match wins, so a regenerate of the generated router
 * cannot take this endpoint back. The endpoint is kept rather than refused
 * because `load-tests/scripts/cleanup_loadtest.py` deletes workspaces through it
 * and treats 200/404 as success.
 *
 * The teardown itself is `prepareWorkspaceDeletion`, shared with the user hook:
 * one place for the guards and the cancel, per the channel rule.
 */

import { Hono } from 'hono'
import { authMiddleware, requireAuth } from '../middleware/auth'
import { requireSuperAdmin } from '../middleware/super-admin'
import { prisma as defaultPrisma } from '../lib/prisma'
import { prepareWorkspaceDeletion } from '../services/workspace-deletion.service'

export interface AdminWorkspaceDeleteRouteOptions {
  /** Injected in tests; defaults to the shared client. */
  prisma?: any
}

export function adminWorkspaceDeleteRoutes(
  options: AdminWorkspaceDeleteRouteOptions = {},
): Hono {
  const router = new Hono()
  const prisma = options.prisma ?? defaultPrisma

  router.delete(
    '/workspaces/:id',
    authMiddleware,
    requireAuth,
    requireSuperAdmin,
    async (c) => {
      const workspaceId = c.req.param('id')
      if (!workspaceId) {
        return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
      }

      const prepared = await prepareWorkspaceDeletion(workspaceId, { prisma })
      if (!prepared.ok) {
        return c.json(
          { error: { code: prepared.error.code, message: prepared.error.message } },
          prepared.error.status as 404,
        )
      }

      try {
        await prisma.workspace.delete({ where: { id: workspaceId } })
      } catch (error: any) {
        console.error('[admin] workspace delete failed:', error)
        return c.json(
          { error: { code: 'delete_failed', message: error?.message ?? 'Unable to delete workspace' } },
          500,
        )
      }

      const auth = c.get('auth') as any
      console.warn('[admin] workspace deleted', {
        workspaceId,
        actor: auth?.user?.id ?? auth?.userId ?? null,
        canceledSubscriptions: prepared.canceled.length,
        purgedObjects: prepared.purged?.deleted ?? null,
      })

      return c.json({
        ok: true,
        canceledSubscriptions: prepared.canceled.length,
        purged: prepared.purged,
      })
    },
  )

  return router
}
