// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Composio Integration Service
 *
 * Manages Composio sessions for per-user OAuth-based tool integrations.
 * Uses the Composio SDK directly for tool execution and auth management
 * (no MCP intermediary). Only COMPOSIO_API_KEY is required -- Composio
 * provides managed OAuth credentials for all toolkits by default.
 * Optional auth config env vars enable white-labeling.
 */

import { Composio } from '@composio/core'
import type { AgentTool, AgentToolResult } from '@mariozechner/pi-agent-core'
import { access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, resolve, sep } from 'node:path'
import type { MCPClientManager } from './mcp-client'
import { fetchComposioToolSchemas, type ComposioToolSchema } from './composio-auto-bind'
import { smartTruncateJson } from './response-transforms'
import { currentCredentialScope } from './credential-scope'
import { composioToolOp } from './integration-credentials'
import { isZernioSocialToolkit, refreshExpiredProxyToken } from '@shogo/shared-runtime'

/**
 * Whether Composio OAuth connections are scoped to the workspace
 * (`'workspace'`: one auth per toolkit shared across every project) or the
 * project (`'project'`: each project has its own isolated set of connections).
 * Mirrors the `Workspace.composioScope` column in `prisma/schema.prisma`.
 */
export type ComposioScope = 'workspace' | 'project'

/** Stored composio user ID for SDK auth and tool execution scoping */
let storedComposioUserId: string | null = null

/**
 * Project-scoped fallback ID. Populated when the active scope is
 * `'workspace'` so that a workspace flipped from project scope keeps
 * resolving its previously-OAuth'd project-scoped connections without
 * requiring re-auth. Never used for *writes* — the asymmetric fallback
 * means a project-scoped session never bleeds in workspace IDs.
 */
let storedProjectScopedComposioUserId: string | null = null

/** Legacy composio user ID (shogo_{userId}_{projectId}) for backward-compatible lookups.
 * TODO: Remove after all existing connections have been re-authenticated under the new format. */
let storedLegacyComposioUserId: string | null = null

/** Track registered proxy tool names for dedup across multiple toolkit installs */
const registeredProxyToolNames = new Set<string>()

interface ComposioAuthConfigs {
  [toolkit: string]: string
}

/**
 * In local cloud-forwarding mode the agent-runtime runs against a *synthetic*
 * local identity (e.g. user `local@shogo.local`, workspace "Local User
 * Personal") that does NOT match the cloud user/workspace the `SHOGO_API_KEY`
 * is bound to. Composio connections, however, live on the cloud's Composio
 * account keyed by the cloud identity — the integrations UI forwards
 * "Connect" to the cloud (see `routes/integrations.ts` `shouldForwardToCloud`),
 * so every OAuth connection is created under `shogo_{cloudUser}_{cloudWs}`.
 *
 * If the agent scopes Composio to the local ids it builds
 * `shogo_{localUser}_{localWs}` and never resolves those connections — every
 * auth check falls through to `needs_auth` and every toolkit (Google Docs,
 * Gmail, Slack, …) appears disconnected.
 *
 * The desktop `RuntimeManager` resolves the cloud identity bound to the key
 * and exports it via `COMPOSIO_CLOUD_USER_ID` / `COMPOSIO_CLOUD_WORKSPACE_ID`.
 * When present we prefer them so the agent's Composio user id matches what the
 * cloud (and the UI) use. When absent (self-hosted, BYO-key, tests) we fall
 * back to the caller-supplied ids and behave exactly as before.
 */
function resolveComposioIdentity(
  userId: string,
  workspaceId: string,
): { userId: string; workspaceId: string } {
  return {
    userId: process.env.COMPOSIO_CLOUD_USER_ID || userId,
    workspaceId: process.env.COMPOSIO_CLOUD_WORKSPACE_ID || workspaceId,
  }
}

export interface ComposioToolkitInfo {
  slug: string
  name: string
  logo?: string
}

// ---------------------------------------------------------------------------
// Timing infrastructure
// ---------------------------------------------------------------------------

export interface ComposioTiming {
  operation: string
  durationMs: number
  timestamp: number
}

const timings: ComposioTiming[] = []

export function getComposioTimings(): ComposioTiming[] {
  return [...timings]
}

export function clearComposioTimings(): void {
  timings.length = 0
}

function recordTiming(operation: string, durationMs: number) {
  timings.push({ operation, durationMs, timestamp: Date.now() })
  console.log(`[Composio] [Timing] ${operation}: ${durationMs.toFixed(0)}ms`)
}

// ---------------------------------------------------------------------------
// Toolkit catalog cache (fetched from Composio API)
// ---------------------------------------------------------------------------

let toolkitCache: { items: ComposioToolkitInfo[]; fetchedAt: number } | null = null
const TOOLKIT_CACHE_TTL_MS = 10 * 60 * 1000 // 10 min

/**
 * Fetch all available toolkits from the Composio API catalog.
 * Results are cached for 10 minutes.
 */
export async function getComposioToolkitsCatalog(): Promise<ComposioToolkitInfo[]> {
  const client = getComposioClient()
  if (!client) return []

  if (toolkitCache && Date.now() - toolkitCache.fetchedAt < TOOLKIT_CACHE_TTL_MS) {
    return toolkitCache.items
  }

  try {
    const result = await client.toolkits.get()

    const rawItems: any[] = Array.isArray(result) ? result : (result as any).items || []
    const items: ComposioToolkitInfo[] = rawItems
      .map((t: any) => ({
        slug: t.slug || t.id || '',
        name: t.name || t.slug || '',
        logo: t.logo,
      }))
      // Instagram and TikTok connect through Zernio, not Composio. Dropping
      // them here covers search, find (including its fuzzy "contained" match)
      // and every other consumer of the catalog.
      .filter((t) => !isZernioSocialToolkit(t.slug))

    toolkitCache = { items, fetchedAt: Date.now() }
    console.log(`[Composio] Fetched ${items.length} toolkits from catalog`)
    return items
  } catch (err: any) {
    console.error(`[Composio] Failed to fetch toolkits catalog: ${err.message}`)
    return toolkitCache?.items || []
  }
}

/**
 * Search the Composio toolkit catalog for toolkits matching a query.
 * Uses fuzzy matching on slug and name.
 */
