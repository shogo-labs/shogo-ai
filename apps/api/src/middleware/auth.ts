// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Auth Middleware for Hono Routes
 *
 * Extracts the authenticated user from Better Auth session
 * and makes it available to route handlers via c.get("auth").
 *
 * Four auth modes, resolved in this order:
 *   1. `Authorization: Bearer shogo_sk_*` → `via: 'apiKey'`
 *   2. `x-runtime-token` (+ projectId)    → `via: 'runtimeToken'`
 *   3. `x-tunnel-auth-user-id` + `x-shogo-tunnel-secret` → `via: 'tunnel'`
 *      (local mode only — see step 3, SHO-654)
 *   4. Better Auth session cookie          → `via: 'session'`
 *
 * Runtime-token callers: see ../lib/runtime-token.md for operator-facing
 * gotchas (secret rotation, project-owner userId resolution, pod =
 * capability boundary, timing-safe compare). Any change to the
 * runtime-token branch below should be cross-checked against that doc.
 *
 * Usage:
 * ```typescript
 * // Apply to all routes
 * app.use('/api/*', authMiddleware)
 *
 * // Access in routes
 * const { userId } = c.get("auth") ?? {}
 * ```
 */

import type { Context, Next } from "hono"
import { auth } from "../auth"
import { prisma } from "../lib/prisma"
import { resolveApiKey } from "../routes/api-keys"
import { verifyRuntimeToken } from "../lib/runtime-token"
import { verifyWorkspaceRuntimeToken } from "../lib/workspace-runtime-token"
import type { Permission } from "@shogo/authz"
import { authorize, decide, denialResponse, getAccess } from "../lib/authz"
import { projectRoutePermission } from "../lib/authz/project-routes"
import { getSignupTrustHold, signupTrustHoldPayload } from "../lib/signup-trust"
import { isRuntimeOwnerBanned } from "../lib/runtime-owner-ban"
import { trackReturnVisit } from "../lib/product-events"
import { isPublicChannelIngressPath } from "./api-auth-gate"
import {
  TUNNEL_SECRET_HEADER,
  tunnelAuthSecretMatches,
} from "../lib/tunnel-auth-secret"

/**
 * Local (desktop / self-host) mode, read per request so a test or a restarted
 * process can toggle it. The one thing that separates the two modes here is
 * whether a tunnel-stamped identity may be believed at all (SHO-654).
 */
const isLocalMode = () => process.env.SHOGO_LOCAL_MODE === 'true'

/**
 * Auth context set by middleware
 */
export interface AuthContext {
  /** Authenticated user ID (undefined if not authenticated) */
  userId?: string
  /** User email */
  email?: string
  /** User name */
  name?: string
  /** Workspace ID (set when authenticated via API key or runtime token) */
  workspaceId?: string
  /**
   * Project ID bound to this request. Currently set only by the
   * `runtimeToken` auth path — the token is scoped to a single project,
   * and downstream code (e.g. `authorizeProject`, `requireProjectAccess`)
   * uses this to verify the requested project matches the token scope.
   */
  projectId?: string
  /** Whether the request is authenticated */
  isAuthenticated: boolean
  /** True when the session check failed due to a server-side error (DB, etc.) */
  authError?: boolean
  /**
   * How the request was authenticated. Set by `authMiddleware`.
   * Used by voice routes and other dual-mode endpoints that need to
   * branch on credential type (e.g. to skip session-cookie-only
   * behaviors for SDK callers).
   *
   * `runtimeToken` is set when the caller presented a valid
   * `x-runtime-token` (or `Authorization: Bearer <token>` that is not a
   * `shogo_sk_` key) matching `deriveRuntimeToken(projectId)` for a
   * project supplied via query / route param. For such callers,
   * `userId` is the resolved project-owner (a real `user` row — see
   * ../lib/runtime-token.md §3: project-scoped Member role=owner,
   * falling back to workspace-scoped). This is representation, not an
   * identity assertion; the capability is still project-scoped.
   * Code that must refuse runtime callers branches on
   * `via === 'runtimeToken'`, never on a userId string shape.
   */
  via?: 'apiKey' | 'session' | 'tunnel' | 'runtimeToken'
  /**
   * `api_keys.kind` for a `via: 'apiKey'` request (`'device'` for a key minted
   * by the desktop cloud login, `'user'` for one created by hand). A device key
   * stands for the machine that holds it, which is what lets it read a
   * workspace that machine hosts (SHO-590 §C).
   */
  apiKeyKind?: string
  /**
   * True when the request was authenticated via tunnel headers
   * (x-tunnel-auth-user-id) **and** proved it came from this process's tunnel
   * (`x-shogo-tunnel-secret`, local mode only — SHO-654). The cloud proxy
   * already verified workspace membership, so local DB membership checks can be
   * skipped. Never set in cloud mode.
   */
  tunnelAuthenticated?: boolean
}

