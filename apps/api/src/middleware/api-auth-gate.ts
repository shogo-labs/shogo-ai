// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Global `/api/*` authentication gate, mounted in server.ts right after
 * `authMiddleware`. Requests on a public path pass through; everything else
 * goes to `requireAuth`.
 *
 * Public paths come from two lists:
 *  - `PUBLIC_PREFIXES` (./auth) — exempt wherever `requireAuth` runs, including
 *    sub-router guards. Key-authenticated endpoints belong there.
 *  - `GATE_PUBLIC_PREFIXES` below — exempt from this gate only, so a sub-router
 *    can still apply `requireAuth` to a narrower path under the same prefix.
 * Don't repeat a `PUBLIC_PREFIXES` entry here.
 */
import { timingSafeEqual } from 'node:crypto'
import type { Context, Next } from 'hono'
import { metrics } from '@opentelemetry/api'
import { getFrontendUrl } from '../lib/cloud-urls'
import { EDGE_PROXY_HEADER } from '../lib/preview-proxy-headers'
import { isPublicPath, requireAuth } from './auth'

export const GATE_PUBLIC_PREFIXES = [
  '/api/billing/ios/notifications',
  // One-click lifecycle-email unsubscribe (SHO-615). A mail client's RFC 8058
  // POST carries no session; the HMAC-signed `u`/`t` params are the credential
  // (verified in routes/email-unsubscribe.ts).
  '/api/email/unsubscribe',
  // Shared-file downloads: the signed token in the path is the credential
  // (verified in routes/shared-files.ts).
  '/api/f/',
  // Huddle join links: guests open them without an account. The link token or
  // request id is the credential (checked in routes/huddles.ts).
  '/api/huddle-links/',
  '/api/marketplace',
  '/api/tech-stacks',
  '/api/instances/heartbeat',
  '/api/instances/ws',
  // Native MLM affiliate program — public surfaces:
  //   /lookup  → marketing site validates a code before redirect
  //   /click   → Cloudflare Pages Function records the click using
  //              SHOGO_INTERNAL_SECRET (auth handled in-route)
  //   /visit   → in-app /r/<code> route records the click from the
  //              browser (no secret; analytics-only, validated in-route)
  '/api/affiliates/lookup',
  '/api/affiliates/click',
  '/api/affiliates/visit',
  // Anonymous wake endpoints hit by the edge Workers / loading page when a
  // visitor lands on a sleeping published subdomain or preview link. They
  // only nudge the activator / provision a pod keyed by a real published
  // subdomain or (UUID) project id; no tenant data is exposed.
  '/api/published/',
  '/api/preview/',
  // The page a browser lands on after a social (Instagram/TikTok) sign-in. The
  // tab came back from the platform and carries no Shogo session; the handler is
  // display-only and writes nothing, so there is nothing to protect.
  '/api/social/connect/return',
  // learn.shogo.ai: every route authenticates itself with the learn token or a
  // Studio session, and `/me` answers signed-out visitors too (routes/learn.ts).
  '/api/learn/',
  // The MCP server (SHO-724). routes/mcp.ts runs `authMiddleware` itself and
  // answers 401 with `WWW-Authenticate: Bearer`; the gate would answer first
  // with a challenge-less 401, so an MCP client would never learn it needs a
  // `shogo_sk_` key. Exempt from this gate only, exactly like the entries above.
  '/api/mcp',
  // The project bucket's CDN stand-in (`GET /api/bucket/<projectId>/<visibility>/<key>`,
  // SHO-491). There is no CDN on desktop, so the local API serves the bytes:
  // public objects to anyone (they are public — that is what the CDN does on
  // cloud), a private object only with the HMAC token from `signedUrl`. The
  // route itself 404s on cloud and validates the token per request.
  '/api/bucket/',
]

function isWebchatProxyPath(path: string): boolean {
  return /^\/api\/projects\/[^/]+\/agent-proxy\/agent\/channels\/webchat\//.test(path)
}

export function isAllowedUnauthWebchatProxyPath(path: string): boolean {
  if (!isWebchatProxyPath(path)) return false
  const match = path.match(/^\/api\/projects\/[^/]+\/agent-proxy(\/agent\/channels\/webchat\/.*)$/)
  const relative = match?.[1] || ''
  return relative === '/agent/channels/webchat/widget.js' ||
    relative === '/agent/channels/webchat/health' ||
    relative === '/agent/channels/webchat/config' ||
    relative === '/agent/channels/webchat/session' ||
    relative === '/agent/channels/webchat/message' ||
    relative.startsWith('/agent/channels/webchat/events/')
}

