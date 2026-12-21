// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Internal API Routes
 *
 * Endpoints for cluster-internal communication between the API and runtime pods.
 * These are NOT exposed via external ingress — only reachable within the K8s cluster.
 */

import { Hono, type Context } from 'hono'
import { NativeReleaseError as NativeReleaseHttpError } from '../services/native-release/client'
import { timingSafeEqual } from 'node:crypto'
import { validatePodToken } from '../lib/k8s-auth'
import { getMetalWarmPoolController } from '../lib/metal-warm-pool-controller'
import { saveAgentAvatar } from '../services/workspace-agent-cloud-storage'
import { authenticate, authorizeWorkspaceScope, validateAuth } from './internal-auth'
import { parseWorkspaceRuntimeKey, type WorkspaceRuntimeKey } from './internal-runtime-auth'
import { buildWorkspaceRuntimeRefreshEnv } from '../lib/runtime/workspace-runtime-refresh-env'
import { decide, loadAccess, resolveAgentActor } from '../lib/authz'
import { abilityDenial, type Permission } from '@shogo/authz'
import { numberOr, runtimeInternalRoutes } from './internal-runtime-routes'
import { signSharedFileToken, sharedFilePathProblem, sharedFilePublicOrigin } from '../lib/shared-file-token'
import { mintSharedFileLink } from '../lib/shared-file-mint'
import { handleInboundEvents, resumeAfterLink } from '../services/chat-providers/inbound'
import { getChatProvider } from '../services/chat-providers/registry'
import type { InboundEvent } from '../services/chat-providers/types'
import { publishRelayed, type ConversationEnvelope } from '../lib/conversation-bus'
import { applyRelayedPresence, type RelayedPresence } from '../services/conversation-presence'

const app = new Hono()

// Everything an agent-runtime calls back into (trust, checkpoints, plans,
// workspace agent/members, project lifecycle, ...). Shared with the desktop
// composer; the cluster-only capabilities are wired in here.
app.route(
  '/',
  runtimeInternalRoutes({
    authenticate,
    saveAgentAvatar,
    metalWorkspaceMember: (workspaceId, op, projectId, realPath) =>
      getMetalWarmPoolController().workspaceMember(workspaceId, op, projectId, realPath),
    loadProjectLifecycle: () => import('../services/project-lifecycle.service'),
    loadAgentCall: () => import('../services/agent-call.service'),
    loadGitHub: () => import('../services/github.service'),
  }),
)

const rateLimitMap = new Map<string, { count: number; resetAt: number }>()
const RATE_LIMIT_MAX = 5
const RATE_LIMIT_WINDOW_MS = 60_000

function checkRateLimit(projectId: string): boolean {
  const now = Date.now()
  const entry = rateLimitMap.get(projectId)
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(projectId, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS })
    return true
  }
  entry.count++
  return entry.count <= RATE_LIMIT_MAX
}

/**
 * `GET /pod-config/ws:…` — the AI-proxy credentials for a workspace runtime.
 *
 * A merged-root runtime calls itself `ws:<workspaceId>` (or `ws:proj:<anchor>`
 * for a project canvas), never a real project id, so `buildProjectEnv` cannot
 * answer for it: the key resolved no project and every refresh tick 401'd with
 * `workspace_token_mismatch`, which is how the AI proxy token of every
 * workspace runtime in prod went stale and its turns ended with 0 tokens
 * (SHO-560).
 *
 * Authorisation comes from the token's own scope, never from the key: an SA is
 * cluster-scoped, and a workspace token may only refresh its OWN workspace. A
 * project token is refused outright — it is minted for a single-project runtime,
 * and honouring it here would hand that runtime every token in the workspace.
 *
 * Only `AI_PROXY_*` keys are returned: the refresh applies env additively and
 * never unsets, so shipping the boot env wholesale would overwrite the live
 * runtime's topology (`WORKSPACE_PROJECT_IDS`, DB urls, …).
 */
async function workspacePodConfig(
  c: Context,
  key: string,
  parsed: Extract<WorkspaceRuntimeKey, { kind: 'workspace' }>,
) {
  // `ws:<id>` names the workspace outright; `ws:proj:<anchor>` names a project,
  // whose workspace is the only one such a key may ever be answered for.
  let workspaceId = parsed.workspaceId
  if (!workspaceId && parsed.anchorProjectId) {
    const { resolveProjectWorkspaceId } = await import('../lib/project-runtime-token')
    workspaceId = await resolveProjectWorkspaceId(parsed.anchorProjectId)
  }
  if (!workspaceId) {
    return c.json({ error: `Unknown project ${parsed.anchorProjectId}` }, 404)
  }

  // No projectId here on purpose: a workspace key names no project, and passing
  // one is exactly what made a workspace token unresolvable.
  const identity = await authenticate(c)
  if (!identity) {
    return c.json({ error: `Missing or invalid credentials for ${key}` }, 401)
  }
  if (identity.kind === 'project') {
    return c.json(
      { error: `workspace_runtime_key_mismatch tokenProject=${identity.projectId} key=${key}` },
      401,
    )
  }
  if (identity.kind === 'workspace' && identity.workspaceId !== workspaceId) {
    return c.json(
      { error: `workspace_runtime_key_mismatch tokenWorkspace=${identity.workspaceId} key=${key}` },
      401,
    )
  }

  try {
    const { members, forMetal, env } = await buildWorkspaceRuntimeRefreshEnv({
      workspaceId,
      anchorProjectId: parsed.anchorProjectId,
    })
    console.log(
      `[Internal] Pod config for workspace runtime ${key} (members=${members.length}, metal=${forMetal})`,
    )
    return c.json({ projectId: key, env })
  } catch (err: any) {
    console.error(`[Internal] Failed to build pod config for ${key}:`, err?.message ?? err)
    return c.json({ error: 'Failed to build pod configuration' }, 500)
  }
}

/**
 * GET /api/internal/pod-config/:projectId
 *
 * Called by runtime pods on boot (self-assign path) and by their ~12 h AI-proxy
 * token refresh. The key is either a real project id (a single-project runtime)
 * or a workspace runtime key, which takes the `workspacePodConfig` path.
 * Authenticated via K8s ServiceAccount token, or the runtime's own token.
 */
app.get('/pod-config/:projectId', async (c) => {
  const projectId = c.req.param('projectId')
  const workspaceKey = parseWorkspaceRuntimeKey(projectId)

  if (workspaceKey?.kind === 'invalid') {
    return c.json({ error: `Invalid runtime key: ${workspaceKey.reason}` }, 400)
  }

  if (!checkRateLimit(projectId)) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }

  // Auth: a K8s ServiceAccount token (cloud pods), or the runtime's own
  // HMAC-signed `x-runtime-token` (metal guests, which have no ServiceAccount
  // file at all). Without the second path a metal guest's refresh loop 401'd on
  // every tick and its AI_PROXY_TOKEN never rotated — the Odin incident
  // (SHO-348). Same credential the neighbouring `/projects/:id/*` routes accept.
  const authHeader = c.req.header('Authorization')
  const hasBearer = authHeader?.startsWith('Bearer ') ?? false
  if (!hasBearer && !c.req.header('x-runtime-token')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }

  if (workspaceKey) {
    return workspacePodConfig(c, projectId, workspaceKey)
  }

  if (hasBearer) {
    const identity = await validatePodToken(authHeader!.slice(7))
    if (identity) {
      console.log(
        `[Internal] Pod config requested for ${projectId} by ${identity.serviceAccountName} in ${identity.namespace}`
      )
    } else if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Invalid or unauthorized service account token' }, 403)
    }
  } else if (!(await validateAuth(c, projectId))) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }

  // Build project env vars (reuses the same logic as warm pool assignment)
  try {
    const { getWarmPoolController } = await import('../lib/warm-pool-controller')
    const warmPool = getWarmPoolController()
    const env = await warmPool.buildProjectEnv(projectId)

    return c.json({ projectId, env })
  } catch (err: any) {
    console.error(`[Internal] Failed to build pod config for ${projectId}:`, err.message)
    return c.json({ error: 'Failed to build pod configuration' }, 500)
  }
})

