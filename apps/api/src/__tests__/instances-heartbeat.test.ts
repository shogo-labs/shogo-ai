// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Instance Heartbeat & Adaptive Polling Tests
 *
 * Tests for the HTTP heartbeat endpoint, viewer-active signaling,
 * request-connect flow, and adaptive poll interval computation.
 *
 * Run: bun test apps/api/src/__tests__/instances-heartbeat.test.ts
 */

import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test'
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
  status: 'offline',
  lastSeenAt: new Date(),
  wsRequestedAt: null as Date | null,
  metadata: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const mockPrisma = {
  instance: {
    findUnique: mock(() => Promise.resolve({ ...mockInstance })),
    // Identity is resolved device-first, then by hostname; `create` writes the
    // row for a machine that has none (SHO-276 replaced the hostname upsert).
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
        ? [{ role: 'member', projectId: null, isBillingAdmin: false }]
        : [],
  },
  user: { findUnique: async () => ({ role: 'user' }) },
}

// Run in local mode so the Redis-backed tunnel module short-circuits instead of
// blocking the test on a live Redis connection. Must be set before importing
// instances.ts (which transitively imports tunnel-redis).
process.env.SHOGO_LOCAL_MODE = 'true'
// Remote access is on for this suite (SHO-755); the switch-off block at the
// bottom turns it off explicitly and restores it after.
process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'

const mockResolveApiKey = mock(async (key: string) => {
  if (key === 'shogo_valid_key' || key === 'shogo_bearer_key' || key === 'shogo_x_api_key' || key === 'shogo_legacy_key') {
    return { workspaceId: 'ws-1', userId: 'user-1' }
  }
  return null
})

mock.module('../lib/prisma', () => withPrismaExports({ prisma: mockPrisma }))
mock.module('../routes/api-keys', () => ({
  resolveApiKey: mockResolveApiKey,
}))
mock.module('../lib/push-notifications', () => ({
  sendPushToInstance: mock(async () => {}),
  sendPushToUser: mock(async () => {}),
}))

const adminUser = { id: 'user-1', userId: 'user-1', email: 'admin@test.com', role: 'super_admin' }
let currentUser: any = adminUser

// ─── Import after mocks ─────────────────────────────────────────────────────

const { instanceRoutes, authenticateInstanceWs, _testing } = await import('../routes/instances')

