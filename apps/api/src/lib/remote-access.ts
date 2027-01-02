// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one server-side switch for remote access, and the list of paths a
 * tunnel-authenticated request may reach (SHO-755).
 *
 * Remote access — a paired device's on-demand WebSocket tunnel, and every
 * relay that rides on it — is off unless `SHOGO_REMOTE_ACCESS_ENABLED` is
 * exactly `"true"`. The switch is read per call (never cached) so a test can
 * toggle it and so a pod that has it unset fails closed.
 *
 * The allow-list is the second half: default-deny, matched on the *decoded*
 * path segments so an encoded or dot-segment variant cannot slip past a
 * prefix test. It lives in this module because three places must agree on it:
 * the cloud tunnel chokepoints (`routes/instances`, `lib/tunnel-redis`), the
 * desktop's tunnel-authenticated request gate (`app/create-app`), and the
 * tests that pin every caller's path.
 *
 * Local-safe: no Prisma, no cloud-only imports — the desktop ships this module
 * in its `resources/bundle/api.js` (see `local-bundle-integrity.test.ts`).
 */

export type RemoteAccessRefusalCode = 'remote_access_disabled' | 'remote_access_path_refused'

const DISABLED_MESSAGE = 'Remote access is turned off'
const PATH_REFUSED_MESSAGE = 'This request is not allowed over remote access'

/** Whether remote access is turned on for this process. Off unless set to "true". */
export function isRemoteAccessEnabled(): boolean {
  return process.env.SHOGO_REMOTE_ACCESS_ENABLED === 'true'
}

/** Body for a 403 `remote_access_disabled` — the switch is off. */
export function remoteAccessDisabledBody() {
  return { error: { code: 'remote_access_disabled' as const, message: DISABLED_MESSAGE } }
}

/** Body for a 403 `remote_access_path_refused` — the path is not on the allow-list. */
export function remoteAccessPathRefusedBody() {
  return { error: { code: 'remote_access_path_refused' as const, message: PATH_REFUSED_MESSAGE } }
}

/**
 * Thrown by the tunnel chokepoints when a request is refused. Carries the same
 * code/message the routes answer with, so a caller that catches it can turn it
 * into the 403 instead of a generic relay error.
 */
export class RemoteAccessRefusedError extends Error {
  readonly status = 403
  readonly code: RemoteAccessRefusalCode
  constructor(code: RemoteAccessRefusalCode) {
    super(code === 'remote_access_disabled' ? DISABLED_MESSAGE : PATH_REFUSED_MESSAGE)
    this.name = 'RemoteAccessRefusedError'
    this.code = code
  }
  get body() {
    return this.code === 'remote_access_disabled' ? remoteAccessDisabledBody() : remoteAccessPathRefusedBody()
  }
}

export function isRemoteAccessRefusal(err: unknown): err is RemoteAccessRefusedError {
  return err instanceof RemoteAccessRefusedError
}

/**
 * The refusal a tunnel request earns, or `null` when it may go out.
 *
 * Every tunnel sender calls this before a frame leaves the process: the switch
 * first, then the allow-list. A caller that has already checked the switch
 * still gets the path check here, so a new route cannot widen the surface by
 * forgetting it.
 */
export function tunnelRequestRefusal(req: { path?: string | null }): RemoteAccessRefusedError | null {
  if (!isRemoteAccessEnabled()) return new RemoteAccessRefusedError('remote_access_disabled')
  if (!isTunnelPathAllowed(req.path ?? '')) return new RemoteAccessRefusedError('remote_access_path_refused')
  return null
}

/**
 * The refusal an `/api/instances/ws` upgrade earns, or `null` when it may go on
 * to authenticate the device key (SHO-755).
 *
 * Host-agnostic on purpose: the switch is the gate on every host the API is
 * served on (`studio.*`, `api.*`, `tunnel.*`), and it answers before the
 * device key is looked at, so a valid key cannot upgrade while it is off.
 */
export function instanceWsUpgradeRefusal(): Response | null {
  if (isRemoteAccessEnabled()) return null
  return Response.json(remoteAccessDisabledBody(), { status: 403 })
}

// ─── The allow-list ─────────────────────────────────────────────────────────

/** Desktop data routes the cloud relays for a paired machine. */
const ALLOWED_API_FAMILIES = new Set([
  'chat-sessions',
  'chat-messages',
  'tool-call-logs',
  'folders',
  'starred-projects',
])

