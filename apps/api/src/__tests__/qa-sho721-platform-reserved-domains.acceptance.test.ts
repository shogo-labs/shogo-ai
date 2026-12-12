// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-721 acceptance — a reserved-zone custom hostname for Shogo's own projects.
 *
 * `custom-domains-platform.test.ts` pins the decisions but mocks Prisma, so the
 * one thing it cannot prove is that `isPlatformRequester`'s *queries* actually
 * find a workspace owner: `member.findFirst({ projectId: null, role: "owner",
 * user: { role: "super_admin" } })`. This file runs the real handler against a
 * real SQLite database (core and desktop migrations), so a wrong filter — a
 * project-scoped membership, a plain-user owner, a super-admin who is only a
 * member — fails here rather than in production.
 *
 * Only Cloudflare is doubled; no network call is made.
 *
 * Run one file per invocation:
 *   bun --no-env-file --conditions=development test src/__tests__/qa-sho721-platform-reserved-domains.acceptance.test.ts
 */

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { rmSync } from 'fs'
import { setupChannelsTestDb } from './helpers/channels-test-db'

process.env.AI_PROXY_SECRET =
  process.env.AI_PROXY_SECRET ?? 'test-signing-secret-for-platform-domains-acceptance'

const { dir } = setupChannelsTestDb()

const { prisma: db } = await import('../lib/prisma')
// The harness sets this to build a SQLite client; the domain handlers want the
// cloud branches.
delete process.env.SHOGO_LOCAL_MODE

const createdHostnames: string[] = []

const realCloudflare = await import('../lib/cloudflare-custom-hostnames')
mock.module('../lib/cloudflare-custom-hostnames', () => ({
  ...realCloudflare,
  getCustomHostnamesConfig: () => ({ fallbackOrigin: 'fallback.shogo.one' }),
  createCustomHostname: async (hostname: string) => {
    createdHostnames.push(hostname)
    return { id: `cf-${hostname}`, sslStatus: 'pending_validation', errors: [] }
  },
  deleteCustomHostname: async () => {},
  retriggerCustomHostname: async () => {},
  putHostnameMapping: async () => {},
  deleteHostnameMapping: async () => {},
}))

const { Hono } = await import('hono')
const { addCustomDomain, validateCustomHostname } = await import('../routes/publish')
const { publishRoutes } = await import('../routes/publish')

const MESSAGE = 'This domain is managed by Shogo'

interface World {
  /** Platform workspace: owned by a super-admin. */
  platformProjectId: string
  /** Customer workspace: owned by a plain user. */
  customerProjectId: string
  /** Workspace where the super-admin is only a `member`. */
  memberOnlyProjectId: string
  /** Project where the super-admin's membership is project-scoped. */
  projectScopedProjectId: string
  superAdminId: string
  plainUserId: string
}

async function seed(): Promise<World> {
  const suffix = crypto.randomUUID().slice(0, 8)
  const superAdmin = await db.user.create({
    data: {
      name: 'super',
      email: `super-${suffix}@example.com`,
      role: 'super_admin',
    } as any,
  })
  const plain = await db.user.create({
    data: { name: 'plain', email: `plain-${suffix}@example.com` },
  })

  const platformWs = await db.workspace.create({
    data: { name: 'Shogo', slug: `shogo-${suffix}`, kind: 'team' },
  })
  const customerWs = await db.workspace.create({
    data: { name: 'Acme', slug: `acme-${suffix}`, kind: 'team' },
  })
  const memberWs = await db.workspace.create({
    data: { name: 'Member ws', slug: `member-${suffix}`, kind: 'team' },
  })
  const scopedWs = await db.workspace.create({
    data: { name: 'Scoped ws', slug: `scoped-${suffix}`, kind: 'team' },
  })

  await db.member.create({
    data: { userId: superAdmin.id, workspaceId: platformWs.id, role: 'owner' },
  })
  await db.member.create({
    data: { userId: plain.id, workspaceId: customerWs.id, role: 'owner' },
  })
  // Super-admin, but a plain member here — rule 2 is owner-based.
  await db.member.create({
    data: { userId: superAdmin.id, workspaceId: memberWs.id, role: 'member' },
  })
  // Owner of the workspace, but not a super-admin.
  await db.member.create({
    data: { userId: plain.id, workspaceId: scopedWs.id, role: 'owner' },
  })

  const mkProject = async (name: string, workspaceId: string, sub: string) =>
    db.project.create({
      data: { name, workspaceId, publishedSubdomain: sub } as any,
    })

  const platformProject = await mkProject('Learn', platformWs.id, `learn-${suffix}`)
  const customerProject = await mkProject('Acme Site', customerWs.id, `acme-${suffix}`)
  const memberProject = await mkProject('Member Site', memberWs.id, `mbr-${suffix}`)
  const scopedProject = await mkProject('Scoped Site', scopedWs.id, `scp-${suffix}`)

  // Only *this* project, and a super-admin — not a workspace owner row.
  await db.member.create({
    data: {
      userId: superAdmin.id,
      projectId: scopedProject.id,
      workspaceId: null,
      role: 'owner',
    } as any,
  })

  return {
    platformProjectId: platformProject.id,
    customerProjectId: customerProject.id,
    memberOnlyProjectId: memberProject.id,
    projectScopedProjectId: scopedProject.id,
    superAdminId: superAdmin.id,
    plainUserId: plain.id,
  }
}

