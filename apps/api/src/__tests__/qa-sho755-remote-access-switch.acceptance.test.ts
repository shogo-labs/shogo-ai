// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-755 acceptance: remote access is off unless the server-side switch says on.
 *
 * Drives the real desktop composer (`createLocalApp`) against a real database
 * and asserts the two halves of the gate that the desktop owns:
 *
 *  - a request stamped by the cloud tunnel may reach only the remote allow-list
 *    (`/api/projects*`, `/api/chat-sessions*`, `/api/folders*`,
 *    `/api/starred-projects*`, `/api/local/machine`), and everything the desktop
 *    keeps to itself (`/api/local/*`, `/api/local-files`, `/api/f/*`) is refused
 *    with 403 `remote_access_path_refused` — before the route runs, so a
 *    shutdown is never requested and no file bytes leave the machine;
 *  - a read from the desktop's own window (its local API key) is unchanged: an
 *    arbitrary absolute path is still served, and `/api/local-files` refuses a
 *    tunnel-stamped read with 403 `remote_access_disabled`.
 *
 * On `origin/main` the tunnel-authenticated requests answer 200 and this file
 * fails.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'
import { tunnelHeaders } from './helpers/tunnel-auth'

const { dir } = setupChannelsTestDb()
const workspacesDir = mkdtempSync(join(tmpdir(), 'sho755-ws-'))
const outsideDir = mkdtempSync(join(tmpdir(), 'sho755-outside-'))
process.env.WORKSPACES_DIR = workspacesDir

const { prisma } = await import('../lib/prisma')
const { hashApiKey } = await import('../lib/api-keys-mint')
const { createLocalApp } = await import('../app/create-local-app')

const db = prisma as any
const app = createLocalApp().app

const LOCAL_WINDOW_KEY = 'shogo_sk_localwindowtestkey0000000000000000000000000755'
const OUTSIDE_NOTE = '# a file the Shogo folders do not contain\n'

let seed: SeededWorkspace

beforeAll(async () => {
  seed = await seedWorkspace(db)
  await db.apiKey.create({
    data: {
      name: 'local window',
      keyHash: await hashApiKey(LOCAL_WINDOW_KEY),
      keyPrefix: LOCAL_WINDOW_KEY.slice(0, 16),
      workspaceId: seed.workspaceId,
      userId: seed.owner,
      kind: 'user',
    },
  })
  writeFileSync(join(outsideDir, 'note.md'), OUTSIDE_NOTE)
})

afterAll(async () => {
  await db.$disconnect?.()
  for (const path of [workspacesDir, outsideDir, dir]) rmSync(path, { recursive: true, force: true })
})

const asTunnel = (path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...tunnelHeaders(seed.owner), ...(init.headers ?? {}) } })

// ─── A tunnel-stamped request reaches only the remote allow-list ────────────

describe('desktop — a tunnel-authenticated request is default-denied', () => {
  const refused: Array<{ name: string; path: string; method?: string }> = [
    { name: '/api/local/api-keys', path: '/api/local/api-keys' },
    { name: '/api/local/shogo-key', path: '/api/local/shogo-key' },
    { name: '/api/local/llm-config', path: '/api/local/llm-config' },
    { name: '/api/local/remote-hosts', path: '/api/local/remote-hosts' },
    { name: '/api/local/logs', path: '/api/local/logs' },
    { name: '/api/local/system/shutdown', path: '/api/local/system/shutdown', method: 'POST' },
    { name: '/api/local/system/restart-runtime', path: '/api/local/system/restart-runtime', method: 'POST' },
    { name: '/api/f/*', path: '/api/f/some-shared-token' },
    { name: '/api/workspaces', path: '/api/workspaces' },
    { name: '/api/billing/status', path: '/api/billing/status' },
    { name: '/api/instances', path: '/api/instances' },
  ]

  for (const route of refused) {
    test(`${route.name} is refused with remote_access_path_refused`, async () => {
      const res = await asTunnel(route.path, { method: route.method ?? 'GET' })
      expect(res.status).toBe(403)
      expect(((await res.json()) as any).error.code).toBe('remote_access_path_refused')
    })
  }

  test('an encoded or dot-segment variant of a desktop-local path is refused too', async () => {
    for (const path of [
      '/api/%6cocal/api-keys',
      '/api/local%2Dfiles?path=%2Fetc%2Fpasswd',
      '/api/chat-sessions/%2e%2e/local/api-keys',
      '/api/chat-sessions%2f..%2f..%2flocal%2fapi-keys',
    ]) {
      const res = await asTunnel(path)
      expect(res.status).toBe(403)
      expect(((await res.json()) as any).error.code).toBe('remote_access_path_refused')
    }
  })

  test('a variant that normalizes out of /api never reaches a desktop-local route', async () => {
    const res = await asTunnel('/api/chat-sessions/%2e%2e/%2e%2e/local/api-keys')
    expect(res.status).not.toBe(200)
    expect(await res.text()).not.toContain('apiKey')
  })

  test('a tunnel-stamped /api/local-files read is refused and no bytes leave', async () => {
    const res = await asTunnel(
      `/api/local-files?path=${encodeURIComponent(join(outsideDir, 'note.md'))}`,
    )
    expect(res.status).toBe(403)
    const body = await res.text()
    expect(['remote_access_disabled', 'remote_access_path_refused']).toContain(
      JSON.parse(body).error.code,
    )
    expect(body).not.toContain('a file the Shogo folders do not contain')
  })

  const allowed: Array<{ name: string; path: () => string }> = [
    { name: '/api/projects', path: () => '/api/projects' },
    { name: '/api/projects/:id', path: () => `/api/projects/${seed.projectId}` },
    { name: '/api/chat-sessions', path: () => '/api/chat-sessions' },
    { name: '/api/folders', path: () => '/api/folders' },
    { name: '/api/starred-projects', path: () => '/api/starred-projects' },
    { name: '/api/local/machine', path: () => '/api/local/machine' },
  ]

  for (const route of allowed) {
    test(`${route.name} still answers for a tunnel-stamped request`, async () => {
      const res = await asTunnel(route.path())
      expect(res.status).toBe(200)
    })
  }
})

// ─── The local window is unchanged ──────────────────────────────────────────

describe('desktop — a read from the local window still serves any absolute path', () => {
  test('a local API key reads a file outside every Shogo folder', async () => {
    const res = await app.request(
      `/api/local-files?path=${encodeURIComponent(join(outsideDir, 'note.md'))}`,
      { headers: { authorization: `Bearer ${LOCAL_WINDOW_KEY}` } },
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(OUTSIDE_NOTE)
  })

  test('the same local API key still reaches the desktop settings', async () => {
    const res = await app.request('/api/local/api-keys', {
      headers: { authorization: `Bearer ${LOCAL_WINDOW_KEY}` },
    })
    expect(res.status).toBe(200)
  })
})