/**
 * `/api/projects/:id/<subpath>` the cloud pins to itself: the remote route
 * table in `packages/shared-app/src/services/remote-http-interceptor.ts` never
 * sends these to a machine, so a tunnel request naming one is not ours.
 */
const CLOUD_PINNED_PROJECT_SUBPATHS = new Set([
  'publish',
  'unpublish',
  'republish',
  'thumbnail',
  's3',
])

/**
 * Decode a raw request path into its segments, or `null` when it is not a
 * shape we will ever route.
 *
 * Query stripped first (it selects nothing), then each segment percent-decoded
 * exactly once. A segment that still carries a separator, a query/fragment
 * delimiter, a NUL, or another `%` (double-encoding) is a refusal, as is a
 * `.`/`..` segment, a `//` anywhere in the raw path, and any backslash.
 */
function decodeTunnelPath(pathWithQuery: string): string[] | null {
  if (typeof pathWithQuery !== 'string' || !pathWithQuery.startsWith('/')) return null
  const queryAt = pathWithQuery.indexOf('?')
  const raw = queryAt === -1 ? pathWithQuery : pathWithQuery.slice(0, queryAt)
  if (raw.includes('\\') || raw.includes('//')) return null
  const segments: string[] = []
  for (const rawSegment of raw.slice(1).split('/')) {
    let segment: string
    try {
      segment = decodeURIComponent(rawSegment)
    } catch {
      return null
    }
    if (segment === '.' || segment === '..') return null
    if (/[/\\?#\0%]/.test(segment)) return null
    segments.push(segment)
  }
  return segments
}

/**
 * Whether a tunnel request may be relayed to `pathWithQuery`.
 *
 * Default-deny: only the families the cloud actually relays are allowed —
 * the health probe, the agent runtime (`/agent/*`), the agent-proxy wrapper a
 * host-tunnel request keeps, the desktop data routes the remote interceptor
 * rewrites to a machine, the machine snapshot relay, and cross-workspace
 * hosted-forward paths. Everything else (local files, local settings, shared
 * file tokens, machine management) is refused.
 */
export function isTunnelPathAllowed(pathWithQuery: string): boolean {
  const segments = decodeTunnelPath(pathWithQuery)
  if (!segments) return false

  // GET /health — the ping probe.
  if (segments.length === 1 && segments[0] === 'health') return true
  // The agent runtime: chat, quick actions, logs, root-bounded downloads.
  if (segments[0] === 'agent') return true
  if (segments[0] !== 'api' || segments.length < 2) return false

  const family = segments[1]
  if (ALLOWED_API_FAMILIES.has(family)) return true
  // The machines snapshot relay.
  if (family === 'local') return segments.length === 3 && segments[2] === 'machine'
  // Cross-workspace hosted-forward: `/api/internal/workspaces/:id/*`.
  if (family === 'internal') {
    return segments.length >= 5 && segments[2] === 'workspaces' && segments[3].length > 0
  }
  if (family === 'projects') return isAllowedProjectPath(segments)
  if (family === 'workspaces') return isAllowedWorkspaceAgentProxy(segments)
  return false
}

function isAllowedProjectPath(segments: string[]): boolean {
  // `/api/projects` and `/api/projects/:id`.
  if (segments.length <= 3) return segments.slice(2).every((s) => s.length > 0)
  const subpath = segments[3]
  // The agent-proxy wrapper: the agent surface, and this project's own preview
  // (`/p/<id>/…`). The ids must match, so one project never opens another's.
  if (subpath === 'agent-proxy') {
    if (segments.length < 6 || segments[5].length === 0) return false
    return segments[4] === 'agent' || (segments[4] === 'p' && segments[5] === segments[2])
  }
  if (CLOUD_PINNED_PROJECT_SUBPATHS.has(subpath)) return false
  if (subpath === 'heartbeat' && segments[4] === 'sync') return false
  return true
}

function isAllowedWorkspaceAgentProxy(segments: string[]): boolean {
  // `/api/workspaces/:id/agent-proxy/agent/*` — nothing else under a workspace.
  return (
    segments.length >= 6 &&
    segments[2].length > 0 &&
    segments[3] === 'agent-proxy' &&
    segments[4] === 'agent' &&
    segments[5].length > 0
  )
}