export async function searchComposioToolkits(query: string): Promise<ComposioToolkitInfo[]> {
  const all = await getComposioToolkitsCatalog()
  if (all.length === 0) return []

  const q = query.toLowerCase()
  const words = q.split(/\s+/).filter(w => w.length > 1)

  const scored: Array<{ toolkit: ComposioToolkitInfo; score: number }> = []

  for (const t of all) {
    const haystack = `${t.slug} ${t.name}`.toLowerCase()
    let score = 0
    if (haystack.includes(q)) score += 10
    if (t.slug.toLowerCase() === q || t.name.toLowerCase() === q) score += 20
    for (const w of words) {
      if (haystack.includes(w)) score += 3
    }
    if (score > 0) scored.push({ toolkit: t, score })
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, 10).map(s => s.toolkit)
}

/**
 * Look up a specific Composio toolkit by name/slug.
 * Handles normalization (hyphens, underscores, spaces stripped).
 */
export async function findComposioToolkit(name: string): Promise<ComposioToolkitInfo | null> {
  const all = await getComposioToolkitsCatalog()
  if (all.length === 0) return null

  const normalized = name.toLowerCase().replace(/[-_\s]/g, '')

  const exact = all.find(t => t.slug.toLowerCase() === name.toLowerCase())
  if (exact) return exact

  const norm = all.find(t => t.slug.toLowerCase().replace(/[-_\s]/g, '') === normalized)
  if (norm) return norm

  const contained = all.find(t => {
    const tNorm = t.slug.toLowerCase().replace(/[-_\s]/g, '')
    return tNorm.includes(normalized) || normalized.includes(tNorm)
  })
  return contained || null
}

// ---------------------------------------------------------------------------
// Auth configs (optional white-labeling)
// ---------------------------------------------------------------------------

/**
 * Load optional white-label auth configs from env.
 * When set, OAuth consent screens show your app name instead of "Composio".
 * When empty, Composio's own managed OAuth credentials are used (works fine).
 */
function getAuthConfigs(): ComposioAuthConfigs {
  const configs: ComposioAuthConfigs = {}
  const prefix = 'COMPOSIO_AUTH_CONFIG_'

  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(prefix) && value) {
      const toolkit = key.slice(prefix.length).toLowerCase()
      configs[toolkit] = value
    }
  }

  const legacyMap: Record<string, string[]> = {
    COMPOSIO_GOOGLE_AUTH_CONFIG: ['googlecalendar', 'gmail', 'googledrive'],
    COMPOSIO_SLACK_AUTH_CONFIG: ['slack'],
    COMPOSIO_GITHUB_AUTH_CONFIG: ['github'],
    COMPOSIO_LINEAR_AUTH_CONFIG: ['linear'],
    COMPOSIO_NOTION_AUTH_CONFIG: ['notion'],
  }

  for (const [envKey, toolkits] of Object.entries(legacyMap)) {
    const value = process.env[envKey]
    if (value) {
      for (const tk of toolkits) configs[tk] = value
    }
  }

  return configs
}

// ---------------------------------------------------------------------------
// Client singleton
// ---------------------------------------------------------------------------

let composioClient: Composio | null = null
/** Credentials `composioClient` was built with; a change means it must be rebuilt. */
let composioClientCredentials: string | null = null

/**
 * Directories the SDK is allowed to read local files from during *automatic*
 * file upload (when `dangerouslyAllowAutoUploadDownloadFiles` is on). Passing a
 * value REPLACES the SDK default (`~/.composio/temp`), so we re-add it and add
 * the agent's workspace root — that's where the agent writes the media it then
 * passes to `file_uploadable` tool fields (e.g. YOUTUBE_UPLOAD_VIDEO's
 * `videoFilePath`). `WORKSPACE_DIR` mirrors the resolution in server.ts. The
 * built-in sensitive-path denylist (`.ssh`, `.aws`, `.env`, …) stays on.
 *
 * `/tmp` (and `os.tmpdir()`) are included because agents routinely land files
 * there via `exec` (`ffmpeg`, `curl -o /tmp/…`); without them the SDK rejects
 * the path with `ComposioFileUploadPathNotAllowedError` instead of staging it.
 */
export function getComposioFileUploadDirs(): string[] {
  const workspaceDir = composioWorkspaceDir()
  const home = process.env.HOME
  const dirs = [workspaceDir]
  if (home) dirs.push(`${home}/.composio/temp`)
  const osTmp = tmpdir()
  if (osTmp) dirs.push(osTmp)
  if (!dirs.includes('/tmp')) dirs.push('/tmp')
  return dirs
}

function composioWorkspaceDir(): string {
  return (
    process.env.WORKSPACE_DIR ||
    process.env.AGENT_DIR ||
    process.env.PROJECT_DIR ||
    '/app/workspace'
  )
}

function isPathInsideDir(filePath: string, dir: string): boolean {
  const resolvedFile = resolve(filePath)
  const resolvedDir = resolve(dir)
  return resolvedFile === resolvedDir || resolvedFile.startsWith(resolvedDir + sep)
}

function isAllowedUploadPath(filePath: string): boolean {
  return getComposioFileUploadDirs().some((dir) => isPathInsideDir(filePath, dir))
}

export type FileUploadNormalizeResult =
  | { ok: true; args: Record<string, any> }
  | { ok: false; error: string }

export const FILE_UPLOAD_PARAM_HINT =
  'Provide a local file path (workspace-relative is fine) or an http(s) URL — ' +
  'it is uploaded automatically. Never invent an S3 key.'

const FILE_UPLOAD_PATH_HINT =
  'Pass a path to an existing local file, or an http(s) URL (not a guessed S3 key).'

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

/**
 * Recover the path/URL the model meant from a `file_uploadable` argument.
 *
 * Returns `undefined` when the value should be forwarded untouched.
 *
 * Post-schema-collapse the model sends a plain string. The object branch is a
 * safety net for sessions whose tool schemas predate the collapse: those saw
 * the raw `{ name, mimetype, s3key }` shape and stuffed a path or URL into
 * `s3key`. A genuine pre-staged descriptor (from an upstream Composio download
 * action) also arrives as that shape, so only clearly path- or URL-like keys
 * are unwrapped — anything opaque is assumed to be a real key and left alone.
 */
function unwrapFileUploadValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw || undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const s3key = (raw as Record<string, unknown>).s3key
  if (typeof s3key !== 'string' || !s3key) return undefined
  const pathLike =
    s3key.startsWith('/') || s3key.startsWith('./') || s3key.startsWith('../')
  if (pathLike || /^[a-z][a-z0-9+.-]*:\/\//i.test(s3key)) return s3key
  return undefined
}

