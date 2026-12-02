// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The tunnel stamps its own proof on the requests it makes to the local API
 * (SHO-654).
 *
 * The cloud proxy authenticates the person and forwards `x-tunnel-auth-*`; the
 * desktop tunnel handler replays the request against `http://localhost:<api
 * port>`. Without a second signal the API cannot tell that hop from any other
 * client writing the same headers, so the tunnel adds `localHeaders` — the
 * desktop's per-process secret — to every fetch it makes to the local API. The
 * runtime (`/agent/*`) is not the local API and must not receive it, and nor
 * must the cloud.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { WorkerTunnel, type RuntimeResolver } from '../tunnel'

let server: ReturnType<typeof Bun.serve>
let baseUrl = ''
let seen: Record<string, string> = {}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      seen = Object.fromEntries(req.headers.entries())
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

class FakeWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  readyState = FakeWebSocket.OPEN
  sent: string[] = []
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED
  }
}

let socket: FakeWebSocket

afterEach(() => {
  seen = {}
})

function makeResolver(overrides: Partial<RuntimeResolver> = {}): RuntimeResolver {
  return {
    resolveLocalUrl: async (pathWithQuery) => `${baseUrl}${pathWithQuery}`,
    deriveRuntimeToken: () => 'project-token',
    deriveWorkspaceRuntimeToken: () => 'workspace-token',
    getActiveProjects: () => [],
    status: () => null,
    ...overrides,
  }
}

function makeTunnel(localHeaders?: Record<string, string>) {
  const tunnel = new WorkerTunnel({
    apiKey: 'shogo_sk_test',
    cloudUrl: 'http://127.0.0.1:1',
    resolver: makeResolver(),
    localHeaders,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  })
  socket = new FakeWebSocket()
  tunnel._testing().installFakeWs(socket as unknown as WebSocket)
  return tunnel
}

async function request(tunnel: WorkerTunnel, req: Record<string, unknown>): Promise<any> {
  await tunnel._testing().handleRequest({
    type: 'request',
    requestId: 'r-1',
    method: 'GET',
    ...req,
  } as any)
  return JSON.parse(socket.sent[socket.sent.length - 1]!)
}

describe('local request headers (SHO-654)', () => {
  it('adds them to a request bound for the local API', async () => {
    const tunnel = makeTunnel({ 'x-shogo-tunnel-secret': 'process-secret' })
    const frame = await request(tunnel, {
      path: '/api/workspaces',
      headers: { 'x-tunnel-auth-user-id': 'user-1', accept: 'application/json' },
    })

    expect(frame.status).toBe(200)
    expect(seen['x-shogo-tunnel-secret']).toBe('process-secret')
    // The cloud-stamped identity still rides along untouched.
    expect(seen['x-tunnel-auth-user-id']).toBe('user-1')
    expect(seen['accept']).toBe('application/json')
  })

  it('does not add them to a runtime request', async () => {
    const tunnel = makeTunnel({ 'x-shogo-tunnel-secret': 'process-secret' })
    await request(tunnel, { path: '/agent/status', projectId: 'p-1' })

    expect(seen['x-shogo-tunnel-secret']).toBeUndefined()
    expect(seen['x-runtime-token']).toBe('project-token')
  })

  it('adds nothing when the tunnel was given no headers', async () => {
    const tunnel = makeTunnel()
    await request(tunnel, { path: '/api/workspaces' })

    expect(seen['x-shogo-tunnel-secret']).toBeUndefined()
  })
})
