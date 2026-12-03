// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-682 gate: the Move picker says what actually happened.
 *
 * SHO-631 answered the destination list from the instance that *holds* the
 * workspaces, but only for `POST /targets`. `GET /options` — the one the screen
 * calls — still asked `cloudMoveClient()`, which needs `SHOGO_API_KEY`, which a
 * cloud API process does not have: a cloud owner was told "No cloud workspace
 * you own or administer was found" while their own workspace sat in the same
 * database. And on a desktop that has never signed in to Shogo Cloud, the same
 * sentence replaced the real reason.
 *
 * So: on the cloud the list comes from the cloud's own rows; on a desktop it
 * comes from the desktop's cloud; and when the lookup cannot run or is refused,
 * `/options` answers `targetsError` next to `targets: []` instead of pretending
 * the account owns nothing.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir: dbDir } = setupChannelsTestDb()
void dbDir

const saved = {
  SHOGO_LOCAL_MODE: process.env.SHOGO_LOCAL_MODE,
  SHOGO_API_KEY: process.env.SHOGO_API_KEY,
  SHOGO_CLOUD_URL: process.env.SHOGO_CLOUD_URL,
}

const { Hono } = await import('hono')
const { prisma } = await import('../lib/prisma')
const { workspaceMoveRoutes } = await import('../routes/workspace-moves')

const me = { userId: 'u-sho682' }
const ws = {
  mine: 'ws-sho682-mine',
  personal: 'ws-sho682-personal',
  memberOf: 'ws-sho682-member',
  someoneElses: 'ws-sho682-other',
}

const app = new Hono()
app.use('*', async (c, next) => {
  c.set('auth', { ...me, isAuthenticated: true, via: 'session' } as any)
  await next()
})
app.route('/api/workspace-moves', workspaceMoveRoutes())
const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })

/** The cloud's own answer, when this process asks its cloud for the list. */
let cloudReply: { status: number; workspaces?: unknown[] } = { status: 200, workspaces: [] }
const stubCloud = Bun.serve({
  port: 0,
  fetch: async () =>
    Response.json(
      cloudReply.status === 200
        ? { workspaces: cloudReply.workspaces ?? [] }
        : { error: { code: 'unauthorized', message: 'Authentication required' } },
      { status: cloudReply.status },
    ),
})

const remoteTarget = {
  workspaceId: 'ws-sho682-remote',
  name: 'Remote Cloud Workspace',
  region: null,
  usedBytes: 0,
  limitBytes: null,
  kind: 'team',
}

async function options(direction = 'desktop_to_cloud') {
  const res = await fetch(
    `http://127.0.0.1:${server.port}/api/workspace-moves/options?workspaceId=${ws.mine}&direction=${direction}`,
  )
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
}

function setEnv(next: { localMode?: string; apiKey?: string; cloudUrl?: string }) {
  if (next.localMode === undefined) delete process.env.SHOGO_LOCAL_MODE
  else process.env.SHOGO_LOCAL_MODE = next.localMode
  if (next.apiKey === undefined) delete process.env.SHOGO_API_KEY
  else process.env.SHOGO_API_KEY = next.apiKey
  if (next.cloudUrl === undefined) delete process.env.SHOGO_CLOUD_URL
  else process.env.SHOGO_CLOUD_URL = next.cloudUrl
}

beforeAll(async () => {
  await prisma.user.create({ data: { id: me.userId, email: 'sho682@example.com', name: 'QA' } as any })
  await prisma.user.create({ data: { id: 'u-someone-else', email: 'sho682-other@example.com', name: 'Other' } as any })
  await prisma.workspace.create({ data: { id: ws.mine, name: 'Studio Cloud', slug: 'sho-682-mine', kind: 'team' } as any })
  await prisma.workspace.create({ data: { id: ws.personal, name: 'QA Personal', slug: 'sho-682-personal', kind: 'personal' } as any })
  await prisma.workspace.create({ data: { id: ws.memberOf, name: 'Someone Else', slug: 'sho-682-member', kind: 'team' } as any })
  await prisma.workspace.create({ data: { id: ws.someoneElses, name: 'Not Mine', slug: 'sho-682-other', kind: 'team' } as any })
  await prisma.member.create({ data: { userId: me.userId, workspaceId: ws.mine, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: me.userId, workspaceId: ws.personal, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: me.userId, workspaceId: ws.memberOf, role: 'member' } as any })
  await prisma.member.create({ data: { userId: 'u-someone-else', workspaceId: ws.someoneElses, role: 'owner' } as any })
})

