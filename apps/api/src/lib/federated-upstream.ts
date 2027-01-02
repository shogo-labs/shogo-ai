// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Federated Upstream — pass instance traffic through to the cloud the
 * local-mode API is already signed in to.
 *
 * Local mode (SHOGO_LOCAL_MODE=true) already maintains an authenticated
 * session against a single cloud endpoint:
 *
 *   - URL:        `getShogoCloudUrl()` (env-pinned, see lib/cloud-urls.ts)
 *   - Credential: `process.env.SHOGO_API_KEY`, populated by
 *                 `PUT /api/local/shogo-key` (server.ts) and persisted
 *                 to `localConfig.SHOGO_API_KEY` (see routes/local-auth.ts).
 *
 * The same credential drives the AI proxy and the instance-tunnel
 * client. This module reuses it to act as a *consumer* of cloud-side
 * instance endpoints — so a worker registered against staging can be
 * listed and driven from `localhost:8002` without re-registering.
 *
 * Public surface:
 *   isFederatedEnabled()           — gate; respects SHOGO_LOCAL_MODE.
 *   listCloudInstancesForWorkspace(workspaceId)
 *   lookupCloudInstance(id)        — 60s LRU cache; evicts on 401/404.
 *   forwardToUpstream(c, opts?)    — pipe a Hono request through to cloud,
 *                                    returning the raw fetch Response so
 *                                    callers can buffer or stream.
 *   onUpstreamRejection(handler)   — observe 401s so the existing
 *                                    cloudKeyRejected banner can flip.
 */

import type { Context } from 'hono'
import { prisma } from './prisma'
import { getShogoCloudUrl } from './cloud-urls'
import { TUNNEL_SECRET_HEADER } from './tunnel-auth-secret'

// ─── Auth + gate ────────────────────────────────────────────────────────────

const CREDENTIAL_TTL_MS = 30_000
const IDENTITY_TTL_MS = 5 * 60_000
const AGENT_MODEL_DEFAULTS_TTL_MS = 5 * 60_000
let cachedCredential: { value: string | null; expiresAt: number } | null = null
let cachedCloudWorkspaceId: { value: string | null; expiresAt: number } | null = null
let cachedCloudIdentity: { value: { userId: string; workspaceId: string } | null; expiresAt: number } | null = null
let cachedAgentModelDefaults: {
  value: CloudAgentModelDefaults
  expiresAt: number
} | null = null

/**
 * Resolve the cloud credential local mode uses. Reads `process.env`
 * first (populated by `PUT /api/local/shogo-key` and the auto-load in
 * server.ts), falling back to a prisma read of `localConfig.SHOGO_API_KEY`
 * for the narrow window where the env var has been cleared but the row
 * is still authoritative. Short TTL keeps the fallback cheap.
 */
export async function getUpstreamCredential(): Promise<string | null> {
  const envKey = process.env.SHOGO_API_KEY
  if (envKey) return envKey

  const now = Date.now()
  if (cachedCredential && cachedCredential.expiresAt > now) {
    return cachedCredential.value
  }

  let value: string | null = null
  try {
    const row = await (prisma as any).localConfig
      .findUnique({ where: { key: 'SHOGO_API_KEY' } })
      .catch(() => null)
    value = row?.value || null
  } catch {
    value = null
  }
  cachedCredential = { value, expiresAt: now + CREDENTIAL_TTL_MS }
  return value
}

/** Test-only: drop the credential cache. */
export function _resetUpstreamCredentialCache(): void {
  cachedCredential = null
  cachedCloudWorkspaceId = null
  cachedCloudIdentity = null
  cachedAgentModelDefaults = null
}

/** Read + parse `localConfig.SHOGO_KEY_INFO`. Returns null when unset/malformed. */
async function readKeyInfo(): Promise<{ workspace?: { id?: string }; user?: { id?: string } } | null> {
  try {
    const row = await (prisma as any).localConfig
      .findUnique({ where: { key: 'SHOGO_KEY_INFO' } })
      .catch(() => null)
    if (!row?.value) return null
    return JSON.parse(row.value)
  } catch {
    return null
  }
}

/**
 * Resolve the *cloud* workspace ID the local SHOGO_API_KEY is scoped to,
 * persisted as `localConfig.SHOGO_KEY_INFO` by `PUT /api/local/shogo-key`
 * (see server.ts). The local app's Better Auth workspace IDs do not
 * match cloud workspace IDs in general — staging will reject any list
 * call that passes a foreign workspace ID, so we translate before
 * forwarding `GET /api/instances?workspaceId=...`.
 */
