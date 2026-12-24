// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Runtime-facing `/api/internal/*` routes: the endpoints an agent-runtime
 * calls back into the API with (trust, checkpoints, heartbeat, plans,
 * history, workspace agent, workspace members, project lifecycle,
 * agent-call).
 *
 * Mounted by the cloud internal router (SA token OR runtime token) and by the
 * slim desktop composer (runtime token only). Keep this module free of the
 * cluster stack (`@kubernetes/client-node`, Redis, metal placement): anything
 * cloud-only is injected through `RuntimeInternalRoutesOptions` so the
 * desktop bundle does not pull it in. Routes whose capability is not provided
 * answer 501 instead of disappearing into a 404.
 */

import { Hono } from 'hono'
import { trace } from '@opentelemetry/api'
import type { Context } from 'hono'
import { join, resolve } from 'path'
import {
  recordCheckpointForCommit,
  listCheckpoints as listCheckpointsSvc,
  getCheckpoint as getCheckpointSvc,
  rollback as rollbackSvc,
  getDiff as getDiffSvc,
} from '../services/checkpoint.service'
import { prisma } from '../lib/prisma'
import type { Permission } from '@shogo/authz'
import { accessibleProjectsWhere, decide, enforceAbility, getRbacMode, loadAccess, resolveAgentActor } from '../lib/authz'
import {
  authorizeAttachmentAction,
  filterReadableAttachments,
  type AttachmentAuthorizer,
} from '../services/project-attachment.authz'
import { hydrateRepo } from '../services/git-repo-store'
import {
  attachProject,
  detachProject,
  getAttachedProjects,
} from '../services/workspace-session.service'
import { memberCallFailure, resolveWhileStarting } from '../lib/workspace-member-call'
import { signupTrustHoldResponse } from '../lib/signup-trust'
import { resolveWorkspaceRuntimeUrl } from '../lib/resolve-workspace-runtime-url'
import { isMetalEnabled } from '../lib/metal-eligibility'
import { projectPreviewUrl } from '../lib/project-preview-url'
import { rememberPreviewRegion } from '../lib/cloudflare-preview-region-kv'
import { REMOTE_IMPORT_MAX_BASE64_CHARS, remoteToolPermission } from '../lib/remote-tool-policy'
import { TRANSFER_MAX_ARCHIVE_BYTES } from '@shogo/shared-runtime/project-transfer-limits'
import {
  WORKSPACE_ROOT_SECRETS_MAX_PAYLOAD_BYTES,
  workspaceRuntimeKey,
} from '@shogo/shared-runtime/workspace-root-secrets'
import { deriveWorkspaceRuntimeToken } from '../lib/workspace-runtime-token'
import { getWorkspaceKind } from '../services/workspace.service'
import { getRuntimeManager } from '../lib/runtime/manager'
import { resolve as resolvePath } from 'path'
import { searchWorkspaceHistory, renderWorkspaceTranscript, readRuntimeChatTranscript, readWorkspacePlan } from '../lib/history-search'
import {
  workspaceAgentRoutes,
  type WorkspaceAgentAuthContext,
  type WorkspaceAgentRoutesConfig,
} from './workspace-agent'
import { workspaceMeetingRoutes } from './workspace-meetings'
import { agentChannelRoutes, type AgentChannelAuthContext } from './conversations'
import { agentBoardRoutes } from './work-boards'
import { agentMailRoutes } from './mail'
import { agentSocialRoutes } from './social'
import {
  createInternalAuthorizers,
  logAuthReject,
  projectIdFromRef,
  requestRoute,
  scopeDenied,
  SCOPE_ALLOWANCE_KEY,
  SCOPE_DENIAL_KEY,
  scopeRequesterUserId,
  type InternalAuthenticate,
  type InternalIdentity,
} from './internal-runtime-auth'
import { projectTrustRoutes } from './internal-project-trust'
import { signSharedFileToken, sharedFilePathProblem } from '../lib/shared-file-token'
import { mintSharedFileLink as mintSharedFileOnCloud } from '../lib/shared-file-mint'
import { withShogoPrFooter } from '@shogo/shared-runtime/agent-attribution'
import {
  REMOTE_DEVICE_CALL_HEADER,
  REMOTE_DEVICE_REQUESTER_HEADER,
} from '@shogo/shared-runtime/remote-device-call'
import { resolveConnectionAuth } from '../services/github-auth'
import { CREDENTIAL_APPROVAL_HEADER } from '../services/integration-credentials/approvals'
import {
  handOffRequesterTicket,
  REQUESTER_TICKET_HEADER,
  verifyRequesterTicket,
  verifyRequesterTicketInWorkspace,
  type RequesterTicket,
} from '../lib/requester-ticket'
import { signResumeToken } from '../services/integration-credentials/resume'
import { resolveChatByRef, resolveChatForUser, listChatMentionables } from '../lib/chat-mentionables'
import { handOffToChat } from '../services/chat-mention-delivery.service'
import { remapCheckpointCommitShas } from '../services/checkpoint-repo-repair.service'
import { waitForAgentCall } from '../lib/agent-call-store'
import { keepAliveJson, KEEPALIVE_HEADER, wantsKeepAlive } from '../lib/keepalive-json'

/** Where a connect link handed out in this turn should pick the conversation back up. */
type CredentialUseSource = 'shared' | 'personal' | 'delegate' | 'approved'

/** Which account a GitHub write used, for the tool call's "as …" label. */
function credentialUse(
  actor: { kind: 'connection'; onBehalfOf?: string } | { kind: 'personal'; login?: string; source: CredentialUseSource },
  author: string | undefined,
) {
  if (actor.kind === 'personal') {
    return { source: actor.source, actingAs: actor.login ? `@${actor.login}` : 'the requester' }
  }
  return {
    source: 'shared' as const,
    actingAs: author ? `project account (@${author})` : 'project account',
    ...(actor.onBehalfOf ? { onBehalfOf: actor.onBehalfOf } : {}),
  }
}

/** A person's name as plain text in a GitHub body: no mentions, links or markup. */
function attributionName(name: string): string {
  return name.replace(/[^\p{L}\p{N} .'_-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'a Shogo user'
}

function resumeTokenFor(ticket: RequesterTicket | null): string | undefined {
  const chatSessionId = ticket?.origin.kind === 'chat' ? ticket.origin.chatSessionId : undefined
  return ticket && chatSessionId ? signResumeToken({ userId: ticket.userId, chatSessionId }) : undefined
}

type ProjectLifecycleService = typeof import('../services/project-lifecycle.service')
type AgentCallService = typeof import('../services/agent-call.service')
type GitHubService = typeof import('../services/github.service')

export interface RuntimeInternalRoutesOptions {
  authenticate: InternalAuthenticate
  /** Cloud avatar storage; the workspace-agent router falls back to local disk. */
  saveAgentAvatar?: WorkspaceAgentRoutesConfig['saveAgentAvatar']
  /** Live mount/unmount on a metal workspace runtime (cloud only). */
  metalWorkspaceMember?: (
    workspaceId: string,
    op: 'mount' | 'unmount',
    projectId: string,
    realPath: string,
  ) => Promise<unknown>
  /** Backs the `project_*` / `system_apply` tools. */
  loadProjectLifecycle?: () => Promise<ProjectLifecycleService>
  /** Backs `project_call`. */
  loadAgentCall?: () => Promise<AgentCallService>
  /** Cloud-only GitHub App operations; omitted from the slim desktop bundle. */
  loadGitHub?: () => Promise<GitHubService>
  /**
   * Desktop resolves a shared-file target before signing it, so the link and
   * the download route cannot disagree about what `path` is relative to.
   * Omitted in cloud, where the project runtime owns the files.
   */
  resolveSharedFileTarget?: (
    scope: { projectId?: string; workspaceId: string; path: string },
  ) => Promise<{ target: string; normalizedPath: string } | null>
  /**
   * Test seam (SHO-493): the instance-tunnel transport a cross-workspace call
   * to a desktop-hosted workspace is forwarded over. Production leaves it out
   * and the real `routes/instances` tunnel is used.
   */
  _hostTunnel?: import('../lib/host-tunnel').TunnelTransport
}

export function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function requesterRequired(c: Context) {
  return c.json(
    { error: { code: 'requester_required', message: 'A signed requester is required for this action' } },
    403,
  )
}

/**
 * Prisma filter for the projects this caller may see, or null when the call
 * is unscoped (service account, or a runtime with no person while enforcement
 * is still off/shadow). A Response when enforcement is on and there is no actor.
 */
async function readableProjectFilter(
  c: Context,
  identity: InternalIdentity,
  workspaceId: string,
  claimedUserId?: unknown,
): Promise<Record<string, unknown> | null | Response> {
  const actor = await resolveAgentActor(c, identity, { workspaceId, claimedUserId })
  if (actor?.principal.userId && !actor.unscoped) {
    return accessibleProjectsWhere(actor.principal, workspaceId)
  }
  if (identity.kind === 'sa' || (await getRbacMode()) !== 'on') return null
  return requesterRequired(c)
}

/**
 * Permission check for a runtime acting as a person. Service accounts stay
 * unscoped (cluster-internal). With no actor, off/shadow keeps the old
 * workspace-scoped behavior; `on` refuses.
 */
async function enforceProjectPermission(
  c: Context,
  identity: InternalIdentity,
  workspaceId: string,
  projectId: string,
  permission: Permission,
  claimedUserId?: unknown,
): Promise<Response | null> {
  if (identity.kind === 'sa') return null
  const actor = await resolveAgentActor(c, identity, { workspaceId, claimedUserId })
  if (!actor?.principal.userId || actor.unscoped) {
    if ((await getRbacMode()) !== 'on') return null
    return requesterRequired(c)
  }
  const access = await loadAccess(actor.principal, { projectId })
  const decision = await decide(access, permission, actor.principal, `${c.req.method} ${c.req.path}`)
  if (!decision.ok) return c.json({ error: { code: decision.code, message: decision.message } }, decision.status)
  return null
}

/**
 * Authorizer for a cluster-internal runtime request. Mirrors
 * `sessionAttachmentAuthorizer` but resolves identity through the internal
 * actor model (service accounts stay unscoped) and uses the internal error
 * envelope.
 */
function internalAttachmentAuthorizer(
  c: Context,
  identity: InternalIdentity,
  workspaceId: string,
): AttachmentAuthorizer {
  return {
    async requireProject(projectId: string, permission: Permission) {
      const denied = await enforceProjectPermission(c, identity, workspaceId, projectId, permission)
      if (denied) return denied
      return { workspaceId }
    },
    async readableProjectsWhere() {
      return readableProjectFilter(c, identity, workspaceId)
    },
    crossWorkspace(targetProjectId: string) {
      return c.json(
        {
          error: {
            code: 'cross_workspace',
            message: `Project ${targetProjectId} is not in the same workspace as the anchor project`,
          },
        },
        409,
      )
    },
  }
}

function hideInaccessibleEdges<T extends { id: string; attachments?: Array<{ attachedProjectId: string }> }>(projects: T[]): T[] {
  const ids = new Set(projects.map((p) => p.id))
  return projects.map((p) => ({
    ...p,
    attachments: (p.attachments ?? []).filter((edge) => ids.has(edge.attachedProjectId)),
  }))
}

/** Metal never mounts a project into a runtime other than its own `ws:proj:<id>`. */
function metalMountingRemoved(): boolean {
  return process.env.SHOGO_LOCAL_MODE !== 'true' && isMetalEnabled()
}

/**
 * How long the internal preview route waits for a project runtime to start its
 * build before it answers `building`. Bounded well under Cloudflare's ~100s
 * silence limit, and the URL it returns is already valid.
 */
const PREVIEW_START_TIMEOUT_MS = 75_000

/**
 * Metal: a project lives in its own runtime, so an attach request records the
 * durable edge and answers `mounted: false` instead of mounting. It used to
 * answer 410 `mounting_removed`, which made `project_attach` fail on 100% of
 * calls (SHO-258 §3a) even though the attachment itself had been written.
 */
const NO_LIVE_MOUNT_NOTE =
  'Projects are not mounted into other runtimes. Reach this one with the `project` parameter or connect_project; the attachment takes effect for file access, not as a live member.'

function notMountedResponse(c: Context, extra: Record<string, unknown> = {}, status: 200 | 201 = 200) {
  return c.json({ ok: true, mounted: false, note: NO_LIVE_MOUNT_NOTE, ...extra }, status)
}

function unavailable(c: Context, capability: string) {
  return c.json(
    { error: { code: 'not_available', message: `${capability} is not available on this API` } },
    501,
  )
}

// Resolve the workspaces root the same way server.ts does so the internal
// checkpoint routes operate on the same on-disk repos as the public ones.
const WORKSPACES_DIR = process.env.WORKSPACES_DIR || resolve(process.cwd(), 'workspaces')

function internalWorkspacePath(projectId: string): string {
  return join(WORKSPACES_DIR, projectId)
}

/** Folder-linked projects have no Shogo-managed git → typed 409 (mirrors public route). */
function externalModeResponse(c: Context) {
  return c.json(
    {
      error: {
        code: 'checkpoints_disabled_in_external_mode',
        message:
          "Checkpoints are disabled for folder-linked projects. Use your own git workflow — Shogo doesn't manage the repo.",
      },
    },
    409,
  )
}

async function loadProjectForCheckpoints(projectId: string) {
  return prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, workingMode: true } as any,
  })
}


