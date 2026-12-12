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
    try {
      return await transport.handleRequest(c.req.raw)
    } finally {
      // The response is fully materialised (JSON), so the per-request pair can
      // be closed before it is written out.
      await transport.close().catch(() => {})
      await server.close().catch(() => {})
    }
  })

  return router
}