/**
 * Resolve `file_uploadable` args into values the SDK's auto-upload can stage.
 *
 * Relative paths are rebased onto the workspace — the SDK resolves them
 * against `process.cwd()`, which is not the agent's workspace. Absolute paths
 * must exist and land under an allowed upload dir. http(s) URLs are left as-is
 * for the SDK to fetch: its downloader caps response size, disables redirects
 * and sets connect/read timeouts, none of which a bare `fetch` here would do.
 * Anything else (missing file, non-http scheme, path outside the allowed dirs)
 * fails with an actionable error rather than being forwarded as a fake s3key.
 */
export async function normalizeFileUploadableArgs(
  args: Record<string, any>,
  fields: string[],
): Promise<FileUploadNormalizeResult> {
  if (fields.length === 0) return { ok: true, args }
  const out = { ...args }
  const workspaceDir = composioWorkspaceDir()

  for (const field of fields) {
    const value = unwrapFileUploadValue(out[field])
    if (value === undefined) continue

    if (isHttpUrl(value)) {
      out[field] = value
      continue
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      return {
        ok: false,
        error: `File field "${field}" is a URL that cannot be uploaded (${value}). ${FILE_UPLOAD_PATH_HINT}`,
      }
    }

    const resolved = isAbsolute(value) ? resolve(value) : resolve(workspaceDir, value)
    try {
      await access(resolved)
    } catch {
      return {
        ok: false,
        error: `File field "${field}" does not exist at ${resolved}. ${FILE_UPLOAD_PATH_HINT}`,
      }
    }
    if (!isAllowedUploadPath(resolved)) {
      return {
        ok: false,
        error: `File field "${field}" at ${resolved} is outside the workspace and temp dirs. Copy it into the workspace first. ${FILE_UPLOAD_PATH_HINT}`,
      }
    }
    out[field] = resolved
  }
  return { ok: true, args: out }
}

function getComposioClient(): Composio | null {
  const apiKey = process.env.COMPOSIO_API_KEY
  const proxyUrl = process.env.TOOLS_PROXY_URL
  const proxyToken = process.env.AI_PROXY_TOKEN

  // The SDK captures its key at construction, but AI_PROXY_TOKEN lives 7 days
  // and is rotated in `process.env`. Reusing a client across a rotation makes
  // every integration call 401 once the original token expires.
  const credentials = apiKey
    ? JSON.stringify(['direct', apiKey])
    : proxyUrl && proxyToken
      ? JSON.stringify(['proxy', proxyUrl, proxyToken])
      : null
  if (composioClient && (credentials === null || credentials === composioClientCredentials)) {
    return composioClient
  }

  // Resolve tools/execution against the latest toolkit version. Under SDK 0.6.x
  // (API v3) the default was the base pinned version `00000000_00`, which only
  // contains a toolkit's initial-release tools — so newer slugs 404'd at execute
  // ("Tool X not found" / "Unable to retrieve tool with slug"). SDK 0.10 + API
  // v3.1 default to `latest`; we pin it explicitly so the behavior is obvious.
  //
  // `dangerouslyAllowAutoUploadDownloadFiles` re-enables automatic staging of
  // local files for `file_uploadable` tool fields. SDK 0.6.5 did this by
  // default; SDK 0.10 turns it OFF by default, so a raw local path was forwarded
  // as-is and Composio's backend mis-read it as an existing `s3key`, failing with
  // "Failed to download file with s3key '…': storage returned HTTP 404" (broke
  // YOUTUBE_UPLOAD_VIDEO / YOUTUBE_MULTIPART_UPLOAD_VIDEO post-upgrade).
  if (apiKey) {
    composioClient = new Composio({
      apiKey,
      toolkitVersions: 'latest',
      dangerouslyAllowAutoUploadDownloadFiles: true,
      fileUploadDirs: getComposioFileUploadDirs(),
    })
    composioClientCredentials = credentials
    console.log('[Composio] Client initialized (direct)')
    return composioClient
  }

  if (proxyUrl && proxyToken) {
    composioClient = new Composio({
      apiKey: proxyToken,
      baseURL: `${proxyUrl}/composio`,
      toolkitVersions: 'latest',
      dangerouslyAllowAutoUploadDownloadFiles: true,
      fileUploadDirs: getComposioFileUploadDirs(),
    })
    composioClientCredentials = credentials
    console.log('[Composio] Client initialized (via proxy)')
    return composioClient
  }

  console.log('[Composio] No COMPOSIO_API_KEY or proxy config, Composio integration disabled')
  return null
}

// ---------------------------------------------------------------------------
// SDK-based session init (replaces MCP connection)
// ---------------------------------------------------------------------------

/**
 * Initialize a Composio session for a given user/project.
 * Creates the session via SDK (registers user with Composio) and stores the
 * user ID for tool execution scoping. No MCP transport is used.
 *
 * `scope` controls which user-id format the session uses for primary
 * tool execution + auth checks:
 *   - `'workspace'` (default for new workspaces): connections are shared
 *     across every project in the workspace.
 *   - `'project'`: connections live only on this project.
 *
 * For backward compatibility, when `scope === 'workspace'` we ALSO record
 * the project-scoped + legacy IDs in `storedProjectScopedComposioUserId`
 * and `storedLegacyComposioUserId`. The asymmetric fallback in
 * `checkComposioAuth` means a workspace-scoped lookup will still resolve
 * connections that were originally OAuth'd under the project-scoped
 * format. Project-scoped lookups deliberately never inherit
 * workspace-scoped connections (preserves the isolation guarantee).
 */
export async function initComposioSession(
  userId: string,
  workspaceId: string,
  projectId: string,
  scope: ComposioScope = 'project',
): Promise<boolean> {
  const { userId: effectiveUserId, workspaceId: effectiveWorkspaceId } =
    resolveComposioIdentity(userId, workspaceId)
  const composioUserId = scope === 'workspace'
    ? `shogo_${effectiveUserId}_${effectiveWorkspaceId}`
    : `shogo_${effectiveUserId}_${effectiveWorkspaceId}_${projectId}`

  if (storedComposioUserId === composioUserId) return true

  const client = getComposioClient()
  if (!client) return false

  const authConfigs = getAuthConfigs()
  const hasCustomAuth = Object.keys(authConfigs).length > 0

  try {
    const t0 = performance.now()
    const switching = storedComposioUserId && storedComposioUserId !== composioUserId
    if (switching) {
      console.log(`[Composio] Switching session from "${storedComposioUserId}" to "${composioUserId}" (scope=${scope})`)
    }
    console.log(`[Composio] Creating session for user "${composioUserId}" (scope=${scope})${hasCustomAuth ? ' (with custom auth configs)' : ' (using Composio managed auth)'}...`)
    const sessionOpts = hasCustomAuth ? { authConfigs } : undefined
    await client.create(composioUserId, sessionOpts)

    storedComposioUserId = composioUserId
    storedProjectScopedComposioUserId = scope === 'workspace'
      ? `shogo_${effectiveUserId}_${effectiveWorkspaceId}_${projectId}`
      : null
    // TODO: Remove legacy ID tracking after migration period
    storedLegacyComposioUserId = `shogo_${effectiveUserId}_${projectId}`
    const elapsed = performance.now() - t0
    recordTiming('session init', elapsed)
    console.log(`[Composio] Session initialized for user "${composioUserId}"`)
    return true
  } catch (err: any) {
    console.error(`[Composio] Failed to init session: ${err.message}`)
    return false
  }
}

