// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Cross-region request proxy.
 *
 * Forwards an in-flight request from this region to a sibling ("peer") region's
 * API and streams the response straight back. Used by:
 *   - the admin region console (`/api/admin/regions/:regionId/*`), and
 *   - the home-region write router (proxying a workspace's mutations to the
 *     region that owns it).
 *
 * Both request and response bodies are streamed (no `await text()` buffering) so
 * this works for SSE endpoints like `/api/projects/:id/chat`.
 */

import type { Context } from 'hono'
import { getPeer, HOST_HEADER_FOR_PEERS } from './region'
import { EDGE_PROXY_HEADER } from './preview-proxy-headers'

/**
 * Loop-guard header. The proxy stamps this on every outbound request; the
 * receiving region must treat its presence as "this is already a proxied
 * request, handle it locally and never proxy again" to avoid infinite ping-pong
 * between regions.
 */
export const HOME_REGION_PROXY_HEADER = 'x-shogo-home-region-proxy'

/**
 * How long we wait for the peer to answer with response headers before
 * treating the hop as dead. This bounds *connect + time-to-first-byte* only —
 * once `fetch` resolves with a Response, the abort timer is cleared before the
 * body is ever read, so a slow-but-alive SSE/chat stream is never cut off by
 * this budget (that's governed by the much longer stream-idle timeouts
 * elsewhere, e.g. `CHAT_STREAM_IDLE_TIMEOUT_MS`).
 *
 * Previously this fetch had NO timeout at all: a hung connection rode the
 * ~125s Cloudflare edge timeout before failing (see
 * docs/prod-e2e-findings-2026-08.md §A3). That turns any transient blip on the
 * cross-region hop into a near-full-minute stall for the caller instead of a
 * fast, retryable failure.
 */
const CONNECT_TIMEOUT_MS = parseInt(process.env.REGION_PROXY_CONNECT_TIMEOUT_MS || '10000', 10)

/**
 * The same budget for requests that carry a body. Those can't be retried (the
 * body stream is single-use), and time-to-first-byte includes the peer's
 * handler — a publish answers only after its build, well past 10s. Giving up
 * early reports a failure for work the peer goes on to complete. Kept under
 * the ~100s edge timeout.
 */
const WRITE_TIMEOUT_MS = parseInt(process.env.REGION_PROXY_WRITE_TIMEOUT_MS || '90000', 10)

/** True for fetch failures worth retrying once on a fresh connection: our own
 * connect-timeout firing, or a lower-level connection error (refused, reset,
 * DNS blip) — as opposed to the peer answering with a real (if unwelcome)
 * HTTP status, which is not a transport failure. */
function isRetryableProxyError(err: any): boolean {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.name === 'ConnectionRefused'
}

/** Request headers we forward verbatim to the peer (lower-cased). */
const FORWARD_REQUEST_HEADERS = [
  'content-type',
  'cookie',
  'authorization',
  'accept',
  'accept-language',
  'user-agent',
  'x-shogo-api-key',
  'x-api-key',
  'idempotency-key',
  'range',
  'if-none-match',
  'if-modified-since',
]

/**
 * Response headers we must NOT copy back (hop-by-hop / framing headers that the
 * runtime recomputes when we re-stream the body). Bun's fetch transparently
 * decompresses compressed responses but can preserve content-encoding, so
 * forwarding that header would make the downstream client decode plain bytes.
 */
const STRIP_RESPONSE_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
])

export interface ProxyToPeerOptions {
  /**
   * Path prefix to strip before forwarding (e.g. the admin console mounts peers
   * under `/api/admin/regions/:id` but the peer expects the bare `/api/...`
   * path). The home-region write router leaves this unset so the path is
   * forwarded unchanged.
   */
  stripPrefix?: string
  /**
   * Body to forward instead of `c.req.raw.body`.
   *
   * A route that has to read its JSON to learn *which* workspace to pin to has
   * already consumed `c.req.raw`, and a consumed stream cannot be re-sent — the
   * peer would get an empty body. Such a caller passes the body it parsed.
   */
  body?: BodyInit | null
}

/**
 * Returns true when this request was itself produced by `proxyToPeer` (carries
 * the loop-guard header), meaning the current region must handle it locally.
 */
