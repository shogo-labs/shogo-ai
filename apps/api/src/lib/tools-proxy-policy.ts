// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What the tools proxy (`routes/tools-proxy.ts`) may forward with the
 * server's own provider keys. Each upstream gets an explicit allowlist of the
 * calls the agent runtime makes; anything else is refused before a key is
 * attached.
 *
 * Composio: one Composio project serves every workspace, and a caller's
 * connections live under a Composio user id the runtime derives as
 * `shogo_<userId>_<workspaceId>[_<projectId>]` (legacy:
 * `shogo_<userId>_<projectId>`; see `packages/agent-runtime/src/composio.ts`).
 * Every user-scoped call is checked here against the verified caller, so a
 * request can only reach ids of the caller's own workspace — and, for a
 * project token, its own project.
 */

import { isNonProjectSentinel } from './project-sentinel'
import { SYSTEM_WORKSPACE_ID } from './system-proxy-ids'

export interface ToolsProxyCaller {
  projectId: string
  workspaceId: string
  userId?: string
}

export interface ComposioPolicyDeps {
  /** Whether `projectId` belongs to `workspaceId`. */
  projectInWorkspace(projectId: string, workspaceId: string): Promise<boolean>
  /** `config.user_id` of a Tool Router session, or null when it can't be read. */
  sessionUserId(sessionId: string): Promise<string | null>
  /** `user_id` of a connected account, or null when it can't be read. */
  connectedAccountUserId(accountId: string): Promise<string | null>
}

export type PolicyDecision =
  | { ok: true; path: string; body?: string }
  | { ok: false; status: number; error: string }

const deny = (status: number, error: string): PolicyDecision => ({ ok: false, status, error })
const NOT_AVAILABLE = 'This endpoint is not available through the tools proxy'

const ID_PART = /^[A-Za-z0-9-]+$/

/**
 * Whether the caller may act as Composio user `composioUserId`.
 * Workspace-scoped ids must name the caller's workspace; project-scoped and
 * legacy ids must name the caller's project (project tokens) or a project in
 * the caller's workspace (workspace runtimes and API keys).
 */
export async function composioUserIdAllowed(
  composioUserId: unknown,
  caller: ToolsProxyCaller,
  deps: Pick<ComposioPolicyDeps, 'projectInWorkspace'>,
): Promise<boolean> {
  if (typeof composioUserId !== 'string' || !composioUserId.startsWith('shogo_')) return false
  const workspaceId = caller.workspaceId
  if (!workspaceId || workspaceId === SYSTEM_WORKSPACE_ID) return false
  const parts = composioUserId.slice('shogo_'.length).split('_')
  if (parts.length < 2 || parts.length > 3 || !parts.every((p) => ID_PART.test(p))) return false

  const projectToken = !!caller.projectId && !isNonProjectSentinel(caller.projectId)
  const projectAllowed = async (projectId: string) =>
    projectToken ? projectId === caller.projectId : deps.projectInWorkspace(projectId, workspaceId)

  if (parts.length === 2) {
    const [, scopeId] = parts
    if (scopeId === workspaceId) return true
    return projectAllowed(scopeId)
  }
  const [, wsId, projectId] = parts
  return wsId === workspaceId && projectAllowed(projectId)
}

const COMPOSIO_PREFIX = /^\/api\/v3(?:\.1)?(?=\/)/
const CONNECTED_ACCOUNT_LIST_KEYS = new Set([
  'user_ids',
  'toolkit_slugs',
  'statuses',
  'limit',
  'cursor',
  'order_by',
  'order_direction',
])
const EXECUTE_BODY_KEYS = new Set([
  'arguments',
  'user_id',
  'version',
  'connected_account_id',
  'text',
  'allow_tracing',
  'custom_auth_params',
  'custom_connection_data',
])