/**
 * GET /api/internal/whoami/:serviceName
 *
 * Called by runtime pods on boot when they have neither an `ASSIGNED_PROJECT`
 * env var nor a `.shogo-pool-assignment` marker on disk — the failure mode
 * triggered when K8s recreates a promoted warm-pool pod (OOM kill, node
 * drain, deploy, eviction). The recreated pod still has its stable
 * `KNATIVE_SERVICE_NAME` from the Downward API, and the API has the
 * authoritative project↔service mapping in `Project.knativeServiceName`,
 * so the pod can ask "which project am I supposed to be serving?" without
 * any out-of-band coordination.
 *
 * Returns `{ projectId: string | null }`. A `null` projectId is a valid
 * answer ("this service is in the warm pool but not promoted") — the
 * caller stays in pool mode and waits for `/pool/assign`.
 *
 * Authenticated via K8s ServiceAccount token.
 */
app.get('/whoami/:serviceName', async (c) => {
  const serviceName = c.req.param('serviceName')

  // Defense-in-depth: limit to the Knative naming alphabet so we cannot be
  // tricked into a Prisma query with a wildcard. K8s already rejects names
  // outside RFC 1123 subdomain syntax, but the value comes off the wire.
  if (!/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/.test(serviceName)) {
    return c.json({ error: 'Invalid serviceName' }, 400)
  }

  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const token = authHeader.slice(7)
  const identity = await validatePodToken(token)
  if (!identity) {
    return c.json({ error: 'Invalid or unauthorized service account token' }, 403)
  }

  try {
    const { prisma } = await import('../lib/prisma')
    const project = await prisma.project.findFirst({
      where: { knativeServiceName: serviceName },
      select: { id: true },
    })
    return c.json({ projectId: project?.id ?? null })
  } catch (err: any) {
    console.error(`[Internal] whoami(${serviceName}) lookup failed:`, err.message)
    return c.json({ error: 'Lookup failed' }, 500)
  }
})

/**
 * POST /api/internal/validate-preview-token
 *
 * Called by runtime pods to validate a preview JWT without holding the signing
 * secret. The API server verifies the token and returns the decoded payload.
 */
app.post('/validate-preview-token', async (c) => {
  if (!(await validateAuth(c))) {
    return c.json({ valid: false, error: 'Unauthorized' }, 401)
  }

  let body: { token?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ valid: false, error: 'Invalid request body' }, 400)
  }

  const token = body.token
  if (!token || typeof token !== 'string') {
    return c.json({ valid: false, error: 'token is required' }, 400)
  }

  try {
    const { verifyPreviewToken } = await import('../lib/preview-token')
    const payload = await verifyPreviewToken(token)
    if (!payload) {
      return c.json({ valid: false })
    }
    return c.json({ valid: true, projectId: payload.projectId, exp: payload.exp })
  } catch (err: any) {
    console.error('[Internal] Failed to validate preview token:', err.message)
    return c.json({ valid: false, error: 'Validation failed' }, 500)
  }
})

/**
 * POST /api/internal/validate-runtime-token
 *   body: { token: string, expectedProjectId?: string }
 *
 * Called by runtime pods to validate an incoming `x-runtime-token` whose
 * byte-for-byte value does NOT match the pod's own `RUNTIME_AUTH_SECRET`.
 * That mismatch is normal during:
 *   - warm-pool reassignment races (pod env updated, in-flight request
 *     still carries the previous project's token, or vice versa),
 *   - signing-secret rotation windows where the API has dual-rotated but
 *     a long-lived pod still holds the old derived token,
 *   - stale-image pods inherited across a deploy.
 *
 * The pod can't HMAC-verify a v1 token itself without holding the platform
 * signing secret (deliberately scoped to the API to keep blast radius tight
 * — see `apps/api/src/lib/runtime-token.md`). So the pod delegates: hand
 * the API the token, the API returns `{ valid, projectId }`. Mirrors the
 * existing `/validate-preview-token` pattern.
 *
 * Authenticated like the rest of /internal: K8s SA bearer, or HMAC-signed
 * `x-runtime-token` (metal / local desktop / Knative SA fallthrough).
 */
app.post('/validate-runtime-token', async (c) => {
  if (!(await validateAuth(c))) {
    return c.json({ valid: false, error: 'Unauthorized' }, 401)
  }

  let body: { token?: string; expectedProjectId?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ valid: false, error: 'Invalid request body' }, 400)
  }

  const token = body.token
  if (!token || typeof token !== 'string') {
    return c.json({ valid: false, error: 'token is required' }, 400)
  }

  try {
    const { verifyRuntimeToken } = await import('../lib/runtime-token')
    // v1 tokens self-identify, so expectedProjectId is only consulted as a
    // legacy fallback. We pass it through but verifyRuntimeToken ignores it
    // when the token is v1-formatted.
    const verified = verifyRuntimeToken(token, body.expectedProjectId)
    if (verified.ok) {
      return c.json({ valid: true, projectId: verified.projectId, format: verified.format })
    }
    // Every agent runtime is a workspace runtime, so the API calls it with a
    // workspace token (`wrt_v1_*`). The runtime compares the recovered
    // workspace with its own WORKSPACE_ID.
    if (token.startsWith('wrt_v1_')) {
      const { verifyWorkspaceRuntimeToken } = await import('../lib/workspace-runtime-token')
      const workspace = verifyWorkspaceRuntimeToken(token)
      if (!workspace.ok) {
        return c.json({ valid: false, reason: workspace.reason })
      }
      return c.json({ valid: true, workspaceId: workspace.workspaceId, format: 'wrt_v1' })
    }
    return c.json({ valid: false, reason: verified.reason })
  } catch (err: any) {
    console.error('[Internal] Failed to validate runtime token:', err.message)
    return c.json({ valid: false, error: 'Validation failed' }, 500)
  }
})

/**
 * POST /api/internal/agent-eval-results
 *   body: { workspaceId?, agentType, model, provider?, suite, totalCases,
 *           passedCases, avgWallTimeMs?, avgCreditCost?, commitSha?, metadata? }
 *
 * Persists the outcome of an evaluation suite run for a (agentType, model)
 * pair. Used by the nightly eval pipeline + the bench-explore-models script
 * (Phase 3.1) to give the recommendation gate eval-anchored ground truth.
 *
 * `workspaceId` is optional — global eval results (no workspace) are visible
 * to every workspace as the default anchor. Because a global row is an anchor
 * for *every* workspace's recommendation gate, writing one requires a
 * cluster-scoped SA credential; a runtime token may only write rows scoped to
 * its own workspace.
 */