// Extend Hono context types
declare module "hono" {
  interface ContextVariableMap {
    auth: AuthContext
    /**
     * Workspace this request acts on, cached by `requireProjectAccess` (and the
     * workspace-id resolver) so the home-region write router doesn't re-query.
     */
    workspaceId?: string
  }
}

/**
 * Project routes a workspace runtime token (`wrt_v1_*`) may call for one of
 * its workspace's projects. Workspace runtimes push Git LFS objects with the
 * token they hold; every other project route still requires a project token.
 */
const WORKSPACE_TOKEN_PROJECT_ROUTE =
  /^\/api\/projects\/([^/]+)\/git\/info\/lfs\/objects\/(?:batch|verify)$/

/**
 * The LFS scope id a bare workspace runtime (`ws:<workspaceId>`, no anchor
 * project) uses for its root repo. It is not a `project` row — the runtime
 * runs with `PROJECT_ID=ws:<workspaceId>` and pushes its root repo's LFS
 * objects through the same `/api/projects/:projectId/git/info/lfs/...` URL
 * every other pod uses (SHO-368).
 */
export function workspaceRootLfsId(workspaceId: string): string {
  return `ws:${workspaceId}`
}

/**
 * True when `projectId` is the root-repo LFS scope of the workspace this
 * runtime-token auth was issued for — i.e. a bare workspace runtime pushing
 * its root repo. Never true for `ws:proj:*`, a member project, or any id that
 * does not equal `ws:<auth.workspaceId>`.
 */
export function isWorkspaceRootLfs(
  auth: AuthContext | undefined,
  projectId: string | undefined,
): boolean {
  if (!auth?.isAuthenticated || auth.via !== 'runtimeToken') return false
  if (!auth.workspaceId || !projectId) return false
  return projectId === workspaceRootLfsId(auth.workspaceId)
}

/**
 * The outcome of resolving a verified runtime token to an owner:
 *   AuthContext — the project/workspace exists and has a resolvable owner;
 *   `'gone'`    — the token is valid but its owner row no longer exists (410);
 *   null        — anything else (falls through, as before).
 */
type RuntimeTokenAuthResult = AuthContext | 'gone' | null

function workspaceTokenLfsScope(
  path: string,
  token: string,
): { projectId: string; workspaceId: string } | null {
  const match = WORKSPACE_TOKEN_PROJECT_ROUTE.exec(path)
  if (!match) return null
  const verified = verifyWorkspaceRuntimeToken(token)
  if (!verified.ok) return null
  return { projectId: decodeURIComponent(match[1]), workspaceId: verified.workspaceId }
}

/**
 * Runtime-token auth for a bare workspace runtime's root repo
 * (`ws:<workspaceId>`), or null when the workspace is missing or has no owner.
 *
 * There is no `project` row to look up, so the owner is resolved from the
 * workspace itself — the same "representation, not identity" rule as
 * `runtimeTokenAuth`: `userId` is the workspace's owner Member, `via` stays
 * `runtimeToken`, and the capability is still scoped to `ws:<workspaceId>`.
 *
 * `'gone'` means the token verified but its workspace no longer exists — the
 * caller answers 410 instead of falling through to session auth (SHO-554).
 */