/**
 * Reset the Composio session state. Clears stored user ID and proxy tools.
 */
export function resetComposioSession(): void {
  storedComposioUserId = null
  storedProjectScopedComposioUserId = null
  storedLegacyComposioUserId = null
  registeredProxyToolNames.clear()
  console.log('[Composio] Session reset')
}

/**
 * Check if a Composio session has been initialized.
 */
export function isComposioInitialized(): boolean {
  return storedComposioUserId !== null
}

/**
 * Check if Composio integration is configured (direct key or proxy).
 */
export function isComposioEnabled(): boolean {
  return !!process.env.COMPOSIO_API_KEY ||
    !!(process.env.TOOLS_PROXY_URL && process.env.AI_PROXY_TOKEN)
}

/**
 * Get the Composio client for direct API calls.
 * Returns null if COMPOSIO_API_KEY is not configured.
 */
export function getComposio(): Composio | null {
  return getComposioClient()
}

/**
 * Build the composio user ID from Shogo user/workspace/project IDs.
 *
 * The default scope is `'project'` — this preserves the historical
 * behavior for any code path that pre-dates the workspace-scope rollout
 * and hasn't been updated to read `workspace.composioScope`. Newer
 * callers should pass the workspace's setting explicitly.
 */
export function buildComposioUserId(
  userId: string,
  workspaceId: string,
  projectId: string,
  scope: ComposioScope = 'project',
): string {
  const { userId: effectiveUserId, workspaceId: effectiveWorkspaceId } =
    resolveComposioIdentity(userId, workspaceId)
  return scope === 'workspace'
    ? `shogo_${effectiveUserId}_${effectiveWorkspaceId}`
    : `shogo_${effectiveUserId}_${effectiveWorkspaceId}_${projectId}`
}

/**
 * Build the legacy composio user ID format (pre-workspace era).
 * TODO: Remove after all existing connections have been re-authenticated under the new format.
 */
export function buildLegacyComposioUserId(userId: string, projectId: string): string {
  return `shogo_${userId}_${projectId}`
}

// ---------------------------------------------------------------------------
// Proxy tool registration
// ---------------------------------------------------------------------------

// Distinguish failure classes so the agent reacts correctly instead of
// retrying blindly or surfacing an opaque error:
//   proxy_auth -> Shogo's own tools-proxy token was refused; the user's connection is fine
//   rate_limit -> provider throttling -> wait, then retry
//   auth       -> OAuth session expired/invalid -> reconnect
//   permission -> connected but missing scope (e.g. YouTube 403) -> reconnect w/ scope
//   notfound   -> resource id wrong OR slug not in catalog -> verify id / discover slug
//   unstaged_file -> file param forwarded unstaged as a fake s3key -> pass a path/URL
//   validation -> bad arguments (e.g. token passed as channel id) -> fix args
const COMPOSIO_AUTH_PATTERNS = [
  'not_authed', 'invalid_auth', 'token expired', 'refresh token',
  'invalid_grant', 'revoked', 'auth_expired', 'oauth', '401',
  'unauthorized', 'authentication failed', 'credentials',
  // Shopify and similar store APIs say "invalid token" / "invalid api key"
  // rather than a generic 401.
  'invalid token', 'invalid api key',
]
const COMPOSIO_PERMISSION_PATTERNS = [
  'forbidden', '403', 'access denied', 'not properly authorized',
  'insufficient scope', 'insufficient permission', 'permission denied',
]
const COMPOSIO_UNSTAGED_FILE_PATTERNS = [
  'failed to download file with s3key',
  'download file with s3key',
]
const COMPOSIO_NOTFOUND_PATTERNS = [
  '404', 'not found', 'unable to retrieve tool', 'tool not found',
  'toolnotfound', 'does not exist',
]
const COMPOSIO_VALIDATION_PATTERNS = [
  'validation failed', 'invalid request data', 'must have required',
  'required propert', 'value error', 'invalid arguments', 'invalid value',
  'invalid format',
]
// The integration was never connected for this user/toolkit (distinct from an
// expired OAuth session). Composio returns ActionExecute_ConnectedAccountNotFound.
const COMPOSIO_NOTCONNECTED_PATTERNS = [
  'no connected account', 'connectedaccountnotfound', 'no active connection',
  'connect your', 'connect the', 'initiate_connection',
]

type ComposioErrorKind = 'proxy_auth' | 'rate_limit' | 'auth' | 'permission' | 'notfound' | 'validation' | 'notconnected' | 'unstaged_file' | 'unknown'

/**
 * The Composio SDK (>=0.6) throws ComposioToolExecutionError on failure with a
 * GENERIC top-level message ("Error executing the tool X"). The actionable cause
 * (ConnectedAccountNotFound, 401/403, validation detail, suggested_fix) lives in
 * err.cause.message / err.cause.error. Surface the deepest signal so the agent
 * can self-correct instead of seeing an opaque error. Verified against live
 * Composio responses (GITHUB_LIST_COMMITS w/o connected account -> code 1810).
 */
export function extractComposioErrorDetail(err: unknown): string {
  if (err == null) return ''
  if (typeof err === 'string') return err
  const e = err as any
  const parts: string[] = []
  const push = (v: unknown) => { if (typeof v === 'string' && v) parts.push(v) }
  const fromBody = (body: any) => {
    const inner = body?.error ?? body
    push(inner?.slug)
    push(inner?.message)
    push(inner?.suggested_fix)
  }
  // Top-level message (generic but harmless to include).
  push(e?.message)
  // SDK wraps the HTTP error in .cause; the body is on cause.error / cause.message.
  const cause = e?.cause
  if (cause) {
    push(cause?.message)
    fromBody(cause?.error)
  }
  // Some shapes expose the parsed body directly.
  fromBody(e?.error)
  fromBody(e?.response?.data)
  return parts.join(' | ')
}

