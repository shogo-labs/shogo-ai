// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-690 acceptance — the ops workspace delete is *wired* to the shared
 * teardown, and stays wired.
 *
 * `admin-workspace-delete-mount-order.test.ts` proves Hono lets a route
 * registered before `createAdminRoutes` answer first; it builds its own app, so
 * it cannot see `server.ts` reordering the mounts. This is the source check
 * (same shape as `runtime-route-region-pin-wiring.test.ts`): the override is
 * mounted above `createAdminRoutes` under `/api/admin`, the cloud deps graph
 * actually exports it, desktop still gets an empty router, and the user hook
 * delegates to `prepareWorkspaceDeletion` instead of keeping its own copy of the
 * cancel/purge.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const srcDir = join(import.meta.dir, '..')
// Missing on `main` (this is a new file there): read as '' so each assertion
// below fails with its own message instead of a module-load throw.
const read = (...parts: string[]) => {
  try {
    return readFileSync(join(srcDir, ...parts), 'utf8')
  } catch {
    return ''
  }
}

const server = read('server.ts')
const cloudDeps = read('server-cloud-deps.ts')
const workspaceHooks = read('generated', 'workspace.hooks.ts')
const adminRoute = read('routes', 'admin-workspace-delete.ts')

const OVERRIDE_MOUNT = "app.route('/api/admin', adminWorkspaceDeleteRoutes())"
const GENERATED_MOUNT = "app.route('/api/admin', createAdminRoutes({"

describe('SHO-690 admin workspace delete wiring', () => {
  test('the override is mounted under /api/admin BEFORE createAdminRoutes', () => {
    const overrideAt = server.indexOf(OVERRIDE_MOUNT)
    const generatedAt = server.indexOf(GENERATED_MOUNT)

    expect(overrideAt).toBeGreaterThan(-1)
    expect(generatedAt).toBeGreaterThan(-1)
    expect(overrideAt).toBeLessThan(generatedAt)
  })

  test('the cloud deps graph exports the override (cloud serves it, not a 404)', () => {
    expect(cloudDeps).toContain("from './routes/admin-workspace-delete'")
    expect(cloudDeps).toMatch(/\n\s+adminWorkspaceDeleteRoutes,\n/)
  })

  test('desktop keeps no admin delete: the override defaults to an empty router', () => {
    expect(server).toContain(
      'const adminWorkspaceDeleteRoutes: any = cloud.adminWorkspaceDeleteRoutes ?? emptyRouter',
    )
  })

  test('the user delete delegates to prepareWorkspaceDeletion, it does not copy it', () => {
    expect(workspaceHooks).toContain('prepareWorkspaceDeletion(id, { prisma: ctx.prisma })')
    // One teardown, two callers: a copy here would drift from the ops route.
    expect(workspaceHooks).not.toContain('cancelWorkspaceSubscriptionsForDeletion')
    expect(workspaceHooks).not.toContain('purgeWorkspaceBuckets')
  })

  test('the ops route tears down before it deletes, and is super-admin only', () => {
    expect(adminRoute).toContain('prepareWorkspaceDeletion(workspaceId')
    expect(adminRoute.indexOf('prepareWorkspaceDeletion(workspaceId')).toBeLessThan(
      adminRoute.indexOf('prisma.workspace.delete('),
    )
    expect(adminRoute).toContain('requireSuperAdmin')
    // The billing refusal must reach the client as its own status, not a 400.
    expect(adminRoute).toContain('prepared.error.status')
  })
})