app.post('/agent-eval-results', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const bodyWorkspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : null
  if (!(await authorizeWorkspaceScope(c, bodyWorkspaceId))) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const agentType = typeof body.agentType === 'string' ? body.agentType : null
  const model = typeof body.model === 'string' ? body.model : null
  const suite = typeof body.suite === 'string' ? body.suite : null
  if (!agentType || !model || !suite) {
    return c.json({ error: 'agentType, model, and suite are required' }, 400)
  }

  const totalCases = numberOr(body.totalCases, 0)
  const passedCases = numberOr(body.passedCases, 0)
  if (totalCases <= 0) {
    return c.json({ error: 'totalCases must be > 0' }, 400)
  }
  if (passedCases < 0 || passedCases > totalCases) {
    return c.json({ error: 'passedCases must be in [0, totalCases]' }, 400)
  }

  try {
    const { recordAgentEvalResult } = await import('../services/cost-analytics.service')
    const row = await recordAgentEvalResult({
      workspaceId: bodyWorkspaceId,
      agentType,
      model,
      provider: typeof body.provider === 'string' ? body.provider : null,
      suite,
      totalCases,
      passedCases,
      avgWallTimeMs: numberOr(body.avgWallTimeMs, 0),
      avgCreditCost: numberOr(body.avgCreditCost, 0),
      commitSha: typeof body.commitSha === 'string' ? body.commitSha : null,
      metadata: body.metadata && typeof body.metadata === 'object'
        ? (body.metadata as Record<string, unknown>)
        : undefined,
    })
    return c.json({ ok: true, id: row.id, passRate: row.passRate })
  } catch (err: any) {
    console.error('[Internal] Failed to record agent eval result:', err.message)
    return c.json({ error: 'Failed to record eval result' }, 500)
  }
})

/**
 * GET /api/internal/projects/:projectId/publish — current publish state.
 *
 * Lets the agent's publish tool tell a first publish (no subdomain yet, must
 * confirm one with the user) from a republish (reuse the live subdomain). Auth:
 * K8s SA token (cluster) OR HMAC-signed `x-runtime-token` (metal / local).
 */
/**
 * Refuse an internal project route when the person the call acts for lacks
 * `permission` (SHO-417). The runtime token only proves the pod belongs to the
 * workspace; the person comes from the signed requester ticket, and a service
 * account with no person stays unscoped like every other internal check.
 */
async function enforceProjectAbility(
  c: any,
  projectId: string,
  permission: Permission,
): Promise<Response | null> {
  const identity = await authenticate(c, projectId)
  if (!identity) return c.json({ error: 'Unauthorized' }, 401)
  if (identity.kind === 'sa') return null
  const { prisma } = await import('../lib/prisma')
  const project = (await prisma.project.findUnique({
    where: { id: projectId },
    select: { workspaceId: true },
  })) as { workspaceId: string } | null
  if (!project) return null
  const actor = await resolveAgentActor(c, identity, { workspaceId: project.workspaceId })
  if (!actor?.principal.userId || actor.unscoped) return null
  const access = await loadAccess(actor.principal, { projectId })
  const decision = await decide(access, permission, actor.principal, `${c.req.method} ${c.req.path}`)
  if (!decision.ok) {
    // A *project* permission can only be decided here, so this is where the
    // agent's tool learns it was refused. Answer in the runtime gate's envelope
    // (`withAbilityGate`) rather than `forbidden`: the tool maps the code to the
    // permission the person has to ask an admin for (SHO-539). 401/404 keep
    // their own meaning — "not signed in" and "no such project" are not an
    // ability the admin can grant.
    if (decision.status === 403) return c.json({ error: abilityDenial(permission) }, 403)
    return c.json({ error: { code: decision.code, message: decision.message } }, decision.status)
  }
  return null
}

app.get('/projects/:projectId/publish', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  // A staging deploy writes the staging environment row, never the project
  // (SHO-308 §8), so a caller following one has to name the row it is watching.
  // Without this the tool polled production's `live` and reported a staging
  // build that was still running — or had failed — as a success.
  const environment: 'production' | 'staging' = c.req.query('environment') === 'staging' ? 'staging' : 'production'

  try {
    const { prisma } = await import('../lib/prisma')
    const project = (await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        publishedSubdomain: true,
        publishedAt: true,
        accessLevel: true,
        sitePasswordHash: true,
        publishStatus: true,
        publishError: true,
        publishStatusAt: true,
      } as any,
    })) as Record<string, any> | null
    if (!project) return c.json({ error: 'Project not found' }, 404)

    // Access settings belong to the project; only the deploy state differs.
    const access = {
      accessLevel: project.accessLevel ?? null,
      hasPassword: !!project.sitePasswordHash,
    }

    // Publishing runs in the background (SHO-542), so this GET is how the
    // agent's publish tool learns the outcome. An in-flight status past its
    // lease is a dead publish, not a running one.
    const { resolveReportedPublishStatus, markPublishInterrupted, markEnvironmentPublishInterrupted, splitPublishError } =
      await import('./publish')

    if (environment === 'staging') {
      const { getEnvironment } = await import('../services/published-environments.service')
      const staging = (await getEnvironment(projectId, 'staging')) as Record<string, any> | null
      if (!staging) return c.json({ error: 'Staging environment not found' }, 404)
      const reported = resolveReportedPublishStatus(staging)
      if (reported.interrupted) await markEnvironmentPublishInterrupted(staging.id)
      const storedError = reported.interrupted ? reported.error : (staging.publishError ?? null)
      const { code: publishError, detail: publishErrorDetail } = splitPublishError(storedError)
      return c.json({
        ok: true,
        environment,
        published: reported.status === 'live',
        subdomain: staging.subdomain ?? null,
        // The environment has no publishedAt; a staging deploy is described by
        // its status, and callers that need a timestamp use `publishStatusAt`.
        publishedAt: null,
        publishStatusAt: staging.publishStatusAt ? new Date(staging.publishStatusAt).getTime() : null,
        ...access,
        publishStatus: reported.status,
        publishError,
        publishErrorMessage: publishErrorDetail,
        publishErrorDetails:
          publishError === 'destructive_schema_change'
            ? await describeDestructivePublish(projectId, environment)
            : null,
      })
    }

    const reported = resolveReportedPublishStatus(project)
    if (reported.interrupted) await markPublishInterrupted(projectId)
    const storedError = reported.interrupted ? reported.error : (project.publishError ?? null)
    const { code: publishError, detail: publishErrorDetail } = splitPublishError(storedError)

    return c.json({
      ok: true,
      environment,
      published: !!project.publishedSubdomain,
      subdomain: project.publishedSubdomain ?? null,
      publishedAt: project.publishedAt ? new Date(project.publishedAt).getTime() : null,
      ...access,
      publishStatus: reported.status,
      publishError,
      /** Why the failing step failed, when it said (`publishError` is the code). */
      publishErrorMessage: publishErrorDetail,
      // A refused publish's machine-actionable context is not on the row (no
      // schema change), so it is rebuilt on demand for the one code whose
      // caller needs it: the agent has to tell the user exactly what a
      // destructive schema change would drop.
      publishErrorDetails:
        publishError === 'destructive_schema_change'
          ? await describeDestructivePublish(projectId, environment)
          : null,
    })
  } catch (err: any) {
    console.error(`[Internal] publish state for ${projectId} failed:`, err.message)
    return c.json({ error: 'Failed to get publish state' }, 500)
  }
})

/**
 * The changes a refused publish would have destroyed, for the tool to quote.
 * Best-effort: a diff that cannot be computed must not turn a clear
 * `destructive_schema_change` into a 500.
 */
async function describeDestructivePublish(
  projectId: string,
  environment: 'production' | 'staging',
): Promise<Record<string, unknown> | null> {
  try {
    const { describePendingDestructiveChanges } = await import('../services/published-schema.service')
    const described = await describePendingDestructiveChanges(projectId, environment)
    if (!described) return null
    return { environment, changes: described.changes }
  } catch (err: any) {
    console.warn(`[Internal] could not describe destructive changes for ${projectId}:`, err?.message ?? err)
    return null
  }
}