function createTestApp() {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth', currentUser)
    await next()
  })
  app.route('/api', instanceRoutes())
  return app
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('POST /api/instances/heartbeat', () => {
  beforeEach(() => {
    mockPrisma.instance.create.mockReset()
    mockPrisma.instance.create.mockImplementation(() =>
      Promise.resolve({ ...mockInstance, wsRequestedAt: null }),
    )
    mockPrisma.instance.update.mockReset()
    mockPrisma.instance.update.mockImplementation(() =>
      Promise.resolve({ ...mockInstance, wsRequestedAt: null }),
    )
    // First heartbeat of a machine: no row yet, so the create path runs.
    mockPrisma.instance.findUnique.mockReset()
    mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve(null) as any)
    _testing.activeViewers.clear()
  })

  afterEach(() => {
    mockPrisma.instance.findUnique.mockReset()
    mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve({ ...mockInstance }))
  })

  // PERF-6: at the 5 s viewer poll every heartbeat rewrote the row.
  describe('skips the row write when nothing changed (PERF-6)', () => {
    const meta = {
      hostname: 'my-laptop',
      uptime: 100,
      tunnelStatus: 'polling',
      machine: { workspaces: [{ id: 'lw-1', name: 'Personal' }], generatedAt: '2026-10-24T10:00:00.000Z' },
    }
    const existingRow = (overrides: Record<string, unknown> = {}) => ({
      ...mockInstance,
      kind: 'desktop',
      lastSeenAt: new Date(Date.now() - 5_000),
      // jsonb hands keys back in its own order
      metadata: {
        machine: { generatedAt: '2026-10-24T09:59:40.000Z', workspaces: [{ name: 'Personal', id: 'lw-1' }] },
        tunnelStatus: 'polling',
        uptime: 95,
        hostname: 'my-laptop',
      },
      ...overrides,
    })
    const beat = (metadata: Record<string, unknown> = meta) =>
      createTestApp().request('/api/instances/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
        body: JSON.stringify({ hostname: 'my-laptop', os: 'darwin', arch: 'arm64', metadata }),
      })

    test('a fresh, unchanged row is not rewritten (uptime and generatedAt ignored)', async () => {
      mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve(existingRow()) as any)
      const res = await beat()
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.instanceId).toBe('inst-1')
      expect(data.nextPollIn).toBe(_testing.POLL_INTERVAL_IDLE_S)
      expect(mockPrisma.instance.update).not.toHaveBeenCalled()
      expect(mockPrisma.instance.create).not.toHaveBeenCalled()
    })

    test('still reports wsRequested from the row it did not rewrite', async () => {
      mockPrisma.instance.findUnique.mockImplementation(
        () => Promise.resolve(existingRow({ wsRequestedAt: new Date() })) as any,
      )
      const data = await (await beat()).json()
      expect(data.wsRequested).toBe(true)
      expect(data.nextPollIn).toBe(_testing.POLL_INTERVAL_WS_REQUESTED_S)
      expect(mockPrisma.instance.update).not.toHaveBeenCalled()
      expect(mockPrisma.instance.create).not.toHaveBeenCalled()
    })

    test('a lastSeenAt older than 30 s is refreshed', async () => {
      mockPrisma.instance.findUnique.mockImplementation(
        () => Promise.resolve(existingRow({ lastSeenAt: new Date(Date.now() - 31_000) })) as any,
      )
      await beat()
      expect(mockPrisma.instance.update).toHaveBeenCalledTimes(1)
    })

    test('changed metadata is written straight away', async () => {
      mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve(existingRow()) as any)
      await beat({ ...meta, tunnelStatus: 'connected' })
      expect(mockPrisma.instance.update).toHaveBeenCalledTimes(1)
    })

    test('a renamed machine is written straight away', async () => {
      mockPrisma.instance.findUnique.mockImplementation(
        () => Promise.resolve(existingRow({ name: 'old-name' })) as any,
      )
      await beat()
      expect(mockPrisma.instance.update).toHaveBeenCalledTimes(1)
    })
  })

  test('markViewerActive refreshes at most every 30 s per workspace', async () => {
    await _testing.markViewerActive('ws-1')
    const first = _testing.activeViewers.get('ws-1')!
    await _testing.markViewerActive('ws-1')
    expect(_testing.activeViewers.get('ws-1')).toBe(first)

    _testing.activeViewers.set('ws-1', Date.now() - 31_000)
    await _testing.markViewerActive('ws-1')
    expect(_testing.activeViewers.get('ws-1')!).toBeGreaterThan(Date.now() - 1_000)
    expect(await _testing.isViewerActive('ws-1')).toBe(true)
  })

  test('returns 401 without API key', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname: 'test' }),
    })
    expect(res.status).toBe(401)
  })

  test('returns 401 with invalid API key', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_invalid' },
      body: JSON.stringify({ hostname: 'test' }),
    })
    expect(res.status).toBe(401)
  })

  test('returns 400 without hostname', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })

  test('creates the row for a machine it has never seen and returns idle poll interval', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
      body: JSON.stringify({ hostname: 'my-laptop', name: 'My Laptop', os: 'darwin', arch: 'arm64' }),
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.instanceId).toBe('inst-1')
    expect(data.nextPollIn).toBe(_testing.POLL_INTERVAL_IDLE_S)
    expect(data.wsRequested).toBe(false)
    expect(mockPrisma.instance.create).toHaveBeenCalledTimes(1)
  })

  test('returns faster poll when viewer is active', async () => {
    _testing.markViewerActive('ws-1')

    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
      body: JSON.stringify({ hostname: 'my-laptop' }),
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.nextPollIn).toBe(_testing.POLL_INTERVAL_VIEWER_S)
    expect(data.wsRequested).toBe(false)
  })

  test('returns wsRequested and fastest poll when WS requested', async () => {
    mockPrisma.instance.create.mockImplementation(() =>
      Promise.resolve({ ...mockInstance, wsRequestedAt: new Date() }),
    )

    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
      body: JSON.stringify({ hostname: 'my-laptop' }),
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.nextPollIn).toBe(_testing.POLL_INTERVAL_WS_REQUESTED_S)
    expect(data.wsRequested).toBe(true)
  })

  test('expired wsRequestedAt is not treated as requested', async () => {
    const expired = new Date(Date.now() - _testing.WS_REQUEST_TTL_MS - 1000)
    mockPrisma.instance.create.mockImplementation(() =>
      Promise.resolve({ ...mockInstance, wsRequestedAt: expired }),
    )

    const app = createTestApp()
    const res = await app.request('/api/instances/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
      body: JSON.stringify({ hostname: 'my-laptop' }),
    })
    const data = await res.json()
    expect(data.wsRequested).toBe(false)
    expect(data.nextPollIn).toBe(_testing.POLL_INTERVAL_IDLE_S)
  })
})

