// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * POST /api/internal/projects/:projectId/remote-tool — a runtime running one
 * tool against another project's own runtime. Real runtime-token auth, real
 * requester tickets and RBAC over the seeded sqlite world; only the target
 * runtime itself is faked.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { setupChannelsTestDb } from '../../__tests__/helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.BETTER_AUTH_SECRET ||= 'rbac-remote-tool-secret'

const { seedRbacWorld, db, _setRbacModeForTests } = await import('../../__tests__/helpers/rbac-world')
const { runtimeInternalRoutes } = await import('../internal-runtime-routes')
const { authenticateRuntimeToken } = await import('../internal-runtime-auth')
const { deriveWorkspaceRuntimeToken } = await import('../../lib/workspace-runtime-token')
const { signRequesterTicket, workspaceTicketKey } = await import('../../lib/requester-ticket')
const { setProjectRuntimeUrlResolver } = await import('../../services/agent-call.service')

type World = Awaited<ReturnType<typeof seedRbacWorld>>

const app = runtimeInternalRoutes({
  authenticate: authenticateRuntimeToken,
  loadAgentCall: () => import('../../services/agent-call.service'),
})

let w: World
let tokenA: string
const realFetch = globalThis.fetch
let runtimeResponse: { status: number; body: unknown }
let forwarded: Array<{ url: string; token: string | null; body: any }>

function ticketFor(userId: string, workspaceId = w.workspaceA): string {
  return signRequesterTicket({ projectId: workspaceTicketKey(workspaceId), userId })
}