/**
 * POST /api/internal/projects/:projectId/publish — publish/republish a project.
 *
 * Cluster-internal mirror of POST /api/projects/:id/publish so the agent's
 * publish tool can deploy `{subdomain}.shogo.one` directly (the public route is
 * session-authenticated and unreachable from the pod). Shares the exact same
 * pipeline via `publishProject`. Auth: K8s SA token (cluster) OR
 * HMAC-signed `x-runtime-token` (metal / local).
 */
app.post('/projects/:projectId/publish', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)
  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  let body: {
    subdomain?: string
    accessLevel?: any
    password?: string
    siteTitle?: string
    siteDescription?: string
    environment?: 'production' | 'staging'
    /** Proceed when the schema change would destroy data (SHO-308 §1). */
    allowDataLoss?: boolean
    /**
     * `'empty'`: start this environment's first Postgres database with the
     * schema and no rows (SHO-551 §G4). Refused with `data_empty_not_allowed`
     * where rows could be lost.
     */
    data?: 'empty'
  }
  try {
    body = (await c.req.json()) as typeof body
  } catch {
    return c.json({ error: { code: 'invalid_body', message: 'Invalid JSON body' } }, 400)
  }
  const environment = body.environment === 'staging' ? 'staging' : 'production'

  try {
    const { startPublish } = await import('./publish')
    // Same runner as the session route: validate synchronously, record
    // `building`, then let the pipeline run in the background and answer 202.
    // The tool polls the GET above for the outcome (SHO-542) — the metal
    // runtime reaches this API through the public URL, which has the same
    // ~100 s edge limit.
    //
    // `subdomain` is passed through untouched: the same runner owns both the
    // `subdomain_required` refusal and the re-publish fallback to the saved
    // subdomain (SHO-559), so this route must not pre-empt either.
    const started = await startPublish(projectId, {
      subdomain: body.subdomain,
      accessLevel: body.accessLevel,
      password: body.password,
      siteTitle: body.siteTitle,
      siteDescription: body.siteDescription,
      environment,
      allowDataLoss: body.allowDataLoss === true,
      data: body.data === 'empty' ? 'empty' : undefined,
    })
    if (!started.ok) {
      return c.json(
        { error: { code: started.code, message: started.message, ...(started.details ? { details: started.details } : {}) } },
        started.status as any,
      )
    }
    return c.json(
      {
        ok: true,
        accepted: true,
        status: started.publishStatus ?? 'building',
        subdomain: started.subdomain,
        url: started.url,
        environment: started.environment,
      },
      202,
    )
  } catch (err: any) {
    console.error(`[Internal] publish for ${projectId} failed:`, err.message)
    return c.json({ error: { code: 'publish_failed', message: 'Failed to publish' } }, 500)
  }
})

/**
 * POST /api/internal/projects/:projectId/publish/ops — the agent's `publish`
 * `ops_action` (SHO-308 §5).
 *
 * One route for every ops action so the tool stays a single call and the
 * dashboard (which uses /api/projects/:id/published/*) and the agent share the
 * same service. An ops action never builds or publishes new code.
 * Auth: K8s SA token (cluster) OR HMAC-signed `x-runtime-token` (metal / local).
 */
app.post('/projects/:projectId/publish/ops', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)
  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  let body: {
    action?: string
    environment?: string
    minReplicas?: number
    maxReplicas?: number
    size?: string
    deploymentId?: string
    since?: number
    replica?: string
    confirm?: boolean
  }
  try {
    body = (await c.req.json()) as typeof body
  } catch {
    return c.json({ error: { code: 'invalid_body', message: 'Invalid JSON body' } }, 400)
  }

  const action = String(body.action ?? '').trim()
  const environment = body.environment === 'staging' ? 'staging' : 'production'

  try {
    const ops = await import('../services/published-ops.service')
    let res: any
    switch (action) {
      case 'status':
        res = await ops.getEnvironmentStatus(projectId, environment)
        break
      case 'metrics':
        res = await ops.getEnvironmentMetrics(projectId, environment, { sinceMs: body.since })
        break
      case 'logs':
        res = await ops.getEnvironmentLogs(projectId, environment, { podName: body.replica })
        break
      case 'scale':
        res = await ops.scaleEnvironment(projectId, environment, {
          minReplicas: body.minReplicas,
          maxReplicas: body.maxReplicas,
          size: body.size,
        })
        break
      case 'rollback':
        res = await ops.rollbackEnvironment(projectId, environment, body.deploymentId)
        break
      case 'redeploy':
        res = await ops.redeployEnvironment(projectId, environment)
        break
      case 'promote':
        res = await ops.promoteStagingToProduction(projectId)
        break
      case 'create_env':
        res = await ops.createEnvironment(projectId, environment)
        break
      case 'delete_env':
        res = await ops.deleteEnvironment(projectId, environment)
        break
      case 'ls':
      case 'list':
        res = { ok: true, value: { environments: await ops.listEnvironmentStatuses(projectId) } }
        break
      default:
        return c.json(
          {
            error: {
              code: 'unknown_action',
              message: `Unknown ops action "${action}". Use status, metrics, logs, scale, rollback, redeploy, promote, create_env, delete_env or list.`,
            },
          },
          400,
        )
    }
    if (!res.ok) return c.json({ error: { code: res.code, message: res.message, ...res.details } }, res.status as any)
    return c.json({ ok: true, ...res.value })
  } catch (err: any) {
    console.error(`[Internal] publish ops "${action}" for ${projectId} failed:`, err?.message ?? err)
    return c.json({ error: { code: 'ops_failed', message: err?.message ?? 'Ops action failed' } }, 500)
  }
})

/**
 * Custom domains — the agent's `publish` tool with `domain_action` set.
 *
 * Same handlers the publish panel's session routes call (routes/publish.ts), so
 * the agent reads and writes exactly what the Settings → Custom domain panel
 * does. Auth: K8s SA token (cluster) OR HMAC-signed `x-runtime-token`. Every
 * write is behind `project:publish`, like the publish routes themselves — the
 * runtime no longer gates the `publish` tool by a workspace ability (SHO-539),
 * so this route is the gate for `domain_action` too.
 */
app.get('/projects/:projectId/domains', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const { listCustomDomains } = await import('./publish')
  const result = await listCustomDomains(projectId)
  return c.json(result.body, result.status as any)
})

app.post('/projects/:projectId/domains', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  let body: { hostname?: string }
  try {
    body = (await c.req.json()) as typeof body
  } catch {
    return c.json({ error: { code: 'invalid_body', message: 'Invalid JSON body' } }, 400)
  }

  const { addCustomDomain } = await import('./publish')
  const result = await addCustomDomain(projectId, typeof body?.hostname === 'string' ? body.hostname : '')
  return c.json(result.body, result.status as any)
})

app.post('/projects/:projectId/domains/:domainId/verify', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  const { verifyCustomDomain } = await import('./publish')
  const result = await verifyCustomDomain(projectId, c.req.param('domainId'))
  return c.json(result.body, result.status as any)
})

app.post('/projects/:projectId/domains/:domainId/retrigger', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  const { retriggerCustomDomain } = await import('./publish')
  const result = await retriggerCustomDomain(projectId, c.req.param('domainId'))
  return c.json(result.body, result.status as any)
})

app.patch('/projects/:projectId/domains/:domainId/primary', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  const { setPrimaryCustomDomain } = await import('./publish')
  const result = await setPrimaryCustomDomain(projectId, c.req.param('domainId'))
  return c.json(result.body, result.status as any)
})

app.delete('/projects/:projectId/domains/:domainId', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const denied = await enforceProjectAbility(c, projectId, 'project:publish')
  if (denied) return denied

  const { deleteCustomDomain } = await import('./publish')
  const result = await deleteCustomDomain(projectId, c.req.param('domainId'))
  return c.json(result.body, result.status as any)
})