describe('authenticateInstanceWs', () => {
  beforeEach(() => {
    mockPrisma.instance.create.mockReset()
    mockPrisma.instance.create.mockImplementation(() =>
      Promise.resolve({ ...mockInstance }),
    )
    mockPrisma.instance.findUnique.mockReset()
    mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve(null) as any)
    mockResolveApiKey.mockReset()
    mockResolveApiKey.mockImplementation(async (key: string) => {
      if (key === 'shogo_valid_key' || key === 'shogo_bearer_key' || key === 'shogo_x_api_key' || key === 'shogo_legacy_key') {
        return { workspaceId: 'ws-1', userId: 'user-1' }
      }
      return null
    })
  })

  test('prefers Authorization bearer over x-api-key and legacy query key', async () => {
    const result = await authenticateInstanceWs(new Request(
      'https://tunnel.test.shogo.ai/api/instances/ws?key=shogo_legacy_key&hostname=query-host',
      {
        headers: {
          authorization: 'Bearer shogo_bearer_key',
          'x-api-key': 'shogo_x_api_key',
        },
      },
    ))

    expect(result).toEqual({ instanceId: 'inst-1', workspaceId: 'ws-1' })
    expect(mockResolveApiKey).toHaveBeenCalledTimes(1)
    expect(mockResolveApiKey).toHaveBeenCalledWith('shogo_bearer_key')
  })

  test('prefers x-api-key over legacy query key when bearer is absent', async () => {
    await authenticateInstanceWs(new Request(
      'https://tunnel.test.shogo.ai/api/instances/ws?key=shogo_legacy_key&hostname=query-host',
      {
        headers: {
          'x-api-key': 'shogo_x_api_key',
        },
      },
    ))

    expect(mockResolveApiKey).toHaveBeenCalledTimes(1)
    expect(mockResolveApiKey).toHaveBeenCalledWith('shogo_x_api_key')
  })

  test('legacy query key emits one warning per upgrade', async () => {
    const originalWarn = console.warn
    const warn = mock(() => {})
    console.warn = warn as any

    try {
      await authenticateInstanceWs(new Request(
        'https://tunnel.test.shogo.ai/api/instances/ws?key=shogo_legacy_key&hostname=query-host',
      ))
    } finally {
      console.warn = originalWarn
    }

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('legacy ?key= query param')
  })

  test('header identity overrides query identity when the row is created', async () => {
    await authenticateInstanceWs(new Request(
      'https://tunnel.test.shogo.ai/api/instances/ws?hostname=query-host&name=Query%20Name&os=linux&arch=x64',
      {
        headers: {
          authorization: 'Bearer shogo_valid_key',
          'x-shogo-hostname': 'header-host',
          'x-shogo-name': 'Header Name',
          'x-shogo-os': 'darwin',
          'x-shogo-arch': 'arm64',
        },
      },
    ))

    expect(mockPrisma.instance.create).toHaveBeenCalledTimes(1)
    const args = mockPrisma.instance.create.mock.calls[0][0] as any
    expect(args.data).toMatchObject({
      workspaceId: 'ws-1',
      userId: 'user-1',
      hostname: 'header-host',
      name: 'Header Name',
      os: 'darwin',
      arch: 'arm64',
    })
  })

  test('missing key returns null without resolving key or touching DB', async () => {
    const result = await authenticateInstanceWs(new Request(
      'https://tunnel.test.shogo.ai/api/instances/ws?hostname=query-host',
    ))

    expect(result).toBeNull()
    expect(mockResolveApiKey).not.toHaveBeenCalled()
    expect(mockPrisma.instance.findUnique).not.toHaveBeenCalled()
    expect(mockPrisma.instance.create).not.toHaveBeenCalled()
  })
})

