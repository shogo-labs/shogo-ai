// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Reverse proxy to a `custom`-stack project's OWN server (the `server` block of
 * `shogo.preview.json`, run by PreviewManager beside the static build).
 *
 * The runtime owns the single public origin, so a declared route — `/signin`,
 * `/share/*`, `/api/*` — is matched here and forwarded to `127.0.0.1:<port>`
 * with the path the project's server expects. Everything else keeps serving
 * from `dist/` (and, when published, from the CDN).
 *
 * Redirects are NOT followed (`redirect: 'manual'`) and response headers are
 * passed through untouched: an SSO hand-off sets `Location` on an off-origin
 * host and a sign-in sets `Set-Cookie`, and both must reach the browser as the
 * project wrote them rather than as a followed hop's final response.
 */

export interface CustomServerProxyRequest {
  port: number
  /** Path to forward, already stripped of any `/p/<projectId>` prefix. */
  path: string
  search: string
  method: string
  headers: Headers
  body: BodyInit | null
}

export async function proxyCustomServer(
  req: CustomServerProxyRequest,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const upstream = `http://127.0.0.1:${req.port}${req.path || '/'}${req.search}`
  try {
    const res = await fetchImpl(upstream, {
      method: req.method,
      headers: req.headers,
      body: req.method !== 'GET' && req.method !== 'HEAD' ? req.body ?? undefined : undefined,
      redirect: 'manual',
      // @ts-ignore - duplex needed for streaming request bodies (Bun/undici)
      duplex: 'half',
    })
    return new Response(res.body, { status: res.status, headers: responseHeaders(res.headers) })
  } catch (err: any) {
    console.error(`[custom-server-proxy] ${req.method} ${req.path} failed:`, err?.message ?? err)
    return new Response(JSON.stringify({ error: 'Project server not responding' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    })
  }
}

/**
 * Response headers for a body `fetch` already decoded.
 *
 * The project's own server gzips a response when the browser asked for it
 * (`accept-encoding` is forwarded), and Bun's `fetch` decodes it before we see
 * it. Passing the upstream's `content-encoding: gzip` and its old
 * `content-length` along tells the next hop to gunzip bytes that are already
 * plain — the `/ingest/*` (PostHog proxy) 502 with a `ZlibError` in the pod log
 * (SHO-707 §D). Both are dropped when an encoding was declared; with none the
 * body is untouched and its length stays truthful.
 *
 * Deliberately not `fetch(..., { decompress: false })`: passing the wire bytes
 * through also means passing the upstream's framing at every hop, which the
 * runtime's own `/api/*` proxy (and the API in front of it) each re-frame.
 * One decoding point, one honest header set.
 */
export function responseHeaders(upstream: Headers): Headers {
  const headers = new Headers(upstream)
  const encoded = (headers.get('content-encoding') ?? '').trim().toLowerCase()
  if (encoded && encoded !== 'identity') {
    headers.delete('content-encoding')
    headers.delete('content-length')
  }
  return headers
}