/**
 * True when the path is a public channel ingress endpoint that authenticates
 * via its own protocol (HMAC-SHA256 for WhatsApp; shared secret header for
 * webhook) rather than a Shogo session.
 * Add new channels here as they are made publicly reachable.
 *
 * Unit-tested in apps/api/src/__tests__/agent-proxy-whatsapp-ingress.test.ts
 * and apps/api/src/__tests__/agent-proxy-webhook-ingress.test.ts
 */
export function isPublicChannelIngressPath(path: string): boolean {
  const match = path.match(/^\/api\/projects\/[^/]+\/agent-proxy(\/.*)$/)
  if (!match) return false
  const relative = match[1]

  // WhatsApp webhook (canonical + legacy alias) and Teams (Bot Framework JWT).
  if (
    relative === '/agent/channels/whatsapp/webhook' ||
    relative === '/webhooks/whatsapp' ||
    relative === '/agent/channels/teams/messages'
  ) {
    return true
  }

  // Teams channel (Bot Framework JWT auth)
  if (relative === '/agent/channels/teams/messages') return true

  // Generic webhook channel — POST incoming and GET outbox/<correlationId> only.
  // /health, /activity and /test stay behind login (they leak message previews
  // or run a live turn). The outbox segment must be exactly one path component
  // with no slashes, no "..", no path traversal.
  if (relative === '/agent/channels/webhook/incoming') return true
  const outboxMatch = relative.match(/^\/agent\/channels\/webhook\/outbox\/([^/]+)$/)
  if (outboxMatch) {
    const seg = outboxMatch[1]
    // Reject empty segment, dotdot, or anything that looks like path traversal
    if (seg && seg !== '..' && !seg.includes('/') && !seg.includes('%2f') && !seg.includes('%2F')) {
      return true
    }
  }

  return false
}

/**
 * `PUT /api/projects/:projectId/heartbeat/sync`, which authenticates with the
 * runtime token in-handler. Matched exactly: a suffix match let any route that
 * ends in `/heartbeat/sync` skip the auth gate (SEC-25).
 */
export function isHeartbeatSyncPath(path: string): boolean {
  return /^\/api\/projects\/[^/]+\/heartbeat\/sync$/.test(path)
}

// Proxies onto a user's own app server: the public preview
// (`{id}.preview.<base>` and `{port}--{id}.preview.<base>`, routed here by the
// preview-router Worker) and a metal published site's `/api/*`. The browser's
// Origin is the app's own host (or a site that embeds the app's form), never
// Studio, so the API's Studio-only CSRF/CORS allow-list must not apply: the app
// owns its own CSRF and CORS policy. Shogo session cookies are host-only on the
// API/Studio host, so they never reach these hosts.
export function isUserAppProxyPath(path: string): boolean {
  return /^\/api\/preview\/[^/]+\/(?:ports\/[^/]+\/)?render(?:\/|$)/.test(path) ||
    isPublishedApiProxyPath(path)
}

// A metal published site's `/api/*`. On Knative the Worker reaches the app's
// pod directly, so the app answers CORS itself; this proxy must behave the
// same, so the API's CORS middleware stays out of it entirely.
export function isPublishedApiProxyPath(path: string): boolean {
  return /^\/api\/published\/[^/]+\/api(?:\/|$)/.test(path)
}

/**
 * Header the edge Workers (preview-router, subdomain-router) add to every
 * request they forward to the API, carrying `SHOGO_EDGE_PROXY_SECRET`. Stripped
 * from any client-supplied value at the edge, so its presence is proof the
 * request came through the Worker for that user-app host.
 */
export { EDGE_PROXY_HEADER }

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** True when the request carries the configured edge-proxy secret. */
export function isEdgeProxyAuthenticated(headers: Headers): boolean {
  const expected = process.env.SHOGO_EDGE_PROXY_SECRET
  if (!expected) return false
  const provided = headers.get(EDGE_PROXY_HEADER)
  if (!provided) return false
  return safeEqual(provided, expected)
}

/**
 * Hosts the platform serves Studio and the API on. A request on one of these
 * that did not come through our own Cloudflare zone skipped the WAF, bot rules
 * and rate limits, so the origin requires the zone's `x-shogo-edge-auth` header
 * there (SHO-757). Enumerated rather than matched by a loose regex: the regex
 * this replaces missed `api-staging.shogo.ai` and would have taken any
 * `studio.*` host as ours.
 */
const PLATFORM_HOSTS: ReadonlySet<string> = new Set([
  'studio.shogo.ai',
  'api.shogo.ai',
  'eu.studio.shogo.ai',
  'tunnel.shogo.ai',
  'eu.tunnel.shogo.ai',
  'studio.staging.shogo.ai',
  'api-staging.shogo.ai',
  'tunnel.staging.shogo.ai',
])

