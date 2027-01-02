// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-625 acceptance, server side: the URL the mobile viewer builds for a
 * desktop `file://` share is one a **workspace-scoped** chat can actually serve.
 *
 * `share_file` on a desktop-hosted workspace hands out `file:///…`, and the
 * viewer used to resolve it against the cloud as `/api/local-files?path=…`. That
 * route lives in the desktop's local API only, and a workspace chat's proxy is
 * the *host* tunnel: it forwards the whole path to the agent runtime, which has
 * no such route — a 404 for a file that is right there on the desktop.
 * `/agent/workspace/download/<absolute path>` is the route that does work (it
 * resolves an in-root absolute path, and the cloud range-windows it), so the
 * viewer asks for that instead.
 *
 * This drives both shapes through the real tunnel, the way a phone does:
 *
 *   Hono `/api/instances/:id/p/api/workspaces/:id/agent-proxy/…`
 *     → the real cloud frame path (`handleInstanceWsMessage`)
 *     → a real `WorkerTunnel` over a real WebSocket
 *     → a real runtime that, like `agent-runtime`, only has the workspace routes.
 *
 * Since SHO-755 the tunnel refuses a path with a doubled separator, which is how
 * an absolute path is spelled here. Absolute-path reads over remote access stay
 * refused until they get a reviewed shape of their own; in-workspace relative
 * downloads keep working.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'
import { Hono } from 'hono'
import { WorkerTunnel, type RuntimeResolver } from '@shogo-ai/worker/tunnel'

process.env.SHOGO_LOCAL_MODE = 'true'
// Remote access is on for this suite (SHO-755).
process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'

const INSTANCE_ID = 'inst-sho625-e2e'
const WORKSPACE_ID = 'ws-1'
const WORKSPACE_TOKEN = `wrt:${WORKSPACE_ID}`

/** A `file://` share inside the workspace root, with the spaces a real path has. */
const ABSOLUTE_PATH = '/Users/russell/Library/Application Support/Shogo/workspaces/proj-1/files/reports/q3 deck.png'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8, 0xff, 0x00, 0xc3, 0x28])

const requests: Array<{ token: string | null; path: string }> = []

const mockInstance = {
  id: INSTANCE_ID,
  workspaceId: 'ws-machine',
  userId: 'user-1',
  name: 'mac-sho625',
  hostname: 'mac-sho625',
  os: 'darwin',
  arch: 'arm64',
  status: 'online',
  lastSeenAt: new Date(),
  wsRequestedAt: null as Date | null,
  metadata: null,
  createdAt: new Date(),
  updatedAt: new Date(),
}

const mockPrisma = {
  instance: {
    findUnique: mock(async () => ({ ...mockInstance })),
    update: mock(async () => ({ ...mockInstance })),
  },
  member: {
    findFirst: mock(async () => ({ id: 'm-1', userId: 'user-1', workspaceId: 'ws-machine' })),
    findMany: async () => [{ role: 'member', projectId: null, isBillingAdmin: false }],
  },
  user: { findUnique: async () => ({ role: 'user' }) },
  project: { findUnique: async () => null },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: mockPrisma }))
mock.module('../routes/api-keys', () => ({ resolveApiKey: async () => null }))
mock.module('../routes/remote-audit', () => ({ logRemoteAction: async () => {}, classifyAction: () => 'other' }))
mock.module('../lib/push-notifications', () => ({
  sendPushToInstance: async () => ({ sent: false }),
  sendPushToUser: async () => ({ sent: false }),
}))
const realTunnelTimeouts = await import('../lib/tunnel-timeouts')
mock.module('../lib/tunnel-timeouts', () => ({
  ...realTunnelTimeouts,
  PROXY_TIMEOUT_MS: 20_000,
  RELAY_TIMEOUT_MS: 20_000,
}))

const { instanceRoutes, _testing, handleInstanceWsMessage } = await import('../routes/instances')

let runtime: ReturnType<typeof Bun.serve>
let cloud: ReturnType<typeof Bun.serve>
let tunnel: WorkerTunnel
let cloudSocket: WebSocket | null = null

const bridge: any = {
  readyState: 1,
  data: { instanceId: INSTANCE_ID, workspaceId: 'ws-machine' },
  send: (data: string) => cloudSocket?.send(data),
  close: () => {},
}

function createApp() {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth', { id: 'user-1', userId: 'user-1', email: 'dev@shogo.ai', role: 'super_admin' })
    await next()
  })
  app.route('/api', instanceRoutes())
  return app
}

/** The proxy base a remote-workspace chat hands the app — workspace scoped. */
const proxyBase = `/api/instances/${INSTANCE_ID}/p/api/workspaces/${WORKSPACE_ID}/agent-proxy`