function parseJsonObject(body: string | undefined): Record<string, unknown> | null {
  if (!body) return null
  try {
    const parsed = JSON.parse(body)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Decide whether a Composio request may be forwarded. `path` excludes the
 * `/tools/composio` prefix; `search` is the raw query string ('' or '?…').
 * Returns the path + query to forward (rebuilt for list calls).
 */
export async function authorizeComposioRequest(
  req: { method: string; path: string; search: string; body?: string },
  caller: ToolsProxyCaller,
  deps: ComposioPolicyDeps,
): Promise<PolicyDecision> {
  const method = req.method.toUpperCase()
  const prefix = req.path.match(COMPOSIO_PREFIX)?.[0]
  if (!prefix) return deny(403, NOT_AVAILABLE)
  const rest = req.path.slice(prefix.length)
  const passthrough: PolicyDecision = { ok: true, path: req.path + req.search, body: req.body }
  const allowed = (id: unknown) => composioUserIdAllowed(id, caller, deps)

  // Catalog: no workspace data.
  if (method === 'GET' && /^\/toolkits(?:\/[A-Za-z0-9_-]+)?$/.test(rest)) return passthrough
  if (method === 'GET' && rest === '/tools') return passthrough
  if (method === 'GET' && /^\/tools\/[A-Za-z0-9_]+$/.test(rest) && rest !== '/tools/execute') return passthrough
  if (method === 'POST' && rest === '/files/upload/request') return passthrough

  if (method === 'GET' && rest === '/connected_accounts') {
    const params = new URLSearchParams(req.search)
    const out = new URLSearchParams()
    const userIds: string[] = []
    for (const [key, value] of params) {
      const name = key.replace(/\[\]$/, '')
      if (!CONNECTED_ACCOUNT_LIST_KEYS.has(name)) return deny(400, `Unsupported filter "${key}"`)
      if (name === 'user_ids') userIds.push(...value.split(',').map((v) => v.trim()).filter(Boolean))
      else out.append(name, value)
    }
    if (userIds.length === 0) return deny(400, 'user_ids is required')
    for (const id of userIds) {
      if (!(await allowed(id))) return deny(403, 'user_ids outside this workspace')
    }
    out.set('user_ids', userIds.join(','))
    return { ok: true, path: `${req.path}?${out.toString()}` }
  }

  if (method === 'POST' && rest === '/tool_router/session') {
    const body = parseJsonObject(req.body)
    if (!body) return deny(400, 'Request body must be a JSON object')
    if (!(await allowed(body.user_id))) return deny(403, 'user_id outside this workspace')
    return passthrough
  }

  const link = rest.match(/^\/tool_router\/session\/([A-Za-z0-9_-]+)\/link$/)
  if (method === 'POST' && link) {
    const owner = await deps.sessionUserId(link[1])
    if (!owner || !(await allowed(owner))) return deny(403, 'Session outside this workspace')
    return passthrough
  }

  if (method === 'POST' && /^\/tools\/execute\/[A-Za-z0-9_]+$/.test(rest)) {
    const body = parseJsonObject(req.body)
    if (!body) return deny(400, 'Request body must be a JSON object')
    for (const key of Object.keys(body)) {
      if (!EXECUTE_BODY_KEYS.has(key)) return deny(400, `Unsupported field "${key}"`)
    }
    if (!(await allowed(body.user_id))) return deny(403, 'user_id outside this workspace')
    if (body.connected_account_id !== undefined) {
      if (typeof body.connected_account_id !== 'string') return deny(400, 'connected_account_id must be a string')
      const owner = await deps.connectedAccountUserId(body.connected_account_id)
      if (!owner || !(await allowed(owner))) return deny(403, 'Connected account outside this workspace')
    }
    return passthrough
  }

  return deny(403, NOT_AVAILABLE)
}

/** Embedding models the runtime uses (`packages/agent-runtime/src/index-engine.ts`). */
export const OPENAI_EMBEDDING_MODELS = new Set([
  'text-embedding-3-small',
  'text-embedding-3-large',
  'text-embedding-ada-002',
])

/**
 * OpenAI through the tools proxy is embeddings only. The runtime's OpenAI SDK
 * uses `${TOOLS_PROXY_URL}/openai` as its base URL and so requests
 * `/embeddings`; both forms go to OpenAI's `/v1/embeddings`.
 */
export function authorizeOpenAiRequest(req: { method: string; path: string; body?: string }): PolicyDecision {
  const isEmbeddings = req.path === '/v1/embeddings' || req.path === '/embeddings'
  if (req.method.toUpperCase() !== 'POST' || !isEmbeddings) return deny(403, NOT_AVAILABLE)
  const body = parseJsonObject(req.body)
  if (!body) return deny(400, 'Request body must be a JSON object')
  if (typeof body.model !== 'string' || !OPENAI_EMBEDDING_MODELS.has(body.model)) {
    return deny(400, 'Unsupported embedding model')
  }
  return { ok: true, path: '/v1/embeddings', body: req.body }
}

/** Serper search types the runtime's web tool calls. */
export const SERPER_SEARCH_TYPES = new Set(['search', 'news', 'images', 'places', 'maps', 'shopping'])

export function authorizeSerperRequest(req: {
  method: string
  path: string
  search?: string
  body?: string
}): PolicyDecision {
  const method = req.method.toUpperCase()
  const type = req.path.match(/^\/([a-z]+)$/)?.[1]
  if ((method !== 'POST' && method !== 'GET') || !type || !SERPER_SEARCH_TYPES.has(type)) {
    return deny(403, NOT_AVAILABLE)
  }
  return { ok: true, path: req.path + (req.search ?? ''), body: req.body }
}
