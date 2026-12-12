// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `ask_agent` with no `project` asks the **workspace** agent (SHO-724).
 *
 * That branch has no project chat to follow, so it is a direct pipeline call on
 * the workspace runtime, and it used to be the one path in the MCP server with
 * no test at all. `fetchFromWorkspaceRuntime` is stubbed here because the point
 * is the call this tool makes — the workspace, the path, the body — not the
 * runtime resolver behind it, which has its own tests.
 *
 * `withKeepAlive` is checked too: with `enableJsonResponse` a long tool leaves
 * the socket silent until it returns, and Cloudflare answers 524 after ~100s, so
 * the spaces it writes are what keeps a 20-minute `ask_agent` alive.
 *
 * Run: bun test apps/api/src/routes/__tests__/mcp-ask-agent.test.ts
 */

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from '../../__tests__/helpers/channels-test-db'

// Signing the requester ticket needs a secret; without one `requesterTicketHeader`
// returns nothing and these assertions would pass for the wrong reason.
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-mcp-ask-agent-requester-ticket'

const { dir } = setupChannelsTestDb()

interface RuntimeCall {
  workspaceId: string
  attachedProjectIds: string[]
  path: string
  init?: RequestInit
}

const runtimeCalls: RuntimeCall[] = []
let answerRuntime: () => Response = () =>
  Response.json({ status: 'completed', reply: 'Workspace agent reply', sessionId: 'ws-session' })

const actualChatRuntimeFetch = await import('../../lib/chat-runtime-fetch')
mock.module('../../lib/chat-runtime-fetch', () => ({
  ...actualChatRuntimeFetch,
  fetchFromWorkspaceRuntime: async (
    workspaceId: string,
    attachedProjectIds: string[],
    path: string,
    init?: RequestInit,
  ) => {
    runtimeCalls.push({ workspaceId, attachedProjectIds, path, init })
    return answerRuntime()
  },
}))

const { prisma } = await import('../../lib/prisma')
const { generateApiKey } = await import('../../lib/api-keys-mint')
const { readRequesterTicket } = await import('../../lib/requester-ticket')
const { mcpRoutes, withKeepAlive } = await import('../mcp')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')

const db = prisma as any
let seed: SeededWorkspace
let key: string
let app: Hono
let server: ReturnType<typeof Bun.serve>
let base: string

function payload(result: any): any {
  const text = result?.content?.[0]?.text
  return typeof text === 'string' ? JSON.parse(text) : null
}

async function withClient<T>(work: (client: any) => Promise<T>): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  })
  const client = new Client({ name: 'shogo-mcp-workspace-agent', version: '1.0.0' })
  await client.connect(transport)
  try {
    return await work(client)
  } finally {
    await client.close().catch(() => {})
  }
}

async function askAgent(args: Record<string, unknown>) {
  return withClient(async (client) => {
    const result = await client.callTool({ name: 'ask_agent', arguments: args })
    return { isError: result.isError === true, body: payload(result) }
  })
}

beforeAll(async () => {
  seed = await seedWorkspace(db)
  const minted = await generateApiKey()
  await db.apiKey.create({
    data: {
      name: 'mcp workspace agent',
      keyHash: minted.keyHash,
      keyPrefix: minted.keyPrefix,
      workspaceId: seed.workspaceId,
      userId: seed.owner,
      kind: 'user',
    },
  })
  key = minted.fullKey
  app = new Hono()
  app.route('/api/mcp', mcpRoutes())
  server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server?.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

describe('ask_agent on the workspace agent', () => {
  test('with no project it calls the workspace runtime pipeline and returns the reply', async () => {
    runtimeCalls.length = 0
    answerRuntime = () => Response.json({ status: 'completed', reply: 'Workspace agent reply', sessionId: 'ws-session' })

    const asked = await askAgent({ message: 'What is on my board today?' })
    expect(asked.isError).toBe(false)
    expect(asked.body.reply).toBe('Workspace agent reply')
    expect(asked.body.chat_session_id).toBe('ws-session')
    expect(asked.body.project).toBeNull()

    expect(runtimeCalls).toHaveLength(1)
    const call = runtimeCalls[0]!
    expect(call.workspaceId).toBe(seed.workspaceId)
    expect(call.attachedProjectIds).toEqual([])
    expect(call.path).toBe('/agent/pipeline/call')
    expect(call.init?.method).toBe('POST')
    expect(JSON.parse(String(call.init?.body))).toEqual({
      message: 'What is on my board today?',
      wait: true,
    })

    // The turn runs as the key's user, not unattended: the workspace agent reads
    // the person from this signed ticket on the pipeline call.
    const headers = new Headers(call.init?.headers)
    const ticket = readRequesterTicket(headers.get('x-requester-ticket'))
    expect(ticket?.projectId).toBe(`ws:${seed.workspaceId}`)
    expect(ticket?.userId).toBe(seed.owner)
  })

  test('wait:false is refused, because the workspace agent has no project chat to poll', async () => {
    runtimeCalls.length = 0
    const asked = await askAgent({ message: 'background please', wait: false })
    expect(asked.isError).toBe(true)
    expect(asked.body.error.code).toBe('wait_required')
    expect(runtimeCalls).toHaveLength(0)
  })

  test("a runtime refusal surfaces the runtime's own code and message", async () => {
    runtimeCalls.length = 0
    answerRuntime = () =>
      new Response(JSON.stringify({ error: { code: 'agent_unavailable', message: 'runtime is booting' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })

    const asked = await askAgent({ message: 'are you there?' })
    expect(asked.isError).toBe(true)
    expect(asked.body.error.code).toBe('agent_unavailable')
    expect(asked.body.error.message).toBe('runtime is booting')

    answerRuntime = () => Response.json({ status: 'completed', reply: 'back', sessionId: 'ws-session' })
  })
})

describe('withKeepAlive', () => {
  test('a response that lands before the timer is returned untouched', async () => {
    const original = new Response(JSON.stringify({ ok: false }), {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer' },
    })
    const res = await withKeepAlive(Promise.resolve(original), { startMs: 1_000, everyMs: 20 })
    expect(res).toBe(original)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer')
  })

  test('a slow response is streamed with keepalive spaces and still parses as JSON', async () => {
    const payload = { jsonrpc: '2.0', id: 7, result: { ok: true } }
    const pending = new Promise<Response>((resolve) =>
      setTimeout(() => resolve(new Response(JSON.stringify(payload), { status: 200 })), 120),
    )

    const res = await withKeepAlive(pending, { startMs: 20, everyMs: 20 })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')

    const text = await res.text()
    // Whitespace has been written before the body, which is what keeps the
    // proxy from timing out — and what a JSON parser skips.
    expect(text.startsWith(' ')).toBe(true)
    expect(text.length).toBeGreaterThan(JSON.stringify(payload).length)
    expect(JSON.parse(text)).toEqual(payload)
  })
})