function normalizeHostname(hostHeader: string | undefined): string {
  if (!hostHeader) return ''
  return hostHeader.trim().toLowerCase().replace(/:\d+$/, '')
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

/** Per-deployment platform hosts, from the env the API is configured with. */
function configuredPlatformHosts(): Set<string> {
  const hosts = new Set<string>()
  const add = (origin: string | undefined | null) => {
    if (!origin) return
    try {
      hosts.add(new URL(origin).hostname.toLowerCase())
    } catch {
      /* not a URL — ignore */
    }
  }
  add(getFrontendUrl())
  add(process.env.SHOGO_CLOUD_URL)
  add(process.env.NEXT_PUBLIC_APP_URL)
  for (const origin of (process.env.ALLOWED_ORIGINS || '').split(',')) add(origin.trim())
  return hosts
}

/**
 * True when a `Host` header names this deployment's Studio frontend or its API
 * — the origins a visitor's session cookie lives on — rather than a user-app
 * host (`{id}.preview.<base>`, `{sub}.shogo.one`, a custom domain). The browser
 * never reaches a user-app proxy on these hosts directly; only the edge Workers
 * call the API there.
 */
export function isStudioOrApiHost(hostHeader: string | undefined): boolean {
  const hostname = normalizeHostname(hostHeader)
  if (!hostname) return false
  // Loopback / local: natively local, single user, no shared origin.
  if (isLoopbackHostname(hostname)) return false
  if (PLATFORM_HOSTS.has(hostname)) return true
  if (isInstanceTunnelHost(hostHeader)) return true
  return configuredPlatformHosts().has(hostname)
}

/**
 * True when the request addresses a Studio/API host. The Studio nginx proxies
 * `/api/` to the API with the internal service name as `Host` and the visitor's
 * host as `X-Original-Host`, so both are considered — and either one matching
 * is enough, so a client cannot dodge the check by sending a spoofed
 * `X-Original-Host` next to a platform `Host` (or the reverse).
 */
export function isStudioOrApiRequestHost(headers: Headers): boolean {
  if (isStudioOrApiHost(headers.get('host') ?? undefined)) return true
  return isStudioOrApiHost(headers.get('x-original-host') ?? undefined)
}

/**
 * The origin edge-auth mode (SHO-757): `off` (default), `report` (serve, log
 * and count a missing header) or `enforce` (403 `edge_required`). `off` also
 * when the secret is unset, so nothing is enforced before both the zone's
 * transform rule and the API's copy of the secret are wired.
 */
export type EdgeOriginMode = 'off' | 'report' | 'enforce'

export function getEdgeOriginMode(): EdgeOriginMode {
  if (!process.env.SHOGO_EDGE_PROXY_SECRET) return 'off'
  const raw = (process.env.SHOGO_EDGE_ORIGIN_MODE || '').trim().toLowerCase()
  if (raw === 'enforce') return 'enforce'
  if (raw === 'report') return 'report'
  return 'off'
}

const meter = metrics.getMeter('shogo-api')

/** A Studio/API-host request that arrived without a valid edge header. */
const edgeOriginMissingCounter = meter.createCounter('edge_origin.missing', {
  description:
    'Requests to a Studio/API host without a valid x-shogo-edge-auth header (SHO-757). ' +
    'Non-zero in report mode is a request enforce mode would refuse.',
})

const EDGE_ORIGIN_REPORT_LOG_INTERVAL_MS = 5_000
let lastEdgeOriginReportLogAt = 0

/**
 * Refuse (enforce) or report a Studio/API-host request that did not come
 * through our Cloudflare zone. Our zone's `http_request_late_transform` rule
 * stamps `x-shogo-edge-auth` on every request it forwards; Cloudflare's IP
 * ranges are shared, so without this check anyone can put their own zone in
 * front of the origin and reach it with our WAF, bot rules and rate limits out
 * of the picture (SHO-757).
 *
 * Non-Studio hosts — previews, published apps, customer domains, localhost,
 * in-cluster names and kubelet probes — are not touched.
 */
export async function edgeOriginGate(c: Context, next: Next) {
  const mode = getEdgeOriginMode()
  if (mode === 'off') return next()
  const headers = c.req.raw.headers
  if (!isStudioOrApiRequestHost(headers)) return next()
  if (isEdgeProxyAuthenticated(headers)) return next()
  if (mode === 'enforce') {
    return c.json({ error: 'edge_required' }, 403)
  }
  edgeOriginMissingCounter.add(1)
  const now = Date.now()
  if (now - lastEdgeOriginReportLogAt >= EDGE_ORIGIN_REPORT_LOG_INTERVAL_MS) {
    lastEdgeOriginReportLogAt = now
    console.warn(
      `[edge-origin] missing edge header host=${normalizeHostname(headers.get('host') ?? undefined) || '-'} ` +
        `original_host=${normalizeHostname(headers.get('x-original-host') ?? undefined) || '-'} ` +
        `method=${c.req.method} path=${new URL(c.req.url).pathname}`,
    )
  }
  return next()
}

/**
 * The admin surface is `/api/admin*`, and the WAF blocks it from
 * non-allow-listed IPs on the normalized path. Hono's router percent-decodes
 * before matching, so `/api/%61dmin/pods` would reach an admin handler even
 * though the raw path is not `/api/admin/pods`. Refuse any path that only
 * decodes, de-duplicates or lower-cases into the admin surface — the canonical
 * form is the only one that may reach an admin route (where the session and
 * super-admin guards still apply).
 */
export function isObfuscatedAdminPath(rawPathname: string): boolean {
  if (!rawPathname) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return false
  }
  const normalized = normalizePathname(decoded)
  if (!isAdminPath(normalized)) return false
  const canonical = rawPathname === normalized && (rawPathname === '/api/admin' || rawPathname.startsWith('/api/admin/'))
  return !canonical
}