async function workspaceRootTokenAuth(
  path: string,
  workspaceId: string,
): Promise<RuntimeTokenAuthResult> {
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      members: {
        where: { role: 'owner', projectId: null },
        orderBy: { createdAt: 'asc' },
        select: { userId: true },
        take: 1,
      },
    },
  })
  if (!workspace) return 'gone'
  const ownerUserId = workspace.members[0]?.userId
  if (!ownerUserId) {
    console.warn(
      "[authMiddleware] runtime-token: no owner resolvable for workspace root repo",
      { path, workspaceId },
    )
    return null
  }
  return {
    userId: ownerUserId,
    workspaceId,
    projectId: workspaceRootLfsId(workspaceId),
    isAuthenticated: true,
    via: 'runtimeToken',
  }
}

/**
 * Runtime-token auth for `scope.projectId`, or null when the project is
 * outside `scope.workspaceId` (workspace tokens) or has no owner.
 *
 * `'gone'` means the token verified but its project row no longer exists: the
 * capability was issued for that id, so the request is for a deleted project,
 * not an unauthenticated one (SHO-554).
 *
 * Resolves a real owner userId in the same round-trip as the project
 * existence check. See ../lib/runtime-token.md §3: AuthContext.userId for
 * runtime-token callers is the project's owner Member (project-scoped first,
 * then workspace-scoped). This is representation, not an identity assertion —
 * the pod did not authenticate as that user; `via === 'runtimeToken'` remains
 * the capability signal.
 */
async function runtimeTokenAuth(
  path: string,
  scope: { projectId: string; workspaceId?: string },
): Promise<RuntimeTokenAuthResult> {
  const project = await prisma.project.findUnique({
    where: { id: scope.projectId },
    select: {
      workspaceId: true,
      members: {
        where: { role: { in: ['owner', 'admin'] } },
        orderBy: { createdAt: 'asc' },
        select: { userId: true },
        take: 1,
      },
      workspace: {
        select: {
          members: {
            where: { role: 'owner', projectId: null },
            orderBy: { createdAt: 'asc' },
            select: { userId: true },
            take: 1,
          },
        },
      },
    },
  })
  if (!project) {
    // A `ws:*` / `published:*` scope is a runtime key, never a `projects.id`, so
    // a miss in the project table says nothing about deletion — those fall
    // through exactly as before. Only a project-shaped id can answer `gone`.
    const projectShaped =
      !scope.projectId.startsWith('ws:') && !scope.projectId.startsWith('published:')
    return projectShaped ? 'gone' : null
  }
  if (scope.workspaceId && project.workspaceId !== scope.workspaceId) return null
  const ownerUserId =
    project.members[0]?.userId ??
    project.workspace.members[0]?.userId
  if (!ownerUserId) {
    // Project exists but has no owner in either scope. This should not
    // happen given workspace-creation invariants, but we fall through
    // (→ 401 at requireAuth) rather than silently attributing to a
    // random user.
    console.warn(
      "[authMiddleware] runtime-token: no owner resolvable for project",
      { path, projectId: scope.projectId },
    )
    return null
  }
  return {
    userId: ownerUserId,
    workspaceId: project.workspaceId,
    projectId: scope.projectId,
    isAuthenticated: true,
    via: 'runtimeToken',
  }
}

/** The LFS routes, which read a `{ message }` body under the LFS media type. */
const LFS_OBJECT_ROUTE = /^\/api\/projects\/[^/]+\/git\/info\/lfs\/objects\/(?:batch|verify)$/

/**
 * 410 for a request authenticated by a verified runtime token whose project (or
 * workspace) row is gone. Answering 401 here made a deleted project look like a
 * bad credential: its host retried the LFS push forever and could not tell the
 * two apart (SHO-554). The HMAC already proves the caller was issued this id, so
 * naming the state leaks nothing.
 */