export function isProxiedRequest(c: Context): boolean {
  return c.req.header(HOME_REGION_PROXY_HEADER) === '1'
}

/**
 * Proxy the current request to `regionId` and return the streamed response.
 * Returns a 502 if the region is unknown (no peer configured).
 */
export async function proxyToPeer(
  c: Context,
  regionId: string,
  opts: ProxyToPeerOptions = {},
): Promise<Response> {
  const peer = getPeer(regionId)
  if (!peer) {
    return c.json({ error: `No peer configured for region: ${regionId}` }, 502)
  }

  const originalUrl = new URL(c.req.url)
  let path = originalUrl.pathname
  if (opts.stripPrefix && path.startsWith(opts.stripPrefix)) {
    path = path.slice(opts.stripPrefix.length) || '/'
  }
  const targetUrl = new URL(path, peer.url)
  targetUrl.search = originalUrl.search

  const src = c.req.raw.headers
  const headers = new Headers()
  for (const name of FORWARD_REQUEST_HEADERS) {
    const v = src.get(name)
    if (v) headers.set(name, v)
  }
  // Forward any custom x-shogo-* headers (region/runtime metadata).
  src.forEach((value, key) => {
    if (key.toLowerCase().startsWith('x-shogo-')) headers.set(key, value)
  })
  // Peers share one public hostname; spoof Host/Origin so CORS + Better Auth
  // trusted-origin checks pass on the receiving side. The client's own host
  // rides along so URLs the peer builds for it (sandbox/url) stay on that host.
  const clientHost = src.get('x-original-host') || src.get('host')
  if (clientHost) headers.set('x-original-host', clientHost)
  headers.set('Host', HOST_HEADER_FOR_PEERS)
  headers.set('Origin', `https://${HOST_HEADER_FOR_PEERS}`)
  headers.set(HOME_REGION_PROXY_HEADER, '1')
  // Peer URLs are direct origin IPs (no Cloudflare hop), so the receiving
  // region's origin edge-auth gate needs the header stamped here. Overwrites
  // whatever the client sent — the caller is this region, not the visitor.
  const edgeSecret = process.env.SHOGO_EDGE_PROXY_SECRET
  if (edgeSecret) headers.set(EDGE_PROXY_HEADER, edgeSecret)

  const method = c.req.method
  const hasBody = method !== 'GET' && method !== 'HEAD'
  // A request body stream can only be read once, so only bodyless methods
  // (the admin console's GETs, resume polls, SSE reconnects) are safe to
  // retry on a fresh connection after a connect-timeout/transport error.
  const retryable = !hasBody

  async function attempt(): Promise<Response> {
    const ac = new AbortController()
    const timer = setTimeout(
      () => ac.abort(new DOMException('Peer connect timed out', 'TimeoutError')),
      hasBody ? WRITE_TIMEOUT_MS : CONNECT_TIMEOUT_MS,
    )
    try {
      return await fetch(targetUrl.toString(), {
        method,
        headers,
        signal: ac.signal,
        // Stream the request body straight through (duplex required for streams).
        //
        // `keepalive: false` is load-bearing, not a tuning knob. When a peer
        // answers before it has read the streamed body — any early reject: 401,
        // 404, 413, a validation error — Bun stops the upload but still returns
        // the socket to the keep-alive pool MID-REQUEST-MESSAGE. The next proxied
        // request to that peer is then written INTO the abandoned request's
        // chunked body, so the peer's HTTP parser never sees a request line and
        // answers a bare 400 that never reaches a route handler. The victim is
        // the FOLLOWING request, which is what makes it so confusing: a chat POST
        // rejected upstream makes the unrelated resume GET after it fail.
        // See oven-sh/bun#32847; unfixed as of Bun 1.3.14.
        //
        // It has to apply to EVERY hop, not just body-carrying ones. The victim
        // is whatever request is written to the socket next, and proxied GETs —
        // the SSE stream reads and the resume polls — draw from the same pool, so
        // scoping this to `hasBody` left exactly the requests chat recovery
        // depends on unprotected. Costs one connection setup per proxy hop, which
        // is cheap next to the SSE turn it precedes. Revisit once the runtime
        // carries the upstream fix.
        keepalive: false,
        ...(hasBody ? { body: opts.body ?? c.req.raw.body, duplex: 'half' } : {}),
        // Peers terminate TLS behind the same cert; tolerate self-signed in-mesh.
        ...(typeof Bun !== 'undefined' ? { tls: { rejectUnauthorized: false } } : {}),
      } as any)
    } finally {
      // Headers have arrived (or the attempt threw) — release the timer so it
      // can never fire against the response body stream we're about to
      // return/re-stream. This is what keeps a healthy-but-slow SSE turn safe
      // past CONNECT_TIMEOUT_MS.
      clearTimeout(timer)
    }
  }

  let resp: Response
  try {
    resp = await attempt()
  } catch (err: any) {
    if (retryable && isRetryableProxyError(err)) {
      try {
        resp = await attempt()
      } catch (retryErr: any) {
        return c.json(
          {
            error: `Proxy to ${peer.label || regionId} failed after retry: ${retryErr?.message || String(retryErr)}`,
          },
          502,
        )
      }
    } else {
      return c.json(
        { error: `Proxy to ${peer.label || regionId} failed: ${err?.message || String(err)}` },
        502,
      )
    }
  }

  const respHeaders = new Headers()
  resp.headers.forEach((value, key) => {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) respHeaders.set(key, value)
  })
  // Preserve any Set-Cookie headers (auth flows) individually.
  const setCookies = (resp.headers as any).getSetCookie?.() as string[] | undefined
  if (setCookies && setCookies.length) {
    respHeaders.delete('set-cookie')
    for (const cookie of setCookies) respHeaders.append('set-cookie', cookie)
  }

  return new Response(resp.body, { status: resp.status, headers: respHeaders })
}

