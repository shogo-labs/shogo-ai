// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-716: the built-in pack routes preview and install every catalogue pack.
 *
 * These go through the real `marketplaceRoutes()` router instead of calling the
 * apply service directly. The service tests always hand it a parsed manifest,
 * which is exactly how the raw pack template reached production: the routes
 * passed `pack.manifest` straight through, so the zod defaults
 * (`triggers: []`, `schedules: []`, a channel's `boards: []`) were never
 * applied and every pack 500'd on `manifest.triggers.map` / `c.boards.map`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
const workspacesDir = mkdtempSync(join(tmpdir(), 'sho716-pack-routes-'))
process.env.WORKSPACES_DIR = workspacesDir

const { prisma } = await import('../lib/prisma')
const { marketplaceRoutes } = await import('../routes/marketplace')
const { listPackTemplates } = await import('@shogo/agent-runtime/src/pack-templates')
const { uninstallSystemPack } = await import('../services/system-apply.service')

const db = prisma as any
let seed: SeededWorkspace

const packs = listPackTemplates()
const BASE = '/api/marketplace'

/** The router mounted the way the app mounts it, with the auth context its middleware sets. */
function appFor(userId: string) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth', { isAuthenticated: true, userId })
    await next()
  })
  app.route(BASE, marketplaceRoutes())
  return app
}

async function call(app: Hono, method: string, path: string, body?: unknown) {
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { 'content-type': 'application/json' }
  }
  const res = await app.request(path, init)
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
}

/** A workspace of its own, so one pack's channels and projects cannot conflict with the next. */
async function freshWorkspace(): Promise<string> {
  const ws = await db.workspace.create({
    data: { name: 'Packs', slug: `packs-${crypto.randomUUID().slice(0, 8)}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: seed.owner, workspaceId: ws.id, role: 'owner' } })
  return ws.id
}

beforeAll(async () => {
  seed = await seedWorkspace(db)
})

afterAll(async () => {
  await (prisma as any).$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
  rmSync(workspacesDir, { recursive: true, force: true })
  delete process.env.WORKSPACES_DIR
})

describe('GET /packs/:packId/install-preview', () => {
  test('every catalogue pack previews with a plan, questions, conflicts and channel names', async () => {
    const app = appFor(seed.owner)
    const workspaceId = await freshWorkspace()
    const failures: string[] = []

    for (const pack of packs) {
      const { status, body } = await call(app, 'GET', `${BASE}/packs/${pack.id}/install-preview?workspaceId=${workspaceId}`)
      if (status !== 200) failures.push(`${pack.id}: ${status} ${JSON.stringify(body).slice(0, 200)}`)
      else if (!Array.isArray(body.plan) || body.plan.length === 0) failures.push(`${pack.id}: empty plan`)
      else if (!Array.isArray(body.questions) || !Array.isArray(body.conflicts) || typeof body.channelNames !== 'object') {
        failures.push(`${pack.id}: missing questions/conflicts/channelNames`)
      }
    }

    expect(failures).toEqual([])
  })
})

describe('POST /packs/:packId/install', () => {
  // One pack per manifest shape: a department pack (no triggers), a specialist
  // whose channel declares no boards, and one that composes two channel packs.
  const shapes = ['department-people', 'daily-standup', 'ops-triage']

  test('a second install of the same pack answers 409 pack_conflict, not 500', async () => {
    const app = appFor(seed.owner)
    const problems: string[] = []

    for (const id of shapes) {
      const workspaceId = await freshWorkspace()

      const first = await call(app, 'POST', `${BASE}/packs/${id}/install`, { workspaceId })
      if (first.status !== 200 || first.body.installed !== true) problems.push(`${id}: install ${first.status} ${JSON.stringify(first.body).slice(0, 200)}`)
      if (!Array.isArray(first.body.created) || first.body.created.length === 0) problems.push(`${id}: install created nothing`)

      const again = await call(app, 'POST', `${BASE}/packs/${id}/install`, { workspaceId })
      if (again.status !== 409) problems.push(`${id}: re-install answered ${again.status}, expected 409`)
      if (again.body?.error?.code !== 'pack_conflict') problems.push(`${id}: re-install code ${again.body?.error?.code}, expected pack_conflict`)

      const removed = await uninstallSystemPack({ workspaceId, actorUserId: seed.owner, bindings: first.body.bindings ?? [] })
      for (const e of removed.errors) problems.push(`${id}: uninstall ${e}`)
    }

    expect(problems).toEqual([])
  })
})