/**
 * What the viewer builds: `/agent/workspace/download/<encoded absolute path>`,
 * with the doubled separator that keeps the path absolute (the route strips
 * `/agent/workspace/download/` before resolving it, exactly like the cloud's own
 * share route).
 */
const downloadUrl =
  `${proxyBase}/agent/workspace/download/` +
  ABSOLUTE_PATH.split('/').map((segment) => encodeURIComponent(segment)).join('/')

beforeAll(async () => {
  runtime = Bun.serve({
    port: 0,
    fetch(req) {
      // Hono decodes `c.req.path`; a raw URL keeps %20, so decode to match the
      // real runtime's view of the path.
      let path = new URL(req.url).pathname
      try {
        path = decodeURIComponent(path)
      } catch {}
      const token = req.headers.get('x-runtime-token')
      requests.push({ token, path })
      if (token !== WORKSPACE_TOKEN) {
        return Response.json({ error: { code: 'unauthorized' } }, { status: 401 })
      }
      // Only the download route exists here — exactly `agent-runtime`, which
      // never had the local API's `/api/local-files`.
      const match = /^\/agent\/workspace\/download\/(.*)$/.exec(path)
      if (!match) return Response.json({ error: 'Not found' }, { status: 404 })
      if (match[1] !== ABSOLUTE_PATH) {
        return Response.json({ error: 'File not found' }, { status: 404 })
      }
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '')
      if (!range) return new Response(PNG, { headers: { 'content-type': 'image/png' } })
      const start = Number(range[1])
      const end = range[2] ? Math.min(Number(range[2]), PNG.length - 1) : PNG.length - 1
      return new Response(PNG.subarray(start, end + 1), {
        status: 206,
        headers: {
          'content-type': 'image/png',
          'content-range': `bytes ${start}-${end}/${PNG.length}`,
          'accept-ranges': 'bytes',
        },
      })
    },
  })

  cloud = Bun.serve({
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === '/api/instances/heartbeat') {
        return Response.json({
          instanceId: INSTANCE_ID,
          nextPollIn: 30,
          wsRequested: true,
          wsUrl: `ws://127.0.0.1:${cloud.port}`,
        })
      }
      if (url.pathname === '/api/instances/ws' && server.upgrade(req)) return undefined
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        cloudSocket = ws as unknown as WebSocket
      },
      message(_ws, data) {
        handleInstanceWsMessage(bridge, typeof data === 'string' ? data : Buffer.from(data as any))
      },
    },
  })

  const resolver: RuntimeResolver = {
    async resolveLocalUrl(path) {
      return `http://127.0.0.1:${runtime.port}${path}`
    },
    deriveRuntimeToken: (projectId) => `rt:${projectId}`,
    deriveWorkspaceRuntimeToken: (workspaceId) => `wrt:${workspaceId}`,
    getActiveProjects: () => [],
    status: () => null,
  }

  tunnel = new WorkerTunnel({
    apiKey: 'shogo_sk_qa',
    cloudUrl: `http://127.0.0.1:${cloud.port}`,
    resolver,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    deviceId: 'device-sho625-qa',
  })
  tunnel.start()

  const deadline = Date.now() + 10_000
  while (!cloudSocket && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(cloudSocket, 'the desktop never connected to the cloud').toBeTruthy()

  ;(_testing.tunnels as Map<string, any>).set(INSTANCE_ID, {
    ws: bridge,
    instanceId: INSTANCE_ID,
    workspaceId: 'ws-machine',
    pendingRequests: new Map(),
    streamHandlers: new Map(),
  })
}, 30_000)

beforeEach(() => {
  requests.length = 0
})

afterAll(() => {
  tunnel?.stop()
  cloud?.stop(true)
  runtime?.stop(true)
})

describe('a desktop file:// share through a workspace-scoped proxy (SHO-625, SHO-755)', () => {
  const refused = async (url: string, init?: RequestInit) => {
    const before = requests.length
    const res = await createApp().request(url, init)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('remote_access_path_refused')
    expect(requests.length).toBe(before)
  }

  test('an absolute path is refused before it reaches the desktop', async () => {
    await refused(downloadUrl)
    await refused(downloadUrl, { headers: { range: 'bytes=0-0' } })
  })

  test('/api/local-files is refused before it reaches the desktop', async () => {
    await refused(`${proxyBase}/api/local-files?path=${encodeURIComponent(ABSOLUTE_PATH)}`)
  })

  test('a file inside the workspace still reaches the runtime with the workspace token', async () => {
    await createApp().request(`${proxyBase}/agent/workspace/download/files/reports/q3%20deck.png`)
    expect(requests.at(-1)).toEqual({
      token: WORKSPACE_TOKEN,
      path: '/agent/workspace/download/files/reports/q3 deck.png',
    })
  })
})