/**
 * POST /api/internal/projects/:projectId/shared-files
 *
 * Mint a short-lived capability URL for one file in the project's runtime.
 * The file remains in the runtime workspace; this route intentionally does
 * not copy it to object storage.
 */
app.post('/projects/:projectId/shared-files', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  let body: { path?: string; expiresInDays?: number }
  try {
    body = (await c.req.json()) as typeof body
  } catch {
    return c.json({ error: { code: 'invalid_body', message: 'Invalid JSON body' } }, 400)
  }

  const path = typeof body.path === 'string' ? body.path : ''
  const pathProblem = sharedFilePathProblem(path)
  if (pathProblem) {
    return c.json({ error: { code: 'invalid_path', message: pathProblem } }, 400)
  }

  const requestedDays = typeof body.expiresInDays === 'number' && Number.isFinite(body.expiresInDays)
    ? Math.floor(body.expiresInDays)
    : 7
  const expiresInDays = Math.max(1, Math.min(7, requestedDays))
  const now = Math.floor(Date.now() / 1000)

  try {
    const { prisma } = await import('../lib/prisma')
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })
    if (!project) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)

    // A paired desktop's workspace is opened from the cloud, so the link has to
    // be the cloud's (SHO-486); `null` means "mint it here".
    const relayed = await mintSharedFileLink({
      projectId,
      workspaceId: project.workspaceId,
      path,
      expiresInDays,
    })
    if (relayed) return c.json(relayed)

    const token = signSharedFileToken({
      projectId,
      workspaceId: project.workspaceId,
      path,
      exp: now + expiresInDays * 24 * 60 * 60,
      now,
    })

    return c.json({
      ok: true,
      url: `${sharedFilePublicOrigin(c.req.url)}/api/f/${encodeURIComponent(token)}`,
      expiresAt: new Date((now + expiresInDays * 24 * 60 * 60) * 1000).toISOString(),
      path,
    })
  } catch (err: any) {
    console.error(`[Internal] shared file token for ${projectId} failed:`, err?.message || err)
    return c.json({ error: { code: 'shared_file_failed', message: 'Failed to create shared file link' } }, 500)
  }
})

/**
 * POST /api/internal/billing/consume
 *
 * Single-writer wallet debit. Called by a sibling region's `consumeUsage` when
 * the serving region is NOT the workspace's `homeRegion`: the debit is routed
 * here so the wallet has exactly one writer (this region owns the row) and the
 * resulting `usage_events` replicate the ledger back to every region.
 *
 * Authenticated by the shared `SHOGO_INTERNAL_SECRET` (works cross-cluster,
 * unlike a K8s ServiceAccount token). Body is `ConsumeUsageParams`; the reply
 * is the `ConsumeUsageResult`.
 */
app.post('/billing/consume', async (c) => {
  const expected = process.env.SHOGO_INTERNAL_SECRET
  const provided = c.req.header('x-shogo-internal-secret') || ''
  if (!expected || provided !== expected) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (
    !body ||
    typeof body.workspaceId !== 'string' ||
    typeof body.memberId !== 'string' ||
    typeof body.actionType !== 'string' ||
    typeof body.billedUsd !== 'number'
  ) {
    return c.json({ error: 'Invalid consume params' }, 400)
  }

  const { consumeUsageLocal } = await import('../services/billing.service')
  try {
    const result = await consumeUsageLocal(body as any)
    return c.json(result)
  } catch (err: any) {
    console.error('[Internal] billing/consume failed:', err?.message ?? err)
    return c.json({ error: 'consume failed' }, 500)
  }
})

/**
 * POST /api/internal/billing/provision
 *
 * Single-writer wallet provisioning. Called by a sibling region's provisioning
 * path (Stripe webhook, admin, grant redeem) when the serving region is NOT the
 * workspace's `homeRegion`: the wallet write is routed here so subscription
 * setup lands in the region the app reads. Dispatches to the local `*Local`
 * provisioning functions. Authenticated by the shared `SHOGO_INTERNAL_SECRET`.
 */
app.post('/billing/provision', async (c) => {
  const expected = process.env.SHOGO_INTERNAL_SECRET
  const provided = c.req.header('x-shogo-internal-secret') || ''
  if (!expected || provided !== expected) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const body = (await c.req.json().catch(() => null)) as Record<string, any> | null
  if (!body || typeof body.workspaceId !== 'string' || typeof body.op !== 'string') {
    return c.json({ error: 'Invalid provision params' }, 400)
  }

  const svc = await import('../services/billing.service')
  try {
    let wallet: unknown
    switch (body.op) {
      case 'allocateFreeWallet':
        wallet = await svc.allocateFreeWalletLocal(body.workspaceId)
        break
      case 'allocateMonthlyIncluded':
        if (typeof body.planId !== 'string') return c.json({ error: 'planId required' }, 400)
        wallet = await svc.allocateMonthlyIncludedLocal(
          body.workspaceId,
          body.planId,
          typeof body.seats === 'number' ? body.seats : 1,
          typeof body.stripePriceId === 'string' ? body.stripePriceId : undefined,
        )
        break
      case 'applyGrantMonthlyAllocation':
        wallet = await svc.applyGrantMonthlyAllocationLocal(body.workspaceId)
        break
      case 'setUsageBasedPricing':
        if (typeof body.overageEnabled !== 'boolean') {
          return c.json({ error: 'overageEnabled required' }, 400)
        }
        try {
          wallet = await svc.setUsageBasedPricingLocal(body.workspaceId, {
            overageEnabled: body.overageEnabled,
            overageHardLimitUsd: body.overageHardLimitUsd ?? null,
          })
        } catch (err: any) {
          // Surface the eligibility refusal to the routed caller instead of a
          // generic 500, so it can answer with the same 409 the local route does.
          if (err?.message === svc.OVERAGE_REQUIRES_PAID_PLAN) {
            return c.json({ error: { code: svc.OVERAGE_REQUIRES_PAID_PLAN, reason: err.reason ?? null } }, 409)
          }
          throw err
        }
        break
      case 'markOverageInvoicePaid':
        if (typeof body.invoiceId !== 'string') return c.json({ error: 'invoiceId required' }, 400)
        wallet = {
          settled: await svc.markOverageInvoicePaidLocal(
            body.workspaceId,
            body.invoiceId,
            typeof body.invoiceUrl === 'string' ? body.invoiceUrl : undefined,
          ),
        }
        break
      case 'releaseOverageInvoice':
        if (typeof body.invoiceId !== 'string') return c.json({ error: 'invoiceId required' }, 400)
        wallet = { released: await svc.releaseOverageInvoiceLocal(body.workspaceId, body.invoiceId) }
        break
      case 'setOverageHold':
        if (typeof body.invoiceId !== 'string') return c.json({ error: 'invoiceId required' }, 400)
        wallet = {
          held: await svc.setOverageHoldLocal(body.workspaceId, {
            invoiceId: body.invoiceId,
            amountUsd: typeof body.amountUsd === 'number' ? body.amountUsd : 0,
            invoiceUrl: typeof body.invoiceUrl === 'string' ? body.invoiceUrl : null,
          }),
        }
        break
      case 'chargeOverage': {
        const reason = body.reason === 'cap' || body.reason === 'final' || body.reason === 'prepay'
          ? body.reason
          : 'block'
        wallet = { invoiced: await svc.chargeOverageBlocks(body.workspaceId, { reason }) }
        break
      }
      default:
        return c.json({ error: `Unknown provision op: ${body.op}` }, 400)
    }
    return c.json(wallet)
  } catch (err: any) {
    console.error('[Internal] billing/provision failed:', err?.message ?? err)
    return c.json({ error: 'provision failed' }, 500)
  }
})

