// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Remote access is off unless one server-side switch says on (SHO-755).
 *
 * With `SHOGO_REMOTE_ACCESS_ENABLED` unset (or "false") every remote-control
 * route refuses — a valid device key, a live tunnel and an allowed path all
 * make no difference — and the heartbeat tells the desktop not to try. With it
 * "true" the same routes work again, and a path off the allow-list is still
 * refused at the relay.
 *
 * The manifests are pinned here too: a deploy cannot turn remote access back on.
 *
 * Run: bun test apps/api/src/__tests__/remote-access-switch.test.ts
 */

import { afterEach, beforeEach, describe, expect, test, mock } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseAllDocuments } from 'yaml'
import { withPrismaExports } from './helpers/prisma-mock-exports'
import { Hono } from 'hono'

// ─── Mocks ──────────────────────────────────────────────────────────────────

const mockInstance = {
  id: 'inst-1',
  workspaceId: 'ws-1',
  userId: 'user-1',
  name: 'my-laptop',
  hostname: 'my-laptop',
  os: 'darwin',
  arch: 'arm64',
  kind: 'desktop',
  deviceId: null as string | null,
  status: 'online',
  lastSeenAt: new Date(),
  wsRequestedAt: null as Date | null,
  metadata: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const mockPrisma = {
  instance: {
    findUnique: mock(() => Promise.resolve({ ...mockInstance })),
    findFirst: mock(() => Promise.resolve(null)),
    create: mock(() => Promise.resolve({ ...mockInstance })),
    findMany: mock(() => Promise.resolve([{ ...mockInstance }])),
    update: mock(() => Promise.resolve({ ...mockInstance })),
    delete: mock(() => Promise.resolve({ ...mockInstance })),
  },
  member: {
    findFirst: mock(() => Promise.resolve({ id: 'member-1', userId: 'user-1', workspaceId: 'ws-1' })),
    findMany: async ({ where }: any) =>
      (await mockPrisma.member.findFirst({ where: { userId: where.userId, workspaceId: where.OR?.[0]?.workspaceId } } as any))
        ? [{ role: 'member', workspaceId: 'ws-1', projectId: null, isBillingAdmin: false }]
        : [],
  },
  user: { findUnique: async () => ({ role: 'user' }) },
}

// Local mode so the Redis-backed tunnel module short-circuits.
process.env.SHOGO_LOCAL_MODE = 'true'

mock.module('../lib/prisma', () => withPrismaExports({ prisma: mockPrisma }))
mock.module('../routes/api-keys', () => ({
  resolveApiKey: mock(async (key: string) =>
    key === 'shogo_valid_key' ? { workspaceId: 'ws-1', userId: 'user-1' } : null,
  ),
}))
mock.module('../lib/push-notifications', () => ({
  sendPushToInstance: mock(async () => {}),
  sendPushToUser: mock(async () => {}),
}))

const adminUser = { id: 'user-1', userId: 'user-1', email: 'admin@test.com', role: 'super_admin' }

const { instanceRoutes, _testing } = await import('../routes/instances')
const { instanceWsUpgradeRefusal } = await import('../lib/remote-access')

function createTestApp() {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth', adminUser)
    await next()
  })
  app.route('/api', instanceRoutes())
  return app
}

/** A tunnel whose socket answers every request at once, so a relay returns. */
function addAnsweringTunnel(instanceId: string) {
  const sent: string[] = []
  const ws = {
    send: mock((data: string) => {
      sent.push(data)
      const msg = JSON.parse(data)
      const conn = _testing.tunnels.get(instanceId)
      if (conn && msg.type === 'request') {
        const pending = conn.pendingRequests.get(msg.requestId)
        if (pending) {
          clearTimeout(pending.timeout)
          conn.pendingRequests.delete(msg.requestId)
          pending.resolve({ type: 'response', requestId: msg.requestId, status: 200, body: '{"ok":true}' })
        }
      }
    }),
  }
  _testing.tunnels.set(instanceId, {
    ws: ws as any,
    instanceId,
    workspaceId: 'ws-1',
    pendingRequests: new Map(),
    streamHandlers: new Map(),
  })
  return sent
}

