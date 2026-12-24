// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Shogo MCP server over streamable HTTP, at `POST/GET/DELETE /api/mcp`.
 *
 * The transport is `WebStandardStreamableHTTPServerTransport`: it takes a Fetch
 * `Request` and answers a `Response`, so a Hono route is the whole adapter. It
 * runs stateless (`sessionIdGenerator: undefined`) with one `McpServer` per
 * request, so the endpoint works on every API replica behind a plain load
 * balancer — no sticky sessions, no shared session store.
 *
 * Auth is a `shogo_sk_…` API key and nothing else. `authMiddleware` already
 * resolves those keys (`middleware/auth.ts`) to `{ userId, workspaceId, via:
 * 'apiKey' }` and refuses banned users; this route additionally requires that
 * the request really came in on that path. A cookie session, a runtime token or
 * an app-install token gets a 401 with `WWW-Authenticate: Bearer`, which is what
 * makes an MCP client show "needs authentication" instead of a JSON-RPC error.
 */

import { Hono } from 'hono'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { authMiddleware } from '../middleware/auth'
import { createMcpServer } from '../services/mcp-server'

/** What a client is told when its credential is not an API key. */
export const MCP_AUTH_MESSAGE =
  'The Shogo MCP server authenticates with a workspace API key. Send `Authorization: Bearer shogo_sk_…` — mint one in Shogo under Settings → API keys.'

/** How long a POST may hold without a byte before keepalive spaces start. */
export const MCP_KEEPALIVE_START_MS = 10_000
/** Gap between keepalive spaces once they start. */
export const MCP_KEEPALIVE_EVERY_MS = 15_000

const STILL_WORKING = Symbol('still-working')

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Answer a request the transport has not finished yet without going silent.
 *
 * With `enableJsonResponse` the transport's `Response` resolves only once every
 * response chunk is ready — for `ask_agent` that is the agent's whole turn, up
 * to the 20-minute cap — and Cloudflare answers 524 after ~100s of idle origin
 * time. So a request that settles quickly returns its own `Response` untouched
 * (real status, real headers), and a slow one is streamed: a space now and then
 * every 15s, followed by the transport's JSON-RPC body. Leading whitespace is
 * still valid JSON.
 *
 * The status line is gone by the time the body arrives, so a slow request is
 * always `200`; a JSON-RPC error travels in the body, which is where an MCP
 * client looks for it anyway.
 */
export async function withKeepAlive(
  pending: Promise<Response>,
  opts: { startMs?: number; everyMs?: number } = {},
): Promise<Response> {
  const startMs = opts.startMs ?? MCP_KEEPALIVE_START_MS
  const everyMs = opts.everyMs ?? MCP_KEEPALIVE_EVERY_MS
  const first = await Promise.race([pending, sleep(startMs).then(() => STILL_WORKING)])
  if (first !== STILL_WORKING) return first as Response

  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setInterval> | undefined
  let closed = false

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          closed = true
        }
      }
      write(' ')
      timer = setInterval(() => write(' '), everyMs)
      pending
        .then((res) => res.text())
        .catch((err: unknown) =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          }),
        )
        .then(write)
        .finally(() => {
          if (timer) clearInterval(timer)
          if (!closed) {
            closed = true
            try {
              controller.close()
            } catch {
              /* already closed */
            }
          }
        })
    },
    cancel() {
      closed = true
      if (timer) clearInterval(timer)
    },
  })

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

interface McpAuth {
  userId?: string
  workspaceId?: string
  isAuthenticated?: boolean
  via?: string
  apiKeyKind?: string
}

export function mcpRoutes() {
  const router = new Hono()

  // Mounted under `/api`, the app-wide `authMiddleware` has usually run already;
  // it short-circuits when it has. Keeping it here makes the router work
  // standalone (tests, a future mount point) without a second session lookup.
  router.use('*', authMiddleware)

  router.all('/', async (c) => {
    const auth = c.get('auth') as McpAuth | undefined
    if (!auth?.isAuthenticated || auth.via !== 'apiKey' || !auth.userId || !auth.workspaceId) {
      return c.json(
        { error: { code: 'unauthorized', message: MCP_AUTH_MESSAGE } },
        401,
        { 'WWW-Authenticate': 'Bearer' },
      )
    }

    const server = createMcpServer({
      c,
      userId: auth.userId,
      workspaceId: auth.workspaceId,
      apiKeyKind: auth.apiKeyKind ?? 'user',
    })
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // A JSON answer instead of an SSE stream: every tool here is one request
      // and one result, and a JSON body survives a proxy that buffers.
      enableJsonResponse: true,
    })
    await server.connect(transport)
    // The per-request pair closes once the transport has produced its response,
    // never before: with `enableJsonResponse` that response is what carries the
    // tool's result.
    const pending = (async () => {
      try {
        return await transport.handleRequest(c.req.raw)
      } finally {
        await transport.close().catch(() => {})
        await server.close().catch(() => {})
      }
    })()
    // `GET` is the server→client SSE stream and `DELETE` ends a session; both
    // answer immediately. Only a POST can hold while a tool waits, so only a
    // POST is wrapped.
    return c.req.method === 'POST' ? withKeepAlive(pending) : pending
  })

  return router
}