/**
 * POST /api/internal/shogo-credit
 *
 * Single-writer Shogo credit for a workspace, performed in the region that owns
 * `shogo_credit_grants` and `usage_wallets`. Called by a region that is NOT the
 * workspace's `homeRegion` for the writers that can terminate anywhere: the
 * LinkedIn reward callback, the email-verification release, and admin
 * approve/revoke (pinned to the primary).
 *
 * Each op runs only the *local* writer — it never routes again, so a forwarded
 * write cannot ping-pong. Every op is idempotent (grant refs, stage markers), so
 * a retried forward pays once. Authenticated by `SHOGO_INTERNAL_SECRET`.
 */
app.post('/shogo-credit', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)

  const body = (await c.req.json().catch(() => null)) as Record<string, any> | null
  if (!body || typeof body.op !== 'string' || typeof body.workspaceId !== 'string') {
    return c.json({ error: 'Invalid shogo-credit params' }, 400)
  }
  const workspaceId: string = body.workspaceId
  const now = internalDate(body.now)

  const signup = await import('../services/signup-credit.service')
  try {
    switch (body.op) {
      case 'learn_reward': {
        const reward = body.reward as Record<string, any> | undefined
        if (
          !reward ||
          typeof reward.userId !== 'string' ||
          typeof reward.courseId !== 'string' ||
          typeof reward.amountUsd !== 'number' ||
          typeof reward.workspaceId !== 'string' ||
          typeof reward.linkedinMemberHash !== 'string' ||
          typeof reward.linkedinPostUrn !== 'string'
        ) {
          return c.json(
            {
              error:
                'reward { userId, courseId, amountUsd, workspaceId, linkedinMemberHash, linkedinPostUrn } required',
            },
            400,
          )
        }
        // The reward belongs to the wallet we routed for; a different id would
        // write one workspace's credit while claiming another's.
        if (reward.workspaceId !== workspaceId) {
          return c.json({ error: 'reward.workspaceId must match workspaceId' }, 400)
        }
        const learn = await import('../services/learn-reward-grant.service')
        return c.json(
          await learn.grantLearnRewardLocal({
            userId: reward.userId,
            courseId: reward.courseId,
            amountUsd: reward.amountUsd,
            workspaceId: reward.workspaceId,
            linkedinMemberHash: reward.linkedinMemberHash,
            linkedinPostUrn: reward.linkedinPostUrn,
          }),
        )
      }
      case 'signup_grant': {
        if (typeof body.amountUsd !== 'number' || (body.toStage !== 1 && body.toStage !== 2)) {
          return c.json({ error: 'amountUsd (number) and toStage (1|2) required' }, 400)
        }
        const granted = await signup.grantPromoCreditLocal({
          workspaceId,
          amountUsd: body.amountUsd,
          toStage: body.toStage,
          now,
        })
        return c.json({ granted })
      }
      case 'signup_approve':
        return c.json(await signup.approveSignupGrantLocal({ workspaceId, now }))
      case 'signup_revoke':
        return c.json(await signup.revokeSignupGrantLocal({ workspaceId }))
      default:
        return c.json({ error: `Unknown shogo-credit op: ${body.op}` }, 400)
    }
  } catch (err: any) {
    if (err?.code === 'shogo_credit_not_in_home_region') {
      // The write belongs to another region: this pod is not the single writer
      // for that workspace, so it must not touch the rows. 409, not 500 — the
      // caller's data is fine, its routing is not.
      return c.json({ error: 'shogo_credit_not_in_home_region', workspaceId }, 409)
    }
    console.error('[Internal] shogo-credit failed:', err?.message ?? err)
    return c.json({ error: 'shogo_credit_failed' }, 500)
  }
})

/** An ISO `now` from a forwarding peer, or the current time when absent/invalid. */
function internalDate(value: unknown): Date {
  if (typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

/** Constant-time check of the shared cross-region secret (`SHOGO_INTERNAL_SECRET`). */
function hasInternalSecret(c: { req: { header(name: string): string | undefined } }): boolean {
  const expected = process.env.SHOGO_INTERNAL_SECRET
  const provided = c.req.header('x-shogo-internal-secret') || ''
  if (!expected) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * POST /api/internal/published/release
 *
 * The home region of a published site asks this region to retire its copy
 * (see `lib/published-home-region`). Body `{ projectId, subdomain }`.
 */
app.post('/published/release', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const { releasePublishedForPeer } = await import('../lib/published-home-region')
  const r = await releasePublishedForPeer(await c.req.json().catch(() => null), (projectId, subdomain, homeRegion) =>
    getMetalWarmPoolController().releaseForeignPublished(projectId, subdomain, homeRegion),
  )
  return c.json(r.body, r.status)
})

/**
 * POST /api/internal/conversation-bus/relay
 *
 * Realtime chat events and presence forwarded from a sibling region (see
 * `lib/conversation-relay`). Re-delivered to this region's sockets without
 * relaying again.
 */
const RELAY_MAX_ITEMS = 500
app.post('/conversation-bus/relay', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as { envelopes?: unknown; presence?: unknown } | null
  const envelopes = Array.isArray(body?.envelopes) ? (body!.envelopes as any[]) : []
  const presence = Array.isArray(body?.presence) ? (body!.presence as any[]) : []
  if (!body || envelopes.length > RELAY_MAX_ITEMS || presence.length > RELAY_MAX_ITEMS) {
    return c.json({ error: 'Invalid relay batch' }, 400)
  }
  const validEnvelopes: ConversationEnvelope[] = envelopes.filter(
    (e) =>
      e &&
      typeof e.workspaceId === 'string' &&
      e.event && typeof e.event.type === 'string' &&
      (e.audience === null || Array.isArray(e.audience)),
  )
  const validPresence: RelayedPresence[] = presence.filter(
    (p) =>
      p &&
      typeof p.workspaceId === 'string' &&
      typeof p.userId === 'string' &&
      (p.status === 'active' || p.status === 'away' || p.status === 'offline'),
  )
  await applyRelayedPresence(validPresence)
  publishRelayed(validEnvelopes)
  return c.json({ ok: true, envelopes: validEnvelopes.length, presence: validPresence.length })
})

/**
 * POST /api/internal/chat-providers/:provider/inbound
 *
 * Inbound Slack / Teams / Google Chat events forwarded from a sibling region
 * because the workspace is homed here (see `routeInboundEvents`). The sender
 * already verified the provider signature; this authenticates the region with
 * the shared secret, acknowledges immediately, and runs the bridge locally. It
 * never re-routes, so a forwarded call cannot bounce between regions.
 */
app.post('/chat-providers/:provider/inbound', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const provider = getChatProvider(c.req.param('provider'))
  if (!provider) return c.json({ error: 'Unknown chat provider' }, 404)
  const body = (await c.req.json().catch(() => null)) as { events?: unknown } | null
  if (!body || !Array.isArray(body.events)) return c.json({ error: 'Invalid inbound params' }, 400)
  void handleInboundEvents(provider, body.events as InboundEvent[]).catch((err) => {
    console.error(`[Internal] ${provider.kind} forwarded inbound events failed:`, err?.message ?? err)
  })
  return c.json({ ok: true })
})

/**
 * POST /api/internal/huddles/livekit
 *
 * A LiveKit webhook forwarded from a sibling region because the huddle's
 * workspace is homed here (see `handleLiveKitWebhook`). The sender verified
 * LiveKit's signature; this checks the region secret and applies it locally.
 */