export async function getUpstreamWorkspaceId(): Promise<string | null> {
  const now = Date.now()
  if (cachedCloudWorkspaceId && cachedCloudWorkspaceId.expiresAt > now) {
    return cachedCloudWorkspaceId.value
  }
  let value: string | null = null
  try {
    const row = await (prisma as any).localConfig
      .findUnique({ where: { key: 'SHOGO_KEY_INFO' } })
      .catch(() => null)
    if (row?.value) {
      try {
        const info = JSON.parse(row.value)
        const id = info?.workspace?.id
        if (typeof id === 'string' && id) value = id
      } catch { /* malformed json; treat as unset */ }
    }
  } catch {
    value = null
  }
  cachedCloudWorkspaceId = { value, expiresAt: now + CREDENTIAL_TTL_MS }
  return value
}

/**
 * Resolve the *cloud* identity (user + workspace) the local SHOGO_API_KEY is
 * bound to. Composio connections live on the cloud's Composio account keyed by
 * this identity — the integrations UI forwards "Connect" to the cloud (see
 * `routes/integrations.ts` `shouldForwardToCloud`), so connections are created
 * under `shogo_{cloudUser}_{cloudWs}`. The agent-runtime must scope Composio to
 * the same identity instead of the synthetic local user/workspace, otherwise
 * every auth check returns `needs_auth`. See
 * `packages/agent-runtime/src/composio.ts` (`resolveComposioIdentity`).
 *
 * Fast path reads both ids from `localConfig.SHOGO_KEY_INFO`. Older sign-ins
 * persisted only `workspace`, so when `user.id` is missing we validate the key
 * against the cloud once to learn it (result cached). Returns null when there
 * is no key, the cloud is unreachable, or it rejects — callers then fall back
 * to local ids and behave exactly as before.
 */
