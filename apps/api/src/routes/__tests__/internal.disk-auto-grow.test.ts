// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * POST /api/internal/runtime/disk/auto-grow (SHO-697).
 *
 * A metal guest asks the API to grow its drive. These tests pin the two things
 * a runtime token must not be able to do — grow a drive that is not its own —
 * and the two things it must do: grow its own drive (column, `diskAutoGrewAt`,
 * one notification per billing recipient) and change nothing inside the
 * cooldown.
 *
 * Real sqlite world, real runtime tokens; only the metal live-resize is out of
 * reach here (the substrate probe answers `local` without a cluster).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { setupChannelsTestDb } from '../../__tests__/helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.BETTER_AUTH_SECRET ||= 'sho697-disk-secret'

const { seedRbacWorld, db } = await import('../../__tests__/helpers/rbac-world')
// The seeded helper sets SHOGO_LOCAL_MODE for the sqlite client. Auto-grow is a
// cloud feature, and every billing/disk gate reads the env at call time — so
// clear it before the route runs.
const { prisma } = await import('../../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

const { runtimeInternalRoutes } = await import('../internal-runtime-routes')
const { authenticateRuntimeToken } = await import('../internal-runtime-auth')
const { deriveWorkspaceRuntimeToken } = await import('../../lib/workspace-runtime-token')

type World = Awaited<ReturnType<typeof seedRbacWorld>>

const app = runtimeInternalRoutes({ authenticate: authenticateRuntimeToken })

const GiB = 1024 ** 3
const DAY_MS = 24 * 60 * 60 * 1000

let w: World

async function autoGrow(
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const res = await app.request('/runtime/disk/auto-grow', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

beforeAll(async () => {
  w = await seedRbacWorld()
  // An Enterprise family: uncapped, so a grow into the add-on never needs a
  // balance. `medium` includes 40 GiB, so the 20 GiB default has room to grow.
  await db.workspace.update({ where: { id: w.workspaceA }, data: { instanceSize: 'medium' } })
  await db.subscription.create({
    data: {
      workspaceId: w.workspaceA,
      stripeSubscriptionId: `sub_enterprise_${w.workspaceA}`,
      stripeCustomerId: `cus_${w.workspaceA}`,
      planId: 'enterprise',
      seats: 1,
      status: 'active',
      billingInterval: 'monthly',
      // Relative to the clock the route reads, never a frozen literal: a seeded
      // date that ages out is how a green suite turns red three days later.
      currentPeriodStart: new Date(Date.now() - 10 * DAY_MS),
      currentPeriodEnd: new Date(Date.now() + 20 * DAY_MS),
      firstPaidAt: new Date(Date.now() - 10 * DAY_MS),
    },
  })
})

afterAll(async () => {
  await db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  // Every test starts from a 20 GiB project drive nobody has grown yet.
  await db.project.update({
    where: { id: w.projects.open },
    data: { workspaceDiskGiB: 20, diskAutoGrewAt: null },
  })
  await db.workspace.update({
    where: { id: w.workspaceA },
    data: { runtimeDiskGiB: 20, runtimeDiskAutoGrewAt: null, diskAutoGrow: true, diskAutoGrowMaxGiB: null },
  })
  await db.notification.deleteMany({})
})

const nearlyFull = { usedBytes: Math.round(19.8 * GiB), totalBytes: 20 * GiB }

describe('POST /runtime/disk/auto-grow', () => {
  test('a project runtime grows its own drive and sets diskAutoGrewAt', async () => {
    const res = await autoGrow(nearlyFull, { 'x-runtime-token': w.runtimeToken })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ grew: true, fromGiB: 20, toGiB: 30 })

    const project = await db.project.findUnique({ where: { id: w.projects.open } })
    expect(project.workspaceDiskGiB).toBe(30)
    expect(project.diskAutoGrewAt).toBeInstanceOf(Date)
  })

  test('notifies the workspace owner and its billing admins, once', async () => {
    await autoGrow(nearlyFull, { 'x-runtime-token': w.runtimeToken })
    const rows = await db.notification.findMany({})
    const recipients = rows.map((r: any) => r.userId).sort()
    expect(recipients).toEqual([w.users.billingAdmin, w.users.owner].sort())
    expect(rows[0].type).toBe('usage_threshold')
    expect(rows[0].message).toContain('grew from 20 to 30 GiB')
  })

  test('a repeat call inside the cooldown changes nothing', async () => {
    await autoGrow(nearlyFull, { 'x-runtime-token': w.runtimeToken })
    const again = await autoGrow(nearlyFull, { 'x-runtime-token': w.runtimeToken })
    expect(again.body).toMatchObject({ grew: false, reason: 'cooldown', toGiB: 30 })
    const project = await db.project.findUnique({ where: { id: w.projects.open } })
    expect(project.workspaceDiskGiB).toBe(30)
  })

  test('refuses a project token that names another project (403)', async () => {
    const res = await autoGrow(
      { ...nearlyFull, projectId: w.projects.restricted },
      { 'x-runtime-token': w.runtimeToken },
    )
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('token_scope_mismatch')
    const other = await db.project.findUnique({ where: { id: w.projects.restricted } })
    expect(other.workspaceDiskGiB).toBeNull()
  })

  test('a ws: token grows the workspace runtime drive, not a project (403)', async () => {
    const token = deriveWorkspaceRuntimeToken(w.workspaceA)
    const ok = await autoGrow({ ...nearlyFull, workspaceId: w.workspaceA }, { 'x-runtime-token': token })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ grew: true, fromGiB: 20, toGiB: 30 })
    const workspace = await db.workspace.findUnique({ where: { id: w.workspaceA } })
    expect(workspace.runtimeDiskGiB).toBe(30)
    expect(workspace.runtimeDiskAutoGrewAt).toBeInstanceOf(Date)

    const denied = await autoGrow({ ...nearlyFull, projectId: w.projects.open }, { 'x-runtime-token': token })
    expect(denied.status).toBe(403)
  })

  test('a ws: token cannot name another workspace (403)', async () => {
    const token = deriveWorkspaceRuntimeToken(w.workspaceA)
    const res = await autoGrow({ ...nearlyFull, workspaceId: w.workspaceB }, { 'x-runtime-token': token })
    expect(res.status).toBe(403)
  })

  test('no token is a 401 and bad numbers are a 400', async () => {
    expect((await autoGrow(nearlyFull, {})).status).toBe(401)
    const bad = await autoGrow({ usedBytes: 'lots' }, { 'x-runtime-token': w.runtimeToken })
    expect(bad.status).toBe(400)
  })

  test('auto-grow off in the workspace stops it for every drive', async () => {
    await db.workspace.update({ where: { id: w.workspaceA }, data: { diskAutoGrow: false } })
    const res = await autoGrow(nearlyFull, { 'x-runtime-token': w.runtimeToken })
    expect(res.body).toMatchObject({ grew: false, reason: 'disabled' })
    const project = await db.project.findUnique({ where: { id: w.projects.open } })
    expect(project.workspaceDiskGiB).toBe(20)
  })
})
