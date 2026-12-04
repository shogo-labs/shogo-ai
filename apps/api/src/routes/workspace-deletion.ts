// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `GET /api/workspaces/:id/deletion-preview` — what a delete would destroy.
 *
 * Mounted at `/api/workspaces` on both composers (cloud `server.ts` and the
 * desktop's `create-local-app.ts`) so the dialog cannot work on one surface and
 * 404 on the other: before SHO-688 only the desktop mounted it, so Settings on
 * cloud showed "Could not list this workspace's files." and never mentioned the
 * paid plan. One handler, one payload; `includeFiles` is the only difference
 * (cloud has no workspace directories on the API host).
 *
 * Read-only and side-effect free: it is the confirm dialog's data, and the
 * delete itself is a separate call.
 */

import { Hono } from 'hono'
import { prisma as defaultPrisma } from '../lib/prisma'
import { principalOf } from '../lib/authz'
import { buildWorkspaceDeletionPreview } from '../services/workspace-deletion.service'

export interface WorkspaceDeletionRouteOptions {
  /** Records which host owns the workspace's directories (desktop). */
  workspacesDir?: string
  /**
   * Desktop: list and size the real project directories. Cloud: `false`, the
   * payload carries the DB counts and no paths.
   */
  includeFiles?: boolean
  prisma?: any
}

export function workspaceDeletionRoutes(options: WorkspaceDeletionRouteOptions = {}): Hono {
  const app = new Hono()
  const db = options.prisma ?? defaultPrisma

  app.get('/:id/deletion-preview', async (c) => {
    const userId = principalOf(c).userId
    if (!userId) {
      return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
    }
    const workspaceId = c.req.param('id')

    // Membership gate as it has always been on desktop: any member may read the
    // preview, an outsider gets 403. Deliberately not `decide('workspace:read')`
    // — that honours the RBAC enforcement mode, and a preview must not become
    // readable by a non-member because the mode is off.
    const member = await (db as any).member.findFirst({
      where: { userId, workspaceId, projectId: null },
      select: { id: true },
    })
    if (!member) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied' } }, 403)
    }

    const preview = await buildWorkspaceDeletionPreview(workspaceId, {
      prisma: db,
      workspacesDir: options.workspacesDir,
      includeFiles: options.includeFiles,
    })
    if (!preview) {
      return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
    }
    return c.json({ ok: true, preview })
  })

  return app
}