export function runtimeInternalRoutes(opts: RuntimeInternalRoutesOptions): Hono {
  const {
    authenticate,
    saveAgentAvatar,
    metalWorkspaceMember,
    loadProjectLifecycle,
    loadAgentCall,
    loadGitHub,
    resolveSharedFileTarget,
    _hostTunnel,
  } = opts
  const {
    validateAuth,
    authorizeWorkspaceScope,
    authorizeWorkspaceRuntimeRequest,
    authorizeCrossWorkspace,
    authorizeCrossWorkspaceTarget,
  } = createInternalAuthorizers(authenticate)
  const app = new Hono()

  /**
   * Resolve the credential for one tool call from the runtime. The person
   * comes from the signed requester ticket. `X-Credential-Approval` names an
   * approval someone granted from a card for this call; it is spent here,
   * once, on success.
   */
  async function resolveForCall(
    c: Context,
    projectId: string,
    provider: string,
    op: 'read' | 'write',
    toolName: string | null,
  ) {
    const credentials = await import('../services/integration-credentials')
    const approvals = await import('../services/integration-credentials/approvals')
    const ticket = verifyRequesterTicket(c.req.header(REQUESTER_TICKET_HEADER), projectId)
    const approvalId = c.req.header(CREDENTIAL_APPROVAL_HEADER)?.trim()
    let approval: { approvalId: string; approverUserId: string; requesterUserId: string | null } | undefined
    if (approvalId) {
      const state = await approvals.approvalState(projectId, approvalId)
      if (state.state !== 'approved' || state.provider !== provider || state.op !== op) {
        return {
          ok: false as const,
          code: state.state === 'denied' ? 'approval_denied' as const : 'approval_expired' as const,
          message: state.state === 'denied' ? 'The request to use a personal account was denied.' : 'That approval is no longer valid.',
        }
      }
      approval = { approvalId, approverUserId: state.approverUserId, requesterUserId: state.requesterUserId }
    }
    const result = await credentials.resolveIntegrationCredential({
      projectId,
      provider,
      op,
      requesterUserId: ticket?.userId ?? null,
      resume: resumeTokenFor(ticket),
      canAsk: approval ? true : ticket?.origin.kind !== 'event',
      origin: ticket?.origin,
      approval,
      approve: async () => {
        const place = await approvals.approvalPlaceFor(projectId, ticket)
        if (!place) return null
        const adapter = credentials.getCredentialProvider(provider)
        return approvals.requestCredentialApproval({
          projectId,
          provider,
          providerLabel: adapter?.label(provider) ?? provider,
          op,
          toolName,
          ticket,
          place,
        })
      },
    })
    if (approval && result.ok && !(await approvals.markApprovalUsed(approval.approvalId))) {
      return { ok: false as const, code: 'approval_expired' as const, message: 'That approval was already used.' }
    }
    return result
  }

  /**
   * Who a GitHub write runs as. `connection` keeps the project's own
   * connection; `personal` is a person's own token (the requester, an
   * approver, or the project's delegate); `blocked` is the 409 to return
   * instead.
   */
  async function githubWriteActor(
    c: Context,
    projectId: string,
    toolName: string,
  ): Promise<
    | { kind: 'connection'; onBehalfOf?: string }
    | { kind: 'personal'; token: string; login?: string; source: CredentialUseSource }
    | { kind: 'blocked'; response: Response }
  > {
    const credentials = await import('../services/integration-credentials')
    const policy = await credentials.getPolicy(projectId, 'github')
    if (policy.writeChain[0] === 'shared') {
      const ticket = verifyRequesterTicket(c.req.header(REQUESTER_TICKET_HEADER), projectId)
      const onBehalfOf = ticket ? await credentials.requesterDisplayName(ticket.userId) : null
      return onBehalfOf ? { kind: 'connection', onBehalfOf } : { kind: 'connection' }
    }
    const { ensureDefaultCredentialProviders } = await import('../services/integration-credentials/defaults')
    ensureDefaultCredentialProviders({ loadGitHub })
    const result = await resolveForCall(c, projectId, 'github', 'write', toolName)
    if (!result.ok) {
      const extra = {
        ...('connectUrl' in result && result.connectUrl ? { connectUrl: result.connectUrl } : {}),
        ...(result.code === 'approval_pending' ? { approvalId: result.approvalId, expiresAt: result.expiresAt } : {}),
      }
      return { kind: 'blocked', response: c.json({ error: { code: result.code, message: result.message, ...extra } }, 409) }
    }
    if (result.userId && result.credential.token) {
      return { kind: 'personal', token: result.credential.token, login: result.credential.login, source: result.source }
    }
    return { kind: 'connection', ...(result.onBehalfOf ? { onBehalfOf: result.onBehalfOf } : {}) }
  }

  /**
   * POST /api/internal/heartbeat/complete
   *
   * Called by the agent pod after a heartbeat tick finishes.
   * Updates lastHeartbeatAt in the DB. Authenticated via K8s SA token.
   */
  app.post('/heartbeat/complete', async (c) => {
    // Parse body first so we have projectId for runtime-token validation
    const body = await c.req.json()
    const projectId = body.projectId as string

    if (!projectId || typeof projectId !== 'string') {
      return c.json({ error: 'projectId is required' }, 400)
    }

    if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    try {
      const { prisma } = await import('../lib/prisma')
      await prisma.agentConfig.updateMany({
        where: { projectId },
        data: { lastHeartbeatAt: new Date() },
      })

      return c.json({ ok: true })
    } catch (err: any) {
      console.error(`[Internal] Failed to update heartbeat completion for ${projectId}:`, err.message)
      return c.json({ error: 'Failed to update heartbeat completion' }, 500)
    }
  })

  /**
   * POST /api/internal/reminders/notify
   *   body: { workspaceId, projectId?, userId?, title, body, actionUrl?,
   *           dedupeKey?, metadata?, type?, pushType?, channelId? }
   *
   * Boundary capability behind the runtime `notify_user` tool: write one
   * in-app notification row for the user, then (when the row was newly
   * created) send an OS push to their registered devices. This is the "reach
   * the user" half of the reminder path — the agent detects a due reminder in
   * MEMORY.md and calls the tool; there is no server-side reminder row or
   * scheduler here (see issue #1046).
   *
   * `userId` is optional: without it the workspace owner is the recipient, so a
   * runtime-side notice that is not about one specific user (the workspace
   * backup parking itself, SHO-180) can still reach a human.
   *
   * `type` is an existing `NotificationType` member (the enum is deliberately
   * NOT migrated — reminder-specific context rides in `metadata`), and
   * `dedupeKey` makes the row best-effort idempotent via
   * `createNotification`. `pushType`/`channelId` are the parameterized push
   * `data.type` / Android channel; both default to `chat-complete` so the
   * payload shape is unchanged unless a caller opts in.
   *
   * Auth: workspace/project runtime token or K8s SA token, scoped to the
   * workspace in the body (same pattern as `/agent-cost-metrics`).
   */
  app.post('/reminders/notify', async (c) => {
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : null
    const projectId = typeof body.projectId === 'string' ? body.projectId : undefined
    if (!(await authorizeWorkspaceScope(c, workspaceId, projectId))) {
      return scopeDenied(c)
    }

    const userId = typeof body.userId === 'string' && body.userId
      ? body.userId
      // A runtime knows its workspace, not its users: fall back to the
      // workspace owner so a runtime-originated notice (e.g. "your workspace
      // backup is failing", SHO-180) can reach a human.
      : workspaceId
        ? ((await prisma.member.findFirst({
            where: { workspaceId, projectId: null, role: 'owner' },
            orderBy: { createdAt: 'asc' },
            select: { userId: true },
          }))?.userId ?? '')
        : ''
    const title = typeof body.title === 'string' ? body.title.trim() : ''
    const message = typeof body.body === 'string' ? body.body : ''
    if (!userId || !title || !message) {
      return c.json({ error: 'userId, title, and body are required' }, 400)
    }

    // Reuse an EXISTING NotificationType member — the enum is intentionally not
    // migrated for reminders, so the reminder-specific bits live in `metadata`.
    const type = typeof body.type === 'string' && body.type ? body.type : 'workspace_updated'
    const pushType = typeof body.pushType === 'string' && body.pushType ? body.pushType : 'chat-complete'
    const channelId = typeof body.channelId === 'string' && body.channelId ? body.channelId : 'chat-complete'
    const actionUrl = typeof body.actionUrl === 'string' && body.actionUrl ? body.actionUrl : undefined
    const dedupeKey = typeof body.dedupeKey === 'string' && body.dedupeKey ? body.dedupeKey : undefined
    const metadata =
      body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
        && JSON.stringify(body.metadata).length <= 4_096
        ? (body.metadata as Record<string, unknown>)
        : undefined

    try {
      const { createNotification } = await import('../services/notification.service')
      const row = await createNotification({
        userId,
        // `type` is validated by the DB enum; a bad value simply fails the
        // best-effort insert and no push is sent (see below).
        type: type as any,
        title,
        message,
        ...(actionUrl ? { actionUrl } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(metadata ? { metadata } : {}),
      })

      // Only push when a new inbox row was created, so a deduped retry (or a
      // failed insert) does not deliver the same reminder twice. Exactly-once
      // is best-effort — `dedupeKey` has no unique index.
      if (row) {
        const { sendPushToUser } = await import('../lib/push-notifications')
        await sendPushToUser(userId, {
          title,
          body: message,
          type: pushType,
          channelId,
          data: {
            ...(metadata ?? {}),
            ...(dedupeKey ? { dedupeKey } : {}),
            ...(actionUrl ? { actionUrl } : {}),
          },
        })
      }

      return c.json({ ok: true, created: Boolean(row), id: row?.id ?? null })
    } catch (err: any) {
      console.error(`[Internal] Failed to notify user ${userId}:`, err?.message ?? err)
      return c.json({ error: 'Failed to notify user' }, 500)
    }
  })

  /**
   * PUT /api/internal/heartbeat/config/:projectId
   *
   * DEPRECATED shim over the heartbeat config service. Agents now change
   * heartbeat settings through `PATCH /api/internal/projects/:id/config`
   * (`configureProject`); this stays for one release because cloud runtime
   * images can lag behind API deploys. Enforces the same paid-plan gate as
   * the UI route.
   */
  app.put('/heartbeat/config/:projectId', async (c) => {
    const projectId = c.req.param('projectId')

    if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    const body = await c.req.json()

    try {
      const { updateHeartbeatConfig, HeartbeatConfigError } = await import('../services/heartbeat-config.service')
      try {
        const { config } = await updateHeartbeatConfig(
          projectId,
          {
            heartbeatEnabled: typeof body.heartbeatEnabled === 'boolean' ? body.heartbeatEnabled : undefined,
            heartbeatInterval: typeof body.heartbeatInterval === 'number' ? body.heartbeatInterval : undefined,
            quietHoursStart: body.quietHoursStart,
            quietHoursEnd: body.quietHoursEnd,
            quietHoursTimezone: body.quietHoursTimezone,
          },
          { alwaysReschedule: true },
        )
        return c.json({ ok: true, nextHeartbeatAt: config.nextHeartbeatAt })
      } catch (err) {
        if (err instanceof HeartbeatConfigError) {
          if (err.code === 'not_found') return c.json({ error: 'Agent config not found' }, 404)
          if (err.code === 'paywall') {
            return c.json({ error: { code: 'paywall', message: err.message } }, 402)
          }
        }
        throw err
      }
    } catch (err: any) {
      console.error(`[Internal] Failed to update heartbeat config for ${projectId}:`, err.message)
      return c.json({ error: 'Failed to update heartbeat config' }, 500)
    }
  })

  /**
   * GET /api/internal/subagent-overrides/resolve
   *   ?workspaceId=...&projectId=...&agentType=...
   *
   * Called by agent-runtime spawning a sub-agent to learn whether the user has
   * overridden the built-in default model for this agent type. Authenticated
   * via K8s SA token or HMAC-signed `x-runtime-token`.
   *
   * Returns 200 { override: { model, provider, source } | null }.
   */
  app.get('/subagent-overrides/resolve', async (c) => {
    const workspaceId = c.req.query('workspaceId')
    const projectId = c.req.query('projectId') || undefined
    const agentType = c.req.query('agentType')
    // Phase 3.2 — optional bucket key so the experiment assignment is stable
    // for repeated calls with the same agentRunId (no double-assignment within
    // a single chat turn).
    const bucketKey = c.req.query('bucketKey') || undefined

    if (!workspaceId || !agentType) {
      return c.json({ error: 'workspaceId and agentType are required' }, 400)
    }

    if (!(await authorizeWorkspaceScope(c, workspaceId, projectId))) {
      return scopeDenied(c)
    }

    try {
      const { resolveSubagentModelOverride, pickExperimentModel } = await import(
        '../services/cost-analytics.service'
      )
      const override = await resolveSubagentModelOverride(workspaceId, agentType, projectId)
      if (override) return c.json({ override, experiment: null })

      // No explicit override — fall back to the active experiment, if any.
      const exp = await pickExperimentModel(workspaceId, agentType, bucketKey)
      return c.json({ override: null, experiment: exp })
    } catch (err: any) {
      console.error(`[Internal] Failed to resolve subagent override for ${workspaceId}/${agentType}:`, err.message)
      return c.json({ error: 'Failed to resolve override' }, 500)
    }
  })

  /**
   * POST /api/internal/agent-cost-metrics
   *   body: { workspaceId, projectId?, agentRunId?, agentType, model,
   *           inputTokens, outputTokens, cachedInputTokens?, cacheWriteTokens?, toolCalls,
   *           creditCost, wallTimeMs, success, hitMaxTurns?, loopDetected?,
   *           escalated?, responseEmpty? }
   *
   * Called by agent-runtime when a sub-agent run completes (Phase 2.1). The
   * runtime emits the legacy `success` flag plus the multi-signal quality
   * fields; the API server persists them so the recommendation gate can score
   * runs on real quality instead of "didn't throw".
   *
   * Authenticated like the override endpoint above.
   */
  app.post('/agent-cost-metrics', async (c) => {
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const projectId = typeof body.projectId === 'string' ? body.projectId : undefined
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : null
    // The target workspace comes from the body, so a project/workspace runtime
    // token must be checked against it — otherwise any pod could write metrics
    // (and skew model-quality analytics) for a workspace it doesn't belong to.
    if (!(await authorizeWorkspaceScope(c, workspaceId, projectId))) {
      return scopeDenied(c)
    }

    const agentType = typeof body.agentType === 'string' ? body.agentType : null
    const model = typeof body.model === 'string' ? body.model : null
    if (!workspaceId || !agentType || !model) {
      return c.json({ error: 'workspaceId, agentType, and model are required' }, 400)
    }

    try {
      const { recordAgentCostMetric } = await import('../services/cost-analytics.service')
      await recordAgentCostMetric({
        workspaceId,
        projectId,
        agentRunId: typeof body.agentRunId === 'string' ? body.agentRunId : undefined,
        agentType,
        model,
        inputTokens: numberOr(body.inputTokens, 0),
        outputTokens: numberOr(body.outputTokens, 0),
        cachedInputTokens: numberOr(body.cachedInputTokens, 0),
        cacheWriteTokens: numberOr(body.cacheWriteTokens, 0),
        toolCalls: numberOr(body.toolCalls, 0),
        creditCost: numberOr(body.creditCost, 0),
        wallTimeMs: numberOr(body.wallTimeMs, 0),
        success: body.success !== false,
        hitMaxTurns: body.hitMaxTurns === true,
        loopDetected: body.loopDetected === true,
        escalated: body.escalated === true,
        responseEmpty: body.responseEmpty === true,
        // Free-form correlation (e.g. `pipelineRunId` from `project_call`).
        // Bounded so a runtime can't stuff arbitrary payloads into analytics.
        metadata:
          body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
            && JSON.stringify(body.metadata).length <= 4_096
            ? (body.metadata as Record<string, unknown>)
            : undefined,
      })
      return c.json({ ok: true })
    } catch (err: any) {
      console.error('[Internal] Failed to record agent cost metric:', err.message)
      return c.json({ error: 'Failed to record metric' }, 500)
    }
  })

  /**
   * Cross-workspace transport (SHO-389), in one place rather than in every
   * route.
   *
   * A call from the Personal workspace's agent to *another* workspace is
   * answered or forwarded by whichever instance owns that workspace's data: a
   * cloud workspace from a signed-in desktop goes out through `relayToCloud`
   * with that workspace's device key; a workspace whose compute is a paired
   * desktop is forwarded over that host's tunnel, to the same path on the
   * desktop's local API, which holds its boards, cards and chat in SQLite
   * (SHO-493). Every other request — and every call in the runtime's own
   * workspace — falls straight through to the route, unchanged.
   *
   * The check runs here, before anything leaves the machine, because this is
   * the only side holding the person's requester ticket and approval record.
   * The instance that then runs the call re-checks its own rows.
   */
  app.use('/workspaces/:workspaceId/*', async (c, next) => {
    const target = c.req.param('workspaceId')
    if (!target) return next()
    const identity = await authenticate(c)
    if (identity?.kind !== 'workspace' || identity.workspaceId === target) return next()

    const { resolveTargetHome } = await import('../lib/cross-workspace')
    const home = await resolveTargetHome(target)
    if (home.kind === 'local') return next()

    const allowed = await authorizeCrossWorkspaceTarget(c, {
      identity,
      tokenWorkspaceId: identity.workspaceId,
      targetWorkspaceId: target,
    })
    if (!allowed.ok) {
      ;(c as any).set?.(SCOPE_DENIAL_KEY, allowed)
      return scopeDenied(c)
    }
    // The forwarded call names the person it is for, and the routes below read
    // them from this slot, so it has to be set here too (SHO-389).
    ;(c as any).set?.(SCOPE_ALLOWANCE_KEY, allowed)

    if (home.kind === 'cloud') {
      const body =
        c.req.method === 'GET' || c.req.method === 'HEAD' ? undefined : await c.req.json().catch(() => undefined)
      const relayed = await relayToCloud(c, target, c.req.path, body)
      if (relayed) return relayed
      return c.json(
        {
          error: {
            code: 'cloud_unreachable',
            message: `That workspace lives in Shogo Cloud, which this machine can't reach right now.`,
          },
        },
        502,
      )
    }
    if (home.kind === 'desktop') {
      const { CROSS_WORKSPACE_TOOL_HEADER, forwardToHost } = await import('../lib/cross-workspace')
      // A desktop's own API cannot reach another desktop, and its SQLite does
      // not hold that workspace's rows: only the cloud can forward. Say so
      // instead of answering from the wrong database (SHO-493).
      if (process.env.SHOGO_LOCAL_MODE === 'true') {
        const name = await prisma.workspace
          .findUnique({ where: { id: target }, select: { name: true } })
          .then((w) => w?.name ?? null)
          .catch(() => null)
        return c.json(
          {
            error: {
              code: 'desktop_hosted',
              message: `${name ?? 'That workspace'} runs on a paired desktop, and a call from this machine can only reach it through Shogo Cloud.`,
            },
          },
          503,
        )
      }
      // A forwarded call acts for the person on the verified ticket; with no
      // person there is nobody to attribute the desktop's write to.
      if (!allowed.userId) {
        return c.json(
          {
            error: {
              code: 'requester_ticket_required',
              message: "A cross-workspace call needs the person it is made for. Start the turn from that person's chat.",
            },
          },
          403,
        )
      }
      return forwardToHost(
        c,
        {
          hostInstanceId: home.hostInstanceId,
          requesterUserId: allowed.userId,
          callerWorkspaceId: identity.workspaceId,
          tool: c.req.header(CROSS_WORKSPACE_TOOL_HEADER) ?? null,
        },
        { _tunnel: _hostTunnel },
      )
    }
    return c.json(
      {
        error: {
          code: home.code,
          message: home.message,
        },
      },
      home.code === 'not_a_member' ? 403 : home.code === 'cloud_signed_out' ? 401 : 502,
    )
  })

  /**
   * The same transport for a call named by **project** rather than workspace
   * (SHO-389): `project_call` into another workspace.
   *
   * The target workspace cannot be read from the URL, and a cloud project has
   * no local row, so it comes from the header the runtime's gate set — the same
   * target the agent asked for with `workspace`, still subject to the person's
   * ticket, their ownership of the Personal workspace, membership there and an
   * approval for the write. A project in a workspace this instance serves falls
   * through to the route, which does that check itself.
   */
  app.use('/projects/:projectId/*', async (c, next) => {
    if (process.env.SHOGO_LOCAL_MODE !== 'true') return next()
    const identity = await authenticate(c)
    if (identity?.kind !== 'workspace') return next()
    const projectId = c.req.param('projectId')
    if (!projectId || !projectIdFromRef(projectId)) return next()

    const local = (await prisma.project
      .findUnique({ where: { id: projectId }, select: { workspaceId: true } })
      .catch(() => null)) as { workspaceId: string } | null
    if (local?.workspaceId === identity.workspaceId) return next()

    const { CROSS_WORKSPACE_TARGET_HEADER } = await import('../lib/cross-workspace')
    const target = c.req.header(CROSS_WORKSPACE_TARGET_HEADER) ?? local?.workspaceId ?? null
    if (!target || target === identity.workspaceId) return next()

    const { resolveTargetHome } = await import('../lib/cross-workspace')
    const home = await resolveTargetHome(target)
    if (home.kind === 'local') return next()

    const allowed = await authorizeCrossWorkspaceTarget(c, {
      identity,
      tokenWorkspaceId: identity.workspaceId,
      targetWorkspaceId: target,
      write: true,
    })
    if (!allowed.ok) {
      ;(c as any).set?.(SCOPE_DENIAL_KEY, allowed)
      return scopeDenied(c)
    }
    ;(c as any).set?.(SCOPE_ALLOWANCE_KEY, allowed)

    if (home.kind === 'cloud') {
      const body = await c.req.json().catch(() => undefined)
      const relayed = await relayToCloud(c, target, c.req.path, body)
      if (relayed) return relayed
      return c.json(
        {
          error: {
            code: 'cloud_unreachable',
            message: `That project lives in Shogo Cloud, which this machine can't reach right now.`,
          },
        },
        502,
      )
    }
    return c.json(
      {
        error: {
          code: 'desktop_offline',
          message: `That project runs on a paired desktop, which is not connected right now.`,
        },
      },
      503,
    )
  })

  // ---------------------------------------------------------------------------
  // Workspace agent profile and goals (universal workspace primitives; see
  // routes/workspace-agent.ts). Mounted here with the runtime-pod / SA
  // authorization strategy — the handler implementation is shared with the
  // session-authenticated mount in server.ts so the two surfaces can't drift.
  // ---------------------------------------------------------------------------

  app.route(
    '/',
    workspaceAgentRoutes({
      saveAgentAvatar,
      authorize: async (c): Promise<WorkspaceAgentAuthContext | Response> => {
        const workspaceId = c.req.param('workspaceId')
        if (!(await authorizeWorkspaceScope(c, workspaceId))) {
          return scopeDenied(c)
        }
        const identity = await authenticate(c)
        if (!identity) return c.json({ error: 'Unauthorized' }, 401)
        return { workspaceId, identity }
      },
    }),
  )
  app.route(
    '/',
    workspaceMeetingRoutes({
      authorize: async (c): Promise<WorkspaceAgentAuthContext | Response> => {
        const workspaceId = c.req.param('workspaceId')
        if (!(await authorizeWorkspaceScope(c, workspaceId))) {
          return scopeDenied(c)
        }
        return { workspaceId }
      },
    }),
  )

  app.route(
    '/',
    agentChannelRoutes({
      authorize: async (c): Promise<AgentChannelAuthContext | Response> => {
        const workspaceId = c.req.param('workspaceId')
        if (!(await authorizeWorkspaceScope(c, workspaceId))) {
          return scopeDenied(c)
        }
        const identity = await authenticate(c)
        // A project-scoped token pins the author. A workspace runtime may speak as a project of this
        // workspace it claims to be (a project with attachments runs as a workspace runtime anchored on
        // itself); with no claim it speaks as the workspace agent.
        const projectId = identity?.kind === 'project' ? identity.projectId : undefined
        // A cross-workspace call is made for a person; attribute the post to them,
        // and remember that the authorizer verified them (SHO-493).
        const requesterId = scopeRequesterUserId(c)
        return {
          workspaceId,
          projectId,
          ...(requesterId ? { userId: requesterId, crossWorkspaceRequesterId: requesterId } : {}),
        }
      },
    }),
  )

  app.route(
    '/',
    agentBoardRoutes({
      authorize: async (c) => {
        const workspaceId = c.req.param('workspaceId')
        if (!(await authorizeWorkspaceScope(c, workspaceId))) {
          return scopeDenied(c)
        }
        const identity = await authenticate(c)
        const projectId = identity?.kind === 'project' ? identity.projectId : undefined
        // A cross-workspace call is made for a person; attribute the write to them.
        const userId = scopeRequesterUserId(c)
        return { workspaceId, projectId, ...(userId ? { userId } : {}) }
      },
    }),
  )

  app.route(
    '/',
    agentMailRoutes({
      authorize: async (c) => {
        const workspaceId = c.req.param('workspaceId')
        if (!(await authorizeWorkspaceScope(c, workspaceId))) {
          return scopeDenied(c)
        }
        const identity = await authenticate(c)
        const projectId = identity?.kind === 'project' ? identity.projectId : undefined
        return { workspaceId, projectId }
      },
    }),
  )

  // Social management mirrors the user routes so `social_media` and the UI can
  // never drift apart: same bodies, same services, one provider path.
  app.route(
    '/',
    agentSocialRoutes({
      authorize: async (c) => {
        const workspaceId = c.req.param('workspaceId')
        if (!(await authorizeWorkspaceScope(c, workspaceId))) {
          return scopeDenied(c)
        }
        const identity = await authenticate(c)
        const projectId = identity?.kind === 'project' ? identity.projectId : undefined
        return { workspaceId, projectId }
      },
    }),
  )

  /**
   * `chat_handoff`: deliver a message into another chat and start its turn,
   * acting as the person whose turn this is. The person comes from the signed
   * requester ticket (never from the body), and the target chat must be one
   * they can open — the same rule the composer picker follows.
   */
  app.post('/workspaces/:workspaceId/chat-handoff', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) {
      return scopeDenied(c)
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const chat = typeof body?.chat === 'string' ? body.chat.trim() : ''
    const message = typeof body?.message === 'string' ? body.message : ''
    const sourceChatId = typeof body?.sourceChatId === 'string' ? body.sourceChatId : null
    if (!chat || !message.trim()) {
      return c.json({ error: { code: 'invalid_body', message: 'chat and message are required' } }, 400)
    }
    const ticket = await verifyRequesterTicketInWorkspace(c.req.header(REQUESTER_TICKET_HEADER), workspaceId)
    if (!ticket) {
      return c.json({ error: { code: 'requester_required', message: 'A signed requester is required for this action' } }, 403)
    }
    const target = await resolveChatByRef(ticket.userId, chat)
    if (!target) {
      // A wrong id is one correction, not a loop: hand back the chats this
      // person can actually open so the agent stops guessing (SHO-118).
      const reachable = await listChatMentionables({ userId: ticket.userId, limit: 8 })
      return c.json(
        {
          error: {
            code: 'chat_not_found',
            message: `No chat "${chat}" the requester can open`,
            reachable: reachable.map((entry) => entry.title),
          },
        },
        404,
      )
    }
    const delivered = await handOffToChat({
      targetChatId: target.id,
      text: message,
      actingUserId: ticket.userId,
      sourceSessionId: sourceChatId ?? (ticket.origin.kind === 'chat' ? ticket.origin.chatSessionId ?? null : null),
    })
    if (!delivered) {
      return c.json({ error: { code: 'not_delivered', message: 'The chat could not take the message' } }, 409)
    }
    return c.json({ delivered })
  })

  /**
   * `chat-reachable`: which of these chat ids the requester can actually open.
   * The runtime's "other chats" list comes from its own session store and is
   * independent of this API's access rule, which is how the prompt came to
   * advertise chats `chat_handoff` then refused. The runtime asks here so the
   * list it renders cannot over-promise (SHO-118).
   */
  app.get('/workspaces/:workspaceId/chat-reachable', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) {
      return scopeDenied(c)
    }
    const ids = (c.req.query('ids') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .slice(0, 20)
    if (!ids.length) return c.json({ reachable: [] })
    const ticket = await verifyRequesterTicketInWorkspace(c.req.header(REQUESTER_TICKET_HEADER), workspaceId)
    if (!ticket) {
      return c.json({ error: { code: 'requester_required', message: 'A signed requester is required for this action' } }, 403)
    }
    const resolved = await Promise.all(ids.map((id) => resolveChatForUser(ticket.userId, id).catch(() => null)))
    return c.json({ reachable: resolved.flatMap((chat, index) => (chat ? [ids[index]] : [])) })
  })

  /**
   * The workspace-wide agent pause, so a woken runtime can say so in its prompt
   * and stop instead of starting work (SHO-118). The pause is set and lifted
   * through `agent_run_stop`; this only reads it.
   */
  app.get('/workspaces/:workspaceId/agents-paused', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) {
      return scopeDenied(c)
    }
    const { readWorkspacePause } = await import('../services/workspace-pause.service')
    return c.json({ paused: await readWorkspacePause(workspaceId) })
  })

  // ---------------------------------------------------------------------------
  // Workspace meta-agent membership
  // ---------------------------------------------------------------------------

  /**
   * User-facing project catalog for this workspace: what `list_projects`
   * returns to the agent for chat display, and what the mount/unmount member
   * endpoints below use to authorize attaching a project to a session.
   * Excludes `hidden` projects (personal-companion builder delegates, or any
   * workspace's explicitly-hidden projects) — those are resolved by id only
   * (`project_call`), never surfaced in a list a user or chat transcript can
   * read. `list_projects`/`mount_project`/`unmount_project` are themselves
   * disabled for the `personal` capability profile (see
   * `capability-profiles.ts`), so this only affects team workspaces today.
   */
  async function accessibleWorkspaceProjects(workspaceId: string, where: Record<string, unknown> | null) {
    return prisma.project.findMany({
      where: {
        AND: [{ workspaceId, hidden: false }, ...(where ? [where] : [])],
      },
      select: { id: true, name: true, description: true, createdBy: true },
      orderBy: { name: 'asc' },
    })
  }

  /** The person history is filtered for. `undefined` keeps the legacy unscoped read. */
  async function historyActorId(c: Context, workspaceId: string): Promise<string | undefined | Response> {
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const actor = await resolveAgentActor(c, identity, { workspaceId, claimedUserId: c.req.query('userId') })
    if (actor?.principal.userId && !actor.unscoped) return actor.principal.userId
    if (identity.kind === 'sa' || (await getRbacMode()) !== 'on') return undefined
    return requesterRequired(c)
  }

  async function workspaceRuntimeMemberCall(
    workspaceId: string,
    attachedProjectIds: string[],
    path: string,
    init: RequestInit,
    opts: { readonlyProjectIds?: string[]; hostRealPath?: string } = {},
  ) {
    const resolved = await resolveWhileStarting(() =>
      resolveWorkspaceRuntimeUrl(workspaceId, {
        attachedProjectIds,
        runtimeManager: getRuntimeManager(),
        alwaysEnabled: true,
        logTag: 'WorkspaceMembers',
      }),
    )
    const requestJson =
      typeof init.body === 'string' ? JSON.parse(init.body) : {}
    if (resolved.mode === 'metal' && path.startsWith('/internal/workspace/members')) {
      const projectId =
        typeof requestJson?.id === 'string'
          ? requestJson.id
          : decodeURIComponent(path.split('/').pop() || '')
      if (!metalWorkspaceMember) throw new Error('metal workspace runtimes are not available on this API')
      const result = await metalWorkspaceMember(
        workspaceId,
        path.endsWith('/members') ? 'mount' : 'unmount',
        projectId,
        `/app/workspace/${projectId}`,
      )
      return { resolved, body: result }
    }
    if (resolved.mode === 'host') {
      await getRuntimeManager().refreshWorkspaceMergedRoot(
        workspaceId,
        attachedProjectIds,
        opts.readonlyProjectIds ?? [],
      )
    }
    let requestBody = init.body
    if (resolved.mode === 'host' && opts.hostRealPath && typeof requestBody === 'string') {
      const parsed = JSON.parse(requestBody)
      parsed.realPath = opts.hostRealPath
      requestBody = JSON.stringify(parsed)
    }
    const headers = new Headers(init.headers)
    headers.set('Content-Type', 'application/json')
    headers.set('x-runtime-token', deriveWorkspaceRuntimeToken(workspaceId))
    // Guarded (SHO-699): every workspace-member call names the runtime it is
    // meant for; `retryOnMisroute` is off because POST/PUT/DELETE member calls
    // are not idempotent — the caller sees the refusal instead.
    const { runtimeFetch } = await import('../lib/runtime-fetch')
    const response = await runtimeFetch({
      runtimeKey: resolved.runtimeKey,
      logTag: 'WorkspaceMembers',
      retryOnMisroute: false,
      init: { ...init, headers, ...(requestBody ? { body: requestBody } : {}) },
      resolve: async () => `${resolved.url}${path}`,
    })
    const responseBody = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new Error(responseBody?.error?.message || responseBody?.error || `workspace runtime HTTP ${response.status}`)
    }
    return { resolved, body: responseBody }
  }

  app.get('/workspaces/:workspaceId/projects', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const identity = await authorizeWorkspaceRuntimeRequest(c, workspaceId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const sessionId = c.req.query('sessionId')
    const visible = await readableProjectFilter(c, identity, workspaceId, c.req.query('userId'))
    if (visible instanceof Response) return visible
    const projects = await accessibleWorkspaceProjects(workspaceId, visible)
    const attached = sessionId ? await getAttachedProjects(sessionId) : []
    const attachedIds = new Set(attached.map((row) => row.projectId))
    return c.json({
      projects: projects.map((project) => ({
        ...project,
        mounted: attachedIds.has(project.id),
        attachMode: attached.find((row) => row.projectId === project.id)?.attachMode ?? null,
      })),
    })
  })

  app.get('/workspaces/:workspaceId/history/search', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) return scopeDenied(c)
    const userId = await historyActorId(c, workspaceId)
    if (userId instanceof Response) return userId
    const rawKind = c.req.query('kind')
    const kind = rawKind === 'chat' || rawKind === 'plan' ? rawKind : 'all'
    return c.json({
      workspaceId,
      kind,
      ...(await searchWorkspaceHistory({
        workspaceId,
        userId,
        query: c.req.query('q') || c.req.query('query') || '',
        kind,
        limit: Number(c.req.query('limit') || 8),
        excludeSessionId: c.req.query('exclude') || undefined,
      })),
    })
  })

  app.get('/workspaces/:workspaceId/history/read', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) return scopeDenied(c)
    const userId = await historyActorId(c, workspaceId)
    if (userId instanceof Response) return userId
    const kind = c.req.query('kind')
    const id = c.req.query('id')
    if ((kind !== 'chat' && kind !== 'plan') || !id) return c.json({ error: 'kind and id are required' }, 400)
    if (kind === 'plan') {
      const plan = await readWorkspacePlan(id, { workspaceId, userId })
      return plan ? c.json(plan) : c.json({ error: 'Not found' }, 404)
    }
    const transcript = await readRuntimeChatTranscript(id, {
      workspaceId,
      userId,
      from: Number(c.req.query('from') || 0),
      limit: Number(c.req.query('limit') || 100),
    })
    return transcript ? c.json(transcript) : c.json({ error: 'Not found' }, 404)
  })

  app.get('/chat-sessions/:chatSessionId/transcript', async (c) => {
    const chatSessionId = c.req.param('chatSessionId')
    const workspaceId = c.req.query('workspaceId')
    if (!workspaceId || !(await authorizeWorkspaceScope(c, workspaceId))) return scopeDenied(c)
    const userId = await historyActorId(c, workspaceId)
    if (userId instanceof Response) return userId
    const transcript = await renderWorkspaceTranscript(chatSessionId, {
      workspaceId,
      userId,
      from: Number(c.req.query('from') || 0),
      limit: Number(c.req.query('limit') || 100),
    })
    return transcript ? c.json(transcript) : c.json({ error: 'Not found' }, 404)
  })

  app.post('/plans', async (c) => {
    // `workspaceId`/`projectId` are read from the QUERY string (not just the
    // body) so `resolveWorkspaceIdForRequest` can home-region-route this write
    // via its normal path/query resolution (steps 2/5b) *before* the body is
    // read/proxied. The router deliberately never reads the body — a body-only
    // workspaceId falls through to "handle locally", which is wrong here since
    // this route can UPDATE an existing row (upsert-by-filename), not just
    // create one. Callers (see `postPlanMirror`) must send both as query params.
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body.filename !== 'string' || typeof body.content !== 'string') return c.json({ error: 'filename and content are required' }, 400)
    const projectId = c.req.query('projectId') || (typeof body.projectId === 'string' ? body.projectId : undefined)
    const workspaceId = c.req.query('workspaceId') || (typeof body.workspaceId === 'string'
      ? body.workspaceId
      : projectId
        ? (await (prisma as any).project.findUnique({ where: { id: projectId }, select: { workspaceId: true } }))?.workspaceId ?? null
        : null)
    if (!(await authorizeWorkspaceScope(c, workspaceId, projectId))) return scopeDenied(c)
    const where = { projectId: projectId ?? null, filename: body.filename }
    const existing = await (prisma as any).plan.findFirst({ where })
    const data = {
      workspaceId,
      projectId: projectId ?? null,
      chatSessionId: typeof body.chatSessionId === 'string' ? body.chatSessionId : null,
      runtimeKey: typeof body.runtimeKey === 'string' ? body.runtimeKey : null,
      filename: body.filename,
      name: typeof body.name === 'string' ? body.name : body.filename,
      overview: typeof body.overview === 'string' ? body.overview : '',
      status: typeof body.status === 'string' ? body.status : 'pending',
      content: body.content,
      ...(body.createdAt ? { createdAt: new Date(String(body.createdAt)) } : {}),
    }
    const plan = existing
      ? await (prisma as any).plan.update({ where: { id: existing.id }, data })
      : await (prisma as any).plan.create({ data })
    return c.json(plan)
  })

  app.delete('/plans', async (c) => {
    // See the POST /plans comment above: workspaceId/projectId must come from
    // the query string for the home-region router to resolve this write.
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body.filename !== 'string') return c.json({ error: 'filename is required' }, 400)
    const projectId = c.req.query('projectId') || (typeof body.projectId === 'string' ? body.projectId : undefined)
    const workspaceId = c.req.query('workspaceId') || (typeof body.workspaceId === 'string'
      ? body.workspaceId
      : projectId
        ? (await (prisma as any).project.findUnique({ where: { id: projectId }, select: { workspaceId: true } }))?.workspaceId ?? null
        : null)
    if (!(await authorizeWorkspaceScope(c, workspaceId, projectId))) return scopeDenied(c)
    const existing = await (prisma as any).plan.findFirst({ where: { projectId: projectId ?? null, filename: body.filename } })
    if (existing) await (prisma as any).plan.delete({ where: { id: existing.id } })
    return c.json({ deleted: Boolean(existing) })
  })

  app.post('/workspaces/:workspaceId/sessions/:sessionId/members', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')
    const identity = await authorizeWorkspaceRuntimeRequest(c, workspaceId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const body = await c.req.json().catch(() => ({}))
    const projectId = typeof body?.projectId === 'string' ? body.projectId : ''
    if (!projectId) return c.json({ error: 'projectId is required' }, 400)
    const visible = await readableProjectFilter(c, identity, workspaceId, body?.userId)
    if (visible instanceof Response) return visible
    const projects = await accessibleWorkspaceProjects(workspaceId, visible)
    const project = projects.find((row) => row.id === projectId)
    if (!project) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)

    try {
      const attachedRow = await attachProject(
        sessionId,
        projectId,
        body?.attachMode === 'readonly' ? 'readonly' : 'readwrite',
      )
      if (metalMountingRemoved()) return notMountedResponse(c, { attached: attachedRow, project })
      const attached = await getAttachedProjects(sessionId)
      const attachedIds = attached.map((row) => row.projectId)
      const readonlyIds = attached.filter((row) => row.attachMode === 'readonly').map((row) => row.projectId)
      const hostPath = resolvePath(process.env.WORKSPACES_DIR || resolvePath(process.cwd(), 'workspaces'), projectId)
      const { body: runtimeBody } = await workspaceRuntimeMemberCall(
        workspaceId,
        attachedIds,
        '/internal/workspace/members',
        {
          method: 'POST',
          body: JSON.stringify({
            id: project.id,
            name: project.name,
            description: project.description,
            readonly: attachedRow.attachMode === 'readonly',
          }),
        },
        {
          readonlyProjectIds: readonlyIds,
          hostRealPath: hostPath,
        },
      )
      return c.json({ ok: true, attached: attachedRow, project, runtime: runtimeBody })
    } catch (error: any) {
      // A banned owner is a refusal, not a mount failure (SHO-713).
      const holdResponse = signupTrustHoldResponse(error)
      if (holdResponse) return holdResponse
      const failure = memberCallFailure(error, 'mount')
      console.error(
        `[WorkspaceMembers] mount ${projectId} into ${workspaceId} (session ${sessionId}) failed (${failure.status}):`,
        error?.message ?? error,
      )
      return c.json(failure.body, failure.status)
    }
  })

  app.delete('/workspaces/:workspaceId/sessions/:sessionId/members/:projectId', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')
    const projectId = c.req.param('projectId')
    const identity = await authorizeWorkspaceRuntimeRequest(c, workspaceId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const body = await c.req.json().catch(() => ({}))
    const visible = await readableProjectFilter(c, identity, workspaceId, body?.userId)
    if (visible instanceof Response) return visible
    const accessible = await accessibleWorkspaceProjects(workspaceId, visible)
    if (!accessible.some((project) => project.id === projectId)) {
      return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
    }
    try {
      const removed = await detachProject(sessionId, projectId)
      if (metalMountingRemoved()) return notMountedResponse(c, { removed })
      const attached = await getAttachedProjects(sessionId)
      const attachedIds = attached.map((row) => row.projectId)
      const readonlyIds = attached.filter((row) => row.attachMode === 'readonly').map((row) => row.projectId)
      const { body: runtimeBody } = await workspaceRuntimeMemberCall(
        workspaceId,
        attachedIds,
        `/internal/workspace/members/${encodeURIComponent(projectId)}`,
        { method: 'DELETE', body: JSON.stringify({}) },
      )
      return c.json({ ok: true, removed, runtime: runtimeBody })
    } catch (error: any) {
      const holdResponse = signupTrustHoldResponse(error)
      if (holdResponse) return holdResponse
      const failure = memberCallFailure(error, 'unmount')
      console.error(
        `[WorkspaceMembers] unmount ${projectId} from ${workspaceId} (session ${sessionId}) failed (${failure.status}):`,
        error?.message ?? error,
      )
      return c.json(failure.body, failure.status)
    }
  })

  // GET /projects/:projectId/trust — see ./internal-project-trust.ts
  app.route('/', projectTrustRoutes({ authorize: validateAuth }))

  /**
   * POST /api/internal/workspaces/:workspaceId/sessions/:sessionId/projects/:projectId/preview
   *   body: { userId? }
   *
   * Internal twin of the user-auth
   * `.../projects/:projectId/preview-url` route, for a workspace runtime that
   * has to hand out a member project's app. On metal each project is served by
   * its OWN runtime, and other projects are never mounted here, so the
   * runtime's local `/p/<id>/preview/start` answers 410 and `preview_project`
   * used to have no successful path at all (SHO-125).
   *
   * Resolves the project's runtime, kicks its own `/preview/start` so the app
   * is actually built, and returns `<podUrl>/p/<projectId>/` — the same URL the
   * app's canvas uses. Everything else is an error the agent can act on:
   * 404 `project_not_attached`, 502 `target_unavailable`, 503
   * `target_not_ready`, 409 `use_local_runtime` for the anchor (whose app this
   * runtime already serves itself).
   */
  app.post('/workspaces/:workspaceId/sessions/:sessionId/projects/:projectId/preview', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')
    const projectId = c.req.param('projectId')
    const identity = await authorizeWorkspaceRuntimeRequest(c, workspaceId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const body = await c.req.json().catch(() => ({}))
    const visible = await readableProjectFilter(c, identity, workspaceId, body?.userId)
    if (visible instanceof Response) return visible
    const projects = await accessibleWorkspaceProjects(workspaceId, visible)
    if (!projects.some((row) => row.id === projectId)) {
      return c.json(
        {
          error: {
            code: 'project_not_attached',
            message: `Project ${projectId} is not part of workspace ${workspaceId}.`,
          },
        },
        404,
      )
    }

    if (!metalMountingRemoved() || projectId === process.env.WORKSPACE_ANCHOR_PROJECT_ID) {
      // Non-metal: this runtime multiplexes the projects it has mounted on its
      // own port. Anchor on metal: its app is this runtime's own app. Either
      // way the caller's local `/p/<id>/preview/start` is the right path.
      return c.json(
        {
          error: {
            code: 'use_local_runtime',
            message: 'This project is served by the calling runtime; start its preview there.',
          },
        },
        409,
      )
    }

    const agentCallSvc = await loadAgentCall?.()
    let runtimeUrl: string
    if (agentCallSvc) {
      // Same resolver (and wake) every remote tool call uses, so the preview
      // and a `project:` read land on the same pod.
      const resolved = await agentCallSvc.resolveRemoteProjectUrl(projectId, 'WorkspacePreview')
      if ('status' in resolved) return c.json(resolved.body, resolved.status as any)
      runtimeUrl = resolved.url
    } else {
      try {
        const { resolveProjectPodUrl } = await import('../lib/resolve-pod-url')
        runtimeUrl = (await resolveProjectPodUrl(projectId, { logTag: 'WorkspacePreview' })).url
      } catch (err: any) {
        const holdResponse = signupTrustHoldResponse(err)
        if (holdResponse) return holdResponse
        return c.json(
          {
            error: {
              code: 'target_unavailable',
              message: `Project ${projectId}'s runtime is unavailable: ${err?.message ?? err}`,
            },
          },
          502,
        )
      }
    }

    // The caller hands this URL to a person, so it must be the public preview
    // origin, never the runtime URL we just resolved (on metal that is the
    // box's public DNAT `http://<ip>:<port>`, internal plumbing only — SHO-322).
    // Pin the project's hosting region first so the preview-router Worker
    // proxies to this box instead of its default region.
    const publicPreviewUrl = await projectPreviewUrl(projectId)
    if (publicPreviewUrl) {
      await rememberPreviewRegion(projectId).catch((err) =>
        console.warn(`[preview] remember region ${projectId.slice(0, 8)} failed (non-fatal): ${err?.message ?? err}`),
      )
    }
    const previewUrl = publicPreviewUrl ?? `${runtimeUrl}/p/${projectId}/`
    if (!agentCallSvc) {
      // Capability not wired on this API (slim desktop composer): the URL is
      // still correct — the app builds on first request — so say so, don't
      // pretend the start ran.
      return c.json({ projectId, sessionId, mode: 'metal', url: previewUrl, status: 'unstarted' })
    }

    const outcome = await agentCallSvc.forwardToProjectRuntime(
      c,
      projectId,
      workspaceId,
      '/preview/start',
      '{}',
      {
        runtimeUrl,
        timeoutMs: PREVIEW_START_TIMEOUT_MS,
        // `/preview/start` is idempotent: it either starts a build or reports
        // the one already running.
        retryOnTransportError: true,
        reportUndelivered: true,
      },
    )
    if (outcome.status === 503) {
      for (const [key, value] of Object.entries(outcome.headers ?? {})) c.header(key, value)
      return c.json(outcome.body, 503)
    }
    if (outcome.status >= 500 && outcome.status !== 504) {
      return c.json(
        {
          error: {
            code: 'target_unavailable',
            message:
              `Project ${projectId}'s runtime refused to start the preview: ` +
              `${outcome.body?.error?.message ?? `HTTP ${outcome.status}`}`,
          },
        },
        502,
      )
    }

    // A 504 here means the build is still running (the tool's budget is the
    // build's, not the caller's). The URL is live either way — the project pod
    // serves it as soon as `dist/` exists.
    return c.json({
      projectId,
      sessionId,
      mode: 'metal',
      url: previewUrl,
      status: outcome.status === 504 ? 'building' : outcome.status < 400 ? 'ready' : 'error',
    })
  })

  /**
   * POST /api/internal/projects/:projectId/shared-files
   *
   * Desktop equivalent of the cloud shared-file capability route. The
   * capability is verified by the local download route, so the returned URL
   * does not depend on the runtime port or expose the workspace path.
   */
  app.post('/projects/:projectId/shared-files', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    // Validate the path before the project lookup: a malformed request is a 400
    // whatever the project turns out to be, and it must not depend on a row.
    const request = await readSharedFileRequest(c)
    if (request instanceof Response) return request
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })
    if (!project) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
    const denied = await enforceWorkspaceAbility(c, identity, project.workspaceId, 'project.files:share_public')
    if (denied) return denied
    return mintSharedFileLink(c, projectId, request, async () => ({ projectId, workspaceId: project.workspaceId }))
  })

  /**
   * POST /api/internal/workspaces/:workspaceId/shared-files
   *
   * Same capability for a file in a workspace runtime that has no single
   * project to own it (e.g. a workspace-agent chat with nothing attached).
   * The download is served by that workspace's runtime.
   */
  app.post('/workspaces/:workspaceId/shared-files', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!workspaceId) return c.json({ error: 'Missing workspaceId' }, 400)
    const identity = await authorizeWorkspaceRuntimeRequest(c, workspaceId)
    if (!identity) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    const request = await readSharedFileRequest(c)
    if (request instanceof Response) return request
    const denied = await enforceWorkspaceAbility(c, identity, workspaceId, 'project.files:share_public')
    if (denied) return denied
    return mintSharedFileLink(c, `workspace ${workspaceId}`, request, async () => ({ workspaceId }))
  })

  /** The path and lifetime a shared-file mint asks for, or a 400 response. */
  async function readSharedFileRequest(
    c: Context,
  ): Promise<{ path: string; expiresInDays: number } | Response> {
    const body = await c.req.json().catch(() => null) as {
      path?: unknown
      expiresInDays?: unknown
    } | null
    const path = typeof body?.path === 'string' ? body.path : ''
    const pathProblem = sharedFilePathProblem(path)
    if (pathProblem) {
      return c.json({ error: { code: 'invalid_path', message: pathProblem } }, 400)
    }

    const requestedDays =
      typeof body?.expiresInDays === 'number' && Number.isFinite(body.expiresInDays)
        ? Math.floor(body.expiresInDays)
        : 7
    return { path, expiresInDays: Math.max(1, Math.min(7, requestedDays)) }
  }

  async function mintSharedFileLink(
    c: Context,
    label: string,
    request: { path: string; expiresInDays: number },
    loadScope: () => Promise<{ projectId?: string; workspaceId: string } | Response>,
  ): Promise<Response> {
    const { path, expiresInDays } = request
    const now = Math.floor(Date.now() / 1000)

    try {
      const scope = await loadScope()
      if (scope instanceof Response) return scope

      // Sign the path the download route will actually resolve: a project
      // link is read from the project root, but a workspace runtime's agent
      // path is workspace-relative. Resolving here (instead of signing
      // verbatim) means a missing file fails the mint instead of producing a
      // link that 404s later.
      let signedPath = path
      if (resolveSharedFileTarget) {
        const resolved = await resolveSharedFileTarget({
          projectId: scope.projectId,
          workspaceId: scope.workspaceId,
          path,
        })
        if (!resolved) {
          return c.json({ error: { code: 'file_not_found', message: 'File not found' } }, 400)
        }
        signedPath = resolved.normalizedPath
      }

      // A paired desktop's workspace is opened from the cloud, so the link has to
      // be the cloud's: its origin and its signature (SHO-486). `null` means
      // "mint it here" — a desktop that is not paired, or an unreachable cloud.
      const relayed = await mintSharedFileOnCloud({
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        workspaceId: scope.workspaceId,
        path: signedPath,
        expiresInDays,
      })
      if (relayed) return c.json(relayed)

      const token = signSharedFileToken({
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        workspaceId: scope.workspaceId,
        path: signedPath,
        exp: now + expiresInDays * 24 * 60 * 60,
        now,
      })
      const configuredOrigin = process.env.SHOGO_PUBLIC_API_URL || process.env.BETTER_AUTH_URL
      const origin = (configuredOrigin || new URL(c.req.url).origin).replace(/\/+$/, '')

      return c.json({
        ok: true,
        url: `${origin}/api/f/${encodeURIComponent(token)}`,
        expiresAt: new Date((now + expiresInDays * 24 * 60 * 60) * 1000).toISOString(),
        path: signedPath,
      })
    } catch (err: any) {
      console.error(`[Internal] shared file token for ${label} failed:`, err?.message || err)
      return c.json({ error: { code: 'shared_file_failed', message: 'Failed to create shared file link' } }, 500)
    }
  }

  /**
   * POST /api/internal/projects/:projectId/checkpoints/record
   *   body: { commitSha, commitMessage, branch, filesChanged, additions,
   *           deletions, isAutomatic? }
   *
   * Called by the agent-runtime pod after each local commit in the pod-owned
   * `git_only` model. The pod owns the durable repo (it persists `.git` to
   * object storage) and no longer pushes to an API origin, so the legacy
   * post-receive hook can't write the `ProjectCheckpoint` row. The pod
   * computes the commit metadata locally and hands it to us; we insert the
   * row, idempotent on `commitSha`.
   *
   * Auth: K8s SA token (cluster) OR `x-runtime-token` (local desktop).
   */
  app.post('/projects/:projectId/checkpoints/record', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)

    if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const commitSha = typeof body.commitSha === 'string' ? body.commitSha : null
    if (!commitSha || !/^[0-9a-f]{7,64}$/i.test(commitSha)) {
      return c.json({ error: 'Valid commitSha is required' }, 400)
    }

    try {
      // Idempotent on (projectId, commitSha) — a re-delivered record (pod retry,
      // warm-pool race) must not create a duplicate row. Shared with the publish
      // flow via checkpoint.service so both paths dedupe identically.
      const result = await recordCheckpointForCommit(projectId, commitSha, {
        commitMessage: typeof body.commitMessage === 'string' ? body.commitMessage : undefined,
        branch: typeof body.branch === 'string' ? body.branch : undefined,
        filesChanged: numberOr(body.filesChanged, 0),
        additions: numberOr(body.additions, 0),
        deletions: numberOr(body.deletions, 0),
        isAutomatic: body.isAutomatic !== false,
      })
      if (!result) {
        return c.json({ error: 'Valid commitSha is required' }, 400)
      }
      return c.json({ ok: true, id: result.id, ...(result.deduped && { deduped: true }) })
    } catch (err: any) {
      console.error(`[Internal] Failed to record checkpoint for ${projectId}:`, err.message)
      return c.json({ error: 'Failed to record checkpoint' }, 500)
    }
  })

  /**
   * POST /api/internal/projects/:projectId/checkpoints/remap
   *   body: { remap: { <oldSha>: <newSha>, ... } }
   *
   * Called by the agent-runtime pod after `repairCheckpointRepo` rewrote its
   * history to drop Shogo's own runtime state (SHO-105 / #1597). A rewrite
   * changes every descendant's sha, so the rows the pod recorded earlier would
   * stop resolving; the pod sends the `old -> new` map it got from
   * `fast-import --export-marks` and we point the rows at the rewritten commits.
   *
   * Auth: K8s SA token (cluster) OR `x-runtime-token` (local desktop).
   */
  app.post('/projects/:projectId/checkpoints/remap', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const body = await c.req.json().catch(() => null) as { remap?: unknown } | null
    const remap = body && typeof body.remap === 'object' && body.remap !== null
      ? body.remap as Record<string, unknown>
      : null
    if (!remap) return c.json({ error: 'remap object is required' }, 400)

    const sha = /^[0-9a-f]{7,64}$/i
    const changes = new Map<string, string>()
    for (const [from, to] of Object.entries(remap)) {
      if (!sha.test(from) || typeof to !== 'string' || !sha.test(to)) {
        return c.json({ error: `Invalid sha pair: ${from}` }, 400)
      }
      changes.set(from, to)
    }
    if (changes.size === 0) return c.json({ ok: true, updated: 0 })
    if (changes.size > 50_000) return c.json({ error: 'remap is too large' }, 413)

    try {
      const updated = await remapCheckpointCommitShas(projectId, changes)
      return c.json({ ok: true, updated })
    } catch (err: any) {
      console.error(`[Internal] Failed to remap checkpoints for ${projectId}:`, err?.message ?? err)
      return c.json({ error: 'Failed to remap checkpoints' }, 500)
    }
  })

  /**
   * GET /api/internal/projects/:projectId/github/cli-credentials
   *
   * Credentials so the project runtime can run `gh` and `git commit`: a
   * short-lived installation token (GitHub App bot) or the connection's user
   * access token. Returned to the runtime only — never written to the
   * workspace or logs.
   */
  app.get('/projects/:projectId/github/cli-credentials', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const projectWorkspace = await prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })
    if (projectWorkspace) {
      const denied = await enforceWorkspaceAbility(c, identity, projectWorkspace.workspaceId, 'project.secrets:read')
      if (denied) return denied
    }

    try {
      if (!loadGitHub) {
        return c.json(
          {
            error: {
              code: 'github_app_not_installed',
              message: 'GitHub App credentials are not available on this runtime.',
            },
          },
          409,
        )
      }
      const github = await loadGitHub()
      const credentials = await github.getProjectGitHubCliCredentials(projectId)
      if (!credentials) {
        return c.json(
          {
            error: {
              code: 'github_app_not_installed',
              message: 'This project has no GitHub connection.',
            },
          },
          409,
        )
      }
      return c.json({ ok: true, ...credentials })
    } catch (err: any) {
      console.error(`[Internal] GitHub CLI credentials for ${projectId} failed:`, err?.message ?? err)
      return c.json({ error: 'Failed to get GitHub credentials' }, 502)
    }
  })

  /**
   * Project exposed ports, for the agent's `expose_port` tool. Same rules as
   * the Studio routes: a new port starts tunnel-only; `visibility: preview`
   * is what makes it public, and the tool asks the user before requesting it.
   */
  app.get('/projects/:projectId/ports', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)
    const { readProjectPorts } = await import('../lib/project-port-mutations')
    const { getPortPreviewUrl } = await import('../lib/knative-project-manager')
    const ports = await readProjectPorts(projectId)
    if (!ports) return c.json({ error: 'Project not found' }, 404)
    return c.json({
      ports: ports.map((p) =>
        p.visibility === 'preview' && p.protocol === 'http'
          ? { ...p, previewUrl: getPortPreviewUrl(projectId, p.port) }
          : p,
      ),
    })
  })

  app.post('/projects/:projectId/ports', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)
    const body = await c.req.json<{ port?: number; protocol?: string; label?: string; visibility?: string }>().catch(() => ({} as any))
    const { createProjectPort, setProjectPortVisibility } = await import('../lib/project-port-mutations')
    const { getPortPreviewUrl } = await import('../lib/knative-project-manager')
    if (body.protocol !== 'http' && body.protocol !== 'tcp') {
      return c.json({ error: "protocol must be 'http' or 'tcp'" }, 400)
    }
    const created = await createProjectPort(projectId, {
      port: Number(body.port),
      protocol: body.protocol,
      label: typeof body.label === 'string' ? body.label : undefined,
    })
    if (!created.ok) return c.json({ error: created.message }, created.status as any)
    let ports = created.ports
    if (body.visibility === 'preview') {
      const updated = await setProjectPortVisibility(projectId, Number(body.port), 'preview')
      if (!updated.ok) return c.json({ error: updated.message }, updated.status as any)
      ports = updated.ports
    }
    return c.json({
      ok: true,
      ports: ports.map((p) =>
        p.visibility === 'preview' && p.protocol === 'http'
          ? { ...p, previewUrl: getPortPreviewUrl(projectId, p.port) }
          : p,
      ),
    })
  })

  /**
   * GET /api/internal/projects/:projectId/integrations/policies
   *
   * The project's "acts as" policies: what it saved, plus GitHub's default
   * when it saved none and GitHub is available here. The runtime only
   * consults the resolver for providers listed here; everything else keeps
   * its default behavior.
   */
  app.get('/projects/:projectId/integrations/policies', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)
    const { getPolicy, listPolicies } = await import('../services/integration-credentials')
    const policies = await listPolicies(projectId)
    if (loadGitHub && !policies.some((p) => p.provider === 'github')) policies.unshift(await getPolicy(projectId, 'github'))
    return c.json({ ok: true, policies })
  })

  /**
   * POST /api/internal/projects/:projectId/integrations/resolve
   *   header: X-Requester-Ticket (from the turn's chat request)
   *   body: { provider, op: 'read' | 'write' }
   *
   *   body: { provider, op, toolName? }
   *
   * The credential one tool call should use. Always 200; `ok: false` carries
   * `code` (`requester_auth_required` with `connectUrl`, `approval_pending`
   * with `approvalId`, `denied`, `requester_unknown`, `not_connected`, ...)
   * for the tool to relay. See `resolveForCall` for approvals.
   */
  app.post('/projects/:projectId/integrations/resolve', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const projectWorkspace = await prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })
    if (projectWorkspace) {
      const denied = await enforceWorkspaceAbility(c, identity, projectWorkspace.workspaceId, 'integrations:connect')
      if (denied) return denied
    }
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
    const op = body?.op === 'read' ? 'read' : 'write'
    const credentials = await import('../services/integration-credentials')
    if (!provider || !credentials.isValidProviderId(provider)) return c.json({ error: 'provider is required' }, 400)
    const { ensureDefaultCredentialProviders } = await import('../services/integration-credentials/defaults')
    ensureDefaultCredentialProviders({ loadGitHub })
    const toolName = typeof body?.toolName === 'string' ? body.toolName.trim().slice(0, 200) || null : null
    try {
      const result = await resolveForCall(c, projectId, provider, op, toolName)
      return c.json(result)
    } catch (err: any) {
      console.error(`[Internal] Credential resolve for ${projectId}/${provider} failed:`, err?.message ?? err)
      return c.json({ error: 'Failed to resolve integration credentials' }, 502)
    }
  })

  /**
   * GET /api/internal/projects/:projectId/integrations/approvals/:approvalId
   *
   * Where an approval card stands: `pending` (with `expiresAt`), `approved`,
   * `denied`, `expired`, `used`, or `unknown`. The runtime polls this while a
   * tool call waits, then repeats the call with `X-Credential-Approval`.
   */
  app.get('/projects/:projectId/integrations/approvals/:approvalId', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)
    const { approvalState } = await import('../services/integration-credentials/approvals')
    const state = await approvalState(projectId, c.req.param('approvalId'))
    return c.json(state.state === 'pending' ? state : { state: state.state })
  })

  /**
   * POST /api/internal/projects/:projectId/github/connect
   *   body: { repoOwner, repoName, token, branch? }
   *
   * Connects the project with an access token the user shared with the agent.
   * The token is validated, stored encrypted on the connection, and used to
   * point the project's workspace (in its own runtime) at the repository.
   * It is never echoed back.
   */
  app.post('/projects/:projectId/github/connect', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const repoOwner = typeof body?.repoOwner === 'string' ? body.repoOwner.trim() : ''
    const repoName = typeof body?.repoName === 'string' ? body.repoName.trim() : ''
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    const branch = typeof body?.branch === 'string' ? body.branch.trim() : ''
    if (!repoOwner || !repoName || !token) {
      return c.json({ error: 'repoOwner, repoName, and token are required' }, 400)
    }
    if (!loadGitHub) {
      return c.json({ error: { code: 'github_unavailable', message: 'GitHub connections are not available on this runtime.' } }, 409)
    }

    try {
      const github = await loadGitHub()
      const { runtimeGitHubWorkspace } = await import('../services/github-workspace')
      const { connection, repo, workspace } = await github.connectRepository({
        projectId,
        token,
        repoOwner,
        repoName,
        ...(branch ? { branch } : {}),
        workspace: runtimeGitHubWorkspace(projectId),
      })
      return c.json({
        ok: true,
        repoFullName: repo.full_name,
        defaultBranch: connection.defaultBranch,
        authType: connection.authType,
        login: connection.tokenLogin,
        htmlUrl: repo.html_url,
        workspace,
      })
    } catch (err: any) {
      console.error(`[Internal] GitHub token connect for ${projectId} failed:`, err?.message ?? err)
      return c.json({ error: String(err?.message ?? 'Failed to connect the repository') }, 400)
    }
  })

  /**
   * POST /api/internal/projects/:projectId/github/branch
   *   body: { repoOwner, repoName, branch }
   *
   * Switches a project that is already connected to that repository onto
   * another of its branches, with the stored connection's credentials.
   * 409 `not_connected` when it isn't, so the agent asks how to connect.
   */
  app.post('/projects/:projectId/github/branch', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const repoOwner = typeof body?.repoOwner === 'string' ? body.repoOwner.trim() : ''
    const repoName = typeof body?.repoName === 'string' ? body.repoName.trim() : ''
    const branch = typeof body?.branch === 'string' ? body.branch.trim() : ''
    if (!repoOwner || !repoName || !branch) {
      return c.json({ error: 'repoOwner, repoName, and branch are required' }, 400)
    }
    if (!loadGitHub) {
      return c.json({ error: { code: 'github_unavailable', message: 'GitHub connections are not available on this runtime.' } }, 409)
    }

    try {
      const github = await loadGitHub()
      const connection = await github.getConnection(projectId)
      const sameRepo = connection
        && connection.repoOwner.toLowerCase() === repoOwner.toLowerCase()
        && connection.repoName.toLowerCase() === repoName.toLowerCase()
      if (!sameRepo) {
        return c.json({ error: { code: 'not_connected', message: `This project is not connected to ${repoOwner}/${repoName}.` } }, 409)
      }
      const { runtimeGitHubWorkspace } = await import('../services/github-workspace')
      const result = await github.switchBranch(projectId, branch, runtimeGitHubWorkspace(projectId))
      return c.json({ ok: true, ...result })
    } catch (err: any) {
      console.error(`[Internal] GitHub branch switch for ${projectId} failed:`, err?.message ?? err)
      return c.json({ error: String(err?.message ?? 'Failed to switch branch') }, 400)
    }
  })

  /**
   * POST /api/internal/projects/:projectId/github/authorize-url
   *   body: { repoOwner, repoName }
   *
   * A link the user opens to authorize the Shogo GitHub App for the repo.
   * `available: false` when this server can't run that flow, so the agent
   * offers only the token option.
   */
  app.post('/projects/:projectId/github/authorize-url', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const repoOwner = typeof body?.repoOwner === 'string' ? body.repoOwner.trim() : ''
    const repoName = typeof body?.repoName === 'string' ? body.repoName.trim() : ''
    if (!repoOwner || !repoName) return c.json({ error: 'repoOwner and repoName are required' }, 400)
    if (!loadGitHub) return c.json({ ok: true, available: false })

    try {
      const github = await loadGitHub()
      if (!github.isOAuthConfigured()) return c.json({ ok: true, available: false })
      return c.json({ ok: true, available: true, url: github.getAuthorizeLinkUrl(projectId, repoOwner, repoName) })
    } catch (err: any) {
      console.error(`[Internal] GitHub authorize URL for ${projectId} failed:`, err?.message ?? err)
      return c.json({ error: 'Failed to create the authorization link' }, 502)
    }
  })

  /**
   * POST /api/internal/projects/:projectId/github/pull-request
   *   body: { title, head, base?, body?, draft?, runId? }
   *
   * Creates a PR with the project's GitHub connection. An App connection
   * uses the installation token, so GitHub attributes the PR to the App's
   * bot; a token connection opens it as the token's user. The project
   * connection is used as the authoritative repository target.
   */
  app.post('/projects/:projectId/github/pull-request', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const title = typeof body?.title === 'string' ? body.title.trim() : ''
    const head = typeof body?.head === 'string' ? body.head.trim() : ''
    const base = typeof body?.base === 'string' ? body.base.trim() : ''
    const prBody = typeof body?.body === 'string' ? body.body : ''
    const runId = typeof body?.runId === 'string' ? body.runId.trim() : ''
    const workItem = typeof body?.workItem === 'string' ? body.workItem.trim() : ''
    if (!title || !head) {
      return c.json({ error: 'title and head are required' }, 400)
    }
    if (runId && !/^[a-zA-Z0-9_-]+$/.test(runId)) {
      return c.json({ error: 'runId contains invalid characters' }, 400)
    }

    try {
      if (!loadGitHub) {
        return c.json(
          {
            error: {
              code: 'github_app_not_installed',
              message: 'GitHub App PR creation is not available on this runtime.',
            },
          },
          409,
        )
      }
      const github = await loadGitHub()
      const connection = await github.getConnection(projectId)
      const auth = resolveConnectionAuth(connection)
      if (!connection || !auth) {
        return c.json(
          {
            error: {
              code: 'github_app_not_installed',
              message: 'This project has no GitHub connection for PRs.',
            },
          },
          409,
        )
      }

      const actor = await githubWriteActor(c, projectId, 'github_create_pr')
      if (actor.kind === 'blocked') return actor.response

      const requestedBody = actor.kind === 'connection' && actor.onBehalfOf
        ? `${prBody.trimEnd()}${prBody.trim() ? '\n\n' : ''}Requested by ${attributionName(actor.onBehalfOf)}`
        : prBody
      const markedBody = runId && !github.extractRunId(prBody)
        ? `${withShogoPrFooter(requestedBody)}\n\n${github.runIdMarker(runId)}`
        : withShogoPrFooter(requestedBody)
      const result = await github.createPullRequest({
        ...(actor.kind === 'personal'
          ? { token: actor.token }
          : auth.kind === 'token' ? { token: auth.token } : { installationId: auth.installationId }),
        repoOwner: connection.repoOwner,
        repoName: connection.repoName,
        head,
        base: base || connection.defaultBranch || 'main',
        title,
        body: markedBody,
        draft: body?.draft === true,
      })
      const author = actor.kind === 'personal'
        ? actor.login
        : auth.kind === 'token'
          ? auth.login ?? undefined
          : `${process.env.GH_APP_SLUG || 'shogo-ai'}[bot]`
      // A PR that names a card links itself: explicit `workItem`, then a card
      // key in the head branch, then one in the title. No key is not an error.
      let linked: { key: string } | null = null
      try {
        const project = await prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } })
        if (project?.workspaceId) {
          const { linkPullRequestToCard } = await import('../services/work-item-pr.service')
          const link = await linkPullRequestToCard({
            workspaceId: project.workspaceId,
            repoFullName: `${connection.repoOwner}/${connection.repoName}`,
            number: result.number,
            url: result.html_url,
            title,
            head,
            workItem,
            actor: { agentRef: `project:${projectId}` },
          })
          if (link) linked = { key: link.key }
        }
      } catch (err: any) {
        console.warn(`[Internal] Could not link PR #${result.number} to a card:`, err?.message ?? err)
      }
      return c.json({
        ok: true,
        number: result.number,
        url: result.html_url,
        htmlUrl: result.html_url,
        ...(linked ? { workItem: linked.key } : {}),
        mode: actor.kind === 'personal' ? 'requester' : auth.kind === 'token' ? 'user-token' : 'github-app',
        author,
        credential: credentialUse(actor, author),
      })
    } catch (err: any) {
      console.error(`[Internal] GitHub PR creation for ${projectId} failed:`, err?.message ?? err)
      return c.json({ error: 'Failed to create pull request' }, 502)
    }
  })

  /**
   * POST /api/internal/projects/:projectId/github/pull-request/:number/merge
   *   body: { method?: 'merge' | 'squash' | 'rebase', commitTitle? }
   *
   * Merges with the project's GitHub connection (App installation token or
   * user access token). The agent's `github_merge_pr` tool calls this after
   * a person approved it.
   */
  app.post('/projects/:projectId/github/pull-request/:number/merge', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    const number = Number(c.req.param('number'))
    if (!Number.isInteger(number) || number <= 0) return c.json({ error: 'A pull request number is required' }, 400)
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const method = body?.method === 'merge' || body?.method === 'rebase' ? body.method : 'squash'
    const commitTitle = typeof body?.commitTitle === 'string' && body.commitTitle.trim() ? body.commitTitle.trim() : undefined

    try {
      if (!loadGitHub) {
        return c.json({ error: { code: 'github_app_not_installed', message: 'GitHub App merging is not available on this runtime.' } }, 409)
      }
      const github = await loadGitHub()
      const connection = await github.getConnection(projectId)
      const auth = resolveConnectionAuth(connection)
      if (!connection || !auth) {
        return c.json({ error: { code: 'github_app_not_installed', message: 'This project has no GitHub connection.' } }, 409)
      }
      const actor = await githubWriteActor(c, projectId, 'github_merge_pr')
      if (actor.kind === 'blocked') return actor.response
      // A PR linked to a card may only be merged from a column whose rules
      // allow it: arming from "In Development" is how #1519 merged unwatched.
      const { mergeGuard } = await import('../services/work-item-pr.service')
      const guard = await mergeGuard(projectId, number)
      if (!guard.ok) {
        return c.json({
          error: {
            code: guard.code,
            message: guard.message,
            card: guard.card,
            column: guard.column,
            allowedColumns: guard.allowedColumns,
          },
        }, 409)
      }
      const result = await github.mergePullRequest({
        ...(actor.kind === 'personal'
          ? { token: actor.token }
          : auth.kind === 'token' ? { token: auth.token } : { installationId: auth.installationId }),
        repoOwner: connection.repoOwner,
        repoName: connection.repoName,
        number,
        method,
        commitTitle,
      })
      const author = actor.kind === 'personal' ? actor.login : auth.kind === 'token' ? auth.login ?? undefined : undefined
      return c.json({ ok: true, merged: result.merged, sha: result.sha, credential: credentialUse(actor, author) })
    } catch (err: any) {
      console.error(`[Internal] GitHub PR merge for ${projectId} failed:`, err?.message ?? err)
      return c.json({ error: String(err?.message ?? 'Failed to merge pull request') }, 502)
    }
  })

  /**
   * GET  /api/internal/projects/:projectId/checkpoints                  — list
   * GET  /api/internal/projects/:projectId/checkpoints/:checkpointId    — detail
   * GET  /api/internal/projects/:projectId/checkpoints/:checkpointId/diff — diff vs HEAD
   * POST /api/internal/projects/:projectId/checkpoints/:checkpointId/rollback
   *
   * Cluster-internal mirror of the public checkpoint routes so the agent-runtime
   * pod can let the agent SEE and USE the existing auto-checkpoint/rollback
   * system (fixes the "no git history" lie + hand-reverts). Auth: K8s SA token
   * (cluster) OR `x-runtime-token` (local desktop). Folder-linked (external)
   * projects return a typed 409 the agent surfaces gracefully.
   */
  app.get('/projects/:projectId/checkpoints', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    try {
      const project = await loadProjectForCheckpoints(projectId)
      if (!project) return c.json({ error: 'Project not found' }, 404)
      if ((project as any).workingMode === 'external') return externalModeResponse(c)

      const limit = Math.min(parseInt(c.req.query('limit') || '20', 10) || 20, 100)
      const checkpoints = await listCheckpointsSvc(projectId, { limit })
      return c.json({ ok: true, checkpoints })
    } catch (err: any) {
      console.error(`[Internal] checkpoint list for ${projectId} failed:`, err.message)
      return c.json({ error: 'Failed to list checkpoints' }, 500)
    }
  })

  app.get('/projects/:projectId/checkpoints/:checkpointId', async (c) => {
    const projectId = c.req.param('projectId')
    const checkpointId = c.req.param('checkpointId')
    if (!projectId || !checkpointId) return c.json({ error: 'Missing params' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    try {
      const project = await loadProjectForCheckpoints(projectId)
      if (!project) return c.json({ error: 'Project not found' }, 404)
      if ((project as any).workingMode === 'external') return externalModeResponse(c)

      const checkpoint = await getCheckpointSvc(checkpointId)
      if (!checkpoint) return c.json({ error: 'Checkpoint not found' }, 404)
      return c.json({ ok: true, checkpoint })
    } catch (err: any) {
      console.error(`[Internal] checkpoint get for ${projectId} failed:`, err.message)
      return c.json({ error: 'Failed to get checkpoint' }, 500)
    }
  })

  app.get('/projects/:projectId/checkpoints/:checkpointId/diff', async (c) => {
    const projectId = c.req.param('projectId')
    const checkpointId = c.req.param('checkpointId')
    if (!projectId || !checkpointId) return c.json({ error: 'Missing params' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    try {
      const project = await loadProjectForCheckpoints(projectId)
      if (!project) return c.json({ error: 'Project not found' }, 404)
      if ((project as any).workingMode === 'external') return externalModeResponse(c)

      const workspacePath = internalWorkspacePath(projectId)
      await hydrateRepo(projectId, workspacePath).catch((err) =>
        console.warn(`[Internal] hydrate for ${projectId} failed:`, err?.message ?? err),
      )
      const diff = await getDiffSvc(workspacePath, checkpointId, c.req.query('to'))
      if (!diff) return c.json({ error: 'Checkpoint not found' }, 404)
      return c.json({ ok: true, diff })
    } catch (err: any) {
      console.error(`[Internal] checkpoint diff for ${projectId} failed:`, err.message)
      return c.json({ error: 'Failed to get diff' }, 500)
    }
  })

  app.post('/projects/:projectId/checkpoints/:checkpointId/rollback', async (c) => {
    const projectId = c.req.param('projectId')
    const checkpointId = c.req.param('checkpointId')
    if (!projectId || !checkpointId) return c.json({ error: 'Missing params' }, 400)
    if (!(await validateAuth(c, projectId))) return c.json({ error: 'Unauthorized' }, 401)

    try {
      const project = await loadProjectForCheckpoints(projectId)
      if (!project) return c.json({ error: 'Project not found' }, 404)
      if ((project as any).workingMode === 'external') return externalModeResponse(c)

      const body = (await c.req.json().catch(() => ({}))) as { includeDatabase?: boolean }
      const workspacePath = internalWorkspacePath(projectId)
      await hydrateRepo(projectId, workspacePath).catch((err) =>
        console.warn(`[Internal] hydrate for ${projectId} failed:`, err?.message ?? err),
      )
      const result = await rollbackSvc({
        projectId,
        workspacePath,
        checkpointId,
        includeDatabase: body.includeDatabase === true,
        createdBy: 'agent',
      })
      if (!result.success) {
        return c.json({ error: result.error || 'Rollback failed' }, 400)
      }
      return c.json({
        ok: true,
        rolledBackTo: result.previousCheckpoint,
        newCheckpoint: result.newCheckpoint,
      })
    } catch (err: any) {
      // The checkpoint service's ownership gate throws a typed error (foreign
      // repo, or external mode). Surface it as the same 409 the public route
      // uses so the agent's rollback tool reports "not ours" instead of a 500.
      if (
        err?.code === 'checkpoints_disabled_foreign_repo' ||
        err?.code === 'checkpoints_disabled_in_external_mode'
      ) {
        return c.json({ error: { code: err.code, message: err.message } }, 409)
      }
      console.error(`[Internal] checkpoint rollback for ${projectId} failed:`, err.message)
      return c.json({ error: 'Failed to rollback' }, 500)
    }
  })

  /**
   * POST /api/internal/chat-sessions/:chatSessionId/worktree
   *   body: { worktreeBranch?, worktreeStatus?, worktreePath? }
   *
   * BETA: per-chat git worktrees. Called by the agent-runtime pod to mirror a
   * chat's worktree lifecycle (active / merging / merged) into the product DB so
   * the UI can render the branch chip and merge state across reloads. Auth is
   * validated against the chat session's owning project.
   *
   * Auth: K8s SA token (cluster) OR `x-runtime-token` (local desktop).
   */
  app.post('/chat-sessions/:chatSessionId/worktree', async (c) => {
    const chatSessionId = c.req.param('chatSessionId')
    if (!chatSessionId) return c.json({ error: 'Missing chatSessionId' }, 400)

    const { prisma } = await import('../lib/prisma')
    const session = await prisma.chatSession.findUnique({
      where: { id: chatSessionId },
      select: { id: true, contextId: true, contextType: true },
    })
    if (!session) return c.json({ error: 'Chat session not found' }, 404)

    // Project-scoped chats carry the project id on contextId; validate against it.
    const projectId = session.contextType === 'project' ? session.contextId ?? undefined : undefined
    if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const data: Record<string, string | null> = {}
    if ('worktreeBranch' in body) data.worktreeBranch = typeof body.worktreeBranch === 'string' ? body.worktreeBranch : null
    if ('worktreePath' in body) data.worktreePath = typeof body.worktreePath === 'string' ? body.worktreePath : null
    if ('worktreeStatus' in body) {
      const s = body.worktreeStatus
      data.worktreeStatus = (s === 'active' || s === 'merging' || s === 'merged') ? s : null
    }

    try {
      await prisma.chatSession.update({ where: { id: chatSessionId }, data: data as any })
      return c.json({ ok: true })
    } catch (err: any) {
      console.error(`[Internal] Failed to update worktree status for ${chatSessionId}:`, err.message)
      return c.json({ error: 'Failed to update worktree status' }, 500)
    }
  })

  /**
   * POST /api/internal/chat-sessions/:chatSessionId/context-summary
   *   body: { summary }
   *
   * Called by the agent-runtime after it compacts a session, so the durable
   * block on `ChatSession` keeps the runtime's own summary (SHO-137 round 3,
   * R4). Losing `sessions.db` must never lose a summary, and the runtime's
   * compaction sees tool steps the API's rows do not.
   *
   * The watermark is deliberately not written here: it counts the session's
   * `ChatMessage` rows, and only `ensureDurableSummary` may move it. The
   * summary text is adopted as-is; the next fold appends whatever it does not
   * yet cover.
   *
   * Auth: K8s SA token (cluster) OR `x-runtime-token` (local desktop).
   */
  app.post('/chat-sessions/:chatSessionId/context-summary', async (c) => {
    const chatSessionId = c.req.param('chatSessionId')
    if (!chatSessionId) return c.json({ error: 'Missing chatSessionId' }, 400)

    const { prisma } = await import('../lib/prisma')
    const session = await prisma.chatSession.findUnique({
      where: { id: chatSessionId },
      select: { id: true, contextId: true, contextType: true },
    })
    if (!session) return c.json({ error: 'Chat session not found' }, 404)

    const projectId = session.contextType === 'project' ? session.contextId ?? undefined : undefined
    if (!(await validateAuth(c, projectId))) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return c.json({ error: 'Invalid JSON body' }, 400)
    const summary = typeof body.summary === 'string' ? body.summary.trim() : ''
    if (!summary) return c.json({ error: 'summary is required' }, 400)

    try {
      await prisma.chatSession.update({
        where: { id: chatSessionId },
        data: { contextSummary: summary.slice(0, 6000) },
      })
      return c.json({ ok: true })
    } catch (err: any) {
      console.error(`[Internal] Failed to store context summary for ${chatSessionId}:`, err.message)
      return c.json({ error: 'Failed to store context summary' }, 500)
    }
  })

  // ---------------------------------------------------------------------------
  // Project lifecycle — create / attach / configure / call
  //
  // Backs the agent runtime's `project_*` and `system_apply` tools
  // (packages/agent-runtime/src/project-tools.ts). A runtime token is a
  // project- or workspace-scoped capability, so every route below resolves the
  // caller's workspace from its identity and refuses to touch projects outside
  // it. Cluster SA callers are unrestricted but must name the acting user.
  // ---------------------------------------------------------------------------

  /** Workspace the authenticated identity is allowed to act in (null for SA). */
  async function identityWorkspaceId(identity: InternalIdentity): Promise<string | null> {
    if (identity.kind === 'workspace') return identity.workspaceId
    if (identity.kind === 'project') {
      const { resolveProjectWorkspaceId } = await import('../lib/project-runtime-token')
      return (await resolveProjectWorkspaceId(identity.projectId)) ?? null
    }
    return null
  }

  /**
   * Authorize a project-scoped lifecycle call: SA passes; a runtime token must
   * belong to the same workspace as `projectId`. Returns the project's
   * workspace id so the handler can reuse it.
   */
  async function authorizeLifecycleProject(
    c: Context,
    projectId: string,
    opts: { crossWorkspaceWrite?: boolean } = {},
  ): Promise<{ identity: InternalIdentity; workspaceId: string; crossCallerUserId?: string } | null> {
    // A workspace runtime name (`ws:<workspaceId>`) is a runtime key, not a
    // project. Naming it as such stops a caller's wrong id from reading as a
    // token failure, which is what prod logged and what senders retried
    // forever (SHO-265).
    if (!projectIdFromRef(projectId)) {
      logAuthReject('project_ref_is_a_workspace_key', projectId, requestRoute(c))
      return null
    }
    const identity = await authenticate(c)
    if (!identity) return null
    const project = (await prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })) as { workspaceId: string } | null
    if (!project) return null
    if (identity.kind === 'sa') return { identity, workspaceId: project.workspaceId }
    const scope = await identityWorkspaceId(identity)
    if (scope !== project.workspaceId) {
      // `project_call` from the Personal workspace agent into another workspace
      // (SHO-389): the same person-scoped rules as every other write, and the
      // approval is spent here, on the call that runs the callee's turn.
      if (opts.crossWorkspaceWrite) {
        const cross = await authorizeCrossWorkspaceTarget(c, {
          identity,
          tokenWorkspaceId: scope,
          targetWorkspaceId: project.workspaceId,
          write: true,
        })
        if (cross.ok) {
          return {
            identity,
            workspaceId: project.workspaceId,
            ...(cross.userId ? { crossCallerUserId: cross.userId } : {}),
          }
        }
        // Keep the reason: the route answers `approval_required` /
        // `cross_workspace_forbidden`, not a bare 401 that reads as a bad token
        // (SHO-389).
        ;(c as any).set?.(SCOPE_DENIAL_KEY, cross)
      }
      logAuthReject(
        `lifecycle_workspace_mismatch tokenWorkspace=${scope ?? 'none'}`,
        projectId,
        requestRoute(c),
      )
      return null
    }
    return { identity, workspaceId: project.workspaceId }
  }

  /**
   * Authorize a workspace-scoped lifecycle call: SA passes; a runtime token
   * must name this same workspace (a project token must belong to one of its
   * projects). Returns the identity so the handler can check a permission
   * against the person behind the turn.
   */
  async function authorizeLifecycleWorkspace(
    c: Context,
    workspaceId: string,
  ): Promise<{ identity: InternalIdentity; workspaceId: string } | null> {
    const identity = await authenticate(c)
    if (!identity) return null
    if (identity.kind === 'sa') return { identity, workspaceId }
    const scope = await identityWorkspaceId(identity)
    if (scope !== workspaceId) {
      logAuthReject(
        `lifecycle_workspace_mismatch tokenWorkspace=${scope ?? 'none'} requestedWorkspace=${workspaceId}`,
        undefined,
        requestRoute(c),
      )
      return null
    }
    return { identity, workspaceId }
  }

  /** Workspace-scoped twin of `enforceProjectPermission`. */
  async function enforceWorkspacePermission(
    c: Context,
    identity: InternalIdentity,
    workspaceId: string,
    permission: Permission,
  ): Promise<Response | null> {
    if (identity.kind === 'sa') return null
    const actor = await resolveAgentActor(c, identity, { workspaceId })
    if (!actor?.principal.userId || actor.unscoped) {
      if ((await getRbacMode()) !== 'on') return null
      return requesterRequired(c)
    }
    const access = await loadAccess(actor.principal, { workspaceId })
    const decision = await decide(access, permission, actor.principal, `${c.req.method} ${c.req.path}`)
    if (!decision.ok) return c.json({ error: { code: decision.code, message: decision.message } }, decision.status)
    return null
  }

  /**
   * The ability gate for an internal route (SHO-417). Resolves the person the
   * call acts for and refuses when they lack `permission` — the server half of
   * the runtime's tool filter. A service account with no person stays unscoped,
   * like every other internal check.
   */
  async function enforceWorkspaceAbility(
    c: Context,
    identity: InternalIdentity,
    workspaceId: string,
    permission: Permission,
  ): Promise<Response | null> {
    if (identity.kind === 'sa') return null
    const actor = await resolveAgentActor(c, identity, { workspaceId })
    if (!actor?.principal.userId || actor.unscoped) return null
    return enforceAbility(c, workspaceId, actor.principal.userId, permission)
  }

  function lifecycleErrorResponse(c: Context, err: unknown): Response {
    const anyErr = err as { name?: string; code?: string; message?: string }
    if (anyErr?.name === 'WorkspaceConfigError') {
      const status = anyErr.code === 'not_found' ? 404 : 400
      return c.json({ error: { code: anyErr.code, message: anyErr.message } }, status)
    }
    if (anyErr?.name === 'ProjectLifecycleError') {
      const status =
        anyErr.code === 'unauthorized' ? 401
        : anyErr.code === 'forbidden' ? 403
        : anyErr.code === 'not_found' ? 404
        : anyErr.code === 'paywall' ? 402
        // Working-mode flips conflict with the project's current state: the
        // repo already has a history we cannot detach, or the direction is
        // unsupported. 409 so the runtime can tell it apart from a bad body.
        : anyErr.code === 'working_mode_flip_not_supported' || anyErr.code === 'durable_repo_external_flip' ? 409
        : 400
      return c.json({ error: { code: anyErr.code, message: anyErr.message } }, status)
    }
    if (anyErr?.name === 'ProjectAttachmentError') {
      const status =
        anyErr.code === 'project_not_found' ? 404 : anyErr.code === 'self_attach' ? 400 : 409
      return c.json({ error: { code: anyErr.code, message: anyErr.message } }, status)
    }
    console.error('[Internal] project lifecycle error:', anyErr?.message ?? err)
    return c.json({ error: { code: 'internal_error', message: 'Project lifecycle operation failed' } }, 500)
  }

  /**
   * GET /api/internal/workspaces/:workspaceId/projects/graph
   *
   * Every project in the workspace with its attachment edges and agent config —
   * the live state `system_apply` diffs a manifest against.
   */
  app.get('/workspaces/:workspaceId/projects/graph', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) return scopeDenied(c)
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const visible = await readableProjectFilter(c, identity, workspaceId, c.req.query('userId'))
    if (visible instanceof Response) return visible
    const lifecycleSvc = await loadProjectLifecycle?.()
    if (!lifecycleSvc) return unavailable(c, 'Project lifecycle')
    const { listWorkspaceProjectsWithAttachments } = lifecycleSvc
    const projects = hideInaccessibleEdges(
      await listWorkspaceProjectsWithAttachments(workspaceId, visible ?? undefined),
    )
    return c.json({ workspaceId, projects })
  })

  /**
   * POST /api/internal/workspaces/:workspaceId/projects
   *   body: { name, description?, techStackId?, workingMode?, templateId?, settings?, hidden?, userId? }
   *
   * Create a project on behalf of a user. Goes through the same hooks as the
   * public generated route, so membership, tier normalization and AgentConfig
   * seeding are identical.
   */
  app.post('/workspaces/:workspaceId/projects', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    if (identity.kind !== 'sa') {
      const scope = await identityWorkspaceId(identity)
      if (scope !== workspaceId) {
        logAuthReject(
          `lifecycle_workspace_mismatch tokenWorkspace=${scope ?? 'none'} path=${workspaceId}`,
          undefined,
          requestRoute(c),
        )
        return c.json({ error: 'Unauthorized' }, 401)
      }
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.name !== 'string') {
      return c.json({ error: { code: 'bad_request', message: 'name is required' } }, 400)
    }
    const actor = await resolveAgentActor(c, identity, { workspaceId, claimedUserId: body.userId })
    const actingUserId = actor?.principal.userId
    if (!actingUserId || actor?.unscoped) {
      if (identity.kind === 'sa') {
        return c.json({ error: { code: 'bad_request', message: 'userId is required' } }, 400)
      }
      return requesterRequired(c)
    }

    try {
      const lifecycleSvc = await loadProjectLifecycle?.()
      if (!lifecycleSvc) return unavailable(c, 'Project lifecycle')
      const { createProjectInWorkspace } = lifecycleSvc
      const project = await createProjectInWorkspace({
        workspaceId,
        actingUserId,
        name: body.name,
        description: typeof body.description === 'string' ? body.description : undefined,
        techStackId: typeof body.techStackId === 'string' ? body.techStackId : undefined,
        workingMode: body.workingMode === 'external' ? 'external' : body.workingMode === 'managed' ? 'managed' : undefined,
        templateId: typeof body.templateId === 'string' ? body.templateId : undefined,
        hidden: body.hidden === true,
        settings: body.settings && typeof body.settings === 'object' ? (body.settings as Record<string, unknown>) : undefined,
      })
      return c.json({ ok: true, project }, 201)
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /** GET /api/internal/projects/:projectId/attachments — durable anchor → attached edges. */
  app.get('/projects/:projectId/attachments', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const authorizer = internalAttachmentAuthorizer(c, authz.identity, authz.workspaceId)
    const denied = await authorizeAttachmentAction(authorizer, 'list', projectId)
    if (denied) return denied
    const { listAttachments } = await import('../services/project-attachment.service')
    const rows = await listAttachments(projectId)
    const visible = await filterReadableAttachments(
      authorizer,
      authz.workspaceId,
      rows,
      async (ids, where) => {
        const readable = (await prisma.project.findMany({
          where: { AND: [{ id: { in: ids } }, where] },
          select: { id: true },
        })) as Array<{ id: string }>
        return readable.map((row) => row.id)
      },
    )
    if (visible instanceof Response) return visible
    return c.json({ projectId, attachments: visible })
  })

  /**
   * POST /api/internal/projects/:projectId/attachments
   *   body: { attachedProjectId, attachMode?: 'readwrite' | 'readonly' }
   *
   * Record a durable `ProjectAttachment` and re-sync the anchor's pinned
   * workspace session. Unlike the public route this never restarts the anchor
   * runtime — the caller usually IS the anchor runtime. It attempts a live
   * mount through the workspace-runtime member path and reports `mounted`;
   * when that isn't possible the attachment takes effect on the next start.
   */
  app.post('/projects/:projectId/attachments', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.attachedProjectId !== 'string') {
      return c.json({ error: { code: 'bad_request', message: 'attachedProjectId is required' } }, 400)
    }
    const attachMode = body.attachMode === 'readonly' ? 'readonly' : 'readwrite'
    const authorizer = internalAttachmentAuthorizer(c, authz.identity, authz.workspaceId)
    const denied = await authorizeAttachmentAction(authorizer, 'attach', projectId, {
      projectId: body.attachedProjectId,
      attachMode,
    })
    if (denied) return denied

    try {
      const svc = await import('../services/project-attachment.service')
      const attachment = await svc.attachProjectToProject(projectId, body.attachedProjectId, attachMode)
      if (metalMountingRemoved()) return notMountedResponse(c, { attachment }, 201)

      let mounted = false
      try {
        const pinned = await svc.getOrCreatePinnedWorkspaceSession(projectId)
        const attached = await getAttachedProjects(pinned.id)
        const attachedIds = attached.map((row) => row.projectId)
        const readonlyIds = attached.filter((row) => row.attachMode === 'readonly').map((row) => row.projectId)
        const target = (await prisma.project.findUnique({
          where: { id: body.attachedProjectId },
          select: { id: true, name: true, description: true },
        })) as { id: string; name: string; description: string | null } | null
        if (target) {
          await workspaceRuntimeMemberCall(
            authz.workspaceId,
            attachedIds,
            '/internal/workspace/members',
            {
              method: 'POST',
              body: JSON.stringify({
                id: target.id,
                name: target.name,
                description: target.description ?? undefined,
                readonly: attachMode === 'readonly',
              }),
            },
            {
              readonlyProjectIds: readonlyIds,
              hostRealPath: resolvePath(process.env.WORKSPACES_DIR || resolvePath(process.cwd(), 'workspaces'), target.id),
            },
          )
          mounted = true
        }
      } catch (mountErr: any) {
        console.warn(`[Internal] live mount of ${body.attachedProjectId} into ${projectId} skipped: ${mountErr?.message ?? mountErr}`)
      }

      return c.json({ ok: true, attachment, mounted }, 201)
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /** DELETE /api/internal/projects/:projectId/attachments/:attachedProjectId */
  app.delete('/projects/:projectId/attachments/:attachedProjectId', async (c) => {
    const projectId = c.req.param('projectId')
    const attachedProjectId = c.req.param('attachedProjectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const denied = await authorizeAttachmentAction(
      internalAttachmentAuthorizer(c, authz.identity, authz.workspaceId),
      'detach',
      projectId,
    )
    if (denied) return denied
    try {
      const { detachProjectFromProject } = await import('../services/project-attachment.service')
      const removed = await detachProjectFromProject(projectId, attachedProjectId)
      return c.json({ ok: true, removed })
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /** GET /api/internal/projects/:projectId/config — agent-facing config snapshot. */
  app.get('/projects/:projectId/config', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const denied = await enforceProjectPermission(c, authz.identity, authz.workspaceId, projectId, 'project:read')
    if (denied) return denied
    try {
      const lifecycleSvc = await loadProjectLifecycle?.()
      if (!lifecycleSvc) return unavailable(c, 'Project lifecycle')
      const { readProjectConfig } = lifecycleSvc
      return c.json({ ok: true, project: await readProjectConfig(projectId) })
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /**
   * PATCH /api/internal/projects/:projectId/config
   *   body: { name?, description?, settings?, slackEnabled?, workingMode?, agent?: { heartbeat*, model*, quietHours* } }
   */
  app.patch('/projects/:projectId/config', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body) return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    // `workingMode` is one-way (managed → external). Anything else is a caller
    // bug, so reject it here rather than letting it fall through as undefined.
    if (body.workingMode !== undefined && body.workingMode !== 'managed' && body.workingMode !== 'external') {
      return c.json(
        { error: { code: 'invalid_working_mode', message: 'workingMode must be "managed" or "external"' } },
        400,
      )
    }
    const permissions = new Set<Permission>()
    if (
      typeof body.name === 'string' ||
      body.description !== undefined ||
      body.workingMode !== undefined ||
      (body.agent && typeof body.agent === 'object')
    ) {
      permissions.add('project:update')
    }
    if ((body.settings && typeof body.settings === 'object') || typeof body.slackEnabled === 'boolean') {
      permissions.add('project.settings:manage')
    }
    if (permissions.size === 0) permissions.add('project:update')
    for (const permission of permissions) {
      const denied = await enforceProjectPermission(c, authz.identity, authz.workspaceId, projectId, permission)
      if (denied) return denied
    }
    try {
      const lifecycleSvc = await loadProjectLifecycle?.()
      if (!lifecycleSvc) return unavailable(c, 'Project lifecycle')
      const { configureProject } = lifecycleSvc
      const project = await configureProject(projectId, {
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' || body.description === null ? (body.description as string | null) : undefined,
        workingMode: body.workingMode as 'managed' | 'external' | undefined,
        settings: body.settings && typeof body.settings === 'object' ? (body.settings as Record<string, unknown>) : undefined,
        slackEnabled: typeof body.slackEnabled === 'boolean' ? body.slackEnabled : undefined,
        agent: body.agent && typeof body.agent === 'object' ? (body.agent as any) : undefined,
      })
      return c.json({ ok: true, project })
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /**
   * GET /api/internal/projects/:projectId/app-runtime-token
   *
   * The project's own runtime token for the app server a workspace runtime
   * starts for it. That app runs user code, so it must not hold the workspace
   * token; a project token is refused so it can't mint a sibling's.
   */
  app.get('/projects/:projectId/app-runtime-token', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz || authz.identity.kind === 'project') return c.json({ error: 'Unauthorized' }, 401)
    const { deriveRuntimeToken } = await import('../lib/runtime-token')
    return c.json({ projectId, token: deriveRuntimeToken(projectId) })
  })

  /**
   * GET /api/internal/workspaces/:workspaceId/config — the workspace agent's
   * own config. Deliberately workspace-scoped: a workspace chat's capability
   * toggles belong to the workspace, not to whichever project its runtime is
   * anchored on.
   */
  app.get('/workspaces/:workspaceId/config', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const authz = await authorizeLifecycleWorkspace(c, workspaceId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const denied = await enforceWorkspacePermission(c, authz.identity, workspaceId, 'workspace:read')
    if (denied) return denied
    try {
      const { readWorkspaceConfig } = await import('../services/workspace.service')
      return c.json({ ok: true, workspace: await readWorkspaceConfig(workspaceId) })
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /**
   * PATCH /api/internal/workspaces/:workspaceId/config
   *   body: { settings? }  — shallow-merged over the existing settings.
   */
  app.patch('/workspaces/:workspaceId/config', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const authz = await authorizeLifecycleWorkspace(c, workspaceId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const denied = await enforceWorkspacePermission(c, authz.identity, workspaceId, 'workspace.settings:manage')
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body) return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    if (body.settings !== undefined && (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings))) {
      return c.json({ error: { code: 'bad_request', message: 'settings must be an object' } }, 400)
    }
    try {
      const { configureWorkspace } = await import('../services/workspace.service')
      const workspace = await configureWorkspace(workspaceId, {
        settings: body.settings as Record<string, unknown> | undefined,
      })
      return c.json({ ok: true, workspace })
    } catch (err) {
      return lifecycleErrorResponse(c, err)
    }
  })

  /**
   * GET /api/internal/workspaces/:workspaceId/access/effective
   *
   * The acting person's effective access in this workspace: the ability set the
   * runtime's tool gate filters on, plus the model grant and limits the settings
   * UI explains. `abilities: null` means "unknown" — no person behind the turn,
   * or a caller that is not a member — and the runtime treats that as "allow
   * everything", because the server still refuses each call on its own.
   */
  app.get('/workspaces/:workspaceId/access/effective', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const authz = await authorizeLifecycleWorkspace(c, workspaceId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const actor = await resolveAgentActor(c, authz.identity, { workspaceId })
    if (!actor?.principal.userId || actor.unscoped) {
      return c.json({ workspaceId, abilities: null, reason: 'no_actor' })
    }
    const { getEffectiveAccess } = await import('../services/access-policy.service')
    const access = await getEffectiveAccess(workspaceId, actor.principal.userId)
    if (!access) return c.json({ workspaceId, abilities: null, reason: 'not_a_member' })
    return c.json({
      workspaceId,
      userId: access.userId,
      role: access.role,
      abilities: [...access.abilities],
      models: {
        tiers: access.models.tiers ? [...access.models.tiers] : null,
        ids: access.models.ids ? [...access.models.ids] : null,
      },
      defaultModelId: access.defaultModelId,
      spendCapUsd: access.spendCapUsd,
      spendPeriod: access.spendPeriod,
      requestsPerHour: access.requestsPerHour,
      reasons: access.reasons,
    })
  })

  /**
   * POST /api/internal/projects/:projectId/agent-call
   *   body: { message, runId?, sessionId?, wait?, timeoutMs?, callerProjectId? }
   *
   * Invoke another project's agent from a runtime. Resolves the target the same
   * way the public agent-proxy does (pinned Instance tunnel first, then cloud
   * pod / host runtime) and forwards to the runtime's `/agent/pipeline/call`,
   * which is guarded by the runtime token alone — workspace runtimes are never
   * given a `WEBHOOK_TOKEN`, so the external `/agent/hooks/*` path can't be
   * reused here. `wait=true` blocks for the reply (bounded by `timeoutMs`,
   * default 5 min, max 20 min); otherwise the runtime acks with 202.
   * `wait=false, track=true` records the outcome for
   * `GET .../agent-call/:runId`. Callers behind Cloudflare send
   * `X-Shogo-Keepalive: 1` to get whitespace pings while a `wait=true` call
   * is pending (see `keepAliveJson`).
   */
  app.post('/projects/:projectId/agent-call', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId, { crossWorkspaceWrite: true })
    if (!authz) return scopeDenied(c)
    const denied = await enforceProjectPermission(c, authz.identity, authz.workspaceId, projectId, 'project:update')
    if (denied) return denied

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.message !== 'string' || !body.message.trim()) {
      return c.json({ error: { code: 'bad_request', message: 'message is required' } }, 400)
    }
    const callerProjectId =
      typeof body.callerProjectId === 'string'
        ? body.callerProjectId
        : authz.identity.kind === 'project' ? authz.identity.projectId : undefined

    // The person behind the caller's turn carries over to the callee, as long
    // as they can read the callee project. The ticket must have been
    // issued to the calling project.
    let requesterTicket: string | undefined
    const callerTicket = callerProjectId
      ? verifyRequesterTicket(c.req.header(REQUESTER_TICKET_HEADER), callerProjectId)
      : null
    if (callerTicket && callerProjectId !== projectId) {
      const access = await loadAccess({ userId: callerTicket.userId, via: 'session' }, { projectId })
      if (access.permissions.has('project:read') && access.workspaceId === authz.workspaceId) requesterTicket = handOffRequesterTicket(callerTicket, projectId) ?? undefined
    } else if (authz.crossCallerUserId) {
      // A `project_call` from the Personal workspace agent: its ticket names the
      // workspace, not a project, so hand it to the callee project here
      // (SHO-389). The call itself was approved as a write to that workspace.
      const workspaceTicket = await verifyRequesterTicketInWorkspace(
        c.req.header(REQUESTER_TICKET_HEADER),
        await identityWorkspaceId(authz.identity).then((id) => id ?? ''),
      )
      if (workspaceTicket) requesterTicket = handOffRequesterTicket(workspaceTicket, projectId) ?? undefined
    }

    const agentCallSvc = await loadAgentCall?.()
    if (!agentCallSvc) return unavailable(c, 'Cross-project agent calls')
    const { callProjectAgentAsChat } = agentCallSvc
    const wait = body.wait !== false
    const work = callProjectAgentAsChat(c, projectId, authz.workspaceId, {
      message: body.message,
      runId: typeof body.runId === 'string' ? body.runId : undefined,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      wait,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      track: body.track === true,
      callerProjectId,
      ...(requesterTicket ? { requesterTicket } : {}),
    })
    if (wait && wantsKeepAlive(c.req.header(KEEPALIVE_HEADER))) return keepAliveJson(work)
    const outcome = await work
    return c.json(outcome.body, outcome.status as any)
  })

  /**
   * A paired desktop's runtime calls the same internal URLs the cloud pod does;
   * only the local API can't answer them, because it holds no object-store
   * credentials, no tunnel registry and no device rows — the pairings live in
   * Shogo Cloud. When it is signed in to the cloud it forwards the call and
   * returns the answer untouched. `null` means "answer it here".
   *
   * Two credentials can carry a forward. A workspace's own routes use the
   * per-workspace key the desktop holds for a **cloud** workspace. The device
   * routes use the desktop's **sign-in key** (`opts.credential: 'signin'`): a
   * local workspace has no per-workspace key, and the only person that key can
   * speak for is its owner — so the person's id goes in the cross-workspace
   * requester header and no requester ticket is sent, because the cloud cannot
   * verify one signed by this desktop (SHO-665).
   *
   * The forward is written as one helper over an upstream path so the root
   * routes and the device relay cannot drift apart.
   */
  async function relayToCloud(
    c: any,
    workspaceId: string | undefined,
    upstreamPath: string,
    body?: unknown,
    opts?: { credential: 'signin'; requesterUserId: string },
  ): Promise<Response | null> {
    if (process.env.SHOGO_LOCAL_MODE !== 'true') return null
    /** The signed-in person, for the sign-in-key forward; null for every other call. */
    const signin = opts?.credential === 'signin' ? opts.requesterUserId : null
    if (!signin && !workspaceId) return null
    const { copyResponseHeaders, fetchUpstream, getUpstreamCredential } = await import('../lib/federated-upstream')
    let key: string | null
    if (signin) {
      key = await getUpstreamCredential().catch(() => null)
    } else {
      const { cloudWorkspaceKey } = await import('../services/cloud-workspaces')
      key = await cloudWorkspaceKey(workspaceId as string).catch(() => null)
    }
    if (!key) return null
    // The cloud repeats the checks this API made; it needs the caller's ticket
    // to do that, and `fetchUpstream` authenticates as the workspace, not as
    // the person.
    const ticket = signin ? undefined : c.req.header(REQUESTER_TICKET_HEADER)
    // A cross-workspace write carries its approval with it (SHO-389): the
    // side that runs the write mints and spends it, so forwarding is the whole
    // point of these headers.
    const {
      CROSS_WORKSPACE_APPROVAL_HEADER,
      CROSS_WORKSPACE_TOOL_HEADER,
      CROSS_WORKSPACE_ARGS_HEADER,
      CROSS_WORKSPACE_TARGET_HEADER,
      CROSS_WORKSPACE_FROM_HEADER,
      CROSS_WORKSPACE_REQUESTER_HEADER,
    } = await import('../lib/cross-workspace')
    const crossHeaders: Record<string, string> = {}
    for (const name of [
      CROSS_WORKSPACE_APPROVAL_HEADER,
      CROSS_WORKSPACE_TOOL_HEADER,
      CROSS_WORKSPACE_ARGS_HEADER,
      CROSS_WORKSPACE_TARGET_HEADER,
    ]) {
      const value = c.req.header(name)
      if (value) crossHeaders[name] = value
    }
    if (signin) {
      // A sign-in key speaks only for its owner, and the cloud checks that the
      // name matches the key before it believes it.
      crossHeaders[CROSS_WORKSPACE_REQUESTER_HEADER] = signin
    } else {
      // Who the call is for: the cloud can't re-verify the ticket (different
      // signing secret), so the desktop names the person and the Personal
      // workspace it acted in, and the cloud believes them only from a device key.
      const identity = await authenticate(c)
      const requesterUserId = scopeRequesterUserId(c)
      if (identity?.kind === 'workspace' && requesterUserId) {
        crossHeaders[CROSS_WORKSPACE_FROM_HEADER] = identity.workspaceId
        crossHeaders[CROSS_WORKSPACE_REQUESTER_HEADER] = requesterUserId
      }
    }
    try {
      const upstream = await fetchUpstream(upstreamPath, {
        method: c.req.method,
        headers: {
          'content-type': 'application/json',
          ...(ticket ? { [REQUESTER_TICKET_HEADER]: ticket } : {}),
          ...crossHeaders,
        },
        search: new URL(c.req.url).search,
        body: body === undefined ? undefined : JSON.stringify(body),
        apiKey: key,
        signal: c.req.raw.signal,
      })
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: copyResponseHeaders(upstream),
      })
    } catch (err: any) {
      return c.json(
        { error: { code: 'cloud_unreachable', message: `Can't reach Shogo Cloud: ${err?.message ?? err}` } },
        502,
      )
    }
  }

  /**
   * The person a "run my other workspaces" call is for, or the refusal.
   *
   * Only the Personal workspace's own agent may ask: the token has to be a
   * workspace runtime token for a `kind: personal` workspace, and its owner has
   * to be the person on the signed ticket. Project agents (and team workspaces)
   * get `cross_workspace_forbidden` here, before any target is looked at.
   */
  async function crossWorkspaceCaller(
    c: Context,
    workspaceId: string,
  ): Promise<{ ok: true; userId: string } | Response> {
    if (!(await authorizeWorkspaceScope(c, workspaceId, undefined, { write: false }))) return scopeDenied(c)
    const identity = await authenticate(c)
    if (identity?.kind !== 'workspace' || identity.workspaceId !== workspaceId) {
      return c.json(
        {
          error: {
            code: 'cross_workspace_forbidden',
            message: 'Only the Personal workspace agent may act in another workspace; a project agent is limited to its own.',
          },
        },
        403,
      )
    }
    const { prisma } = await import('../lib/prisma')
    const workspace = await (prisma as any).workspace
      .findUnique({ where: { id: workspaceId }, select: { kind: true, personalOwnerId: true } })
      .catch(() => null)
    const { REQUESTER_TICKET_HEADER, verifyRequesterTicketInWorkspace } = await import('../lib/requester-ticket')
    const ticket = await verifyRequesterTicketInWorkspace(c.req.header(REQUESTER_TICKET_HEADER), workspaceId)
    if (!workspace || workspace.kind !== 'personal' || !ticket || workspace.personalOwnerId !== ticket.userId) {
      return c.json(
        {
          error: {
            code: 'cross_workspace_forbidden',
            message:
              'Only the owner of the Personal workspace, acting in it, may read or run the other workspaces. Start this from a chat in your Personal workspace.',
          },
        },
        403,
      )
    }
    return { ok: true, userId: ticket.userId }
  }

  /**
   * GET /api/internal/workspaces/:workspaceId/cross-workspace/targets
   *
   * Every workspace this person can reach, with where its compute lives, so the
   * agent can resolve a name like "Samsara Game" without guessing and can say
   * which workspaces a report covered (SHO-389). The agent runtime asks this,
   * not the model.
   */
  app.get('/workspaces/:workspaceId/cross-workspace/targets', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const caller = await crossWorkspaceCaller(c, workspaceId)
    if (caller instanceof Response) return caller
    const { listCrossWorkspaceTargets } = await import('../services/cross-workspace-targets')
    const workspaces = await listCrossWorkspaceTargets(caller.userId, workspaceId)
    return c.json({ workspaces })
  })

  /**
   * POST /api/internal/workspaces/:workspaceId/cross-workspace/approvals
   *
   * The runtime asks for this **after** the person approved one write, and
   * hands the id back on the request that makes it. The row is recorded on the
   * side that runs the write: on a desktop whose target is a cloud workspace
   * this relays to the cloud, so the cloud's authorizer is the one that spends
   * it (SHO-389).
   */
  app.post('/workspaces/:workspaceId/cross-workspace/approvals', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const caller = await crossWorkspaceCaller(c, workspaceId)
    if (caller instanceof Response) return caller

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const targetWorkspaceId = typeof body?.targetWorkspaceId === 'string' ? body.targetWorkspaceId : ''
    const tool = typeof body?.tool === 'string' ? body.tool : ''
    const hash = typeof body?.argsHash === 'string' ? body.argsHash : ''
    if (!targetWorkspaceId || !tool || !hash) {
      return c.json(
        { error: { code: 'bad_request', message: 'targetWorkspaceId, tool and argsHash are required' } },
        400,
      )
    }

    const {
      CROSS_WORKSPACE_WRITE_TOOLS,
      mintCrossWorkspaceApproval,
      resolveTargetHome,
      targetAccessAllows,
      targetWorkspaceAccess,
    } = await import('../lib/cross-workspace')

    // Only a tool that may cross a workspace boundary can be approved. Without
    // this the runtime's own refusal for `schedule_delete` and friends would be
    // the only thing standing between a buggy (or prompt-injected) turn and an
    // approval it should never have been given.
    if (!CROSS_WORKSPACE_WRITE_TOOLS.has(tool)) {
      return c.json(
        {
          error: {
            code: 'cross_workspace_unsupported',
            message: `${tool} can't act in another workspace, so there is nothing to approve. Reports and ordinary card/chat changes are the tools that cross a boundary.`,
          },
        },
        403,
      )
    }

    // Minted here, on the instance the runtime talks to, and spent here: the
    // approval row, its single use and the audit trail stay in one database.
    // A cloud workspace is reached from here by `relayToCloud` *after* the
    // spend, so forwarding the mint would leave the local side unable to spend
    // what it never wrote.
    const home = await resolveTargetHome(targetWorkspaceId)
    if (home.kind === 'unreachable') {
      const status = home.code === 'cloud_signed_out' ? 401 : home.code === 'not_a_member' ? 403 : 502
      return c.json({ error: { code: home.code, message: home.message } }, status)
    }
    if (home.kind !== 'cloud') {
      const access = await targetWorkspaceAccess(caller.userId, targetWorkspaceId)
      if (!targetAccessAllows(access, true)) {
        return c.json(
          {
            error: {
              code: 'not_a_member',
              message: 'You are not a member of that workspace with permission to change it, so there is nothing to approve.',
            },
          },
          403,
        )
      }
    }
    const minted = await mintCrossWorkspaceApproval({
      callerWorkspaceId: workspaceId,
      targetWorkspaceId,
      tool,
      argsHash: hash,
      requesterUserId: caller.userId,
    })
    return c.json({ approvalId: minted.id, expiresAt: minted.expiresAt.toISOString() })
  })

  /**
   * GET /api/internal/workspaces/:workspaceId/root/manifest
   *
   * The durable copy of a Personal workspace's root, as the **cloud runtime**
   * sees it (SHO-285 Update 2, section F). The pod has no membership session, so
   * it authenticates as itself and the workspace comes from that identity — the
   * same shape as `/devices` above and the reason both sides converge on one
   * store instead of two.
   *
   * On a paired desktop the runtime calls the same URL against the **local**
   * API, which holds no object-store credentials: `relayToCloud` sends the
   * call on to the cloud with the workspace's key, so one runtime-side code
   * path works in both places.
   */
  app.get('/workspaces/:workspaceId/root/manifest', async (c) => {
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const workspaceId = await identityWorkspaceId(identity)
    if (!workspaceId || workspaceId !== c.req.param('workspaceId')) {
      return c.json({ error: { code: 'forbidden', message: 'No access to this workspace' } }, 403)
    }
    const relayed = await relayToCloud(
      c,
      c.req.param('workspaceId'),
      `/api/workspaces/${encodeURIComponent(c.req.param('workspaceId')!)}/root/manifest`,
    )
    if (relayed) return relayed
    const sinceRaw = c.req.query('since')
    const since = sinceRaw ? new Date(sinceRaw) : null
    const { readWorkspaceRootManifest } = await import('../lib/workspace-root-files')
    try {
      return c.json(
        await readWorkspaceRootManifest(workspaceId, {
          since: since && !Number.isNaN(since.getTime()) ? since : null,
        }),
      )
    } catch (err: any) {
      return c.json(
        { error: { code: 'root_manifest_failed', message: err?.message ?? 'Could not read the root' } },
        502,
      )
    }
  })

  /**
   * POST /api/internal/workspaces/:workspaceId/root/presign
   *   body: { files: [{ path, action, sha256?, instanceId?, contentType? }] }
   *
   * Signed read/write URLs for the workspace root, for the pod that runs the
   * Personal's cloud turns.
   */
  app.post('/workspaces/:workspaceId/root/presign', async (c) => {
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const workspaceId = await identityWorkspaceId(identity)
    if (!workspaceId || workspaceId !== c.req.param('workspaceId')) {
      return c.json({ error: { code: 'forbidden', message: 'No access to this workspace' } }, 403)
    }
    const body = (await c.req.json().catch(() => null)) as { files?: any[] } | null
    if (!body || !Array.isArray(body.files)) {
      return c.json({ error: { code: 'bad_request', message: 'files array is required' } }, 400)
    }
    const relayed = await relayToCloud(
      c,
      c.req.param('workspaceId'),
      `/api/workspaces/${encodeURIComponent(c.req.param('workspaceId')!)}/root/presign`,
      body,
    )
    if (relayed) return relayed
    const { presignWorkspaceRoot } = await import('../lib/workspace-root-files')
    try {
      return c.json(await presignWorkspaceRoot(workspaceId, body.files))
    } catch (err: any) {
      return c.json(
        { error: { code: 'root_presign_failed', message: err?.message ?? 'Could not sign the request' } },
        502,
      )
    }
  })

  /**
   * Resolve which runtime a workspace-root secrets call is for (SHO-384).
   *
   * The runtime key is the one the metal home archive already uses as
   * `HOME_STATE_ID`: `ws:<workspaceId>` for a merged workspace runtime, or
   * `ws:proj:<anchor>` for a project-anchored one. `anchor` comes from the
   * pod's own `WORKSPACE_ANCHOR_PROJECT_ID`, so it is checked against the
   * workspace before it can name a store — a role, not a secret.
   */
  async function rootSecretsRuntimeKey(c: Context, workspaceId: string) {
    const anchor = c.req.query('anchor')?.trim()
    if (!anchor) return { runtimeKey: workspaceRuntimeKey({ workspaceId }) }
    const project = await prisma.project.findFirst({
      where: { id: anchor, workspaceId },
      select: { id: true },
    })
    if (!project) return null
    return { runtimeKey: workspaceRuntimeKey({ workspaceId, anchorProjectId: anchor }) }
  }

  /**
   * GET /api/internal/workspaces/:workspaceId/root-secrets?anchor=<projectId>
   *
   * The workspace root's `.env*` files, for a cloud `ws:` runtime that has just
   * cold-booted from its durable git repo (SHO-384). 204 means nothing has ever
   * been stored — a brand-new runtime, not an error.
   */
  app.get('/workspaces/:workspaceId/root-secrets', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceRuntimeRequest(c, workspaceId))) return c.json({ error: 'Unauthorized' }, 401)
    const resolved = await rootSecretsRuntimeKey(c, workspaceId)
    if (!resolved) return c.json({ error: { code: 'forbidden', message: 'That project is not in this workspace' } }, 403)
    try {
      const { readRootSecrets } = await import('../lib/runtime/root-secrets')
      const stored = await readRootSecrets(resolved.runtimeKey)
      if (!stored) return new Response(null, { status: 204 })
      return c.json({ tag: stored.tag, secrets: stored.secrets, updatedAt: stored.updatedAt.toISOString() })
    } catch (err: any) {
      console.error(`[Internal] root-secrets read failed for ${resolved.runtimeKey}:`, err?.message ?? err)
      return c.json({ error: { code: 'root_secrets_read_failed', message: err?.message ?? 'Could not read' } }, 502)
    }
  })

  /**
   * PUT /api/internal/workspaces/:workspaceId/root-secrets?anchor=<projectId>
   *   body: { version: 1, slots: [{ slot, files: [{ name, content, mode, mtimeMs }] }] }
   *
   * Store the runtime's current `.env*` set, sealed with a key derived from that
   * runtime key. The response carries the stored tag; a payload that hashes to
   * what is already stored comes back `{ ok: true, stored: false, tag }`, so a
   * pod that only polls does not re-encrypt or rewrite the row.
   */
  app.put('/workspaces/:workspaceId/root-secrets', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceRuntimeRequest(c, workspaceId))) return c.json({ error: 'Unauthorized' }, 401)
    const resolved = await rootSecretsRuntimeKey(c, workspaceId)
    if (!resolved) return c.json({ error: { code: 'forbidden', message: 'That project is not in this workspace' } }, 403)
    const declared = Number(c.req.header('content-length') ?? '0')
    if (declared > WORKSPACE_ROOT_SECRETS_MAX_PAYLOAD_BYTES) {
      return c.json({ error: { code: 'root_secrets_too_large', message: 'The payload is too large' } }, 413)
    }
    const body = await c.req.json().catch(() => null)
    if (!body) return c.json({ error: { code: 'bad_request', message: 'A JSON payload is required' } }, 400)
    const { writeRootSecrets, RootSecretsTooLargeError } = await import('../lib/runtime/root-secrets')
    try {
      const result = await writeRootSecrets({ runtimeKey: resolved.runtimeKey, workspaceId }, body)
      return c.json({ ok: true, ...result })
    } catch (err: any) {
      if (err instanceof RootSecretsTooLargeError) {
        return c.json({ error: { code: 'root_secrets_too_large', message: err.message } }, 413)
      }
      console.error(`[Internal] root-secrets write failed for ${resolved.runtimeKey}:`, err?.message ?? err)
      return c.json({ error: { code: 'root_secrets_write_failed', message: err?.message ?? 'Could not store' } }, 400)
    }
  })

  /**
   * GET /api/internal/devices
   *
   * The paired desktops of the **requester** (SHO-285 Update 2, SHO-329).
   * Backs the "Your devices" block the Personal agent's context carries, so it
   * knows which machines it can reach before it tries. Nobody else's devices
   * are listed, and no filesystem location is part of the answer: a device is
   * a name, an OS and whether it is reachable.
   *
   * The person is the signed ticket's, or — for a call a signed-in desktop
   * relayed with its sign-in key — the key's owner (SHO-665). On a desktop the
   * pairings only exist here in the cloud, so the local API forwards this call
   * instead of reading its empty table.
   */
  app.get('/devices', async (c) => {
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const workspaceId = await identityWorkspaceId(identity)
    if (!workspaceId) return c.json({ error: 'Unauthorized' }, 401)

    const ticketHeader = c.req.header(REQUESTER_TICKET_HEADER)
    const ticket = await verifyRequesterTicketInWorkspace(ticketHeader, workspaceId)
    if (ticketHeader && !ticket) {
      return c.json(
        { error: { code: 'invalid_requester_ticket', message: 'The requester ticket is invalid or expired.' } },
        401,
      )
    }

    if (process.env.SHOGO_LOCAL_MODE === 'true') {
      // Pairings live in Shogo Cloud, so the table below is empty on a desktop
      // (SHO-665). Ask the cloud as the person this machine is signed in to,
      // and only for that person's own turn: a heartbeat, a schedule, a
      // teammate's turn in a hosted workspace, or a signed-out desktop has no
      // devices to list here, and the runtime treats "no list" as silence.
      const { getUpstreamIdentity } = await import('../lib/federated-upstream')
      const signedInAs = ticket ? (await getUpstreamIdentity().catch(() => null))?.userId ?? null : null
      if (ticket && signedInAs === ticket.userId) {
        const relayed = await relayToCloud(c, workspaceId, '/api/internal/devices', undefined, {
          credential: 'signin',
          requesterUserId: ticket.userId,
        })
        // The cloud's answer is the one shape and the one 2-minute online
        // rule; its own failures are not worth a failed turn.
        if (relayed?.ok) return relayed
      }
      return c.json({ devices: [] })
    }

    const { relayedDeviceRequester } = await import('../lib/cross-workspace')
    let userId = ticket?.userId ?? (await relayedDeviceRequester(c))
    if (!userId && (await getWorkspaceKind(workspaceId)) === 'personal') {
      // A Personal workspace has exactly one member, and a call with no person
      // behind it (a heartbeat, a schedule) is that member's own work.
      const owner = (await prisma.member.findFirst({
        where: { workspaceId, projectId: null },
        select: { userId: true },
        orderBy: { createdAt: 'asc' },
      })) as { userId: string } | null
      userId = owner?.userId ?? null
    }
    if (!userId) return c.json({ devices: [] })

    const rows = (await prisma.instance.findMany({
      where: { userId },
      select: { id: true, name: true, os: true, arch: true, status: true, lastSeenAt: true },
      orderBy: [{ lastSeenAt: 'desc' }],
    })) as Array<Record<string, any>>

    // "Online" is the heartbeat's own answer: a tunnel that has not been seen
    // for two minutes is not reachable, whatever the row still says.
    const freshAfter = Date.now() - 2 * 60_000
    const devices = rows.map((row) => ({
      id: row.id,
      name: row.name,
      os: row.os ?? null,
      arch: row.arch ?? null,
      online: row.status === 'online' && row.lastSeenAt ? new Date(row.lastSeenAt).getTime() > freshAfter : false,
      lastSeenAt: row.lastSeenAt ? new Date(row.lastSeenAt).toISOString() : null,
    }))
    return c.json({ devices })
  })

  /**
   * POST /api/internal/devices/:instanceId/remote-tool
   *   body: { tool, args? }
   *
   * Run one allow-listed tool on a paired desktop (SHO-285 Update 2,
   * SHO-329): the same seam as `project: "<id>"`, with a device as the target.
   * The call goes caller runtime → this route → the instance tunnel → the
   * desktop's own `/agent/remote/tool`, where that desktop's settings decide
   * what is allowed.
   *
   * Only the person whose device it is reaches it, and only with a person
   * behind the turn — a heartbeat, a schedule, a webhook with no owner is
   * refused. The workspace they ask from only has to be one they belong to, so
   * a device tool works from a team workspace too (SHO-665); the tunnel target
   * is still their own Personal workspace, the only one a device may reach
   * (`host-tunnel.ts`). An offline device answers `device_offline` with its
   * last-seen time rather than hanging.
   */
  app.post('/devices/:instanceId/remote-tool', async (c) => {
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)
    const workspaceId = await identityWorkspaceId(identity)
    if (!workspaceId) return c.json({ error: 'Unauthorized' }, 401)

    const instanceId = c.req.param('instanceId')
    const ticket = await verifyRequesterTicketInWorkspace(c.req.header(REQUESTER_TICKET_HEADER), workspaceId)
    // A signed-in desktop relays the person's turn with its own sign-in key and
    // no ticket, because the cloud cannot verify a ticket this desktop signed
    // (SHO-665). A key only ever speaks for its owner, and that is checked.
    const { relayedDeviceRequester } = await import('../lib/cross-workspace')
    const requesterUserId = ticket?.userId ?? (await relayedDeviceRequester(c))
    if (!requesterUserId) {
      return c.json(
        {
          error: {
            code: 'requester_required',
            message: 'Running tools on a device needs a signed-in requester.',
          },
        },
        401,
      )
    }

    // The checks that need no instance row: the ability to run a command, then
    // the person's own membership in the workspace they asked from. A desktop
    // has no device rows to check first, so these run before any lookup here.
    const abilityDenied = await enforceAbility(c, workspaceId, requesterUserId, 'instance.commands:run')
    if (abilityDenied) return abilityDenied
    const ownMembership = await prisma.member.findFirst({
      where: { workspaceId, userId: requesterUserId, projectId: null },
      select: { id: true },
    })
    if (!ownMembership) {
      return c.json(
        {
          error: {
            code: 'device_not_yours',
            message: 'That workspace is not yours, so its devices are not reachable from here.',
            instanceId,
          },
        },
        403,
      )
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.tool !== 'string' || !body.tool.trim()) {
      return c.json({ error: { code: 'bad_request', message: 'tool is required' } }, 400)
    }
    if (body.args !== undefined && (typeof body.args !== 'object' || body.args === null || Array.isArray(body.args))) {
      return c.json({ error: { code: 'bad_request', message: 'args must be an object' } }, 400)
    }
    tagRemoteToolSpan({
      tool: body.tool.trim(),
      target: `device:${instanceId}`,
      callerProjectId: identity.kind === 'project' ? identity.projectId : undefined,
    })

    // A desktop's runtime calls this against the **local** API, which holds no
    // device rows — the pairings live in Shogo Cloud — and no tunnel registry:
    // it forwards the whole call there and returns the answer. The cloud branch
    // below is dead code in the desktop bundle (`SHOGO_LOCAL_MODE` is defined at
    // build time), which is what keeps the cloud-only islands —
    // `routes/instances` and its Redis billing sessions — out of it.
    if (process.env.SHOGO_LOCAL_MODE === 'true') {
      const { getUpstreamIdentity } = await import('../lib/federated-upstream')
      const signedInAs = (await getUpstreamIdentity().catch(() => null))?.userId ?? null
      // The sign-in key speaks for exactly one person: the one this desktop is
      // signed in as. Anybody else's turn cannot reach this machine through it.
      if (signedInAs && signedInAs !== requesterUserId) {
        return c.json(
          {
            error: {
              code: 'device_not_yours',
              message: 'That device belongs to the person this desktop is signed in to. Sign in as them to reach it.',
              instanceId,
            },
          },
          403,
        )
      }
      const relayed = await relayToCloud(
        c,
        workspaceId,
        `/api/internal/devices/${encodeURIComponent(instanceId)}/remote-tool`,
        body,
        { credential: 'signin', requesterUserId },
      )
      if (relayed) return relayed
      // Signed out of the cloud, so there is no way to reach any device.
      const local = (await prisma.instance
        .findUnique({ where: { id: instanceId }, select: { name: true } })
        .catch(() => null)) as { name: string } | null
      return c.json(
        {
          error: {
            code: 'device_relay_unavailable',
            message: `${local?.name ?? 'That device'} can only be reached through Shogo Cloud from here.`,
            instanceId,
          },
        },
        503,
      )
    } else {
      const instance = (await prisma.instance.findUnique({
        where: { id: instanceId },
        select: { id: true, name: true, userId: true, lastSeenAt: true },
      })) as { id: string; name: string; userId: string | null; lastSeenAt: Date | null } | null
      if (!instance?.userId) {
        return c.json({ error: { code: 'device_not_found', message: 'No such device' } }, 404)
      }
      if (instance.userId !== requesterUserId) {
        return c.json(
          {
            error: {
              code: 'device_not_yours',
              message: `${instance.name} is someone else's computer. Ask that person to run it there.`,
              instanceId,
            },
          },
          403,
        )
      }
      const { wakeHostTunnel } = await import('../routes/instances')
      const { hostTunnelRuntimeUrl } = await import('../lib/host-tunnel')
      const { wakeRefusal } = await import('../lib/host-wake')
      const WAKE_DEADLINE_MS = Math.max(0, Number(process.env.SHOGO_HOST_WAKE_DEADLINE_MS ?? 5_000) || 0)
      const wake = await wakeHostTunnel(instanceId, { staleProbeMs: WAKE_DEADLINE_MS })
      if (wake.state !== 'connected') {
        // `device_connecting` (retryable) when the machine's heartbeat is fresh but
        // its tunnel missed the wake window; `device_offline` only when it is away.
        return c.json({ error: wakeRefusal(wake, 'device', { subject: instance.name }) }, 503)
      }

      // The desktop's workspace agent proxy, reached through the same host tunnel
      // every cloud→desktop turn uses: one transport, one auth header, one place
      // that answers `host_offline`. The tunnel only lets a device-tools call
      // through to a Personal workspace owned by the device's user
      // (`host-tunnel.ts`), so the target is the requester's own Personal
      // workspace — not the workspace they happened to ask from (SHO-665).
      const personalWorkspace = (await prisma.workspace.findFirst({
        where: { kind: 'personal', personalOwnerId: requesterUserId },
        select: { id: true },
      })) as { id: string } | null
      const tunnelUrl = `${hostTunnelRuntimeUrl(instanceId, { workspaceId: personalWorkspace?.id ?? workspaceId })}/agent/remote/tool`
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 5 * 60_000) || 0, 10_000), 20 * 60_000)
      try {
        const response = await fetch(tunnelUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [REMOTE_DEVICE_CALL_HEADER]: '1',
            ...(requesterUserId ? { [REMOTE_DEVICE_REQUESTER_HEADER]: requesterUserId } : {}),
          },
          body: JSON.stringify({ tool: body.tool.trim(), args: body.args ?? {} }),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const text = await response.text()
        return new Response(text, {
          status: response.status,
          headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
        })
      } catch (err: any) {
        const offline = /offline/i.test(err?.message ?? '')
        return c.json(
          {
            error: {
              code: offline ? 'device_offline' : 'device_tunnel_error',
              message: err?.message ?? 'The device could not be reached',
              instanceId,
            },
          },
          offline ? 503 : 502,
        )
      }
    }
  })

  /**
   * POST /api/internal/projects/:projectId/remote-tool
   *   body: { tool, args?, callerProjectId?, timeoutMs? }
   *
   * Run one tool against another project in the caller's workspace. The
   * target is woken in its own runtime and the call is forwarded to its
   * `/agent/remote/tool`; status and JSON body pass through. Read-only tools
   * need `project:read` on the target, everything else `project:update`.
   */
  app.post('/projects/:projectId/remote-tool', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) {
      const identity = await authenticate(c)
      const target = identity
        ? ((await prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } })) as { workspaceId: string } | null)
        : null
      if (target) {
        return c.json(
          { error: { code: 'cross_workspace', message: 'The target project is in a different workspace.' } },
          403,
        )
      }
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const ticketHeader = c.req.header(REQUESTER_TICKET_HEADER)
    if (ticketHeader && !(await verifyRequesterTicketInWorkspace(ticketHeader, authz.workspaceId))) {
      return c.json({ error: { code: 'invalid_requester_ticket', message: 'The requester ticket is invalid or expired.' } }, 401)
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.tool !== 'string' || !body.tool.trim()) {
      return c.json({ error: { code: 'bad_request', message: 'tool is required' } }, 400)
    }
    if (body.args !== undefined && (typeof body.args !== 'object' || body.args === null || Array.isArray(body.args))) {
      return c.json({ error: { code: 'bad_request', message: 'args must be an object' } }, 400)
    }
    const tool = body.tool.trim()
    // The target project's own permission is the gate: `project:read` for a
    // read-only tool, `project:update` for a mutating one. This is not a
    // paired-desktop command, so it must not also require
    // `instance.commands:run` — that ability is for running commands on the
    // caller's own machine, and requiring it here locked read-only viewers out
    // of reading files in projects they can see (SHO-353).
    const denied = await enforceProjectPermission(
      c, authz.identity, authz.workspaceId, projectId, remoteToolPermission(tool),
    )
    if (denied) return denied

    const callerProjectId =
      authz.identity.kind === 'project'
        ? authz.identity.projectId
        : typeof body.callerProjectId === 'string' ? body.callerProjectId : undefined
    tagRemoteToolSpan({ tool, target: `project:${projectId}`, callerProjectId })

    let requesterTicket: string | undefined
    const callerTicket = callerProjectId ? verifyRequesterTicket(ticketHeader, callerProjectId) : null
    if (callerTicket && callerProjectId !== projectId) {
      requesterTicket = handOffRequesterTicket(callerTicket, projectId) ?? undefined
    }

    const agentCallSvc = await loadAgentCall?.()
    if (!agentCallSvc) return unavailable(c, 'Remote project tools')
    const work = agentCallSvc.callProjectRemoteTool(c, projectId, authz.workspaceId, {
      tool,
      args: (body.args as Record<string, unknown> | undefined) ?? {},
      callerProjectId,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      ...(requesterTicket ? { requesterTicket } : {}),
    })
    if (wantsKeepAlive(c.req.header(KEEPALIVE_HEADER))) return keepAliveJson(work)
    const outcome = await work
    if (outcome.headers) for (const [key, value] of Object.entries(outcome.headers)) c.header(key, value)
    return c.json(outcome.body, outcome.status as any)
  })

  /**
   * POST /api/internal/projects/:projectId/files/import
   *   body: { archive (base64 tar.gz), dest?, overwrite? }
   *
   * `copy_to_project`: unpack files from another project of the caller's
   * workspace inside this project's own runtime (`/agent/remote/import`).
   * Same auth, wake and ticket hand-off as `/remote-tool`; always needs
   * `project:update` on the target.
   */
  app.post('/projects/:projectId/files/import', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) {
      const identity = await authenticate(c)
      const target = identity
        ? ((await prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } })) as { workspaceId: string } | null)
        : null
      if (target) {
        return c.json(
          { error: { code: 'cross_workspace', message: 'The target project is in a different workspace.' } },
          403,
        )
      }
      return c.json({ error: 'Unauthorized' }, 401)
    }

    const ticketHeader = c.req.header(REQUESTER_TICKET_HEADER)
    if (ticketHeader && !(await verifyRequesterTicketInWorkspace(ticketHeader, authz.workspaceId))) {
      return c.json({ error: { code: 'invalid_requester_ticket', message: 'The requester ticket is invalid or expired.' } }, 401)
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body.archive !== 'string' || !body.archive) {
      return c.json({ error: { code: 'bad_request', message: 'archive (base64 tar.gz) is required' } }, 400)
    }
    if (body.archive.length > REMOTE_IMPORT_MAX_BASE64_CHARS) {
      const limitMb = Math.round(TRANSFER_MAX_ARCHIVE_BYTES / 1024 / 1024)
      return c.json({ error: { code: 'too_large', message: `The archive exceeds the ${limitMb} MB transfer limit.` } }, 413)
    }
    if (body.dest !== undefined && typeof body.dest !== 'string') {
      return c.json({ error: { code: 'bad_request', message: 'dest must be a string' } }, 400)
    }
    const denied = await enforceProjectPermission(c, authz.identity, authz.workspaceId, projectId, 'project:update')
    if (denied) return denied

    const callerProjectId =
      authz.identity.kind === 'project'
        ? authz.identity.projectId
        : typeof body.callerProjectId === 'string' ? body.callerProjectId : undefined

    let requesterTicket: string | undefined
    const callerTicket = callerProjectId ? verifyRequesterTicket(ticketHeader, callerProjectId) : null
    if (callerTicket && callerProjectId !== projectId) {
      requesterTicket = handOffRequesterTicket(callerTicket, projectId) ?? undefined
    }

    const agentCallSvc = await loadAgentCall?.()
    if (!agentCallSvc) return unavailable(c, 'Remote project file import')
    const work = agentCallSvc.callProjectRemoteImport(c, projectId, authz.workspaceId, {
      archive: body.archive,
      ...(typeof body.dest === 'string' ? { dest: body.dest } : {}),
      overwrite: body.overwrite === true,
      callerProjectId,
      ...(requesterTicket ? { requesterTicket } : {}),
    })
    if (wantsKeepAlive(c.req.header(KEEPALIVE_HEADER))) return keepAliveJson(work)
    const outcome = await work
    return c.json(outcome.body, outcome.status as any)
  })

  /**
   * GET /api/internal/projects/:projectId/agent-call/:runId?waitMs=
   *
   * Long-poll a call started with `wait=false, track=true`. Returns as soon as
   * the call is `completed` / `failed`, or the `running` record after
   * `waitMs` (default 60s, max 90s). With `X-Shogo-Keepalive: 1` the wait is
   * padded with whitespace pings so Cloudflare does not cut it off.
   */
  app.get('/projects/:projectId/agent-call/:runId', async (c) => {
    const projectId = c.req.param('projectId')
    const runId = c.req.param('runId')
    const authz = await authorizeLifecycleProject(c, projectId)
    if (!authz) return c.json({ error: 'Unauthorized' }, 401)
    const denied = await enforceProjectPermission(c, authz.identity, authz.workspaceId, projectId, 'project:update')
    if (denied) return denied

    const requested = Number(c.req.query('waitMs'))
    const waitMs = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), 90_000) : 60_000
    const work = waitForAgentCall(projectId, runId, waitMs, { signal: c.req.raw.signal }).then((record) =>
      record
        ? { status: 200, body: record }
        : { status: 404, body: { error: { code: 'agent_call_unknown', message: `No tracked call ${runId} for this project.` } } },
    )
    if (wantsKeepAlive(c.req.header(KEEPALIVE_HEADER))) return keepAliveJson(work)
    const outcome = await work
    return c.json(outcome.body, outcome.status as any)
  })

  // ─── Background tasks ──────────────────────────────────────────────────────
  //
  // Tasks a runtime's agent waits on or is woken by (see
  // background-tasks.service). Every route is scoped to the chat session the
  // task belongs to, authorized like that session's runtime.

  async function authorizeChatSession(c: Context, chatSessionId: string): Promise<boolean> {
    const session = (await prisma.chatSession.findUnique({
      where: { id: chatSessionId },
      select: { contextType: true, contextId: true, workspaceId: true },
    })) as { contextType: string; contextId: string | null; workspaceId: string | null } | null
    if (!session) return false
    const projectId = session.contextType === 'project' ? session.contextId ?? undefined : undefined
    let workspaceId = session.workspaceId
    if (!workspaceId && projectId) {
      const project = (await prisma.project.findUnique({ where: { id: projectId }, select: { workspaceId: true } })) as { workspaceId: string } | null
      workspaceId = project?.workspaceId ?? null
    }
    const identity = await authenticate(c)
    if (!identity) return false
    if (identity.kind === 'sa') return true
    if (identity.kind === 'workspace') return !!workspaceId && identity.workspaceId === workspaceId
    return !!projectId && identity.projectId === projectId
  }

  const tasksSvc = () => import('../services/background-tasks.service')

  async function taskOr404(c: Context, id: string) {
    const { getTask } = await tasksSvc()
    const row = await getTask(id)
    if (!row || !(await authorizeChatSession(c, row.chatSessionId))) return null
    return row
  }

  function taskError(c: Context, err: unknown) {
    const e = err as { status?: number; code?: string; message?: string }
    if (e?.status === 400 || e?.status === 404) return c.json({ error: { code: e.code, message: e.message } }, e.status)
    throw err
  }

  /** POST /api/internal/tasks  body: { id, chatSessionId, source, targetRef, title, until?, link?, wakeAlone? } */
  app.post('/tasks', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const chatSessionId = typeof body?.chatSessionId === 'string' ? body.chatSessionId : ''
    if (!chatSessionId) return c.json({ error: { code: 'bad_request', message: 'chatSessionId is required' } }, 400)
    if (!(await authorizeChatSession(c, chatSessionId))) return c.json({ error: 'Unauthorized' }, 401)
    const { createTask, viewOf } = await tasksSvc()
    try {
      const row = await createTask({
        id: String(body!.id ?? ''),
        chatSessionId,
        source: String(body!.source ?? ''),
        targetRef: String(body!.targetRef ?? ''),
        title: String(body!.title ?? ''),
        until: typeof body!.until === 'string' ? body!.until : null,
        link: body!.link,
        // `wake: "alone"` from the runtime: this task's update gets its own turn.
        wakeAlone: body!.wakeAlone === true,
      })
      return c.json({ task: viewOf(row) }, 201)
    } catch (err) {
      return taskError(c, err)
    }
  })

  /**
   * GET /api/internal/tasks?chatSessionId= — running tasks for a session (the
   * dock), plus what the session is waiting to be told: a pause, and the titles
   * its undelivered wakes are for.
   */
  app.get('/tasks', async (c) => {
    const chatSessionId = c.req.query('chatSessionId') ?? ''
    if (!chatSessionId || !(await authorizeChatSession(c, chatSessionId))) return c.json({ error: 'Unauthorized' }, 401)
    const { listTasks, viewOf, sessionWakeState } = await tasksSvc()
    const [tasks, wake] = await Promise.all([listTasks(chatSessionId), sessionWakeState(chatSessionId).catch(() => null)])
    return c.json({ tasks: tasks.map((row) => viewOf(row)), ...(wake ? { wake } : {}) })
  })

  /** POST /api/internal/tasks/consume  body: { ids } — the agent saw these results. */
  app.post('/tasks/consume', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((id): id is string => typeof id === 'string') : []
    const { getTask, consumeTasks } = await tasksSvc()
    const allowed: string[] = []
    const checked = new Map<string, boolean>()
    for (const id of ids.slice(0, 200)) {
      const row = await getTask(id)
      if (!row) continue
      if (!checked.has(row.chatSessionId)) checked.set(row.chatSessionId, await authorizeChatSession(c, row.chatSessionId))
      if (checked.get(row.chatSessionId)) allowed.push(id)
    }
    return c.json({ consumed: await consumeTasks(allowed) })
  })

  /** POST /api/internal/tasks/notify  body: { chatSessionId, tasks: [{ id, source, title, status, text, wakeAlone? }] } */
  app.post('/tasks/notify', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { chatSessionId?: unknown; tasks?: unknown } | null
    const chatSessionId = typeof body?.chatSessionId === 'string' ? body.chatSessionId : ''
    if (!chatSessionId || !(await authorizeChatSession(c, chatSessionId))) return c.json({ error: 'Unauthorized' }, 401)
    const { notifyLocalTasks } = await tasksSvc()
    const tasks = Array.isArray(body?.tasks) ? (body!.tasks as any[]) : []
    const n = await notifyLocalTasks(chatSessionId, tasks)
    return c.json({ queued: n > 0 })
  })

  /** GET /api/internal/tasks/:id?waitMs=&until= — long-poll one task. */
  app.get('/tasks/:id', async (c) => {
    const row = await taskOr404(c, c.req.param('id'))
    if (!row) return c.json({ error: { code: 'task_unknown', message: 'No such task.' } }, 404)
    const { waitForTask, viewOf, MAX_WAIT_MS } = await tasksSvc()
    const requested = Number(c.req.query('waitMs'))
    const waitMs = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), MAX_WAIT_MS) : 0
    const work = waitForTask(row.id, { waitMs, until: c.req.query('until') || null, signal: c.req.raw.signal })
      .then((outcome) => outcome
        ? { status: 200, body: { task: viewOf(outcome.row, outcome.matched) } }
        : { status: 404, body: { error: { code: 'task_unknown', message: 'No such task.' } } })
      .catch((err) => {
        const e = err as { status?: number; code?: string; message?: string }
        if (e?.status === 400) return { status: 400, body: { error: { code: e.code, message: e.message } } }
        throw err
      })
    if (waitMs > 0 && wantsKeepAlive(c.req.header(KEEPALIVE_HEADER))) return keepAliveJson(work)
    const outcome = await work
    return c.json(outcome.body, outcome.status as any)
  })

  /** POST /api/internal/tasks/:id/cancel — stop tracking (and notifying about) a task. */
  app.post('/tasks/:id/cancel', async (c) => {
    const row = await taskOr404(c, c.req.param('id'))
    if (!row) return c.json({ error: { code: 'task_unknown', message: 'No such task.' } }, 404)
    const { cancelTask, viewOf } = await tasksSvc()
    const updated = await cancelTask(row.id)
    return c.json({ task: updated ? viewOf(updated) : null })
  })

  /** POST /api/internal/chat/:id/resume  body: { toolName?, resume? } — a turn died mid-work. */
  app.post('/chat/:id/resume', async (c) => {
    const chatSessionId = c.req.param('id')
    if (!chatSessionId || !(await authorizeChatSession(c, chatSessionId))) return c.json({ error: 'Unauthorized' }, 401)
    const body = (await c.req.json().catch(() => null)) as { toolName?: unknown; resume?: unknown } | null
    const toolName = typeof body?.toolName === 'string' ? body.toolName : null
    const resume = body?.resume !== false
    const { postInterruptedResume } = await import('../services/chat-resume.service')
    const result = await postInterruptedResume(chatSessionId, { toolName, resume })
    return c.json(result)
  })

  /**
   * POST /api/internal/projects/:projectId/channels/whatsapp/connect-link
   *
   * Runtime-token auth. Called by the agent gateway's channel_connect tool
   * when the user calls channel_connect({ type: "whatsapp", config: {} }).
   */
  app.post('/projects/:projectId/channels/whatsapp/connect-link', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const { whatsappEmbeddedSignupAvailable } = await import('../lib/whatsapp-platform')
    if (!whatsappEmbeddedSignupAvailable()) {
      return c.json({ code: 'whatsapp_embedded_signup_unavailable', error: 'WhatsApp Embedded Signup is not configured on this server.' }, 412)
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    })
    if (!project) return c.json({ error: 'Project not found' }, 404)

    const { issueConnectLinkForRuntime } = await import('../routes/channels-whatsapp')
    return issueConnectLinkForRuntime(c, {
      workspaceId: project.workspaceId,
      projectId,
      userId: 'runtime',
      instanceId: null,
    })
  })

  /**
   * GET /api/internal/projects/:projectId/channels/whatsapp/credentials
   *
   * Returns the decrypted access token for a platform-bound WhatsApp number.
   * Runtime-token auth only; never logged.
   */
  app.get('/projects/:projectId/channels/whatsapp/credentials', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const phoneNumberId = c.req.query('phoneNumberId')
    if (!phoneNumberId) return c.json({ error: 'phoneNumberId is required' }, 400)

    const { decryptSecret } = await import('../lib/secret-crypto')
    const { WHATSAPP_GRAPH_VERSION } = await import('@shogo/shared-runtime/whatsapp-graph')

    const binding = await prisma.whatsAppNumberBinding.findUnique({
      where: { phoneNumberId },
      select: { projectId: true, wabaId: true, tokenEncrypted: true, status: true },
    })
    if (!binding) return c.json({ error: 'No binding found for this phoneNumberId', code: 'not_found' }, 404)
    if (binding.projectId !== projectId) return c.json({ error: 'Binding belongs to a different project' }, 403)
    if (binding.status !== 'active') return c.json({ error: `Binding status: ${binding.status}`, code: 'not_active' }, 409)

    let accessToken: string
    try {
      accessToken = decryptSecret(binding.tokenEncrypted)
    } catch {
      return c.json({ error: 'Failed to decrypt access token' }, 500)
    }

    return c.json({ ok: true, accessToken, wabaId: binding.wabaId, graphVersion: WHATSAPP_GRAPH_VERSION })
  })

  /**
   * GET /api/internal/projects/:projectId/channels/whatsapp/bindings
   *
   * List active WhatsApp bindings for this project (for reconcile-on-start).
   */
  app.get('/projects/:projectId/channels/whatsapp/bindings', async (c) => {
    const projectId = c.req.param('projectId')
    if (!projectId) return c.json({ error: 'Missing projectId' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const bindings = await prisma.whatsAppNumberBinding.findMany({
      where: { projectId },
      select: {
        phoneNumberId: true, wabaId: true, displayPhoneNumber: true,
        verifiedName: true, coexistence: true, status: true, statusReason: true,
        syncStartedAt: true, contactsSyncRequestId: true, historySyncRequestId: true,
      },
    })
    return c.json({ ok: true, bindings })
  })

  /**
   * DELETE /api/internal/projects/:projectId/channels/whatsapp/bindings/:phoneNumberId
   *
   * Remove a platform binding (called on channel_disconnect of a platform channel).
   * Best-effort unsubscribes the WABA from Shogo's app if no other binding shares it.
   */
  app.delete('/projects/:projectId/channels/whatsapp/bindings/:phoneNumberId', async (c) => {
    const projectId = c.req.param('projectId')
    const phoneNumberId = c.req.param('phoneNumberId')
    if (!projectId || !phoneNumberId) return c.json({ error: 'Missing params' }, 400)
    const identity = await authenticate(c, projectId)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const binding = await prisma.whatsAppNumberBinding.findUnique({
      where: { phoneNumberId },
      select: { id: true, projectId: true, wabaId: true, tokenEncrypted: true },
    })
    if (!binding) return c.json({ ok: true, message: 'No binding found' })
    if (binding.projectId !== projectId) return c.json({ error: 'Binding belongs to a different project' }, 403)

    // Check if any other binding uses the same WABA
    const otherBindings = await prisma.whatsAppNumberBinding.count({
      where: { wabaId: binding.wabaId, phoneNumberId: { not: phoneNumberId } },
    })

    if (otherBindings === 0) {
      // Best-effort WABA unsubscribe
      try {
        const { decryptSecret } = await import('../lib/secret-crypto')
        const { WHATSAPP_API_BASE } = await import('@shogo/shared-runtime/whatsapp-graph')
        const accessToken = decryptSecret(binding.tokenEncrypted)
        await fetch(`${WHATSAPP_API_BASE}/${binding.wabaId}/subscribed_apps`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      } catch (err: any) {
        console.warn('[WhatsApp] WABA unsubscribe failed (non-fatal):', err?.message)
      }
    }

    await prisma.whatsAppNumberBinding.delete({ where: { phoneNumberId } })
    return c.json({ ok: true })
  })

  /**
   * GET /api/internal/workspaces/:workspaceId/work-items/branches
   *
   * Every card's branch and PR refs, split open / closed, for the runtime's
   * `.tmp` hygiene sweep (SHO-607). A worktree is matched to a card by branch
   * or PR head SHA; the closed set's head SHAs are how a squash-merged branch
   * proves its work landed after `fetch --prune` dropped `origin/<branch>`.
   */
  app.get('/workspaces/:workspaceId/work-items/branches', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    if (!(await authorizeWorkspaceScope(c, workspaceId))) {
      return scopeDenied(c)
    }
    const { listWorkItemBranches } = await import('../services/work-item-branches.service')
    return c.json(await listWorkItemBranches(workspaceId))
  })

  /**
   * POST /api/internal/runtime/disk/auto-grow (SHO-697)
   *
   * A metal guest samples its own drive and asks the API to grow it. The API
   * owns every decision (plan, wallet, ceiling, cooldown); the request only
   * carries what the guest measured.
   *
   * The token's scope decides which drive it may grow: a project runtime only
   * its own project, a `ws:` workspace runtime only that workspace's runtime
   * drive. A runtime token is readable by the agent inside that runtime, so a
   * body that names another drive is refused rather than trusted.
   */
  app.post('/runtime/disk/auto-grow', async (c) => {
    const identity = await authenticate(c)
    if (!identity) return c.json({ error: 'Unauthorized' }, 401)

    const body = (await c.req.json().catch(() => ({}))) as {
      usedBytes?: unknown
      totalBytes?: unknown
      enospc?: unknown
      projectId?: unknown
      workspaceId?: unknown
      scope?: unknown
    }
    const usedBytes = Number(body.usedBytes)
    const totalBytes = Number(body.totalBytes)
    if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes) || usedBytes < 0 || totalBytes < 0) {
      return c.json(
        { error: { code: 'invalid_request', message: 'usedBytes and totalBytes must be non-negative numbers' } },
        400,
      )
    }

    const forbidden = (message: string) =>
      c.json({ error: { code: 'token_scope_mismatch', message } }, 403)

    // Same shape as `DiskAutoGrowScope`; spelled out so this file (shared with
    // the slim desktop bundle) never pulls the service in for a type.
    let scope: { kind: 'project'; id: string } | { kind: 'workspace'; id: string }
    if (identity.kind === 'project') {
      if (typeof body.projectId === 'string' && body.projectId !== identity.projectId) {
        return forbidden(
          `This runtime holds the token for project ${identity.projectId}, so it can only grow that project's drive.`,
        )
      }
      if (typeof body.workspaceId === 'string' || body.scope === 'workspace') {
        return forbidden("A project runtime can only grow its own project's drive, not a workspace runtime drive.")
      }
      scope = { kind: 'project', id: identity.projectId }
    } else if (identity.kind === 'workspace') {
      if (typeof body.workspaceId === 'string' && body.workspaceId !== identity.workspaceId) {
        return forbidden(
          `This runtime holds the token for workspace ${identity.workspaceId}, so it can only grow that workspace's drive.`,
        )
      }
      if (typeof body.projectId === 'string' || body.scope === 'project') {
        return forbidden("A workspace runtime can only grow the workspace runtime drive, not a project's drive.")
      }
      scope = { kind: 'workspace', id: identity.workspaceId }
    } else {
      // A cluster ServiceAccount is cluster-scoped: it must name the drive.
      if (typeof body.workspaceId === 'string') {
        scope = { kind: 'workspace', id: body.workspaceId }
      } else if (typeof body.projectId === 'string') {
        scope = { kind: 'project', id: body.projectId }
      } else {
        return c.json(
          { error: { code: 'scope_required', message: 'A service-account call must name projectId or workspaceId.' } },
          400,
        )
      }
    }

    // Desktop has no wallet, no billing job and no separate drive. The cloud
    // service is imported inside a constant guard so the packaging build folds
    // the branch away and the metal warm-pool controller it reaches never lands
    // in `resources/bundle/api.js`; the opaque specifier keeps a `.ts` path from
    // surviving into that bundle. See
    // `lib/runtime/__tests__/local-bundle-integrity.test.ts`.
    type AutoGrowResult = { grew: boolean; fromGiB: number; toGiB: number; reason?: string }
    let result: AutoGrowResult
    if (process.env.SHOGO_LOCAL_MODE !== 'true') {
      const { autoGrowDisk } = (await import(
        new URL('../services/disk-auto-grow.service.ts', import.meta.url).href
      )) as typeof import('../services/disk-auto-grow.service')
      result = await autoGrowDisk(scope, {
        usedBytes,
        totalBytes,
        enospc: body.enospc === true,
      })
    } else {
      result = { grew: false, fromGiB: 0, toGiB: 0, reason: 'disabled' }
    }
    return c.json(result)
  })

  return app
}

/**
 * Name the remote tool on the request span. Both remote-tool endpoints take the
 * tool in the body, so their spans are all `POST …/remote-tool` and the largest
 * cost line in production cannot be split by tool or caller (PERF-24). Tagging
 * here also covers callers outside `callRemoteTool`, such as a script curling
 * the route, which a client-side tag cannot.
 */
export function tagRemoteToolSpan(attrs: { tool: string; target: string; callerProjectId?: string }): void {
  trace.getActiveSpan()?.setAttributes({
    'remote_tool.name': attrs.tool,
    'remote_tool.target': attrs.target,
    ...(attrs.callerProjectId ? { 'remote_tool.caller_project_id': attrs.callerProjectId } : {}),
  })
}