export async function getUpstreamIdentity(): Promise<{ userId: string; workspaceId: string } | null> {
  const now = Date.now()
  if (cachedCloudIdentity && cachedCloudIdentity.expiresAt > now) return cachedCloudIdentity.value

  const cache = (value: { userId: string; workspaceId: string } | null) => {
    cachedCloudIdentity = { value, expiresAt: now + (value ? IDENTITY_TTL_MS : CREDENTIAL_TTL_MS) }
    return value
  }

  // Fast path: both ids already persisted by PUT /api/local/shogo-key.
  const info = await readKeyInfo()
  const storedWs = info?.workspace?.id
  const storedUser = info?.user?.id
  if (typeof storedWs === 'string' && storedWs && typeof storedUser === 'string' && storedUser) {
    return cache({ userId: storedUser, workspaceId: storedWs })
  }

  // Backfill: older sessions stored only `workspace`. Validate the key once to
  // learn the cloud user the key is bound to.
  const key = await getUpstreamCredential()
  if (!key) return cache(null)
  try {
    const resp = await fetch(`${getShogoCloudUrl()}/api/api-keys/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!resp.ok) return cache(null)
    const data = (await resp.json().catch(() => null)) as
      | { valid?: boolean; workspace?: { id?: string }; user?: { id?: string } }
      | null
    const vWs = data?.workspace?.id
    const vUser = data?.user?.id
    if (data?.valid && typeof vWs === 'string' && vWs && typeof vUser === 'string' && vUser) {
      return cache({ userId: vUser, workspaceId: vWs })
    }
  } catch {
    /* offline / timeout — fall through to local ids */
  }
  return cache(null)
}

/** Federation is on when local mode is active and we have a credential. */
export function isLocalMode(): boolean {
  return process.env.SHOGO_LOCAL_MODE === 'true'
}

export async function isFederatedEnabled(): Promise<boolean> {
  if (!isLocalMode()) return false
  const key = await getUpstreamCredential()
  return !!key
}

/** Hostname of the configured upstream, used as the `origin` tag on
 *  federated instance rows. */
export function getUpstreamOrigin(): string {
  try {
    return new URL(getShogoCloudUrl()).host
  } catch {
    return getShogoCloudUrl()
  }
}

// ─── 401 observer (wires into the existing cloudKeyRejected banner) ─────────

/** `key` is the credential the rejected request was sent with. */
type RejectionHandler = (reason: string, key: string | null) => void
const rejectionHandlers = new Set<RejectionHandler>()

export function onUpstreamRejection(handler: RejectionHandler): () => void {
  rejectionHandlers.add(handler)
  return () => rejectionHandlers.delete(handler)
}

function notifyRejection(reason: string, key: string | null): void {
  for (const handler of rejectionHandlers) {
    try { handler(reason, key) } catch { /* observer threw; ignore */ }
  }
}

// ─── Instance lookup cache ──────────────────────────────────────────────────

export interface CloudInstance {
  id: string
  workspaceId: string
  hostname?: string
  name?: string
  os?: string | null
  arch?: string | null
  kind?: string
  status?: string
  lastSeenAt?: string | null
  [k: string]: unknown
}

const LOOKUP_TTL_MS = 60_000
interface CacheEntry { value: CloudInstance | null; expiresAt: number }
const instanceCache = new Map<string, CacheEntry>()

/** Test-only: clear the lookup cache. */
export function _resetInstanceCache(): void {
  instanceCache.clear()
}

function cacheGet(id: string): CloudInstance | null | undefined {
  const entry = instanceCache.get(id)
  if (!entry) return undefined
  if (entry.expiresAt < Date.now()) {
    instanceCache.delete(id)
    return undefined
  }
  return entry.value
}

function cacheSet(id: string, value: CloudInstance | null): void {
  instanceCache.set(id, { value, expiresAt: Date.now() + LOOKUP_TTL_MS })
}

// ─── HTTP helpers ───────────────────────────────────────────────────────────

/**
 * Headers we forward to cloud. Cookie, host, content-length are deliberately
 * dropped: cookie is a local-only Better Auth credential, host belongs to
 * the upstream, content-length is recomputed by fetch.
 *
 * The allow-list is permissive so streaming (`accept: text/event-stream`)
 * and protocol-handshake headers used by the transparent proxy
 * (`x-remote-control`, `x-remote-protocol-version`, `x-sync-version`,
 * `x-client-version`, `x-chat-session-id`, `x-tunnel-auth-*`) pass through.
 */
const HEADER_ALLOWLIST = new Set([
  'content-type',
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  // Media reads: a `<video>` asks for a byte range before it plays, re-asking
  // with `if-range` when it seeks, and a picture re-asks with `if-none-match`.
  // Without these the relay answered `200` with the whole file every time, so
  // a clip could not seek and a probe over the host tunnel pulled all of it
  // (SHO-630).
  'range',
  'if-range',
  'if-none-match',
  'x-remote-control',
  'x-remote-protocol-version',
  'x-sync-version',
  'x-client-version',
  'x-chat-session-id',
  'x-runtime-token',
  'x-tunnel-auth-user-id',
  'x-tunnel-auth-email',
  'x-tunnel-auth-name',
])

const HEADER_PREFIX_ALLOWLIST = ['x-shogo-']

/**
 * Never forwarded to cloud, even though the `x-shogo-` prefix would allow them.
 *
 * `x-shogo-tunnel-secret` is this process's proof to its *own* local API
 * (SHO-654); handing it to the cloud would let anything that can read one
 * desktop's traffic replay it against that machine.
 */
const HEADER_DENYLIST = new Set([TUNNEL_SECRET_HEADER, 'x-shogo-origin-auth'])

function isAllowedHeader(name: string): boolean {
  const lower = name.toLowerCase()
  if (HEADER_DENYLIST.has(lower)) return false
  if (HEADER_ALLOWLIST.has(lower)) return true
  return HEADER_PREFIX_ALLOWLIST.some((p) => lower.startsWith(p))
}

function buildUpstreamUrl(path: string, search: string): string {
  const base = getShogoCloudUrl()
  const cleanPath = path.startsWith('/') ? path : `/${path}`
  return `${base}${cleanPath}${search || ''}`
}

export async function fetchUpstream(
  path: string,
  init: RequestInit & { search?: string; apiKey?: string } = {},
): Promise<Response> {
  const { apiKey, search, ...rest } = init
  const url = buildUpstreamUrl(path, search ?? '')
  const key = apiKey ?? (await getUpstreamCredential())
  const headers = new Headers(rest.headers ?? undefined)
  if (key) headers.set('Authorization', `Bearer ${key}`)
  const resp = await fetch(url, { ...rest, headers })
  if (resp.status === 401 && !apiKey) {
    notifyRejection(`upstream ${path} returned 401`, key)
  }
  return resp
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * GET cloud's instance list scoped to the cloud workspace the local
 * SHOGO_API_KEY is bound to. Returns `[]` if federation is off, no
 * cloud workspace is linked, or the upstream rejects.
 *
 * The `_localWorkspaceId` argument is accepted for parity with the
 * route handler signature but is intentionally NOT forwarded: cloud
 * uses Better Auth memberships keyed by cloud workspace IDs, which
 * don't match the local DB's IDs. Forwarding the local id would
 * always 403 on the cloud's `member.findFirst` check.
 *
 * Cache is populated for each id so subsequent `lookupCloudInstance`
 * calls are free.
 */
export async function listCloudInstancesForWorkspace(
  _localWorkspaceId: string,
  opts: { ownerScope?: boolean } = {},
): Promise<CloudInstance[]> {
  if (!(await isFederatedEnabled())) return []

  const cloudWorkspaceId = await getUpstreamWorkspaceId()
  if (!cloudWorkspaceId && !opts.ownerScope) return []

  // Settings → Remote control asks for every machine the signed-in user
  // registered, not only the ones filed under the workspace the local API is
  // signed in to; the cloud endpoint answers that with `?scope=owner`.
  const search = opts.ownerScope
    ? '?scope=owner'
    : `?workspaceId=${encodeURIComponent(cloudWorkspaceId as string)}`

  try {
    const resp = await fetchUpstream(
      '/api/instances',
      { method: 'GET', search },
    )
    if (!resp.ok) return []
    const body = (await resp.json().catch(() => null)) as { instances?: CloudInstance[] } | null
    const list = body?.instances ?? []
    for (const inst of list) {
      if (inst?.id) cacheSet(inst.id, inst)
    }
    return list
  } catch {
    return []
  }
}

/**
 * Look up a single instance on cloud. Cached for 60s; 401/404 evict the
 * entry immediately so a re-link or a worker reconnect is reflected in
 * the next call.
 */
export async function lookupCloudInstance(id: string): Promise<CloudInstance | null> {
  if (!(await isFederatedEnabled())) return null

  const cached = cacheGet(id)
  if (cached !== undefined) return cached

  try {
    const resp = await fetchUpstream(`/api/instances/${encodeURIComponent(id)}`, { method: 'GET' })
    if (resp.status === 404 || resp.status === 401) {
      cacheSet(id, null)
      return null
    }
    if (!resp.ok) return null
    const body = (await resp.json().catch(() => null)) as CloudInstance | null
    cacheSet(id, body)
    return body
  } catch {
    return null
  }
}

/** Invalidate the cache for a single instance — useful when a write
 *  endpoint succeeds and the next read should bypass the TTL. */
export function invalidateCloudInstance(id: string): void {
  instanceCache.delete(id)
}

// ─── Cloud project listing ──────────────────────────────────────────────────

export interface CloudProject {
  id: string
  name?: string
  workspaceId?: string
  status?: string
  updatedAt?: string | null
  createdAt?: string | null
  thumbnailUrl?: string | null
  [k: string]: unknown
}

/**
 * GET the cloud's project list scoped to the cloud workspace the local
 * SHOGO_API_KEY is bound to. Returns `[]` when federation is off, no cloud
 * workspace is linked, or the upstream rejects/errors.
 *
 * The cloud's project-list CRUD route answers with `{ ok, items }` (see
 * `packages/domain-stores/src/project.collection.ts`); we tolerate the older
 * `{ projects }` shape and a bare array too so a backend skew can't blank the
 * desktop's cloud-project picker.
 */
export async function listCloudProjectsForWorkspace(): Promise<CloudProject[]> {
  if (!(await isFederatedEnabled())) return []

  const cloudWorkspaceId = await getUpstreamWorkspaceId()
  const search = cloudWorkspaceId ? `?workspaceId=${encodeURIComponent(cloudWorkspaceId)}` : ''

  try {
    const resp = await fetchUpstream('/api/projects', { method: 'GET', search })
    if (!resp.ok) return []
    const body = (await resp.json().catch(() => null)) as
      | { items?: CloudProject[]; projects?: CloudProject[] }
      | CloudProject[]
      | null
    if (!body) return []
    const list = Array.isArray(body) ? body : body.items ?? body.projects ?? []
    return list.filter((p): p is CloudProject => !!p && typeof (p as CloudProject).id === 'string')
  } catch {
    return []
  }
}

// ─── Visible-models passthrough ─────────────────────────────────────────────

const VISIBLE_MODELS_TTL_MS = 30 * 60_000

export interface CloudVisibleModels {
  catalogIds: string[] | null
  openrouterModels: unknown[]
  /** Catalog models already resolved by the cloud against its own catalog,
   *  so the local picker can render entries this build doesn't ship. */
  catalogModels?: unknown[]
}

let cachedVisibleModels: { value: CloudVisibleModels; expiresAt: number } | null = null

export interface CloudAgentModelEntry {
  id: string
  provider?: string
  upstream?: string
}

export interface CloudAgentModelDefaults {
  basic: string
  advanced: string
  defaultMode: string | null
  autoTiers: {
    economy: CloudAgentModelEntry
    standard: CloudAgentModelEntry
    premium: CloudAgentModelEntry
  }
  /** Absent when the connected cloud predates the summarizer setting. */
  summarizer?: CloudAgentModelEntry
  hasAdvancedModelAccess: boolean
  deepseekModelIds?: string[]
}

/** Test-only: drop the visible-models cache. */
export function _resetVisibleModelsCache(): void {
  cachedVisibleModels = null
}

/** Test-only: drop the cloud agent-model defaults cache. */
export function _resetAgentModelDefaultsCache(): void {
  cachedAgentModelDefaults = null
}

/**
 * Pull the connected cloud's resolved visible-models config so a
 * cloud-connected desktop reflects what a cloud super-admin curated under
 * "Available Models". Returns `null` when cloud sourcing does not apply
 * (not local mode, no credential, or BYOK / local-LLM AI mode) or when the
 * upstream is unreachable — the caller should then fall back to the local
 * DB read.
 *
 * The gate mirrors `isShogoCloudForwarding()` in lib/cloud-forwarding.ts: only
 * source the catalog from cloud when AI traffic is actually routed there.
 *
 * Successful reads are cached for 30 minutes; failures are not cached, so a
 * transient outage doesn't pin an empty picker for the full TTL.
 *
 * Always requests the upstream's `includeLive=true` superset (chat models +
 * Live/realtime models) regardless of what this call site needs — the single
 * cache entry is shared by every local caller, and `resolvePlatformVisibleModelsForRequest`
 * already re-filters `kind === 'live'` entries back out for callers that
 * didn't ask for them (see its `.filter((entry) => options.includeLive ||
 * entry.kind !== 'live')`). Without this, a cloud-connected desktop could
 * never resolve a Live model as visible: the upstream's default (no query
 * param) response — the one a browser chat picker consumes — never includes
 * `kind: 'live'` entries, and no amount of local-side filtering can recover
 * data the fetch never received in the first place.
 */
export async function fetchCloudVisibleModels(): Promise<CloudVisibleModels | null> {
  if (!isLocalMode()) return null
  const aiMode = process.env.AI_MODE
  if (aiMode === 'api-keys' || aiMode === 'local-llm') return null
  const key = await getUpstreamCredential()
  if (!key) return null

  const now = Date.now()
  if (cachedVisibleModels && cachedVisibleModels.expiresAt > now) {
    return cachedVisibleModels.value
  }

  let value: CloudVisibleModels | null = null
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4_000)
    try {
      const resp = await fetchUpstream('/api/platform/visible-models?includeLive=true', {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      if (resp.ok) {
        const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
        if (body && typeof body === 'object') {
          value = {
            catalogIds: Array.isArray(body.catalogIds)
              ? (body.catalogIds as unknown[]).filter((x): x is string => typeof x === 'string')
              : null,
            openrouterModels: Array.isArray(body.openrouterModels) ? (body.openrouterModels as unknown[]) : [],
            catalogModels: Array.isArray(body.catalogModels) ? (body.catalogModels as unknown[]) : undefined,
          }
        }
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    value = null
  }

  if (value) {
    cachedVisibleModels = { value, expiresAt: now + VISIBLE_MODELS_TTL_MS }
  }
  return value
}

/**
 * Pull the connected cloud's entitlement-aware agent model defaults.
 *
 * This is intentionally separate from visible-models: the visible catalog is
 * not sufficient to determine whether a model is usable by this workspace's
 * plan, and Auto needs the cloud's configured tier map rather than the local
 * package defaults.
 */
export async function fetchCloudAgentModelDefaults(): Promise<CloudAgentModelDefaults | null> {
  if (!isLocalMode()) return null
  const aiMode = process.env.AI_MODE
  if (aiMode === 'api-keys' || aiMode === 'local-llm') return null
  const key = await getUpstreamCredential()
  if (!key) return null

  const now = Date.now()
  if (cachedAgentModelDefaults && cachedAgentModelDefaults.expiresAt > now) {
    return cachedAgentModelDefaults.value
  }

  let value: CloudAgentModelDefaults | null = null
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4_000)
    try {
      const resp = await fetchUpstream('/api/platform/agent-model-defaults', {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      if (resp.ok) {
        const body = await resp.json().catch(() => null) as any
        const tiers = body?.autoTiers
        const validEntry = (entry: any): entry is CloudAgentModelEntry =>
          !!entry && typeof entry.id === 'string' && entry.id.trim().length > 0
        if (
          body &&
          typeof body.basic === 'string' &&
          typeof body.advanced === 'string' &&
          validEntry(tiers?.economy) &&
          validEntry(tiers?.standard) &&
          validEntry(tiers?.premium)
        ) {
          value = {
            basic: body.basic,
            advanced: body.advanced,
            defaultMode: typeof body.defaultMode === 'string' ? body.defaultMode : null,
            autoTiers: {
              economy: tiers.economy,
              standard: tiers.standard,
              premium: tiers.premium,
            },
            ...(validEntry(body.summarizer) ? { summarizer: body.summarizer } : {}),
            hasAdvancedModelAccess: body.hasAdvancedModelAccess === true,
          }
        }
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    value = null
  }

  if (value) {
    cachedAgentModelDefaults = { value, expiresAt: now + AGENT_MODEL_DEFAULTS_TTL_MS }
  }
  return value
}

export interface ForwardOptions {
  /** Override the upstream path. Defaults to `c.req.path`. */
  path?: string
  /** Override the upstream querystring (including leading `?`). Defaults
   *  to whatever the client sent. */
  search?: string
  /** Use this cloud key instead of the primary one (per-workspace keys). */
  apiKey?: string
  /** Aborts the upstream request, e.g. when the client disconnects. */
  signal?: AbortSignal
  /** Send this body instead of the client's. */
  body?: BodyInit
}

/**
 * Forward the current Hono request to the configured cloud upstream.
 * Returns the raw fetch `Response` so callers can either:
 *   - `await resp.text()` / `await resp.json()` for buffered responses, or
 *   - pipe `resp.body` back to the client untouched for SSE/streams.
 *
 * Path/search default to the original request's. Method, body, and the
 * allow-listed subset of headers are forwarded. `Authorization` is set
 * to the local-mode cloud credential; cookie/host are dropped.
 */
export async function forwardToUpstream(
  c: Context,
  opts: ForwardOptions = {},
): Promise<Response> {
  const url = new URL(c.req.url)
  const path = opts.path ?? url.pathname
  const search = opts.search ?? url.search

  const method = c.req.method
  const hasBody = method !== 'GET' && method !== 'HEAD'

  const fwdHeaders = new Headers()
  c.req.raw.headers.forEach((value, name) => {
    if (isAllowedHeader(name)) fwdHeaders.set(name, value)
  })

  let body: BodyInit | undefined
  if (hasBody) {
    // Read raw bytes so JSON and binary streams both round-trip; cloud
    // will reparse using `content-type`.
    body = opts.body ?? (await c.req.raw.arrayBuffer())
  }

  return fetchUpstream(path, {
    method,
    headers: fwdHeaders,
    body,
    search,
    apiKey: opts.apiKey,
    signal: opts.signal,
  })
}

/**
 * Copy upstream response headers we want to surface back to the client.
 * Strips hop-by-hop headers that would confuse the framework or the
 * browser when re-emitted from the local API.
 */
const RESPONSE_HEADER_DENYLIST = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
])

export function copyResponseHeaders(resp: Response): Record<string, string> {
  const out: Record<string, string> = {}
  resp.headers.forEach((value, name) => {
    if (RESPONSE_HEADER_DENYLIST.has(name.toLowerCase())) return
    out[name] = value
  })
  return out
}