describe('POST /api/instances/viewer-active', () => {
  beforeEach(() => {
    currentUser = adminUser
    _testing.activeViewers.clear()
    mockPrisma.member.findFirst.mockReset()
    mockPrisma.member.findFirst.mockImplementation(() =>
      Promise.resolve({ id: 'member-1', userId: 'user-1', workspaceId: 'ws-1' }),
    )
  })

  test('returns 401 without auth', async () => {
    const noAuthUser = { id: null, userId: null, email: null }
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.set('auth', noAuthUser)
      await next()
    })
    app.route('/api', instanceRoutes())

    const res = await app.request('/api/instances/viewer-active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    expect(res.status).toBe(401)
  })

  test('marks workspace as having active viewer', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/viewer-active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    expect(res.status).toBe(200)
    expect(await _testing.isViewerActive('ws-1')).toBe(true)
  })

  test('returns 403 for non-member', async () => {
    mockPrisma.member.findFirst.mockImplementation(() => Promise.resolve(null))

    const app = createTestApp()
    const res = await app.request('/api/instances/viewer-active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-other' }),
    })
    expect(res.status).toBe(403)
  })
})

describe('POST /api/instances/:id/request-connect', () => {
  beforeEach(() => {
    currentUser = adminUser
    mockPrisma.instance.findUnique.mockReset()
    mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve({ ...mockInstance }))
    mockPrisma.instance.update.mockReset()
    mockPrisma.instance.update.mockImplementation(() => Promise.resolve({ ...mockInstance }))
    mockPrisma.member.findFirst.mockReset()
    mockPrisma.member.findFirst.mockImplementation(() =>
      Promise.resolve({ id: 'member-1', userId: 'user-1', workspaceId: 'ws-1' }),
    )
    _testing.tunnels.clear()
    _testing.activeViewers.clear()
  })

  test('sets wsRequestedAt and returns requested status', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/request-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.status).toBe('requested')
    expect(mockPrisma.instance.update).toHaveBeenCalled()
    expect(await _testing.isViewerActive('ws-1')).toBe(true)
  })

  test('returns already_connected if tunnel exists', async () => {
    _testing.tunnels.set('inst-1', { ws: {} as any, instanceId: 'inst-1', workspaceId: 'ws-1', pendingRequests: new Map(), streamHandlers: new Map() })

    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/request-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.status).toBe('already_connected')

    _testing.tunnels.clear()
  })

  test('returns 404 for unknown instance', async () => {
    mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve(null))

    const app = createTestApp()
    const res = await app.request('/api/instances/unknown/request-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(404)
  })
})

describe('Adaptive poll interval computation', () => {
  beforeEach(() => {
    _testing.activeViewers.clear()
  })

  test('returns idle interval by default', async () => {
    expect(await _testing.computeNextPollIn('inst-1', 'ws-1', null)).toBe(_testing.POLL_INTERVAL_IDLE_S)
  })

  test('returns viewer interval when viewer is active', async () => {
    await _testing.markViewerActive('ws-1')
    expect(await _testing.computeNextPollIn('inst-1', 'ws-1', null)).toBe(_testing.POLL_INTERVAL_VIEWER_S)
  })

  test('returns ws-requested interval when wsRequested and takes priority over viewer', async () => {
    await _testing.markViewerActive('ws-1')
    const recent = new Date()
    expect(await _testing.computeNextPollIn('inst-1', 'ws-1', recent)).toBe(_testing.POLL_INTERVAL_WS_REQUESTED_S)
  })

  test('expired wsRequestedAt falls back to viewer or idle', async () => {
    const expired = new Date(Date.now() - _testing.WS_REQUEST_TTL_MS - 1000)
    expect(await _testing.computeNextPollIn('inst-1', 'ws-1', expired)).toBe(_testing.POLL_INTERVAL_IDLE_S)

    await _testing.markViewerActive('ws-1')
    expect(await _testing.computeNextPollIn('inst-1', 'ws-1', expired)).toBe(_testing.POLL_INTERVAL_VIEWER_S)
  })
})