async function remoteTool(
  target: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await app.request(`/projects/${target}/remote-tool`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

beforeAll(async () => {
  _setRbacModeForTests('on')
  w = await seedRbacWorld()
  tokenA = deriveWorkspaceRuntimeToken(w.workspaceA)
})

afterAll(async () => {
  _setRbacModeForTests(null)
  await db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  runtimeResponse = { status: 200, body: { ok: true, result: { content: 'file body' } } }
  forwarded = []
  setProjectRuntimeUrlResolver(async () => 'http://target-runtime:8080')
  globalThis.fetch = (async (url: string, init: any) => {
    forwarded.push({
      url: String(url),
      token: new Headers(init?.headers).get('x-runtime-token'),
      body: init?.body ? JSON.parse(init.body) : null,
    })
    return new Response(JSON.stringify(runtimeResponse.body), { status: runtimeResponse.status })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  setProjectRuntimeUrlResolver(null)
})

describe('POST /projects/:projectId/remote-tool', () => {
  test('forwards a same-workspace call to the target runtime with its token and the caller id', async () => {
    const res = await remoteTool(
      w.projects.open,
      { tool: 'write_file', args: { path: 'a.txt', content: 'hi' }, callerProjectId: w.projects.restricted },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, result: { content: 'file body' } })
    expect(forwarded).toEqual([
      {
        url: 'http://target-runtime:8080/agent/remote/tool',
        token: deriveWorkspaceRuntimeToken(w.workspaceA),
        body: { tool: 'write_file', args: { path: 'a.txt', content: 'hi' }, callerProjectId: w.projects.restricted },
      },
    ])
  })

  test('403 cross_workspace when the target lives in another workspace', async () => {
    const res = await remoteTool(
      w.projects.foreign,
      { tool: 'read_file', args: { path: 'a.txt' } },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
    )
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('cross_workspace')
    expect(forwarded).toEqual([])
  })

  test('a mutating tool needs project:update; a read-only tool needs only project:read', async () => {
    const viewer = { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.viewer) }
    const denied = await remoteTool(w.projects.open, { tool: 'write_file', args: { path: 'a.txt' } }, viewer)
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('forbidden')
    expect(forwarded).toEqual([])

    const allowed = await remoteTool(w.projects.open, { tool: 'read_file', args: { path: 'a.txt' } }, viewer)
    expect(allowed.status).toBe(200)
    expect(forwarded).toHaveLength(1)
  })

  test('a read-only viewer can share a file from the target project (SHO-353)', async () => {
    const viewer = { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.viewer) }
    const res = await remoteTool(
      w.projects.open,
      { tool: 'share_file', args: { path: 'reports/q3.xlsx', expires_in_days: 7 } },
      viewer,
    )
    expect(res.status).toBe(200)
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]).toMatchObject({ body: { tool: 'share_file', args: { path: 'reports/q3.xlsx', expires_in_days: 7 } } })
  })

  test('a person who cannot see the target gets the same 404 RBAC hides it with, even for read-only tools', async () => {
    const res = await remoteTool(
      w.projects.restricted,
      { tool: 'read_file', args: { path: 'a.txt' } },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.viewer) },
    )
    expect(res.status).toBe(404)
    expect(forwarded).toEqual([])
  })

  test('401 without a runtime token, or with a bad / other-workspace ticket', async () => {
    const noToken = await remoteTool(w.projects.open, { tool: 'read_file' }, { 'X-Requester-Ticket': ticketFor(w.users.member) })
    expect(noToken.status).toBe(401)

    const badToken = await remoteTool(w.projects.open, { tool: 'read_file' }, { 'x-runtime-token': 'wrt_v1_nope' })
    expect(badToken.status).toBe(401)

    const garbage = await remoteTool(
      w.projects.open,
      { tool: 'read_file' },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': 'not-a-ticket' },
    )
    expect(garbage.status).toBe(401)
    expect(garbage.body.error.code).toBe('invalid_requester_ticket')

    const otherWorkspace = await remoteTool(
      w.projects.open,
      { tool: 'read_file' },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.ownerB, w.workspaceB) },
    )
    expect(otherWorkspace.status).toBe(401)
    expect(forwarded).toEqual([])
  })

  test('requires a requester when RBAC is on', async () => {
    const res = await remoteTool(w.projects.open, { tool: 'read_file' }, { 'x-runtime-token': tokenA })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('requester_required')
  })

  test('400 without a tool name', async () => {
    const res = await remoteTool(
      w.projects.open,
      { args: {} },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
    )
    expect(res.status).toBe(400)
  })

  test('502 target_unavailable when the target runtime cannot be resolved', async () => {
    setProjectRuntimeUrlResolver(async () => {
      throw new Error('no live metal host available')
    })
    const res = await remoteTool(
      w.projects.open,
      { tool: 'read_file', args: { path: 'a.txt' } },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
    )
    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('target_unavailable')
    expect(forwarded).toEqual([])
  })

  test('passes the runtime status and body through (403 tool_not_remotable)', async () => {
    runtimeResponse = { status: 403, body: { ok: false, error: 'tool_not_remotable' } }
    const res = await remoteTool(
      w.projects.open,
      { tool: 'exec', args: { command: 'ls' } },
      { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
    )
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: 'tool_not_remotable' })
  })

  // SHO-125 §4b — a resolved-but-warming target used to become a hard 502 with
  // no retry. Read-only hops are retried once; everything else gets a 503 the
  // caller can act on.
  describe('a target that is not listening yet', () => {
    /** Fail the first `failures` attempts at the transport level, then succeed. */
    function flakyRuntime(failures: number) {
      let attempts = 0
      globalThis.fetch = (async (url: string, init: any) => {
        attempts += 1
        if (attempts <= failures) {
          throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:8080'), { code: 'ECONNREFUSED' })
        }
        forwarded.push({
          url: String(url),
          token: new Headers(init?.headers).get('x-runtime-token'),
          body: init?.body ? JSON.parse(init.body) : null,
        })
        return new Response(JSON.stringify({ ok: true, result: { content: 'recovered' } }), { status: 200 })
      }) as unknown as typeof fetch
      return () => attempts
    }

    test('a read-only tool is retried once and succeeds', async () => {
      const attempts = flakyRuntime(1)
      const res = await remoteTool(
        w.projects.open,
        { tool: 'read_file', args: { path: 'README.md' } },
        { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
      )
      expect(res.status).toBe(200)
      expect(res.body.result.content).toBe('recovered')
      expect(attempts()).toBe(2)
    })

    test('a read-only tool is retried at most once, then 503 target_not_ready', async () => {
      const attempts = flakyRuntime(5)
      const res = await remoteTool(
        w.projects.open,
        { tool: 'search', args: { query: 'sho' } },
        { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
      )
      expect(res.status).toBe(503)
      expect(res.body.error.code).toBe('target_not_ready')
      expect(res.body.error.retryAfterSeconds).toBe(2)
      expect(attempts()).toBe(2)
    })

    test('a timeout on a read is not retried: the budget is already spent', async () => {
      let attempts = 0
      globalThis.fetch = (async () => {
        attempts += 1
        const err: any = new Error('The operation was aborted due to timeout')
        err.name = 'TimeoutError'
        throw err
      }) as unknown as typeof fetch

      const res = await remoteTool(
        w.projects.open,
        { tool: 'read_file', args: { path: 'README.md' } },
        { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
      )
      expect(res.status).toBe(504)
      expect(res.body.error.code).toBe('agent_call_timeout')
      expect(attempts).toBe(1)
    })

    test('a write is never replayed: one attempt, 503 with a retry hint', async () => {
      const attempts = flakyRuntime(5)
      const res = await remoteTool(
        w.projects.open,
        { tool: 'write_file', args: { path: 'a.txt', content: 'hi' } },
        { 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
      )
      expect(res.status).toBe(503)
      expect(res.body.error.code).toBe('target_not_ready')
      expect(attempts()).toBe(1)
    })

    test('the 503 carries Retry-After on the response, not just the body', async () => {
      flakyRuntime(5)
      const res = await app.request(`/projects/${w.projects.open}/remote-tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-runtime-token': tokenA, 'X-Requester-Ticket': ticketFor(w.users.member) },
        body: JSON.stringify({ tool: 'read_file', args: { path: 'a.txt' } }),
      })
      expect(res.status).toBe(503)
      expect(res.headers.get('Retry-After')).toBe('2')
    })
  })
})

describe('the remote-tool span names the tool and its caller (PERF-24)', () => {
  test('a forwarded call tags remote_tool.name, target and caller on the request span', async () => {
    const { NodeTracerProvider } = await import('@opentelemetry/sdk-trace-node')
    const { InMemorySpanExporter, SimpleSpanProcessor } = await import('@opentelemetry/sdk-trace-base')
    const { trace } = await import('@opentelemetry/api')
    const { Hono } = await import('hono')
    const { tracingMiddleware } = await import('../../middleware/tracing')

    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    try {
      const traced = new Hono()
      traced.use('*', tracingMiddleware)
      traced.route('/', app)
      const res = await traced.request(`/projects/${w.projects.open}/remote-tool`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-runtime-token': tokenA,
          'X-Requester-Ticket': ticketFor(w.users.member),
        },
        body: JSON.stringify({ tool: 'exec_wait', args: {}, callerProjectId: w.projects.restricted }),
      })
      expect(res.status).toBe(200)
      const span = exporter.getFinishedSpans().find((s) => s.name.includes('remote-tool'))
      expect(span?.attributes).toMatchObject({
        'remote_tool.name': 'exec_wait',
        'remote_tool.target': `project:${w.projects.open}`,
        'remote_tool.caller_project_id': w.projects.restricted,
      })
    } finally {
      await provider.shutdown()
      trace.disable()
    }
  })
})