const previousSwitch = process.env.SHOGO_REMOTE_ACCESS_ENABLED

beforeEach(() => {
  mockPrisma.instance.findUnique.mockReset()
  mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve({ ...mockInstance }))
  mockPrisma.instance.update.mockReset()
  mockPrisma.instance.update.mockImplementation(() => Promise.resolve({ ...mockInstance }))
  mockPrisma.member.findFirst.mockReset()
  mockPrisma.member.findFirst.mockImplementation(() =>
    Promise.resolve({ id: 'member-1', userId: 'user-1', workspaceId: 'ws-1' }),
  )
  _testing.tunnels.clear()
})

afterEach(() => {
  if (previousSwitch === undefined) delete process.env.SHOGO_REMOTE_ACCESS_ENABLED
  else process.env.SHOGO_REMOTE_ACCESS_ENABLED = previousSwitch
  _testing.tunnels.clear()
})

// ─── The switch off ─────────────────────────────────────────────────────────

const GATED_ROUTES: Array<{ name: string; path: string; method: string; body?: unknown }> = [
  { name: 'transparent proxy /p/*', path: '/api/instances/inst-1/p/api/projects/p1', method: 'GET' },
  { name: 'envelope proxy', path: '/api/instances/inst-1/proxy', method: 'POST', body: { method: 'GET', path: '/health' } },
  { name: 'streaming proxy', path: '/api/instances/inst-1/proxy/stream', method: 'POST', body: { method: 'POST', path: '/agent/chat' } },
  { name: 'echo', path: '/api/instances/inst-1/echo', method: 'POST', body: { hello: 'world' } },
  { name: 'request-connect', path: '/api/instances/inst-1/request-connect', method: 'POST' },
  { name: 'ping', path: '/api/instances/inst-1/ping', method: 'POST' },
  { name: 'viewer-active', path: '/api/instances/viewer-active', method: 'POST', body: { workspaceId: 'ws-1' } },
]

describe('switch off — every remote-control route refuses', () => {
  for (const value of [undefined, 'false'] as const) {
    describe(`SHOGO_REMOTE_ACCESS_ENABLED=${value ?? 'unset'}`, () => {
      beforeEach(() => {
        if (value === undefined) delete process.env.SHOGO_REMOTE_ACCESS_ENABLED
        else process.env.SHOGO_REMOTE_ACCESS_ENABLED = value
      })

      for (const route of GATED_ROUTES) {
        test(`${route.name} answers 403 remote_access_disabled`, async () => {
          // A live tunnel and an allowed path must make no difference.
          const sent = addAnsweringTunnel('inst-1')
          const app = createTestApp()
          const res = await app.request(route.path, {
            method: route.method,
            headers: route.body ? { 'Content-Type': 'application/json' } : {},
            ...(route.body ? { body: JSON.stringify(route.body) } : {}),
          })
          expect(res.status).toBe(403)
          expect((await res.json()).error.code).toBe('remote_access_disabled')
          expect(sent).toHaveLength(0)
        })
      }

      test('the heartbeat tells the desktop not to try', async () => {
        const previousWsUrl = process.env.SHOGO_TUNNEL_WS_URL
        process.env.SHOGO_TUNNEL_WS_URL = 'wss://tunnel.example.test'
        try {
          mockPrisma.instance.create.mockReset()
          mockPrisma.instance.create.mockImplementation(() =>
            Promise.resolve({ ...mockInstance, wsRequestedAt: new Date() }),
          )
          mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve(null) as any)
          const app = createTestApp()
          const res = await app.request('/api/instances/heartbeat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
            body: JSON.stringify({ hostname: 'my-laptop' }),
          })
          expect(res.status).toBe(200)
          const data = await res.json()
          expect(data.remoteAccessEnabled).toBe(false)
          expect(data.wsRequested).toBe(false)
          expect(data.wsUrl).toBeUndefined()
        } finally {
          if (previousWsUrl === undefined) delete process.env.SHOGO_TUNNEL_WS_URL
          else process.env.SHOGO_TUNNEL_WS_URL = previousWsUrl
        }
      })
    })
  }

  test('the /api/instances/ws upgrade refuses before the device key is looked at', async () => {
    delete process.env.SHOGO_REMOTE_ACCESS_ENABLED
    const refusal = instanceWsUpgradeRefusal()
    expect(refusal).not.toBeNull()
    expect(refusal!.status).toBe(403)
    expect((await refusal!.json()).error.code).toBe('remote_access_disabled')
  })

  test('server.ts gates the upgrade with it, before authenticateInstanceWs', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8')
    const branch = source.slice(
      source.indexOf("url.pathname === '/api/instances/ws'"),
      source.indexOf('authenticateInstanceWs(req)'),
    )
    expect(branch).toContain('instanceWsUpgradeRefusal()')
  })
})