describe('GET /api/instances (list with status)', () => {
  beforeEach(() => {
    currentUser = adminUser
    _testing.tunnels.clear()
    mockPrisma.instance.findMany.mockReset()
    mockPrisma.member.findFirst.mockReset()
    mockPrisma.member.findFirst.mockImplementation(() =>
      Promise.resolve({ id: 'member-1', userId: 'user-1', workspaceId: 'ws-1' }),
    )
  })

  test('reports online for instances with active tunnel', async () => {
    _testing.tunnels.set('inst-1', { ws: {} as any, instanceId: 'inst-1', workspaceId: 'ws-1', pendingRequests: new Map(), streamHandlers: new Map() })
    mockPrisma.instance.findMany.mockImplementation(() =>
      Promise.resolve([{ ...mockInstance, lastSeenAt: new Date() }]),
    )

    const app = createTestApp()
    const res = await app.request('/api/instances?workspaceId=ws-1')
    const data = await res.json()
    expect(data.instances[0].status).toBe('online')

    _testing.tunnels.clear()
  })

  test('reports heartbeat for recently-seen instances without tunnel', async () => {
    mockPrisma.instance.findMany.mockImplementation(() =>
      Promise.resolve([{ ...mockInstance, lastSeenAt: new Date() }]),
    )

    const app = createTestApp()
    const res = await app.request('/api/instances?workspaceId=ws-1')
    const data = await res.json()
    expect(data.instances[0].status).toBe('heartbeat')
  })

  test('reports offline for stale instances', async () => {
    const staleDate = new Date(Date.now() - 300_000)
    mockPrisma.instance.findMany.mockImplementation(() =>
      Promise.resolve([{ ...mockInstance, lastSeenAt: staleDate }]),
    )

    const app = createTestApp()
    const res = await app.request('/api/instances?workspaceId=ws-1')
    const data = await res.json()
    expect(data.instances[0].status).toBe('offline')
  })
})

// ─── Remote access switch off (SHO-755) ─────────────────────────────────────

describe('remote access switch off', () => {
  beforeEach(() => {
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'false'
    currentUser = adminUser
    mockPrisma.instance.create.mockReset()
    mockPrisma.instance.create.mockImplementation(() =>
      Promise.resolve({ ...mockInstance, wsRequestedAt: new Date() }),
    )
    mockPrisma.instance.findUnique.mockReset()
    mockPrisma.instance.findUnique.mockImplementation(() => Promise.resolve({ ...mockInstance }))
    mockPrisma.instance.update.mockReset()
    mockPrisma.member.findFirst.mockReset()
    mockPrisma.member.findFirst.mockImplementation(() =>
      Promise.resolve({ id: 'member-1', userId: 'user-1', workspaceId: 'ws-1' }),
    )
    _testing.tunnels.clear()
  })

  afterEach(() => {
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'
  })

  test('heartbeat advertises no wsUrl, no wake, and remoteAccessEnabled: false', async () => {
    const previous = process.env.SHOGO_TUNNEL_WS_URL
    process.env.SHOGO_TUNNEL_WS_URL = 'wss://tunnel.example.test'
    try {
      const app = createTestApp()
      const res = await app.request('/api/instances/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'shogo_valid_key' },
        body: JSON.stringify({ hostname: 'my-laptop' }),
      })
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.wsRequested).toBe(false)
      expect(data.wsUrl).toBeUndefined()
      expect(data.remoteAccessEnabled).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.SHOGO_TUNNEL_WS_URL
      else process.env.SHOGO_TUNNEL_WS_URL = previous
    }
  })

  test('request-connect refuses with 403 remote_access_disabled', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/inst-1/request-connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('remote_access_disabled')
    expect(mockPrisma.instance.update).not.toHaveBeenCalled()
  })

  test('viewer-active refuses with 403 remote_access_disabled', async () => {
    const app = createTestApp()
    const res = await app.request('/api/instances/viewer-active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('remote_access_disabled')
  })
})