function isAdminPath(pathname: string): boolean {
  const lower = pathname.toLowerCase()
  return lower === '/api/admin' || lower.startsWith('/api/admin/')
}

function normalizePathname(pathname: string): string {
  const slashed = pathname.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const segments: string[] = []
  for (const segment of slashed.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  const trailingSlash = slashed.length > 1 && slashed.endsWith('/')
  return '/' + segments.join('/') + (trailingSlash && segments.length ? '/' : '')
}

export async function rejectObfuscatedAdminPath(c: Context, next: Next) {
  if (isObfuscatedAdminPath(new URL(c.req.url).pathname)) {
    return c.json({ error: 'invalid_path' }, 403)
  }
  return next()
}

/** The only path the desktop instance-tunnel host exists to serve. */
export const INSTANCE_TUNNEL_WS_PATH = '/api/instances/ws'

/**
 * True when a `Host` header names the desktop instance-tunnel host
 * (`tunnel.shogo.ai`, `eu.tunnel.shogo.ai`, `tunnel.staging.shogo.ai`, or the
 * host of `SHOGO_TUNNEL_WS_URL`). That ingress routes to the API pods with no
 * path limit, and it is same-site with Studio, so it must serve the tunnel
 * WebSocket and nothing else (SEC-36).
 */
export function isInstanceTunnelHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  const hostname = hostHeader.trim().toLowerCase().replace(/:\d+$/, '')
  if (!hostname) return false
  const configured = (process.env.SHOGO_TUNNEL_WS_URL || '').trim()
  if (configured) {
    try {
      if (new URL(configured).hostname.toLowerCase() === hostname) return true
    } catch {
      /* not a URL — ignore */
    }
  }
  return /^(?:[a-z0-9-]+\.)?tunnel\.(?:staging\.)?shogo\.ai$/.test(hostname)
}

/** Whether a request may be served on the instance-tunnel host (SEC-36). */
export function allowOnInstanceTunnelHost(path: string, hostHeader: string | undefined): boolean {
  if (!isInstanceTunnelHost(hostHeader)) return true
  return path === INSTANCE_TUNNEL_WS_PATH
}

/**
 * Whether a user-app proxy request may be served by this API process.
 *
 * These proxies exist for the edge Workers: a browser reaching them directly on
 * a Studio/API host would run a user's app script first-party on that origin,
 * with the visitor's session. Once `SHOGO_EDGE_PROXY_SECRET` is configured, a
 * request must carry the edge header or arrive on a non-Studio host (local
 * desktop mode, a self-hosted API on its own domain). Before the secret is
 * wired in nothing is enforced, so applying the Workers first cannot break
 * previews; the terraform apply sets both sides.
 */
export function allowUserAppProxyRequest(path: string, headers: Headers): boolean {
  if (!isUserAppProxyPath(path)) return true
  if (!process.env.SHOGO_EDGE_PROXY_SECRET) return true
  if (isEdgeProxyAuthenticated(headers)) return true
  return !isStudioOrApiHost(headers.get('host') ?? undefined)
}