// ─── The switch on ──────────────────────────────────────────────────────────

describe('switch on — the same routes work, off-list paths stay refused', () => {
  beforeEach(() => {
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'
  })

  test('the upgrade gate stands aside', () => {
    expect(instanceWsUpgradeRefusal()).toBeNull()
  })

  test('ping reaches the tunnel (503 offline, not 403)', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/ping', { method: 'POST' })
    expect(res.status).toBe(503)
  })

  test('request-connect reaches its handler', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/request-connect', { method: 'POST' })
    expect(res.status).toBe(200)
  })

  test('an allowed path is relayed through /p/*', async () => {
    const sent = addAnsweringTunnel('inst-1')
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/p/api/projects/p1', { method: 'GET' })
    expect(res.status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0]).path).toBe('/api/projects/p1')
  })

  test('a local-files read is refused at the relay with remote_access_path_refused', async () => {
    const sent = addAnsweringTunnel('inst-1')
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/p/api/local-files?path=%2Fetc%2Fpasswd', {
      method: 'GET',
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('remote_access_path_refused')
    expect(sent).toHaveLength(0)
  })

  test('an encoded local-files variant is refused at the relay too', async () => {
    const sent = addAnsweringTunnel('inst-1')
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/p/api/%6cocal-files?path=%2Fetc%2Fpasswd', {
      method: 'GET',
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('remote_access_path_refused')
    expect(sent).toHaveLength(0)
  })
})

// ─── The manifests ──────────────────────────────────────────────────────────

const OVERLAYS = join(import.meta.dir, '..', '..', '..', '..', 'k8s', 'overlays')
const DEPLOYED_OVERLAYS = ['production-us', 'production-eu', 'staging']

type Doc = any

function docsOf(overlay: string, file: string): Doc[] {
  return parseAllDocuments(readFileSync(join(OVERLAYS, overlay, file), 'utf8'))
    .map((doc) => doc.toJS())
    .filter(Boolean)
}

function apiEnv(overlay: string): Array<{ name: string; value?: string }> {
  const env: Array<{ name: string; value?: string }> = []
  for (const doc of docsOf(overlay, 'api-service.yaml')) {
    for (const container of doc.spec?.template?.spec?.containers ?? []) {
      for (const entry of container.env ?? []) env.push(entry)
    }
  }
  return env
}

describe('manifests — a deploy cannot turn remote access on', () => {
  for (const overlay of DEPLOYED_OVERLAYS) {
    test(`${overlay} sets SHOGO_REMOTE_ACCESS_ENABLED to "false"`, () => {
      const entry = apiEnv(overlay).find((e) => e.name === 'SHOGO_REMOTE_ACCESS_ENABLED')
      expect(entry).toBeDefined()
      expect(entry!.value).toBe('false')
    })

    test(`${overlay} does not list api-tunnel-ingress.yaml in its kustomization`, () => {
      const kustomization = docsOf(overlay, 'kustomization.yaml')[0]
      const resources: string[] = kustomization?.resources ?? []
      expect(resources.filter((r) => r.includes('api-tunnel-ingress'))).toEqual([])
    })

    test(`${overlay} keeps the tunnel ingress file, marked as not deployed`, () => {
      const file = join(OVERLAYS, overlay, 'api-tunnel-ingress.yaml')
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file, 'utf8')).toContain('NOT DEPLOYED')
    })
  }
})