export function runtimeGoneResponse(c: Context): Response {
  if (LFS_OBJECT_ROUTE.test(c.req.path)) {
    // git-lfs reads `message` from the body; match ./routes/git-lfs.ts `lfsError`.
    return new Response(JSON.stringify({ message: 'project deleted' }), {
      status: 410,
      headers: { 'Content-Type': 'application/vnd.git-lfs+json' },
    })
  }
  return c.json(
    {
      error: {
        code: 'project_gone',
        message: 'This project has been deleted — its runtime is being torn down',
      },
    },
    410,
  ) as Response
}

/**
 * Auth middleware that extracts session from Better Auth.
 * Sets c.get("auth") with user info for downstream handlers.
 *
 * Does NOT block unauthenticated requests - that's the job of requireAuth.
 */
export async function authMiddleware(c: Context, next: Next) {
  // A request is authenticated once. Routers mounted at `/api` that declare
  // `router.use('*', authMiddleware)` (scoped analytics, cost analytics) run it
  // again for every later `/api` route, which repeated the session lookup and
  // threw away what an earlier middleware decided (SHO-257).
  if ((c.get('auth') as AuthContext | undefined)?.isAuthenticated) return next()

  // 1. Try shogo_sk_* API key auth (used by local instances forwarding to cloud)
  const authHeader = c.req.header("authorization")
  if (authHeader?.startsWith("Bearer shogo_sk_")) {
    try {
      const key = authHeader.slice(7)
      const deviceAppVersion = c.req.header("X-Shogo-Device-App-Version")
      const result = await resolveApiKey(key, deviceAppVersion ? { deviceAppVersion } : undefined)
      c.set("apiKeyResolution", { key, result })
      if (result) {
        // Refuse banned users on the API-key path with the hold payload.
        const hold = await getSignupTrustHold(result.userId)
        if (hold === 'account_banned') {
          return c.json(signupTrustHoldPayload('account_banned'), 403)
        }
        c.set("auth", {
          userId: result.userId,
          workspaceId: result.workspaceId,
          isAuthenticated: true,
          via: 'apiKey',
          apiKeyKind: result.kind,
        })
        await next()
        return
      }
    } catch {}
  }

  // 2. Try runtime-token auth (pod → API, project-scoped capability).
  //    Every Shogo-managed pod is started with env:
  //      PROJECT_ID           — the project this pod serves
  //      RUNTIME_AUTH_SECRET  — v1 token: `rt_v1_<projectId>_<hmac>`
  //    When user code running inside the pod calls the Shogo API on
  //    behalf of the project, it forwards `x-runtime-token: $RUNTIME_AUTH_SECRET`
  //    (or equivalent `Authorization: Bearer <token>`).
  //
  //    `verifyRuntimeToken` handles both:
  //      - v1 self-identifying tokens — projectId is recovered from the
  //        token itself, so this works for routes that carry projectId in
  //        the path (`:projectId`), query string, body, or nowhere at all.
  //      - Legacy bare-hex tokens — require a `fallbackProjectId` from
  //        query / route param. Kept only until all pre-v1 pods have
  //        cycled; see `../lib/runtime-token.ts`.
  //
  //    Project-scoped → downstream `authorizeProject` still verifies the
  //    requested project matches `authCtx.projectId`. The token embedding
  //    the scope does NOT replace that check — it only supplies the scope
  //    to this middleware without relying on path introspection.
  // Public channel ingress paths (Teams, WhatsApp) carry their own auth headers
  // (Bot Framework JWT, HMAC-SHA256). Do not attempt to parse them as runtime
  // tokens — that would only produce spurious "runtime-token verify failed"
  // warnings for every inbound activity.
  const skipRuntimeToken = isPublicChannelIngressPath(c.req.path)
  const runtimeToken = skipRuntimeToken
    ? undefined
    : c.req.header("x-runtime-token") ??
      (authHeader?.startsWith("Bearer ") && !authHeader.startsWith("Bearer shogo_sk_")
        ? authHeader.slice(7)
        : undefined)
  if (runtimeToken) {
    // Legacy-fallback projectId: only used when the token itself is
    // pre-v1 bare-hex and thus doesn't carry its own scope. v1 tokens
    // ignore this. NOTE: `c.req.param("projectId")` returns undefined
    // for wildcard-mounted middleware (`app.use('/api/*', …)`); the v1
    // format exists precisely so we don't need it to work.
    const legacyFallbackProjectId =
      c.req.query("projectId") ?? c.req.param("projectId") ?? undefined
    try {
      const verified = verifyRuntimeToken(runtimeToken, legacyFallbackProjectId)
      const scope: { projectId: string; workspaceId?: string } | null = verified.ok
        ? { projectId: verified.projectId }
        : workspaceTokenLfsScope(c.req.path, runtimeToken)
      // A bare workspace runtime pushes its root repo as `ws:<workspaceId>`,
      // which has no `project` row — resolve the owner from the workspace.
      const runtimeAuth: RuntimeTokenAuthResult = scope
        ? scope.workspaceId && scope.projectId === workspaceRootLfsId(scope.workspaceId)
          ? await workspaceRootTokenAuth(c.req.path, scope.workspaceId)
          : await runtimeTokenAuth(c.req.path, scope)
        : null
      // The token verified, but the project (or workspace) it was issued for is
      // deleted. Say so instead of falling through to "Authentication required":
      // a 401 reads as a bad credential, so the host retried a deleted project's
      // LFS push forever and could never tell the two apart (SHO-554).
      if (runtimeAuth === 'gone') {
        console.warn('[authMiddleware] runtime-token for a deleted project — 410', {
          path: c.req.path,
        })
        return runtimeGoneResponse(c)
      }
      if (runtimeAuth) {
        if (runtimeAuth.workspaceId && (await isRuntimeOwnerBanned({ workspaceId: runtimeAuth.workspaceId }))) {
          return c.json(signupTrustHoldPayload('account_banned'), 403)
        }
        c.set("auth", runtimeAuth)
        await next()
        return
      }
    } catch (err) {
      // verify may throw in production if signing secret missing;
      // fall through to next auth path rather than 500.
      // NOTE: never log the incoming `runtimeToken` — it's a bearer
      // capability. The err itself should not contain the token, but
      // if future changes pass more context in, route them through
      // `redactSensitiveHeaders` first. The path is safe.
      console.warn(
        "[authMiddleware] runtime-token verify failed:",
        {
          path: c.req.path,
          message: err instanceof Error ? err.message : String(err),
        },
      )
    }
  }

  // 3. Try tunnel-forwarded auth (from cloud proxy via instance tunnel).
  //    The cloud transparent proxy authenticates the user via session cookie,
  //    then injects x-tunnel-auth-user-id into the tunnel request. The
  //    desktop's tunnel handler (lib/instance-tunnel.ts) forwards these headers
  //    when it sends the request to its own API port.
  //
  //    These headers are an assertion of identity, so they are only believed
  //    when the request also proves it came over that tunnel hop (SHO-654):
  //    - Cloud never believes them. A cloud request carrying them is a client
  //      naming a user id; it is refused here and falls through to the session
  //      cookie. A federated desktop call authenticates with its device key at
  //      step 1, and a hosted workspace's runtime with its runtime token at 2.
  //    - The desktop requires the per-process tunnel secret the handler stamps
  //      (`TUNNEL_SECRET_HEADER`), compared timing-safe. Without it — a LAN
  //      device, another local process, a page in the desktop's own browser —
  //      the headers are ignored and the request falls through to the session.
  const tunnelUserId = c.req.header("x-tunnel-auth-user-id")
  if (tunnelUserId || c.req.header("x-tunnel-auth-email") || c.req.header("x-tunnel-auth-name")) {
    if (isLocalMode() && tunnelAuthSecretMatches(c.req.header(TUNNEL_SECRET_HEADER))) {
      if (tunnelUserId) {
        // One user (SHO-285): pairing rewrote the desktop's local user to the
        // cloud account's id, so the stamped id *is* the desktop's user.
        c.set("auth", {
          userId: tunnelUserId,
          email: c.req.header("x-tunnel-auth-email") || undefined,
          name: c.req.header("x-tunnel-auth-name") || undefined,
          isAuthenticated: true,
          tunnelAuthenticated: true,
          via: 'tunnel',
        })
        await next()
        return
      }
    } else {
      console.warn(
        "[authMiddleware] ignoring client-supplied x-tunnel-auth-* headers",
        isLocalMode()
          ? { path: c.req.path, reason: "missing or wrong x-shogo-tunnel-secret" }
          : { path: c.req.path, reason: "cloud mode never trusts tunnel auth" },
      )
    }
  }

  // 4. Try Better Auth session (cookies)
  try {
    const session = await auth.api.getSession({
      headers: c.req.raw.headers,
    })

    if (session?.user) {
      // Refuse banned users on the session path.
      const hold = await getSignupTrustHold(session.user.id)
      if (hold === 'account_banned') {
        return c.json(signupTrustHoldPayload('account_banned'), 403)
      }
      c.set("auth", {
        userId: session.user.id,
        email: session.user.email,
        name: session.user.name ?? undefined,
        isAuthenticated: true,
        via: 'session',
      })
      // A person in a browser, on a later day than they signed up: one
      // `return_visit` per UTC day. A Set lookup after the first request.
      trackReturnVisit(session.user.id, session.user.createdAt)
    } else {
      c.set("auth", {
        isAuthenticated: false,
      })
    }
  } catch (error) {
    console.warn("[authMiddleware] Failed to get session:", error)
    c.set("auth", {
      isAuthenticated: false,
      authError: true,
    })
  }

  await next()
}