app.post('/huddles/livekit', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body.event !== 'string' || typeof body.roomName !== 'string') {
    return c.json({ error: 'Invalid huddle event' }, 400)
  }
  const { applyLiveKitEvent } = await import('../services/huddle.service')
  await applyLiveKitEvent({
    event: body.event as any,
    roomName: body.roomName,
    identity: typeof body.identity === 'string' ? body.identity : null,
  })
  return c.json({ ok: true })
})

/**
 * POST /api/internal/mail/apply
 *
 * A mail webhook's share for a workspace homed here, forwarded from the region
 * that received it (see `handleMailWebhook`). The sender verified the
 * provider's signature; this checks the region secret and applies it locally.
 */
app.post('/mail/apply', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as Record<string, any> | null
  if (!body || (body.kind !== 'received' && body.kind !== 'delivery')) return c.json({ error: 'Invalid mail event' }, 400)
  const { applyMailForward } = await import('../services/mail/webhook')
  await applyMailForward(body as any)
  return c.json({ ok: true })
})

/**
 * POST /api/internal/social/apply
 *
 * A Zernio webhook's event for a workspace homed here, forwarded from the region
 * that received it (see `handleZernioWebhook`). The sender verified Zernio's
 * signature; this checks the region secret and applies it locally, replying with
 * the same `{ status, body }` the webhook would have returned — so the receiving
 * region's answer to Zernio (retry or accept) is decided by the region that
 * actually wrote.
 */
app.post('/social/apply', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as Record<string, any> | null
  if (!body || typeof body.workspaceId !== 'string' || typeof body.type !== 'string') {
    return c.json({ error: 'Invalid social event' }, 400)
  }
  const { applySocialEvent } = await import('../services/social/webhooks')
  return c.json(await applySocialEvent(body as any))
})

/**
 * POST /api/internal/social/inbox
 *
 * An inbox write (a DM/comment reply, or an inbox sweep) for a workspace homed
 * here, forwarded from the region that received it (see `forwardInboxWrite`).
 * Runs the write locally and never routes again.
 */
app.post('/social/inbox', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as Record<string, any> | null
  if (!body || typeof body.workspaceId !== 'string') return c.json({ error: 'Invalid inbox write' }, 400)
  const inbox = await import('../services/social/inbox.service')
  try {
    if (body.kind === 'reply-conversation' && typeof body.conversationId === 'string') {
      return c.json(
        await inbox.replyToConversationHere(
          body.workspaceId,
          body.conversationId,
          { text: body.input?.text, idempotencyKey: body.input?.idempotencyKey ?? null },
          body.projectId ?? null,
        ),
      )
    }
    if (body.kind === 'reply-comment' && typeof body.commentId === 'string') {
      return c.json(
        await inbox.replyToCommentHere(
          body.workspaceId,
          body.commentId,
          { text: body.input?.text, idempotencyKey: body.input?.idempotencyKey ?? null },
          body.projectId ?? null,
        ),
      )
    }
    if (body.kind === 'backfill') {
      const limit = Number(body.limit)
      return c.json(await inbox.backfillInboxHere(body.workspaceId, Number.isFinite(limit) ? { limit } : {}))
    }
    return c.json({ error: 'Invalid inbox write kind' }, 400)
  } catch (err: any) {
    // Surface the reason to the caller: a 409 ("no account linked yet") must not
    // reach the person as a generic 503.
    const status = typeof err?.status === 'number' ? err.status : 500
    if (status >= 500) console.error('[Internal] forwarded inbox write failed:', err?.message ?? err)
    return c.json({ error: err?.code ?? 'inbox_write_failed', message: err?.message ?? String(err) }, status)
  }
})

/**
 * POST /api/internal/conversations/post-message
 *
 * A team-chat message for a conversation homed here, forwarded from the region
 * whose caller wrote it (see `postMessage`). Sequenced, mentioned, woken and
 * hooked here, once. Replies `{ result }` with the home region's message.
 */
app.post('/conversations/post-message', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as { input?: Record<string, any> } | null
  if (!body?.input || typeof body.input.conversationId !== 'string' || typeof body.input.text !== 'string') {
    return c.json({ error: 'Invalid postMessage params' }, 400)
  }
  const { postMessageInHomeRegion } = await import('../services/conversation.service')
  try {
    return c.json({ result: await postMessageInHomeRegion(body.input as any) })
  } catch (err: any) {
    const status = typeof err?.status === 'number' ? err.status : 500
    if (status >= 500) console.error('[Internal] forwarded postMessage failed:', err?.message ?? err)
    return c.json({ error: err?.code ?? 'post_message_failed', message: err?.message ?? String(err) }, status)
  }
})

/**
 * POST /api/internal/chat-providers/:provider/resume
 *
 * Resume a message held for an unlinked person, in the workspace's home region
 * (see `resumeAfterLinkInHomeRegion`). Replies `{ resumed }`.
 */
app.post('/chat-providers/:provider/resume', async (c) => {
  if (!hasInternalSecret(c)) return c.json({ error: 'Unauthorized' }, 401)
  const provider = getChatProvider(c.req.param('provider'))
  if (!provider) return c.json({ error: 'Unknown chat provider' }, 404)
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (
    !body ||
    typeof body.tenantId !== 'string' ||
    typeof body.channelId !== 'string' ||
    typeof body.messageId !== 'string' ||
    typeof body.userId !== 'string'
  ) {
    return c.json({ error: 'Invalid resume params' }, 400)
  }
  try {
    const resumed = await resumeAfterLink(
      provider,
      { tenantId: body.tenantId, channelId: body.channelId, messageId: body.messageId },
      body.userId,
    )
    return c.json({ resumed })
  } catch (err: any) {
    console.error(`[Internal] ${provider.kind} resume failed:`, err?.message ?? err)
    return c.json({ error: 'resume failed' }, 500)
  }
})

/**
 * POST /api/internal/huddle-notes/finals
 *
 * One finished line from the hidden `huddle-notes` fallback worker. The worker
 * runs in a forked child that has no conversation bus (desktop) and must not
 * start agent runs, so the final is written here — which is also where the
 * huddle-wake hook lives, so a fallback line can wake the agent like any other.
 *
 * Auth: the per-boot `SHOGO_NOTES_WORKER_TOKEN` that `startNotesWorker` puts in
 * the API's env before forking (children inherit it). `SHOGO_INTERNAL_SECRET` is
 * unset on desktop, so it cannot be used for this.
 */
app.post('/huddle-notes/finals', async (c) => {
  if (!hasNotesWorkerToken(c)) return c.json({ error: 'Unauthorized' }, 401)
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (
    !body ||
    typeof body.huddleId !== 'string' ||
    typeof body.identity !== 'string' ||
    typeof body.itemId !== 'string' ||
    typeof body.text !== 'string' ||
    typeof body.start !== 'number' ||
    typeof body.end !== 'number' ||
    !body.huddleId ||
    !body.identity ||
    !body.itemId ||
    !body.text.trim() ||
    body.itemId.length > 200 ||
    body.identity.length > 100 ||
    body.text.length > 4_000 ||
    !Number.isFinite(body.start) ||
    !Number.isFinite(body.end) ||
    body.start < 0 ||
    body.end < 0 ||
    body.end > 86_400
  ) {
    return c.json({ error: 'Invalid final' }, 400)
  }
  const { appendHuddleNoteFinal } = await import('../services/huddle.service')
  const result = await appendHuddleNoteFinal({
    huddleId: body.huddleId,
    identity: body.identity,
    itemId: body.itemId,
    text: body.text,
    start: body.start,
    end: body.end,
  })
  if (!result.ok && result.reason === 'busy') return c.json(result, 503)
  return c.json(result)
})