let world: World

beforeEach(async () => {
  await db.customDomain.deleteMany({})
  await db.member.deleteMany({})
  await db.project.deleteMany({})
  await db.workspace.deleteMany({})
  await db.user.deleteMany({})
  createdHostnames.length = 0
  world = await seed()
})

afterAll(async () => {
  await db.$disconnect().catch(() => {})
  rmSync(dir, { recursive: true, force: true })
})

/** The panel's session route, with the caller a real session would resolve. */
async function postAsSession(projectId: string, hostname: string, userId: string | null) {
  const app = new Hono()
  app.route('/', publishRoutes({ resolveUserId: async () => userId }))
  return app.request(`/projects/${projectId}/domains`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostname }),
  })
}

describe('SHO-721: reserved hostnames on a real database', () => {
  test('a workspace owned by a super-admin attaches learn.shogo.ai', async () => {
    const res = await addCustomDomain(world.platformProjectId, 'learn.shogo.ai')

    expect(res.status).toBe(201)
    const body = res.body as any
    expect(body.fallbackOrigin).toBe('fallback.shogo.one')
    expect(body.domains.map((d: any) => d.hostname)).toEqual(['learn.shogo.ai'])

    const row = await db.customDomain.findUnique({ where: { hostname: 'learn.shogo.ai' } })
    expect(row?.projectId).toBe(world.platformProjectId)
    // A non-apex subdomain is attached standalone.
    expect(createdHostnames).toEqual(['learn.shogo.ai'])
  })

  test('a customer workspace gets the same 400 and no row', async () => {
    const res = await addCustomDomain(world.customerProjectId, 'learn.shogo.ai')

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: { code: 'invalid_hostname', message: MESSAGE } })
    expect(await db.customDomain.count()).toBe(0)
    expect(createdHostnames).toEqual([])
  })

  test('a super-admin who is only a member of the workspace is not an owner', async () => {
    const res = await addCustomDomain(world.memberOnlyProjectId, 'learn.shogo.ai')

    expect(res.status).toBe(400)
    expect((res.body as any).error.message).toBe(MESSAGE)
    expect(await db.customDomain.count()).toBe(0)
  })

  test('a project-scoped owner row does not make the workspace platform-owned', async () => {
    const res = await addCustomDomain(world.projectScopedProjectId, 'learn.shogo.ai')

    expect(res.status).toBe(400)
    expect((res.body as any).error.message).toBe(MESSAGE)
    expect(await db.customDomain.count()).toBe(0)
  })

  test('a super-admin session may attach one to any project (rule 1)', async () => {
    const res = await postAsSession(world.customerProjectId, 'learn-acceptance.shogo.ai', world.superAdminId)

    expect(res.status).toBe(201)
    expect(createdHostnames).toEqual(['learn-acceptance.shogo.ai'])
  })

  test('a plain user session is refused, and an anonymous one too', async () => {
    const asUser = await postAsSession(world.customerProjectId, 'foo.shogo.ai', world.plainUserId)
    expect(asUser.status).toBe(400)
    expect(await asUser.json()).toEqual({ error: { code: 'invalid_hostname', message: MESSAGE } })

    const anonymous = await postAsSession(world.customerProjectId, 'foo.shogo.ai', null)
    expect(anonymous.status).toBe(400)
    expect(((await anonymous.json()) as any).error.message).toBe(MESSAGE)

    expect(await db.customDomain.count()).toBe(0)
  })

  test('even the platform workspace cannot claim a name the platform serves', async () => {
    const refused = [
      'shogo.ai',
      'studio.shogo.ai',
      'api.shogo.ai',
      'www.shogo.ai',
      'staging-eu.shogo.ai',
      'tunnel.shogo.ai',
      'releases.shogo.ai',
      'foo.shogo.one',
      'foo.shogo.app',
      'foo.shogo.dev',
      'x.preview.shogo.ai',
    ]
    for (const hostname of refused) {
      const res = await addCustomDomain(world.platformProjectId, hostname)
      expect({ hostname, status: res.status }).toEqual({ hostname, status: 400 })
      expect({ hostname, code: (res.body as any).error.code }).toEqual({
        hostname,
        code: 'invalid_hostname',
      })
    }
    expect(await db.customDomain.count()).toBe(0)
    expect(createdHostnames).toEqual([])
  })

  test('an ordinary domain is unchanged for a customer', async () => {
    const res = await addCustomDomain(world.customerProjectId, 'App.Acme-site.com.')
    expect(res.status).toBe(201)
    expect(((res.body as any).domains[0] as any).hostname).toBe('app.acme-site.com')
  })

  test('a reserved hostname already attached elsewhere is still hostname_taken', async () => {
    await db.customDomain.create({
      data: { projectId: world.customerProjectId, hostname: 'taken.shogo.ai' },
    })

    const res = await addCustomDomain(world.platformProjectId, 'taken.shogo.ai')
    expect(res.status).toBe(409)
    expect((res.body as any).error.code).toBe('hostname_taken')
  })

  test('the reserved-zone guard still normalises before deciding', () => {
    expect(validateCustomHostname('  LEARN.Shogo.AI. ', { allowPlatformReserved: true })).toEqual({
      valid: true,
      hostname: 'learn.shogo.ai',
    })
  })
})