/**
 * Middleware that requires authentication.
 * Returns 401 if user is not authenticated.
 *
 * Use after authMiddleware:
 * ```typescript
 * app.use('/api/*', authMiddleware)
 * app.use('/api/*', requireAuth)
 * ```
 */
export const PUBLIC_PREFIXES = [
  '/api/auth/',
  '/api/health',
  '/api/version',
  '/api/config',
  '/api/webhooks/',
  '/api/integrations/',
  '/api/invite-links/',
  '/api/internal/',
  '/api/local/',
  '/api/ai/',
  // Public OpenAI-compatible API — self-authenticates with a `shogo_sk_*` key.
  '/api/v1/',
  '/api/tools/',
  '/api/api-keys/validate',
  // Device-key heartbeat — the key in the body is the credential (verified in
  // `./routes/api-keys.ts`).
  '/api/api-keys/heartbeat',
  // Cloud-side device-code login entry. The CLI worker and the desktop
  // app both POST `/api/cli/login/start` (anonymous — registering a new
  // pending-state nonce) and GET `/api/cli/login/poll` / `/api/cli/login/state`
  // (anonymous — the state nonce is the secret). The `approve` and `deny`
  // endpoints under this prefix DO require an authenticated session and
  // gate themselves inside the handler (see `./routes/cli-auth.ts`) —
  // gating them again here would 401 the bridge page's cookie call
  // before that handler check ever runs, since the desktop client never
  // re-sends cloud session cookies from its embedded BrowserWindow.
  // Bug: cli-auth.ts (df168409, May 14 2026) shipped without this prefix
  // entry, so anonymous `start` requests were 401'd by this middleware
  // before reaching the route — breaking Cloud sign-in in the v1.7.x
  // desktop builds.
  '/api/cli/login/',
]