/**
 * True when this request must be treated as a direct, non-edge call: the
 * process holds the edge secret AND the request did not carry it.
 *
 * Both halves matter. The API image deploys on merge while the terraform apply
 * that hands the Workers the secret is a manual step, so without one of them
 * everything that keys off this helper would flip for a window in which the
 * Workers are not yet sending the header — preview backend POSTs would hit the
 * Studio CSRF allow-list, published apps would stop seeing the visitor's
 * session, and every preview would be served sandboxed. Until the secret
 * exists, each of those keeps its pre-switch value.
 */
export function isNonEdgeUserAppProxyRequest(headers: Headers): boolean {
  return !!process.env.SHOGO_EDGE_PROXY_SECRET && !isEdgeProxyAuthenticated(headers)
}

// The root preview proxy only. It forwards none of the visitor's cookies or
// credentials and strips Set-Cookie (previewRenderHandler), so any origin may
// call it, which is what lets a form on another site POST to a preview
// backend. Per-port previews and published sites forward cookies, so they keep
// the default CORS answer and only skip CSRF.
export function isPublicPreviewRenderPath(path: string): boolean {
  return /^\/api\/preview\/[^/]+\/render(?:\/|$)/.test(path)
}

// Thumbnail image bytes, served to an <img> / RN <Image> that can present no
// ambient credentials. The per-project token in `?t=` is the credential and is
// verified in-route, so session gating must not run. See deriveThumbnailToken.
export function isTokenGatedThumbnailPath(path: string): boolean {
  return /^\/api\/projects\/[^/]+\/thumbnail\.png$/.test(path)
}

function isTokenGatedChatAttachmentPath(path: string): boolean {
  return path.startsWith('/api/chat-attachments/')
}

// A file shared into team chat (photo, video, voice note), served to an <img> /
// <video> / RN <Image> that can present no ambient credentials: a native Image
// sends no cookie and a link handed to the system browser has none either. The
// `?t=` capability token is the credential and is verified in-route, which also
// falls back to the session. Only the bare file route: `/meta` and `/text`
// answer to a signed-in user and stay behind the gate.
export function isTokenGatedConversationFilePath(path: string): boolean {
  return /^\/api\/conversation-files\/[^/]+\/?$/.test(path)
}

// Profile picture bytes, served to an <img> / RN <Image> that can present no
// ambient credentials. The token in `?t=` is the credential and is verified
// in-route (routes/local-user.ts), so session gating must not run.
export function isTokenGatedUserAvatarPath(path: string): boolean {
  return path.startsWith('/api/user-avatar/')
}

/** True when the global gate lets `path` through without a session. */
export function isGatePublicPath(path: string): boolean {
  if (isPublicPath(path)) return true
  if (GATE_PUBLIC_PREFIXES.some((p) => path.startsWith(p))) return true
  if (isAllowedUnauthWebchatProxyPath(path)) return true
  if (isPublicChannelIngressPath(path)) return true
  if (isTokenGatedThumbnailPath(path)) return true
  if (isTokenGatedChatAttachmentPath(path)) return true
  if (isTokenGatedConversationFilePath(path)) return true
  if (isTokenGatedUserAvatarPath(path)) return true
  // Heartbeat sync is called by the runtime with x-runtime-token auth
  if (isHeartbeatSyncPath(path)) return true
  // Voice provider webhooks (signature-verified in-handler). These have
  // to bypass session-cookie / API-key auth entirely because the caller
  // is ElevenLabs or Twilio — no Shogo credentials are present.
  if (
    path === '/api/voice/elevenlabs/webhook' ||
    path.startsWith('/api/voice/twilio/status/')
  ) {
    return true
  }
  // GitHub App webhook (routes/github.ts), verified with HMAC-SHA256 over
  // `GH_APP_WEBHOOK_SECRET` inside the handler via `verifyWebhookSignature`.
  // GitHub's delivery carries no Shogo session or API key.
  if (path === '/api/github/webhook') return true
  // GitHub App Setup URL / OAuth callback (routes/github.ts). The browser
  // returning from GitHub has no Shogo session; the HMAC-signed `state` and
  // the OAuth code are verified in services/github-authorize.ts.
  if (path === '/api/github/callback') return true
  // WhatsApp platform routes (SHO-463). Auth is the signed state token or
  // HMAC-SHA256 app secret — verified inside the handlers themselves.
  if (path === '/api/channels/whatsapp/connect') return true
  if (path === '/api/channels/whatsapp/connect/complete') return true
  if (path === '/api/channels/whatsapp/webhook') return true
  if (path === '/api/channels/whatsapp/connect-link/instance') return true
  return false
}

export async function apiAuthGate(c: Context, next: Next) {
  if (isGatePublicPath(new URL(c.req.url).pathname)) return next()
  return requireAuth(c, next)
}
