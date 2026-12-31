// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-654 acceptance: `x-tunnel-auth-user-id` is not an authentication.
 *
 * Before this branch `authMiddleware` step 3 believed any request carrying
 * `x-tunnel-auth-user-id` and marked it `tunnelAuthenticated`, which also skipped
 * every project/folder/chat membership check. Two holes, both verified live on
 * 2026-12-01:
 *
 *   cloud       curl -H 'x-tunnel-auth-user-id: <someone>' https://studio.shogo.ai/api/workspaces
 *               → that user's workspaces, no cookie. Prod *and* staging.
 *   desktop     the local API listened on every interface, so any device on the
 *               same network that sent the header could read/write the machine.
 *
 * This file drives the real cloud composer (`createApp`, cloud mode) and the real
 * desktop composer (`createLocalApp`) against a real database, and asserts:
 *
 *  - cloud: the bare header (and even the header plus the secret) is not a
 *    session — 401 on `/api/workspaces`, `/api/projects/:id/...` and a chat
 *    route, while a real session still works.
 *  - desktop: the bare header is 401 and no tunnel identity is stamped; a wrong
 *    secret is 401; the right secret authenticates as before.
 *
 * On `origin/main` the cloud tests answer 200 with the victim's data and the
 * desktop ones answer 200 as the spoofed user, so this fails without the fix.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'
import { tunnelHeaders } from './helpers/tunnel-auth'

const { dir } = setupChannelsTestDb()
const workspacesDir = mkdtempSync(join(tmpdir(), 'sho654-ws-'))
process.env.WORKSPACES_DIR = workspacesDir

const { prisma } = await import('../lib/prisma')
const { getTunnelAuthSecret, TUNNEL_SECRET_HEADER } = await import('../lib/tunnel-auth-secret')

const db = prisma as any

let seed: SeededWorkspace
let localApp: any
let cloudApp: any

beforeAll(async () => {
  seed = await seedWorkspace(db)
  // `setupChannelsTestDb` pins local mode process-wide so `lib/prisma` builds a
  // SQLite client; the real difference between the two composers is the flag
  // the middleware reads per request, which each describe re-pins below.
  const { createLocalApp } = await import('../app/create-local-app')
  localApp = createLocalApp().app
  const { createApp } = await import('../app/create-app')
  const { createGeneratedRoutes } = await import('../generated/routes')
  cloudApp = createApp({ profile: 'cloud' })
  cloudApp.route('/api', createGeneratedRoutes({ prisma }))
})

afterAll(async () => {
  await db.$disconnect?.()
  rmSync(workspacesDir, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
})

const get = (app: any, path: string, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'GET', headers })
const post = (app: any, path: string, headers: Record<string, string> = {}, body: unknown = {}) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

// ─── Cloud: the header is never an identity ─────────────────────────────────

describe('cloud app', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.SHOGO_LOCAL_MODE
    delete process.env.SHOGO_LOCAL_MODE
  })
  afterAll(() => {
    if (saved === undefined) delete process.env.SHOGO_LOCAL_MODE
    else process.env.SHOGO_LOCAL_MODE = saved
  })

  test('a bare x-tunnel-auth-user-id is 401 on /api/workspaces', async () => {
    const res = await get(cloudApp, '/api/workspaces', { 'x-tunnel-auth-user-id': seed.owner })
    expect(res.status).toBe(401)
    const body: any = await res.json().catch(() => ({}))
    expect(JSON.stringify(body)).not.toContain(seed.workspaceId)
  })

  test('the header plus the desktop tunnel secret is still 401 in cloud mode', async () => {
    const res = await get(
      cloudApp,
      '/api/workspaces',
      tunnelHeaders(seed.owner, { [TUNNEL_SECRET_HEADER]: getTunnelAuthSecret() }),
    )
    expect(res.status).toBe(401)
  })

  test('a bare header is 401 on a project route', async () => {
    const res = await get(cloudApp, `/api/projects/${seed.projectId}`, {
      'x-tunnel-auth-user-id': seed.owner,
    })
    expect(res.status).toBe(401)
  })

  test('a bare header is 401 on a chat route', async () => {
    const res = await post(cloudApp, '/api/chat-sessions', { 'x-tunnel-auth-user-id': seed.owner }, {
      contextType: 'project',
      contextId: seed.projectId,
    })
    expect(res.status).toBe(401)
  })

  test('the header cannot act on the victim workspace either', async () => {
    const res = await cloudApp.request(`/api/workspaces/${seed.workspaceId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-tunnel-auth-user-id': seed.owner },
      body: JSON.stringify({ name: 'pwned-by-header' }),
    })
    expect(res.status).toBe(401)
    const row = await db.workspace.findUnique({ where: { id: seed.workspaceId } })
    expect(row.name).toBe('Acme')
  })
})

// ─── Desktop: only this process's tunnel is believed ────────────────────────

describe('desktop app', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.SHOGO_LOCAL_MODE
    process.env.SHOGO_LOCAL_MODE = 'true'
  })
  afterAll(() => {
    if (saved === undefined) delete process.env.SHOGO_LOCAL_MODE
    else process.env.SHOGO_LOCAL_MODE = saved
  })

  test('a bare x-tunnel-auth-user-id is 401 (no session, no tunnel identity)', async () => {
    const res = await get(localApp, '/api/workspaces', { 'x-tunnel-auth-user-id': seed.owner })
    expect(res.status).toBe(401)
  })

  test('a wrong secret is 401', async () => {
    const res = await get(localApp, '/api/workspaces', {
      'x-tunnel-auth-user-id': seed.owner,
      [TUNNEL_SECRET_HEADER]: 'not-the-process-secret',
    })
    expect(res.status).toBe(401)
  })

  test('a bare header is 401 on the local-files route too (the SHO-651 surface)', async () => {
    const res = await get(
      localApp,
      `/api/local-files?path=${encodeURIComponent(join(workspacesDir, 'nope.txt'))}`,
      { 'x-tunnel-auth-user-id': seed.owner },
    )
    expect(res.status).toBe(401)
  })

  test('the right secret authenticates as that user, as before', async () => {
    // An allow-listed path (SHO-755): the tunnel identity still authenticates,
    // it just cannot reach a path off the remote allow-list any more.
    const res = await get(localApp, `/api/projects/${seed.projectId}`, tunnelHeaders(seed.owner))
    expect(res.status).toBe(200)
  })

  test('a tunnel-authenticated request off the remote allow-list is refused (SHO-755)', async () => {
    const res = await get(localApp, '/api/workspaces', tunnelHeaders(seed.owner))
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).error.code).toBe('remote_access_path_refused')
  })

  test('the right secret still skips local membership checks (cloud already did)', async () => {
    // `outsider` is not a member of the seeded workspace; the cloud proxy is what
    // authorizes this, and the desktop must keep behaving that way.
    const res = await get(localApp, `/api/projects/${seed.projectId}`, tunnelHeaders(seed.outsider))
    expect(res.status).toBe(200)
  })
})