interface ComposioErrorClass {
  kind: ComposioErrorKind
  authExpired?: boolean
  needsScope?: boolean
  needsArgFix?: boolean
  /** Auth, missing scope, or no connection: the UI can show a reconnect card. */
  needsReconnect?: boolean
  hint?: string
}

const META_PERMISSION_HINT =
  'The Meta connection works, but Meta refused this action for the connected identity. Do not ask the user to reconnect. Tell them which permission or asset access the error names so they can grant it in Meta Business settings. Do not repeat the call unchanged.'

/**
 * Meta's Graph API types nearly every failure as `OAuthException`, including a
 * misspelled field name, so the type says nothing about the login. Only the
 * numeric code does: https://developers.facebook.com/docs/graph-api/guides/error-handling
 */
function classifyMetaGraphError(raw: string): ComposioErrorClass | null {
  if (!/oauthexception/i.test(raw)) return null
  const match = raw.match(/\\?"code\\?"\s*:\s*(\d+)/) ?? raw.match(/\(#(\d+)\)/)
  if (!match) return null
  const code = Number(match[1])
  if (code === 190 || code === 102) {
    return {
      kind: 'auth',
      authExpired: true,
      needsReconnect: true,
      hint: 'Meta no longer accepts this access token. Ask the user to reconnect the integration, then retry.',
    }
  }
  if (code === 3 || code === 10 || (code >= 200 && code <= 299) || (code === 100 && /missing permission/i.test(raw))) {
    return { kind: 'permission', needsScope: true, hint: META_PERMISSION_HINT }
  }
  if (code === 4 || code === 17 || code === 32 || code === 613 || (code >= 80000 && code <= 80014)) {
    return {
      kind: 'rate_limit',
      hint: 'Meta is rate limiting this account. Wait before retrying. The connection is fine; do not ask the user to reconnect.',
    }
  }
  if (code === 100) {
    return {
      kind: 'validation',
      needsArgFix: true,
      hint: 'Meta rejected an argument, field or object id. Fix the one named in the error and retry. The connection is fine; do not ask the user to reconnect.',
    }
  }
  return {
    kind: 'unknown',
    hint: 'Meta returned an error that is not about the login. Do not ask the user to reconnect because of it.',
  }
}

export function classifyComposioError(raw: string): ComposioErrorClass {
  const l = (raw || '').toLowerCase()
  // Our tools proxy refusing the runtime's own token. Checked first because the
  // text also reads as an expired login, and reconnecting cannot fix it.
  if (l.includes('proxy token')) {
    return {
      kind: 'proxy_auth',
      hint: "Shogo's internal integration token was refused. The user's connection is not the problem: do not ask them to reconnect. Retry shortly; if it keeps failing, report it as a Shogo problem.",
    }
  }
  const meta = classifyMetaGraphError(raw || '')
  if (meta) return meta
  // Bare numeric patterns (HTTP codes) must match on word boundaries — otherwise
  // '401' spuriously matches inside an error code like 2401. Verified: a live
  // Tool_ToolNotFound 404 payload carries "code":2401 and was misclassified auth.
  const matches = (p: string) =>
    /^\d+$/.test(p) ? new RegExp(`\\b${p}\\b`).test(l) : l.includes(p)
  const has = (pats: string[]) => pats.some(matches)
  // Most-specific first: validation/not-found before the broad auth keywords.
  if (has(COMPOSIO_VALIDATION_PATTERNS)) {
    return {
      kind: 'validation',
      needsArgFix: true,
      hint: "Arguments were rejected. Re-read this tool's required parameters and retry with corrected arguments — never pass an OAuth token, API key, or a guessed value where a resource id/handle is expected.",
    }
  }
  if (has(COMPOSIO_NOTCONNECTED_PATTERNS)) {
    return {
      kind: 'notconnected',
      authExpired: true,
      needsReconnect: true,
      hint: 'This integration is not connected for the user yet. Initiate the connection flow (connect / COMPOSIO_INITIATE_CONNECTION) for this toolkit and wait for the user to authorize, then retry. Do not repeat the call until the account is connected.',
    }
  }
  if (has(COMPOSIO_AUTH_PATTERNS)) {
    return {
      kind: 'auth',
      authExpired: true,
      needsReconnect: true,
      hint: "The integration's OAuth session is expired or invalid. Ask the user to reconnect the integration, then retry.",
    }
  }
  if (has(COMPOSIO_PERMISSION_PATTERNS)) {
    return {
      kind: 'permission',
      needsScope: true,
      needsReconnect: true,
      hint: 'The integration is connected but lacks the scope/permission for this action. Ask the user to reconnect granting the required scope (e.g. repo for GitHub, youtube.* for YouTube), then retry. Do not repeat the call unchanged.',
    }
  }
  if (has(COMPOSIO_UNSTAGED_FILE_PATTERNS)) {
    return {
      kind: 'unstaged_file',
      hint: 'The file was never uploaded to Composio storage, so the key does not resolve. Pass a path to an existing local file, or an http(s) URL, and let it be uploaded. Do not retry with a different key.',
    }
  }
  if (has(COMPOSIO_NOTFOUND_PATTERNS)) {
    return {
      kind: 'notfound',
      hint: 'The target resource was not found, or the tool slug is not available. Verify the id/handle (do not guess ids), or use search_integrations/connect to find the correct tool. Do not repeat the same call unchanged.',
    }
  }
  return { kind: 'unknown' }
}

/** Build the structured error payload the agent sees, optionally enriched
 *  with the valid bound slugs for this toolkit (helps the agent self-correct
 *  when it invents or mis-types a slug). */
function buildComposioErrorResult(errMsg: string, slug: string) {
  const c = classifyComposioError(errMsg)
  let hint = c.hint
  if (c.kind === 'notfound' && /retrieve tool with slug|tool .*not found|not found/i.test(errMsg)) {
    const prefix = `${slug.split('_')[0]}_`
    const available = [...registeredProxyToolNames].filter(n => n.startsWith(prefix)).slice(0, 40)
    if (available.length > 0) {
      hint = `${hint ?? ''} Valid bound tools for this integration: ${available.join(', ')}.`.trim()
    }
  }
  const socialIdHint = socialResourceHint(slug)
  if (c.kind === 'notfound' && socialIdHint) {
    hint = `${hint ?? ''} ${socialIdHint}`.trim()
  }
  return {
    error: errMsg,
    errorKind: c.kind,
    ...(c.authExpired && { authExpired: true }),
    ...(c.needsScope && { needsScope: true }),
    ...(c.needsReconnect && { needs_reconnect: true }),
    ...(c.needsArgFix && { needsArgFix: true }),
    ...(hint && { hint }),
  }
}

/**
 * Facebook, Instagram, and YouTube 404s are usually a username, a made-up id,
 * or a stale slug. When property keys are known, only tools that take an id
 * get the hint, and list tools are the source of those ids so they stay quiet.
 */
function socialResourceHint(slug: string, propertyKeys?: string[]): string | null {
  const upper = slug.toUpperCase()
  if (upper.includes('_LIST_')) return null
  const keys = propertyKeys?.map(k => k.toLowerCase())
  const takesId = (re: RegExp) => !keys || keys.some(k => re.test(k))
  if ((upper.startsWith('FACEBOOK_') || upper.startsWith('INSTAGRAM_')) && takesId(/page_?id|ig_user|account_?id/)) {
    return 'page_id must be the numeric page id from the list-pages tool (FACEBOOK_LIST_MANAGED_PAGES, or the Instagram accounts list). Do not pass a username, @handle, or an invented id.'
  }
  if (upper.startsWith('YOUTUBE_') && takesId(/channel_?id|video_?id|playlist_?id/)) {
    return 'Pass a channel or video id returned by a list tool such as YOUTUBE_LIST_CHANNEL_VIDEOS. Do not invent ids. For uploads use YOUTUBE_MULTIPART_UPLOAD_VIDEO; YOUTUBE_UPLOAD_VIDEO is unavailable.'
  }
  return null
}

function textResult(data: any): AgentToolResult<any> {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    details: data,
  }
}

/**
 * Composio tools the catalog exposes but that are broken upstream — we never
 * bind them, so the agent can't discover or call them.
 *
 * - `YOUTUBE_UPLOAD_VIDEO`: the API accepts the upload and returns a video id,
 *   but its non-resumable media transfer yields a file YouTube cannot process
 *   ("Processing abandoned"). Verified end-to-end against the real SDK for both
 *   a tiny synthetic clip and a proper 720p H.264/AAC file — 3/3 abandoned,
 *   while `YOUTUBE_MULTIPART_UPLOAD_VIDEO` processed successfully every time.
 *   Agents should use `YOUTUBE_MULTIPART_UPLOAD_VIDEO` instead.
 */
const COMPOSIO_BLOCKED_SLUGS = new Set<string>([
  'YOUTUBE_UPLOAD_VIDEO',
])

/**
 * Dynamically register proxy AgentTools for each action in a Composio toolkit.
 * Each proxy tool executes via the Composio SDK directly.
 * Tool names are the raw Composio slugs (e.g. GOOGLECALENDAR_CREATE_EVENT).
 */
export async function registerToolkitProxyTools(
  mcpClientManager: MCPClientManager,
  toolkitSlug: string,
): Promise<{ toolNames: string[]; toolCount: number }> {
  const prefix = `${toolkitSlug.toUpperCase()}_`
  const alreadyRegistered = [...registeredProxyToolNames].filter(n => n.startsWith(prefix))

  // We always re-fetch on (re)connect rather than blindly trusting a prior
  // registration. A registration that partially failed — or that predates the
  // pagination fix and was silently capped at the old 100-tool limit — leaves a
  // non-empty-but-incomplete Set; an early-return would make that gap permanent
  // for the life of the runtime. addProxyTools dedupes by name, so re-running is
  // cheap and self-heals: it appends only the slugs that were missing.
  const schemas = await fetchComposioToolSchemas(toolkitSlug)
  const nonDeprecated = schemas.filter(
    s => !s.is_deprecated && !COMPOSIO_BLOCKED_SLUGS.has(s.slug),
  )

  if (nonDeprecated.length === 0) {
    // Don't discard a prior good registration on a transient empty fetch.
    if (alreadyRegistered.length > 0) {
      console.warn(`[Composio] Empty fetch for "${toolkitSlug}"; keeping ${alreadyRegistered.length} already-registered tools`)
      return { toolNames: alreadyRegistered, toolCount: alreadyRegistered.length }
    }
    console.warn(`[Composio] No tools found for toolkit "${toolkitSlug}"`)
    return { toolNames: [], toolCount: 0 }
  }

  const proxyTools: AgentTool[] = nonDeprecated.map(schema => createProxyTool(schema, toolkitSlug))
  mcpClientManager.addProxyTools(toolkitSlug.toLowerCase(), proxyTools)

  const toolNames = proxyTools.map(t => t.name)
  for (const n of toolNames) registeredProxyToolNames.add(n)
  if (alreadyRegistered.length > 0 && toolNames.length > alreadyRegistered.length) {
    console.log(`[Composio] Repaired partial registration for "${toolkitSlug}": ${alreadyRegistered.length} -> ${toolNames.length} proxy tools`)
  } else {
    console.log(`[Composio] Registered ${toolNames.length} proxy tools for "${toolkitSlug}"`)
  }
  return { toolNames, toolCount: toolNames.length }
}

function createProxyTool(schema: ComposioToolSchema, toolkitSlug: string): AgentTool {
  const { Type } = require('@sinclair/typebox')

  let parameters: any = Type.Object({})
  if (schema.input_parameters?.properties) {
    const props: Record<string, any> = {}
    const required = new Set(schema.input_parameters.required || [])
    for (const [key, prop] of Object.entries(schema.input_parameters.properties)) {
      const tb = jsonSchemaPropertyToTypebox(prop)
      props[key] = required.has(key) ? tb : Type.Optional(tb)
    }
    parameters = Type.Object(props)
  }

  // Fields the catalog marks `file_uploadable` (e.g. YOUTUBE_MULTIPART_UPLOAD_VIDEO's
  // `videoFile`). Collapsed to a path string in `parameters` above; normalized
  // to something the SDK can stage before execute.
  const fileUploadableFields = Object.entries(schema.input_parameters?.properties ?? {})
    .filter(([, prop]) => (prop as any)?.file_uploadable === true)
    .map(([key]) => key)

  const baseDescription = schema.description || `Composio tool: ${schema.slug}`
  const idHint = socialResourceHint(schema.slug, Object.keys(schema.input_parameters?.properties ?? {}))
  const description = [
    baseDescription,
    idHint,
    fileUploadableFields.length > 0
      ? `File fields (${fileUploadableFields.join(', ')}): ${FILE_UPLOAD_PARAM_HINT}`
      : '',
  ].filter(Boolean).join(' ')

  return {
    name: schema.slug,
    description,
    label: `composio: ${schema.slug}`,
    parameters,
    credential: {
      provider: `composio:${toolkitSlug.toLowerCase()}`,
      op: composioToolOp(schema.slug, schema.tags),
    },
    execute: async (_toolCallId: string, params: unknown) => {
      let client = getComposioClient()
      const entityId = currentCredentialScope()?.composioEntityId ?? storedComposioUserId
      if (!client || !entityId) {
        return textResult({ error: 'Composio not initialized. Call connect first.' })
      }
      let args = (params && typeof params === 'object') ? { ...(params as Record<string, any>) } : {}

      if (fileUploadableFields.length > 0) {
        const normalized = await normalizeFileUploadableArgs(args, fileUploadableFields)
        if (!normalized.ok) {
          return textResult({
            error: normalized.error,
            errorKind: 'unstaged_file',
            hint: FILE_UPLOAD_PARAM_HINT,
          })
        }
        args = normalized.args
      }

      // A single execute attempt, normalized to a discriminated result so the
      // throw path and the `!successful` path share one classification.
      type Attempt =
        | { ok: true; data: unknown }
        | { ok: false; errMsg: string; kind: ComposioErrorKind }
      const attempt = async (): Promise<Attempt> => {
        try {
          const t0 = performance.now()
          const result = await client!.tools.execute(schema.slug, {
            userId: entityId,
            arguments: args,
            dangerouslySkipVersionCheck: true,
          })
          recordTiming(schema.slug, performance.now() - t0)
          if (!result.successful) {
            const errMsg = extractComposioErrorDetail(result) || result.error || `Tool ${schema.slug} returned an error`
            return { ok: false, errMsg, kind: classifyComposioError(errMsg).kind }
          }
          return { ok: true, data: result.data }
        } catch (err: any) {
          // The SDK throws with a generic top-level message; the real cause
          // (ConnectedAccountNotFound, 401/403, validation) is nested in err.cause.
          const detail = extractComposioErrorDetail(err) || err?.message || 'unknown error'
          const errMsg = `Tool "${schema.slug}" failed: ${detail}`
          return { ok: false, errMsg, kind: classifyComposioError(errMsg).kind }
        }
      }

      // Composio's execute endpoint intermittently returns "tool not found" /
      // "unable to retrieve tool" for valid, catalog-listed-and-connected slugs
      // (confirmed in prod: the same slug succeeds 8-22x and 404s a few times in
      // the same window). Retry once to ride through the transient. Persistent
      // notfound (phantom catalog tools, agent-invented slugs) just fails the
      // second time too and falls through to the classified self-correct hint.
      let res = await attempt()
      // A runtime that slept past the token's expiry still holds the dead one;
      // rotate and retry instead of failing until the next scheduled refresh.
      if (!res.ok && res.kind === 'proxy_auth') {
        await refreshExpiredProxyToken()
        const rebuilt = getComposioClient()
        if (rebuilt && rebuilt !== client) {
          client = rebuilt
          res = await attempt()
        }
      }
      if (!res.ok && res.kind === 'notfound') {
        const rawDelay = process.env.COMPOSIO_NOTFOUND_RETRY_DELAY_MS
        const delayMs = rawDelay != null && rawDelay !== '' && Number.isFinite(Number(rawDelay))
          ? Math.max(0, Number(rawDelay))
          : 500
        await new Promise(r => setTimeout(r, delayMs))
        const retry = await attempt()
        if (retry.ok || retry.kind !== 'notfound') res = retry
      }

      if (!res.ok) {
        const built = buildComposioErrorResult(res.errMsg, schema.slug)
        // Surface the classification in logs so we can track which integrations
        // fail and why (auth vs notconnected vs notfound vs validation) — this
        // is how we measure WS9 against the prod error signatures.
        console.warn(
          `[Composio] ${schema.slug} failed (kind=${built.errorKind}): ${res.errMsg}`,
        )
        await emitReconnectCard(toolkitSlug, built)
        return textResult(built)
      }

      // Configurable so large integration payloads (e.g. Shopify product
      // catalogs) aren't always clipped at the legacy 25k default.
      const MAX_CHARS = Math.max(4000, Number(process.env.COMPOSIO_MAX_RESULT_CHARS) || 25000)
      const { result: raw, truncated } = smartTruncateJson(res.data, MAX_CHARS)

      let annotation = ''
      if (truncated) {
        const slug = schema.slug.toUpperCase()
        const isGoogleDoc = slug.includes('GOOGLEDOCS') || slug.includes('GOOGLE_DOCS')
        const docHint = isGoogleDoc
          ? ` This is a Google Doc: to read the COMPLETE document (including its ending/conclusion), export it via GOOGLEDRIVE_DOWNLOAD_FILE or GOOGLEDRIVE_EXPORT_FILE using the same document id — that returns the full body. Do NOT summarize the document's decision or conclusion from this truncated copy.`
          : ''
        annotation = `\n\n[⚠️ TRUNCATED — this response was cut from ${JSON.stringify(res.data).length} to ${raw.length} chars and is INCOMPLETE. Do not treat it as the whole result or answer as if you have seen the end. To get the full value, re-fetch the source directly: page through with a smaller range, or export/download the underlying file.${docHint} For large datasets, use the skill server pattern: create a Prisma schema in .shogo/server/schema.prisma, ingest the data via a script, then query and display with canvas code.]`
      }

      return textResult(raw + annotation)
    },
  } as AgentTool
}

function jsonSchemaPropertyToTypebox(p: Record<string, any>): any {
  const { Type } = require('@sinclair/typebox')

  // Composio describes `file_uploadable` params with its *storage* shape —
  // `{ type: 'object', required: ['name','mimetype','s3key'] }`. Handing that
  // to a model is unusable: it cannot know an s3key, so it fills the field
  // with a local path, a URL, or an invented key, and the backend then fails
  // with "Failed to download file with s3key '<whatever>': HTTP 404".
  //
  // The SDK's own `tools.get()` collapses these to a single path string
  // (`transformSchema` in FileToolModifier.utils.neutral). We build TypeBox
  // from the raw v3 REST catalog instead of going through `tools.get()`, so
  // the collapse has to happen here too. At execute time the SDK stages the
  // string — local path or http(s) URL — and substitutes the real descriptor;
  // a non-string value is passed through unstaged (`hydrateFiles` returns
  // early unless the value is a string or File), which is the bug above.
  if (p.file_uploadable === true) {
    return Type.String({
      description: [p.description, FILE_UPLOAD_PARAM_HINT].filter(Boolean).join(' '),
    })
  }

  switch (p.type) {
    case 'string':
      return Type.String({ description: p.description })
    case 'number':
    case 'integer':
      return Type.Number({ description: p.description })
    case 'boolean':
      return Type.Boolean({ description: p.description })
    case 'array': {
      const itemSchema = p.items
        ? jsonSchemaPropertyToTypebox(p.items as Record<string, any>)
        : Type.Any()
      return Type.Array(itemSchema, { description: p.description })
    }
    case 'object': {
      if (p.properties) {
        const props: Record<string, any> = {}
        const required = new Set(p.required || [])
        for (const [key, prop] of Object.entries(p.properties as Record<string, any>)) {
          const tb = jsonSchemaPropertyToTypebox(prop)
          props[key] = required.has(key) ? tb : Type.Optional(tb)
        }
        return Type.Object(props, { description: p.description })
      }
      return Type.Any({ description: p.description })
    }
    default:
      return Type.Any({ description: p.description })
  }
}

/**
 * Start a fresh OAuth flow even when an account still looks connected.
 * Expired tokens and missing scopes stay "active" in Composio's list, so a
 * reconnect has to authorize again rather than trust that status.
 */
export async function requestComposioReconnect(
  toolkitSlug: string,
): Promise<{ status: 'active' | 'needs_auth'; authUrl?: string }> {
  return initiateComposioAuth(toolkitSlug)
}

/** Ask the chat UI to show the reconnect card when this failure needs one. */
async function emitReconnectCard(
  toolkitSlug: string,
  result: { needs_reconnect?: boolean; hint?: string; error?: string },
): Promise<void> {
  if (!result.needs_reconnect) return
  const scope = currentCredentialScope()
  const writer = scope?.uiWriter
  if (!writer) return
  const shown = scope?.reconnectCardsShown
  const key = toolkitSlug.toLowerCase()
  if (shown?.has(key)) return
  try {
    const auth = await requestComposioReconnect(toolkitSlug)
    if (!auth.authUrl) return
    shown?.add(key)
    writer.write({
      type: 'data-integration-auth-required',
      data: {
        provider: `composio:${key}`,
        connectUrl: auth.authUrl,
        message: result.hint ?? result.error,
      },
    })
  } catch (err: any) {
    console.warn(`[Composio] Reconnect card for "${toolkitSlug}" failed: ${err?.message ?? err}`)
  }
}

/**
 * Check auth status for a Composio toolkit via the SDK.
 * Lists connected accounts to determine if the user has an active connection,
 * then falls back to initiating a new auth flow if needed.
 */
export async function checkComposioAuth(
  toolkitSlug: string,
): Promise<{ status: 'active' | 'needs_auth'; authUrl?: string }> {
  const client = getComposioClient()
  if (!client || !storedComposioUserId) {
    return { status: 'needs_auth' }
  }

  try {
    // Asymmetric fallback:
    //   * workspace scope ⇒ also try the project-scoped + legacy IDs so
    //     a workspace flipped from project scope still resolves its old
    //     OAuth'd connections without forcing re-auth.
    //   * project scope ⇒ only the primary + legacy IDs; we do NOT
    //     bleed in workspace-scoped IDs (preserves isolation).
    // TODO: Remove legacy ID after all connections migrated to new format
    const candidateIds = [
      storedComposioUserId,
      storedProjectScopedComposioUserId,
      storedLegacyComposioUserId,
    ].filter((id): id is string => !!id)
    const userIds = Array.from(new Set(candidateIds))

    const t0 = performance.now()
    const accounts = await client.connectedAccounts.list({
      userIds,
      toolkitSlugs: [toolkitSlug],
    })
    const elapsed = performance.now() - t0
    recordTiming(`auth check (${toolkitSlug})`, elapsed)

    const items: any[] = (accounts as any)?.items || (accounts as any)?.data || []
    const active = items.find((acc: any) => {
      const status = acc.status?.toLowerCase()
      return status === 'active'
    })

    if (active) {
      return { status: 'active' }
    }

    return await initiateComposioAuth(toolkitSlug)
  } catch (err: any) {
    console.error(`[Composio] Auth check failed for "${toolkitSlug}": ${err.message}`)
    return await initiateComposioAuth(toolkitSlug)
  }
}

/**
 * Use the Composio SDK to initiate auth and get a redirect URL.
 */
async function initiateComposioAuth(
  toolkitSlug: string,
): Promise<{ status: 'active' | 'needs_auth'; authUrl?: string }> {
  const client = getComposioClient()
  if (!client || !storedComposioUserId) {
    return { status: 'needs_auth' }
  }

  try {
    const authConfigs = getAuthConfigs()
    const hasCustomAuth = Object.keys(authConfigs).length > 0
    const sessionOpts = hasCustomAuth ? { authConfigs } : undefined
    const session = await client.create(storedComposioUserId, sessionOpts)

    const isCloudProxy = !!process.env.SHOGO_API_KEY
    const callbackBase = isCloudProxy
      ? (process.env.SHOGO_CLOUD_URL || 'https://studio.shogo.ai').replace(/\/$/, '')
      : (process.env.BETTER_AUTH_URL || process.env.API_URL || 'http://localhost:8002')
    // No `redirect` param: the agent-runtime initiates this from the
    // server side and has no first-class knowledge of which UI client
    // (localhost browser, native, Electron) is actually waiting for the
    // connection. The post-callback page falls through to the
    // "you can close this window" branch and the UI then polls
    // `/api/integrations/status/:toolkit` to discover completion. Any
    // UI client that wants an explicit return navigation re-initiates
    // through `POST /api/integrations/connect` with its own `callbackUrl`.
    //
    // We used to hardcode `redirect=shogo://integrations-callback` here,
    // which OS-routed the user to the registered desktop-app protocol
    // handler regardless of where they actually came from — sending
    // localhost-web users into the desktop app on completion.
    const connection = await session.authorize(toolkitSlug, {
      callbackUrl: `${callbackBase}/api/integrations/callback?toolkit=${encodeURIComponent(toolkitSlug)}`,
    })

    const redirectUrl = (connection as any)?.redirectUrl || (connection as any)?.redirect_url
    if (redirectUrl) {
      console.log(`[Composio] Got auth URL via SDK for "${toolkitSlug}"`)
      return { status: 'needs_auth', authUrl: redirectUrl }
    }

    const status = (connection as any)?.status
    if (status === 'active' || status === 'ACTIVE') {
      return { status: 'active' }
    }

    return { status: 'needs_auth' }
  } catch (err: any) {
    console.error(`[Composio] SDK auth initiation failed for "${toolkitSlug}": ${err.message}`)
    return { status: 'needs_auth' }
  }
}