/**
 * Public paths that cannot be expressed as a prefix without exposing a whole
 * router. Checked alongside `PUBLIC_PREFIXES`.
 */
export const PUBLIC_PATTERNS: RegExp[] = [
  // Emailed invitation links land on `/invitations/<id>/accept`, which has to
  // render (workspace name, role) before the invitee has a session. The uuid is
  // the credential and the payload carries no email address — see
  // `./routes/invitation-info.ts`. Matching the exact subpath keeps the rest of
  // the generated `/api/invitations` CRUD surface behind `requireAuth`.
  /^\/api\/invitations\/[^/]+\/info$/,
  // Zernio redirects the browser here straight from the OAuth consent screen,
  // so there is no Shogo session on the request. The page only reads the
  // `connected`/`error` query params and renders copy — it never touches
  // tenant data. Matching the exact path keeps the rest of `/api/social/*`
  // (accounts, posts, inbox) behind `requireAuth`.
  /^\/api\/social\/connect\/return$/,
  // The cookie banner's two endpoints (SHO-635). A visitor has to be able to
  // learn whether their country requires consent, and to give it, before they
  // have an account — so both are public and both are exact paths, which keeps
  // the rest of `/api/analytics/*` closed.
  /^\/api\/analytics\/region$/,
  /^\/api\/analytics\/ad-consent$/,
  // Office viewers are static pages with an opaque origin and no network:
  // they render the bytes the app posts into them, so there is no tenant data
  // to gate (SHO-426, SHO-467). Exact-path matching keeps `/api/viewers/*` closed.
  /^\/api\/viewers\/slides$/,
  /^\/api\/viewers\/document$/,
]

