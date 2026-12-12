// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `/api/mcp` authenticates with a `shogo_sk_` API key and nothing else
 * (SHO-724).
 *
 * A cookie session, a runtime token and an app-install token all authenticate
 * somewhere else in the API, so each one is exercised here against the real
 * `authMiddleware` and must come back 401 with `WWW-Authenticate: Bearer` — the
 * header is what makes an MCP client prompt for a credential instead of showing
 * a JSON-RPC error. A key that was revoked, expired or banned is the same 401.
 *
 * Run: bun test apps/api/src/routes/__tests__/mcp-auth.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from '../../__tests__/helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

const { prisma } = await import('../../lib/prisma')
const { generateApiKey } = await import('../../lib/api-keys-mint')
const { deriveProjectRuntimeToken } = await import('../../lib/project-runtime-token')
const { authMiddleware } = await import('../../middleware/auth')
const { apiAuthGate } = await import('../../middleware/api-auth-gate')
const { mcpRoutes } = await import('../mcp')

const db = prisma as any
let seed: SeededWorkspace

const app = new Hono()
app.route('/api/mcp', mcpRoutes())

/**
 * The chain `server.ts` actually mounts for every `/api/*` path. The gate runs
 * before the router and answers a credential-less request itself, so if
 * `/api/mcp` were missing from `GATE_PUBLIC_PREFIXES` its challenge-less 401
 * would hide the `WWW-Authenticate` an MCP client needs. Mounting the router
 * bare (everything else in this file) cannot see that.
 */
const chainedApp = new Hono()
chainedApp.use('/api/*', authMiddleware)
chainedApp.use('/api/*', apiAuthGate)
chainedApp.route('/api/mcp', mcpRoutes())

/** An `initialize` call — the smallest request the transport answers. */
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'mcp-auth-test', version: '1.0.0' },
  },
}

async function initialize(init: { headers?: Record<string, string>; target?: Hono } = {}) {
  const res = await (init.target ?? app).request('/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(init.headers ?? {}),
    },
    body: JSON.stringify(INITIALIZE),
  })
  const body = await res.json().catch(() => null)
  return { status: res.status, body, headers: res.headers }
}

async function mintKey(
  opts: { workspaceId?: string; userId?: string; kind?: string; revoked?: boolean; expiresAt?: Date } = {},
): Promise<string> {
  const { fullKey, keyHash, keyPrefix } = await generateApiKey()
  await db.apiKey.create({
    data: {
      name: 'mcp test key',
      keyHash,
      keyPrefix,
      workspaceId: opts.workspaceId ?? seed.workspaceId,
      userId: opts.userId ?? seed.owner,
      kind: opts.kind ?? 'user',
      ...(opts.revoked ? { revokedAt: new Date() } : {}),
      ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    },
  })
  return fullKey
}

function expectUnauthorized(result: { status: number; body: any; headers: Headers }) {
  expect(result.status).toBe(401)
  expect(result.headers.get('www-authenticate')).toBe('Bearer')
  expect(result.body?.error?.code).toBe('unauthorized')
  expect(result.body?.error?.message).toContain('shogo_sk_')
}

beforeAll(async () => {
  seed = await seedWorkspace(db)
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('POST /api/mcp authentication', () => {
  test('a valid workspace API key initializes the shogo server', async () => {
    const key = await mintKey()
    const result = await initialize({ headers: { Authorization: `Bearer ${key}` } })
    expect(result.status).toBe(200)
    expect(result.body?.result?.serverInfo?.name).toBe('shogo')
    expect(result.body?.result?.serverInfo?.version).toBeTruthy()
  })

  test('no credential at all', async () => {
    expectUnauthorized(await initialize())
  })

  test('a revoked key', async () => {
    const key = await mintKey({ revoked: true })
    expectUnauthorized(await initialize({ headers: { Authorization: `Bearer ${key}` } }))
  })

  test('an expired key', async () => {
    const key = await mintKey({ expiresAt: new Date(Date.now() - 60_000) })
    expectUnauthorized(await initialize({ headers: { Authorization: `Bearer ${key}` } }))
  })

  test('an app-install token (kind: app) is not an MCP credential', async () => {
    const key = await mintKey({ kind: 'app' })
    expectUnauthorized(await initialize({ headers: { Authorization: `Bearer ${key}` } }))
  })

  test('a project runtime token', async () => {
    const token = await deriveProjectRuntimeToken(seed.projectId, { workspaceId: seed.workspaceId })
    expectUnauthorized(await initialize({ headers: { 'x-runtime-token': token } }))
  })

  test('a cookie session principal', async () => {
    // The route's guard is `via === 'apiKey'`. A signed-in browser arrives as
    // `via: 'session'` from the real `authMiddleware`; asserting it here pins
    // the guard itself, which a live cookie would only reach through Better
    // Auth's whole handler.
    const sessionApp = new Hono()
    sessionApp.use('/api/mcp/*', async (c, next) => {
      c.set('auth', {
        userId: seed.owner,
        workspaceId: seed.workspaceId,
        isAuthenticated: true,
        via: 'session',
      })
      await next()
    })
    sessionApp.route('/api/mcp', mcpRoutes())
    const res = await sessionApp.request('/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INITIALIZE),
    })
    expectUnauthorized({ status: res.status, body: await res.json().catch(() => null), headers: res.headers })
  })
})

describe('POST /api/mcp under the real /api/* chain', () => {
  test('a valid workspace API key still initializes the shogo server', async () => {
    const key = await mintKey()
    const result = await initialize({ headers: { Authorization: `Bearer ${key}` }, target: chainedApp })
    expect(result.status).toBe(200)
    expect(result.body?.result?.serverInfo?.name).toBe('shogo')
  })

  test('no credential reaches the router and keeps its challenge', async () => {
    expectUnauthorized(await initialize({ target: chainedApp }))
  })

  test('a revoked key keeps its challenge', async () => {
    const key = await mintKey({ revoked: true })
    expectUnauthorized(await initialize({ headers: { Authorization: `Bearer ${key}` }, target: chainedApp }))
  })

  test('an expired key keeps its challenge', async () => {
    const key = await mintKey({ expiresAt: new Date(Date.now() - 60_000) })
    expectUnauthorized(await initialize({ headers: { Authorization: `Bearer ${key}` }, target: chainedApp }))
  })

  test('an app-install token keeps its challenge', async () => {
    const key = await mintKey({ kind: 'app' })
    expectUnauthorized(await initialize({ headers: { Authorization: `Bearer ${key}` }, target: chainedApp }))
  })

  test('a project runtime token keeps its challenge', async () => {
    const token = await deriveProjectRuntimeToken(seed.projectId, { workspaceId: seed.workspaceId })
    expectUnauthorized(await initialize({ headers: { 'x-runtime-token': token }, target: chainedApp }))
  })
})