/** Result of a cross-region internal JSON RPC. */
export interface PeerInternalResult<T> {
  status: number
  ok: boolean
  data: T | null
}

/**
 * Make a service-to-service JSON RPC to a peer region's `/api/internal/*`
 * surface. Unlike `proxyToPeer` this is NOT a request pass-through: it POSTs a
 * fresh JSON body authenticated by the shared `SHOGO_INTERNAL_SECRET` (the same
 * token metal/affiliate internal hooks use), so it works across clusters where
 * a K8s ServiceAccount token would not validate. Used by the usage-wallet
 * single-writer path to route a wallet mutation to `workspace.homeRegion`.
 *
 * Throws only when no peer is configured for `regionId`; transport/HTTP errors
 * are surfaced to the caller via `{ ok:false }` / a thrown fetch error so the
 * caller can decide fail-open vs fail-closed.
 */
export async function callPeerInternal<T = unknown>(
  regionId: string,
  path: string,
  body: unknown,
): Promise<PeerInternalResult<T>> {
  const peer = getPeer(regionId)
  if (!peer) throw new Error(`No peer configured for region: ${regionId}`)

  const url = new URL(path, peer.url).toString()
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // Peers share one public hostname; spoof Host so ingress routes correctly.
    Host: HOST_HEADER_FOR_PEERS,
    // Loop guard: the receiving region must treat this as already-proxied.
    [HOME_REGION_PROXY_HEADER]: '1',
  }
  const secret = process.env.SHOGO_INTERNAL_SECRET
  if (secret) headers['x-shogo-internal-secret'] = secret
  // Direct-IP peer call: the receiving region's origin edge-auth gate expects
  // the header our Cloudflare zone would have stamped.
  const edgeSecret = process.env.SHOGO_EDGE_PROXY_SECRET
  if (edgeSecret) headers[EDGE_PROXY_HEADER] = edgeSecret

  // Bound connect + time-to-first-byte the same way proxyToPeer does (see
  // CONNECT_TIMEOUT_MS) — this call always sends a small, fully-buffered JSON
  // body, so unlike proxyToPeer it's always safe to just let the caller's own
  // retry policy (if any) re-invoke us rather than retrying internally here.
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    // Peers terminate TLS behind the same cert; tolerate self-signed in-mesh.
    ...(typeof Bun !== 'undefined' ? { tls: { rejectUnauthorized: false } } : {}),
  } as any)

  let data: T | null = null
  try {
    data = (await resp.json()) as T
  } catch {
    data = null
  }
  return { status: resp.status, ok: resp.ok, data }
}