/** True when `path` is public for `requireAuth` (prefix or pattern list). */
export function isPublicPath(path: string): boolean {
  return (
    PUBLIC_PREFIXES.some((p) => path.startsWith(p)) ||
    PUBLIC_PATTERNS.some((pattern) => pattern.test(path))
  )
}

export async function requireAuth(c: Context, next: Next) {
  const auth = c.get("auth")

  if (!auth?.isAuthenticated || !auth.userId) {
    const path = new URL(c.req.url).pathname
    if (isPublicPath(path)) {
      return next()
    }
    if (auth?.authError) {
      return c.json(
        { error: { code: "service_unavailable", message: "Auth service temporarily unavailable" } },
        503
      )
    }
    return c.json(
      { error: { code: "unauthorized", message: "Authentication required" } },
      401
    )
  }

  await next()
}

/** Request path after `/api/projects/:projectId` (e.g. `/publish`). */
function projectSubpath(path: string, projectId: string): string {
  const marker = `/projects/${projectId}`
  const at = path.indexOf(marker)
  if (at < 0) return ''
  return path.slice(at + marker.length)
}

/**
 * Middleware for `/api/projects/:projectId/*`: requires the permission the
 * route declares in `PROJECT_ROUTE_RULES` (reads need `project:read`,
 * writes `project:update` unless the table says otherwise).
 *
 * Must be applied AFTER authMiddleware and requireAuth so that
 * c.get("auth").userId is available.
 */
export async function requireProjectAccess(c: Context, next: Next) {
  const auth = c.get("auth")
  if (!auth?.userId) {
    return c.json(
      { error: { code: "unauthorized", message: "Authentication required" } },
      401
    )
  }

  // Tunnel-authenticated requests were already authorized by the cloud
  // proxy — skip local DB membership checks.
  if (auth.tunnelAuthenticated) {
    await next()
    return
  }

  const projectId = c.req.param("projectId")
  if (!projectId) {
    return c.json(
      { error: { code: "bad_request", message: "Project ID is required" } },
      400
    )
  }

  if (auth.via === 'runtimeToken' && auth.projectId !== projectId) {
    return c.json(
      { error: { code: "forbidden", message: "Runtime token scope mismatch" } },
      403
    )
  }

  // A bare workspace runtime's root repo (`ws:<workspaceId>`) is not a project
  // row, so there is nothing to authorize against. `authMiddleware` only mints
  // this auth for the two LFS routes, and `isWorkspaceRootLfs` re-checks the id
  // equals the token's own workspace. Cache the workspace so the home-region
  // router and region pin resolve it without a project lookup (SHO-368).
  if (isWorkspaceRootLfs(auth, projectId)) {
    c.set('workspaceId', auth.workspaceId!)
    await next()
    return
  }

  const permission = projectRoutePermission(c.req.method, projectSubpath(c.req.path, projectId))
  const decision = await authorize(c, permission, { projectId })
  if (!decision.ok) return denialResponse(c, decision)

  // Cache the resolved workspace so the home-region write router can reuse it
  // without a second project lookup.
  if (decision.access.workspaceId) c.set("workspaceId", decision.access.workspaceId)
  await next()
}