afterEach(() => {
  setEnv({})
  cloudReply = { status: 200, workspaces: [] }
})

afterAll(async () => {
  server.stop(true)
  stubCloud.stop(true)
  await prisma.$disconnect()
  setEnv({ localMode: saved.SHOGO_LOCAL_MODE, apiKey: saved.SHOGO_API_KEY, cloudUrl: saved.SHOGO_CLOUD_URL })
})

describe('SHO-682: the destination picker is answered by the side that holds the workspaces', () => {
  test('on the cloud, desktop → cloud lists the caller’s own owned and admin workspaces', async () => {
    // A cloud API process: not local mode, and no SHOGO_API_KEY of its own.
    setEnv({ localMode: 'false' })
    const res = await options('desktop_to_cloud')
    expect(res.status).toBe(200)
    const offered = (res.json.targets as Array<{ workspaceId: string }>).map((row) => row.workspaceId)
    // The bug: this used to be `[]` because the cloud asked itself for a key it
    // does not have.
    expect(offered).toContain(ws.mine)
    expect(offered).toContain(ws.personal)
    // Membership without ownership is not a destination (the plan would 403).
    expect(offered).not.toContain(ws.memberOf)
    expect(offered).not.toContain(ws.someoneElses)
    // A lookup that ran and produced rows is not an error.
    expect(res.json.targetsError).toBeNull()
  })

  test('on a desktop with no cloud sign-in, the picker says so instead of “none found”', async () => {
    setEnv({ localMode: 'true' })
    const res = await options('desktop_to_cloud')
    expect(res.status).toBe(200)
    expect(res.json.targets).toEqual([])
    expect(res.json.targetsError?.code).toBe('cloud_not_signed_in')
    expect(String(res.json.targetsError?.message)).toMatch(/Sign in to Shogo Cloud/)
  })

  test('on a signed-in desktop, the list is the cloud’s, asked with the device key', async () => {
    setEnv({ localMode: 'true', apiKey: 'shogo_sk_sho682', cloudUrl: `http://127.0.0.1:${stubCloud.port}` })
    cloudReply = { status: 200, workspaces: [remoteTarget] }
    const res = await options('desktop_to_cloud')
    expect(res.status).toBe(200)
    expect((res.json.targets as Array<{ workspaceId: string }>).map((row) => row.workspaceId)).toEqual([
      remoteTarget.workspaceId,
    ])
    expect(res.json.targetsError).toBeNull()
  })

  test('a refused lookup reports the cloud’s refusal, not an empty picker', async () => {
    setEnv({ localMode: 'true', apiKey: 'shogo_sk_sho682', cloudUrl: `http://127.0.0.1:${stubCloud.port}` })
    cloudReply = { status: 401 }
    const res = await options('desktop_to_cloud')
    expect(res.status).toBe(200)
    expect(res.json.targets).toEqual([])
    expect(res.json.targetsError?.code).toBe('cloud_refused_targets')
    expect(String(res.json.targetsError?.message)).toMatch(/HTTP 401/)
  })

  test('a refused lookup never touches the cloud credential or flags the key', async () => {
    // What the page must never do (SHO-682): a 401 from the destination list is
    // the cloud refusing one call, not the desktop's cloud sign-in dying. The
    // credential and the "key rejected" flag are what the whole desktop turns
    // signed-out on, so the route path is pinned to leave both alone.
    setEnv({ localMode: 'true', apiKey: 'shogo_sk_sho682', cloudUrl: `http://127.0.0.1:${stubCloud.port}` })
    cloudReply = { status: 401 }
    const { isCloudKeyRejected } = await import('../lib/cloud-key-state')
    const res = await options('desktop_to_cloud')
    expect(res.json.targetsError?.code).toBe('cloud_refused_targets')
    expect(process.env.SHOGO_API_KEY).toBe('shogo_sk_sho682')
    expect(isCloudKeyRejected()).toBe(false)
  })

  test('a cloud → desktop lookup lists this machine’s workspaces from its own database', async () => {
    setEnv({ localMode: 'true', apiKey: 'shogo_sk_sho682', cloudUrl: `http://127.0.0.1:${stubCloud.port}` })
    cloudReply = { status: 401 }
    const res = await options('cloud_to_desktop')
    expect(res.status).toBe(200)
    const offered = (res.json.targets as Array<{ workspaceId: string }>).map((row) => row.workspaceId)
    expect(offered).toContain(ws.mine)
    // Never the cloud's list: this direction lands here.
    expect(offered).not.toContain(remoteTarget.workspaceId)
    expect(res.json.targetsError).toBeNull()
  })
})