/** Constant-time check of the per-boot notes-worker token (`SHOGO_NOTES_WORKER_TOKEN`). */
function hasNotesWorkerToken(c: { req: { header(name: string): string | undefined } }): boolean {
  const expected = process.env.SHOGO_NOTES_WORKER_TOKEN
  const provided = c.req.header('x-shogo-notes-worker') || ''
  if (!expected) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  return a.length === b.length && timingSafeEqual(a, b)
}

// ---------------------------------------------------------------------------
// Native release (SHO-323). The agent's `publish` tool, with `target: 'ios' |
// 'android' | 'native'`, drives these. Same auth as every other internal route
// (K8s SA token or HMAC runtime token); the Expo token lives in the API process
// and never reaches the pod, so this is where a release is actually started.
// ---------------------------------------------------------------------------

/**
 * GET /api/internal/projects/:projectId/native/state — what the runner needs
 * before it builds anything: the mode, the app row, and the bundle id it should
 * confirm with the user when none is set yet.
 */
app.get('/projects/:projectId/native/state', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  try {
    const [{ prisma }, native] = await Promise.all([
      import('../lib/prisma'),
      import('../services/native-release'),
    ])
    const [project, appRow] = await Promise.all([
      (prisma as any).project.findUnique({
        where: { id: projectId },
        select: {
          workspaceId: true,
          name: true,
          slug: true,
          publishedSubdomain: true,
          publishStatus: true,
        },
      }),
      (prisma as any).nativeApp.findUnique({ where: { projectId } }),
    ])
    if (!project) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)

    const slug = project.slug ?? project.name ?? 'app'

    // What the store connections can actually do right now, so the agent can say
    // "invite this email" instead of starting a build that cannot be submitted.
    // Nothing here calls Apple or Google — a probe costs a token and a round trip,
    // and `startRelease` runs the real one before any credit is reserved.
    const [playKey, ascKey] = await Promise.all([
      native.resolvePlayCredentialsFor(project.workspaceId),
      native.readAscKey(project.workspaceId),
    ])

    return c.json({
      mode: native.nativeReleaseMode(),
      app: appRow
        ? {
            bundleIdentifier: appRow.bundleIdentifier,
            androidPackage: appRow.androidPackage,
            easAppId: appRow.easAppId,
            ascAppId: appRow.ascAppId,
            idsLockedAt: appRow.idsLockedAt,
            firstPlaySubmissionAt: appRow.firstPlaySubmissionAt,
          }
        : null,
      needsBundleId: !appRow?.bundleIdentifier,
      defaultSlug: slug,
      defaultBundleIdentifier: native.defaultBundleIdentifier(slug),
      defaultAndroidPackage: native.defaultBundleIdentifier(slug),
      pinnedResourceClass: native.easJsonResourceClass(),
      connections: {
        play: {
          // Shogo's publisher account, or the workspace's own uploaded key.
          keyAvailable: Boolean(playKey),
          publisherEmail: playKey?.clientEmail ?? native.playPublisherEmail(),
          firstUploadDone: Boolean(appRow?.firstPlaySubmissionAt),
          packageName: appRow?.androidPackage ?? native.defaultBundleIdentifier(slug),
        },
        asc: {
          keyAvailable: Boolean(ascKey),
          appRecord: Boolean(appRow?.ascAppId),
          bundleIdentifier: appRow?.bundleIdentifier ?? native.defaultBundleIdentifier(slug),
        },
      },
      backend: {
        // The published web URL, when there is one: a native app that calls
        // relative `/api/...` is dead on a device, so this is what the runner puts
        // in `EXPO_PUBLIC_API_URL`.
        published: project.publishStatus === 'live' && Boolean(project.publishedSubdomain),
        url:
          project.publishStatus === 'live' && project.publishedSubdomain
            ? `https://${project.publishedSubdomain}.${process.env.PUBLISH_DOMAIN || 'shogo.one'}`
            : null,
      },
    })
  } catch (err: any) {
    return c.json({ error: { code: 'native_state_failed', message: err?.message ?? 'failed' } }, 500)
  }
})

/** POST /api/internal/projects/:projectId/native/releases — plan gate,
 * preflight, `ensureNativeApp`, and the signed upload slots. Nothing is built
 * until the archive is uploaded and `/sources` is called. */
app.post('/projects/:projectId/native/releases', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  let body: {
    platforms?: ('ios' | 'android')[]
    track?: 'internal' | 'testflight' | 'production'
    fingerprint?: string
    hasMaestroFlows?: boolean
    jobDraft?: Record<string, unknown>
  }
  try {
    body = (await c.req.json()) as typeof body
  } catch {
    return c.json({ error: { code: 'invalid_body', message: 'Invalid JSON body' } }, 400)
  }
  if (!body.fingerprint) {
    return c.json({ error: { code: 'missing_fingerprint', message: 'fingerprint is required' } }, 400)
  }

  try {
    const [{ prisma }, native] = await Promise.all([
      import('../lib/prisma'),
      import('../services/native-release'),
    ])
    const project = await (prisma as any).project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })
    if (!project) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)

    const result = await native.startRelease({
      workspaceId: project.workspaceId,
      projectId,
      memberId: 'native-runtime',
      platforms: body.platforms?.length ? body.platforms : ['ios'],
      track: body.track ?? 'internal',
      fingerprint: body.fingerprint,
      hasMaestroFlows: body.hasMaestroFlows ?? false,
      jobDraft: body.jobDraft,
      apiBaseUrl: process.env.SHOGO_API_BASE_URL ?? 'https://api.shogo.ai',
    })
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof NativeReleaseHttpError) {
      return c.json(err.toJSON(), err.status as any)
    }
    console.error('[Internal] native release start failed', err)
    return c.json({ error: { code: 'native_release_failed', message: String((err as Error)?.message ?? err) } }, 500)
  }
})

/** POST …/releases/:releaseId/sources — the archive is up; start the test
 * workflow (or publish the update). This is the call that spends money. */
app.post('/projects/:projectId/native/releases/:releaseId/sources', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  let body: { bucketKey?: string; jobDraft?: Record<string, unknown> }
  try {
    body = (await c.req.json()) as typeof body
  } catch {
    return c.json({ error: { code: 'invalid_body', message: 'Invalid JSON body' } }, 400)
  }
  if (!body.bucketKey) {
    return c.json({ error: { code: 'missing_bucket_key', message: 'bucketKey is required' } }, 400)
  }

  try {
    const native = await import('../services/native-release')
    const result = await native.sourcesUploaded({
      releaseId: c.req.param('releaseId'),
      bucketKey: body.bucketKey,
      jobDraft: body.jobDraft,
      projectId,
    })
    return c.json(result, 202)
  } catch (err) {
    if (err instanceof NativeReleaseHttpError) {
      return c.json(err.toJSON(), err.status as any)
    }
    console.error('[Internal] native release sources failed', err)
    return c.json({ error: { code: 'native_release_failed', message: String((err as Error)?.message ?? err) } }, 500)
  }
})

/** GET …/releases/:releaseId — what the agent polls with `release_id`. */
app.get('/projects/:projectId/native/releases/:releaseId', async (c) => {
  const projectId = c.req.param('projectId')
  if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
  if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

  const { prisma } = await import('../lib/prisma')
  const release = await (prisma as any).nativeRelease.findFirst({
    where: { id: c.req.param('releaseId'), projectId },
    include: { builds: true },
  })
  if (!release) return c.json({ error: { code: 'not_found', message: 'Release not found' } }, 404)
  return c.json({ release })
})

export default app