/**
 * Paths under /api/projects/* that are NOT project-scoped (no :projectId
 * segment) and therefore must bypass the /api/projects/:projectId/*
 * middleware that calls requireProjectAccess. Without this bypass Hono's
 * wildcard matching treats the reserved word as a projectId and
 * requireProjectAccess 404s with "Project not found" before the real
 * handler ever runs.
 */
export const PROJECT_RESERVED_TOP_LEVEL_PATHS: ReadonlySet<string> = new Set([
  "/api/projects/import",
])

export function isProjectReservedTopLevelPath(path: string): boolean {
  return PROJECT_RESERVED_TOP_LEVEL_PATHS.has(path)
}

/**
 * Dual-mode auth middleware for routes that must accept either a
 * Shogo API key (`Authorization: Bearer shogo_sk_*`) or a Better Auth
 * session cookie. Returns 401 on neither.
 *
 * Relies on `authMiddleware` having already populated `c.get('auth')`.
 * The API server mounts `authMiddleware` at `/api/*`, so this
 * middleware just asserts the result for voice / telephony routes that
 * are intentionally reachable both from in-app browser UI (cookie) and
 * from third-party SDK consumers (bearer key).
 *
 * Resolution precedence (inherited from authMiddleware):
 *   1. Authorization: Bearer shogo_sk_*  → via: 'apiKey'
 *   2. x-runtime-token (+ projectId)     → via: 'runtimeToken'
 *   3. x-tunnel-auth-user-id             → via: 'tunnel'
 *   4. Better Auth session cookie        → via: 'session'
 */
export async function apiKeyOrSession(c: Context, next: Next) {
  const authCtx = c.get('auth')
  if (!authCtx?.isAuthenticated || !authCtx.userId) {
    if (authCtx?.authError) {
      return c.json(
        { error: { code: 'service_unavailable', message: 'Auth service temporarily unavailable' } },
        503,
      )
    }
    return c.json(
      { error: { code: 'unauthorized', message: 'Shogo API key or session required' } },
      401,
    )
  }
  await next()
}

/**
 * Result of `authorizeProject` — either `{ ok: true, workspaceId }`
 * or an error payload with the HTTP status to return.
 */
export type AuthorizeProjectResult =
  | { ok: true; workspaceId: string; projectId: string }
  | { ok: false; status: 400 | 401 | 403 | 404; code: string; message: string }

/**
 * Verify the authenticated caller holds `permission` on `projectId`.
 *
 * - API-key callers: the key owner's current access, inside the key's workspace.
 * - Runtime-token callers: only the token's own project.
 * - Session callers: effective workspace/project role (see `@shogo/authz`).
 * - Tunnel callers: trusted (cloud proxy already authorized them).
 *
 * Returns a structured result instead of throwing / responding so
 * handlers can shape their own error envelope.
 */
export async function authorizeProject(
  c: Context,
  projectId: string,
  permission: Permission,
): Promise<AuthorizeProjectResult> {
  const authCtx = c.get('auth')
  if (!authCtx?.isAuthenticated || !authCtx.userId) {
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      message: 'Authentication required',
    }
  }
  if (!projectId || typeof projectId !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'bad_request',
      message: 'projectId is required',
    }
  }

  const access = await getAccess(c, { projectId })
  if (!access.exists || !access.workspaceId) {
    return { ok: false, status: 404, code: 'not_found', message: 'Project not found' }
  }
  // API keys outside their workspace and runtime tokens for another project
  // resolve to no access, so they get the same 404 as a missing project.
  const decision = await decide(access, permission, authCtx, `${c.req.method} ${c.req.path}`)
  if (!decision.ok) {
    return { ok: false, status: decision.status, code: decision.code, message: decision.message }
  }
  return { ok: true, workspaceId: access.workspaceId, projectId }
}
