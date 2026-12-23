// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace Chat + Session Routes
 *
 * The workspace-scoped sibling of `project-chat.ts`. Provides:
 *
 *   - Workspace chat session management (create / list / attach / detach
 *     projects) — fully functional today, DB-backed.
 *   - POST /workspaces/:workspaceId/chat — resolves the workspace runtime
 *     and proxies the chat through the shared merged-root workspace runtime.
 *
 * Auth: every route resolves the caller via the injected `resolveUserId`
 * (Better Auth session / API key) and checks workspace membership with
 * `hasWorkspaceAccess`. Mounted by server.ts.
 */

import { join, resolve } from 'path'

import { Hono, type Context } from 'hono'
import { context, metrics, propagation, SpanStatusCode, trace } from '@opentelemetry/api'

import type { IRuntimeManager } from '../lib/runtime'
import { isSignupTrustHold, signupTrustHoldResponse } from '../lib/signup-trust'
import { ChatLatency } from '../lib/chat-latency'
import { workspaceDownloadPath } from '../lib/chat-attachments'
import {
  CHAT_ATTACHMENT_MAX_BYTES_HEADER,
  chatAttachmentTooLargeBody,
  isChatAttachmentUpload,
  isFileUpload,
  resolveChatAttachmentCap,
} from '../lib/chat-attachment-upload'
import { captureWake, type WakeInfo } from '../lib/wake-capture'
import { prisma } from '../lib/prisma'
import * as billingService from '../services/billing-runtime'
import { buildUsageLimitInfo } from '../lib/usage-limit-info'
import { AUTO_MODEL_ID, isAutoModel, resolveModelId } from '@shogo/model-catalog'
import { isModelAccessibleForWorkspace } from '../lib/model-access'
import { wrapSseStreamWithKeepalive } from '@shogo/shared-runtime/sse-keepalive'
import { createStreamTrace, traceStream } from '@shogo/shared-runtime/stream-trace'
import { stampModelProvider } from '../lib/stamp-model-provider'
import { stampWorkspacePlan } from '../lib/stamp-workspace-plan'
import { stampTeamWorkspaceNames } from '../lib/stamp-team-workspace-names'
import { getPersonalCompanionModelId } from '../lib/personal-companion-model'
import { resolveAgentRunModelFor } from '../services/agent-run-model.service'
import { getWorkspaceKind, loadWorkspaceContext, type WorkspaceKind } from '../services/workspace.service'
import { autoCheckpointWorkspaceProjects } from '../services/workspace-checkpoint.service'
import { persistUserMessageForTurn } from '../services/chat-user-message'
import { resolveConversionSourceUrl } from '../lib/conversion-source-url'
import { readClientIp } from '../services/signup-risk.service'
import { TurnJournalWriter } from '../services/chat-turn-journal'
import { createJournalledForwarder } from '../lib/journalled-forwarder'
import {
  attachProject,
  assertWorkspaceSessionAccess,
  createWorkspaceSession,
  detachProject,
  getOrCreateDefaultWorkspaceSession,
  getAttachedProjects,
  listWorkspaceSessions,
  pinWorkspaceSessionToProject,
  unpinWorkspaceSession,
  upgradeProjectSessionToWorkspace,
  WorkspaceSessionError,
  type AttachMode,
} from '../services/workspace-session.service'
import { resolveWorkspaceRuntimeUrl, WorkspaceRuntimeNotEnabledError } from '../lib/resolve-workspace-runtime-url'
import { projectPreviewUrl } from '../lib/project-preview-url'
import { rememberPreviewRegion } from '../lib/cloudflare-preview-region-kv'
import { pinWorkspaceRoutesToHomeRegion, WORKSPACE_RUNTIME_ROUTE_PATTERNS } from '../lib/chat-region-pin'
import {
  fetchFromWorkspaceRuntime as fetchFromWorkspaceRuntimeShared,
  isMetalSingleRuntime,
  runtimeMembers,
} from '../lib/chat-runtime-fetch'
import { readWorkspaceSessionRuntimeArgs, type WorkspaceSessionRuntimeArgs } from '../lib/workspace-runtime-args'
import { deriveWorkspaceRuntimeToken } from '../lib/workspace-runtime-token'
import { requesterTicketHeader, workspaceTicketKey } from '../lib/requester-ticket'
import { setProjectUser } from '../lib/project-user-context'
import { openSession, closeSession } from '../lib/proxy-billing-session-runtime'
import { enrichWorkspaceReferences, enrichProjectReferences, enrichChatReferences } from '../lib/chat-references'
import { chatHandoffText } from '../services/chat-mention-delivery.service'
import { chatReferenceIds } from '../services/conversation-mentions'
import {
  attachProjectToProject,
  syncPinnedSessionAttachments,
} from '../services/project-attachment.service'
import {
  clearActiveTurn,
  endTurnAndDrain,
  markTurnStarted,
  startTurnHeartbeat,
} from '../services/chat-turn-state.service'
import { historySeedForTurn, lastUserPromptText } from '../services/chat-history-seed.service'
import { compactChatSession } from '../services/chat-compact.service'
import { trackUsageFromStream } from './project-chat'

// Same resolution as project-chat.ts / RuntimeManager: the `workspaces/`
// parent where each project lives at `<dir>/<projectId>`. Auto-checkpoints
// commit the per-project git repo there.
const PROJECT_ROOT = resolve(import.meta.dir, '../../../..')
const WORKSPACES_DIR = process.env.WORKSPACES_DIR || join(PROJECT_ROOT, 'workspaces')

export interface WorkspaceChatRoutesConfig {
  /** Local runtime manager (used in host mode). */
  runtimeManager?: IRuntimeManager
  /**
   * Resolve the authenticated user id from the request context. In
   * production server.ts passes `getAuthUserId`; tests inject a stub.
   */
  resolveUserId: (c: any) => Promise<string | null>
  /** Internal integrations may opt into the workspace runtime as their only path. */
  alwaysEnabled?: boolean
}

function mapSessionError(c: any, err: unknown) {
  if (err instanceof WorkspaceSessionError) {
    const status = err.code === 'session_not_found' || err.code === 'session_not_in_workspace' ? 404 : 400
    return c.json({ error: { code: err.code, message: err.message } }, status)
  }
  throw err
}

/**
 * Tear down the anchor-keyed merged-root runtime (`ws:proj:<anchorId>`) so the
 * next resolve respawns it. Used after a mid-chat attachment change: a member's
 * real dir is shipped as `LINKED_FOLDERS` and parsed once at runtime boot, so a
 * newly-attached project is only admitted as an allowed root after a fresh
 * spawn. Best-effort — swallowed when nothing is running. Mirrors
 * `local-projects.ts:restartAnchorRuntime` (minus the explicit re-resolve,
 * which the chat route does itself right after).
 */
async function stopAnchorRuntime(anchorProjectId: string, manager?: any): Promise<void> {
  try {
    const { getRuntimeManager, projectWorkspaceRuntimeKey } = await import('../lib/runtime/manager')
    const mgr: any = manager ?? getRuntimeManager()
    if (typeof mgr?.stop === 'function') {
      await mgr.stop(projectWorkspaceRuntimeKey(anchorProjectId))
    }
  } catch {
    /* not running / no manager — nothing to tear down */
  }
}

/**
 * Load the runtime resolution inputs for a session: the attached project
 * ids plus the anchor-aware extras (anchor, linked folders, read-only set).
 * One call so every route resolves the same merged-root runtime. Upgrades a
 * legacy project session first, so the read sees its final attachments.
 */
async function loadRuntimeArgs(
  workspaceId: string,
  sessionId: string,
  userId: string,
): Promise<WorkspaceSessionRuntimeArgs> {
  const upgradedAnchorId = await upgradeProjectSessionToWorkspace(workspaceId, sessionId)
  if (upgradedAnchorId) await syncPinnedSessionAttachments(upgradedAnchorId, sessionId)
  await assertWorkspaceSessionAccess(workspaceId, sessionId, userId)
  return readWorkspaceSessionRuntimeArgs(workspaceId, sessionId)
}

const chatTracer = trace.getTracer('shogo-api-chat')
const prewarmHistogram = metrics.getMeter('shogo-api-chat').createHistogram('runtime.prewarm_ms', {
  description: 'Workspace runtime prewarm: request → runtime resolved (claimed, resumed or cold-booted), labelled by caller and how it woke',
  unit: 'ms',
})

/** Metric label values must stay bounded; anything else reads as `unknown`. */
const PREWARM_SOURCES = new Set(['onboarding', 'home_draft'])

export function prewarmSource(raw: unknown): string {
  return typeof raw === 'string' && PREWARM_SOURCES.has(raw) ? raw : 'unknown'
}

export function workspaceChatRoutes(config: WorkspaceChatRoutesConfig): Hono {
  const router = new Hono()
  const { resolveUserId, runtimeManager } = config

  // The workspace runtime only exists in the workspace's home region; serve
  // these routes there instead of tripping the home-region guard here.
  for (const path of WORKSPACE_RUNTIME_ROUTE_PATTERNS) {
    router.use(path, pinWorkspaceRoutesToHomeRegion())
  }

  /**
   * Attachment rows affect the runtime's allowed roots, which are parsed at
   * spawn time. Scope mutations are therefore not complete until the active
   * runtime has been stopped and a replacement resolves with the new args.
   */
  const refreshSessionRuntime = async (
    workspaceId: string,
    sessionId: string,
    userId: string,
    opts: { keepAnchorRuntime?: boolean } = {},
  ) => {
    const args = await loadRuntimeArgs(workspaceId, sessionId, userId)
    if (isMetalSingleRuntime()) return null
    const manager: any = runtimeManager
    if (args.extra.anchorProjectId) {
      if (!opts.keepAnchorRuntime) await stopAnchorRuntime(args.extra.anchorProjectId, manager)
    } else if (typeof manager?.stopWorkspace === 'function') {
      await manager.stopWorkspace(workspaceId)
    }
    return resolveWorkspaceRuntimeUrl(workspaceId, {
      attachedProjectIds: runtimeMembers(args.attachedProjectIds),
      logTag: 'WorkspaceScopeRefresh',
      runtimeManager,
      ...args.extra,
    })
  }

  /**
   * Auth guard shared by every route: returns the userId or sends the
   * 401/403 response (caller returns it directly).
   */
  async function authorize(c: any): Promise<{ userId: string; kind: WorkspaceKind } | { res: Response }> {
    const workspaceId = c.req.param('workspaceId')
    const userId = await resolveUserId(c)
    if (!userId) {
      return { res: c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401) }
    }
    // Loaded together (one round-trip pair via Promise.all) since most
    // callers that need auth also end up needing `kind` a few lines later
    // (see `resolveOr501`'s `precomputedKind` param) — avoids a second
    // `getWorkspaceKind` query in the same request.
    const { hasAccess, kind } = await loadWorkspaceContext(workspaceId, userId)
    if (!hasAccess) {
      return { res: c.json({ error: { code: 'forbidden', message: 'No access to this workspace' } }, 403) }
    }
    return { userId, kind }
  }

  /**
   * Resolve the workspace runtime URL, mapping the disabled-flag case to a
   * clean 501. Returns the resolved url/mode, or `{ res }` with the 501
   * response for the caller to return directly.
   */
  async function resolveOr501(
    c: any,
    workspaceId: string,
    attachedProjectIds: string[],
    logTag: string,
    extra?: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] },
    /**
     * Pass `auth.kind` when the caller already ran `authorize(c)` for this
     * request — `loadWorkspaceContext` fetched it there, so re-querying it
     * here would just be a second round trip for the same answer.
     */
    precomputedKind?: WorkspaceKind,
  ): Promise<{ url: string; mode: string; runtimeKey?: string } | { res: Response }> {
    let workspaceKind: WorkspaceKind | undefined = precomputedKind
    if (!workspaceKind) {
      try {
        workspaceKind = await getWorkspaceKind(workspaceId)
      } catch {
        // The resolver can still return the normal feature-gate response when
        // the kind lookup is unavailable.
      }
    }
    try {
      const resolved = await resolveWorkspaceRuntimeUrl(workspaceId, {
        attachedProjectIds: runtimeMembers(attachedProjectIds),
        logTag,
        runtimeManager,
        alwaysEnabled: config.alwaysEnabled,
        workspaceKind,
        ...extra,
      })
      return { url: resolved.url, mode: resolved.mode, runtimeKey: resolved.runtimeKey }
    } catch (err) {
      if (err instanceof WorkspaceRuntimeNotEnabledError) {
        return {
          res: c.json(
            {
              error: {
                code: 'workspace_runtime_unavailable',
                message:
                  'Workspace runtimes are not yet available in this environment. ' +
                  'Multi-project chat lands with the merged-root runtime (Phase 2b).',
              },
            },
            501,
          ),
        }
      }
      throw err
    }
  }

  /**
   * Authenticated fetch against the workspace runtime. Resolves the runtime
   * URL fresh (host `startWorkspace` dedupes) and injects the workspace
   * runtime token. Used by the resume hook + turn/stream/stop routes.
   */
  async function fetchFromWorkspaceRuntime(
    workspaceId: string,
    attachedProjectIds: string[],
    path: string,
    init?: RequestInit,
    extra?: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] },
  ): Promise<Response> {
    return fetchFromWorkspaceRuntimeShared(workspaceId, attachedProjectIds, path, init, extra, {
      runtimeManager,
      alwaysEnabled: config.alwaysEnabled,
    })
  }

  // Generic agent-proxy passthrough for the project-less workspace runtime
  // (today, exclusively the free personal-companion chat — see
  // build-workspace-env.ts). Mirrors `/api/projects/:projectId/agent-proxy/*`
  // in server.ts, but resolves the pod by workspaceId directly instead of
  // via a Project row, since a personal companion has none.
  //
  // Added for `GenerateImageWidget` (apps/mobile), which fetches a
  // generated image's bytes back from the pod's workspace filesystem via
  // `GET .../agent-proxy/agent/workspace/download/:path`. Before this
  // route existed, the client had no way to build a working `agentUrl` for
  // a project-less chat (`resolvedAgentUrl` in ChatPanel.tsx falls back to
  // `/api/projects/:projectId/agent-proxy`, which requires a projectId that
  // doesn't exist here) — so a successfully generated avatar image showed
  // only the "Image generated" placeholder, never the actual picture.
  router.all('/workspaces/:workspaceId/agent-proxy/*', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const path = c.req.path.replace(`/api/workspaces/${workspaceId}/agent-proxy`, '') || '/'
    const qs = new URL(c.req.url).search

    const runtimeRes = await resolveOr501(c, workspaceId, [], 'WorkspaceAgentProxy', undefined, auth.kind)
    if ('res' in runtimeRes) return runtimeRes.res

    const headers = new Headers()
    const contentType = c.req.header('content-type')
    if (contentType) headers.set('content-type', contentType)
    // Conditional reads and media playback: the IDE asks "is this still the
    // version I have?" with `If-None-Match`, and AVPlayer asks for a byte range
    // before it will play or seek. Neither reached the runtime, so a video was
    // pulled in full (one 16 MiB-capped tunnel frame) and could never seek —
    // the project sibling forwards these since SHO-526 (SHO-625).
    const accept = c.req.header('accept')
    if (accept) headers.set('accept', accept)
    const ifNoneMatch = c.req.header('if-none-match')
    if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch)
    const rangeHeader = c.req.header('range')
    if (rangeHeader) headers.set('range', rangeHeader)
    const ifRangeHeader = c.req.header('if-range')
    if (ifRangeHeader) headers.set('if-range', ifRangeHeader)
    headers.set('x-runtime-token', deriveWorkspaceRuntimeToken(workspaceId))

    const { runtimeFetch, isRuntimeMisroutedError } = await import('../lib/runtime-fetch')

    try {
      const method = c.req.method
      // A body that is a file — a chat attachment or an IDE file write — is
      // streamed, never buffered; see `chat-attachment-upload.ts` (SHO-213,
      // SHO-627).
      const streamUpload = isFileUpload(method, path)
      if (isChatAttachmentUpload(method, path)) {
        // Plan-gated cap (SHO-370): Free is a hard 100 MB on every attachment,
        // paid tiers get the 500 MB body ceiling. Local mode has none (SHO-627),
        // and then no `x-attachment-max-bytes` header goes to the runtime either.
        // Refuse a declared over-cap upload before reading a byte, and hand the
        // runtime the same cap so a chunked body with no `content-length` is
        // still cut off on real bytes.
        const cap = await resolveChatAttachmentCap(workspaceId)
        const capBytes = cap.capBytes
        const declared = c.req.header('content-length')
        if (capBytes !== null && declared && Number(declared) > capBytes) {
          return c.json(chatAttachmentTooLargeBody({ ...cap, capBytes }), 413)
        }
        if (capBytes !== null) headers.set(CHAT_ATTACHMENT_MAX_BYTES_HEADER, String(capBytes))
      }
      if (streamUpload) {
        const declared = c.req.header('content-length')
        if (declared) headers.set('content-length', declared)
      }
      const body = streamUpload
        ? c.req.raw.body
        : method === 'GET' || method === 'HEAD'
          ? undefined
          : await c.req.arrayBuffer()
      // Guarded (SHO-699): this route relays a page/asset body to the caller, so
      // it must never hand back one a different runtime answered. A misroute is
      // re-resolved once per attempt; a second refusal is a retryable 503 below,
      // never the other runtime's body.
      let proxyTarget = runtimeRes
      let reResolved = false
      const response = await runtimeFetch({
        logTag: 'workspace-agent-proxy',
        runtimeKey: runtimeRes.runtimeKey ?? null,
        init: {
          method,
          headers,
          body,
          ...(streamUpload ? { duplex: 'half' } : {}),
        } as RequestInit,
        resolve: async () => {
          if (reResolved) {
            const fresh = await resolveOr501(c, workspaceId, [], 'WorkspaceAgentProxy', undefined, auth.kind)
            if (!('res' in fresh)) proxyTarget = fresh
          }
          reResolved = true
          return { url: `${proxyTarget.url}${path}${qs}`, runtimeKey: proxyTarget.runtimeKey ?? null }
        },
      })
      // Every upstream header the client needs, like the project sibling
      // (`server.ts` agent-proxy): dropping `content-range`/`accept-ranges`
      // turns a 206 into an unusable one and hides the file's size from the
      // viewer's probe. Hop-by-hop framing and runtime cookies never cross.
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        const k = key.toLowerCase()
        if (k === 'transfer-encoding' || k === 'connection') return
        if (k === 'set-cookie') return
        responseHeaders.set(key, value)
      })
      return new Response(response.body, { status: response.status, headers: responseHeaders })
    } catch (err: any) {
      if (isRuntimeMisroutedError(err)) {
        console.error(
          `[WorkspaceAgentProxy] runtime refused ${workspaceId}${path} as misrouted — not relaying its body`,
        )
        return c.json(
          { error: { code: 'runtime_misrouted', message: 'Couldn’t reach your agent — retrying', retryable: true } },
          503,
        )
      }
      console.warn(`[WorkspaceAgentProxy] proxy error for ${workspaceId}${path}:`, err?.message || err)
      return c.json({ error: { code: 'proxy_error', message: 'Failed to reach the workspace runtime' } }, 502)
    }
  })

  // List workspace-scoped chat sessions.
  router.get('/workspaces/:workspaceId/sessions', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const sessions = await listWorkspaceSessions(workspaceId, auth.userId)
    return c.json({ sessions })
  })

  /**
   * Return the caller's most recent personal workspace chat, creating one
   * when they have none. The path is kept so existing clients keep working;
   * the chat is per user, not a shared workspace singleton.
   */
  router.post('/workspaces/:workspaceId/sessions/primary', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res

    const session = await getOrCreateDefaultWorkspaceSession(c.req.param('workspaceId'), auth.userId)
    return c.json({ session })
  })

  // Create a workspace-scoped chat session (optionally pre-attaching projects).
  router.post('/workspaces/:workspaceId/sessions', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const body = await c.req.json().catch(() => ({}))
    try {
      const session = await createWorkspaceSession(c.req.param('workspaceId'), {
        name: body?.name,
        inferredName: body?.inferredName,
        attachProjectIds: Array.isArray(body?.attachProjectIds) ? body.attachProjectIds : undefined,
        attachMode: body?.attachMode as AttachMode | undefined,
        anchorProjectId: typeof body?.anchorProjectId === 'string' ? body.anchorProjectId : undefined,
        createdByUserId: auth.userId,
      })
      return c.json({ session }, 201)
    } catch (err) {
      return mapSessionError(c, err)
    }
  })

  // List attached projects for a session.
  router.get('/workspaces/:workspaceId/sessions/:sessionId/projects', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    try {
      await assertWorkspaceSessionAccess(c.req.param('workspaceId'), c.req.param('sessionId'), auth.userId)
    } catch (err) {
      return mapSessionError(c, err)
    }
    const attached = await getAttachedProjects(c.req.param('sessionId'))
    return c.json({ attached })
  })

  // Attach a project to a session. `pinAsAnchor` additionally pins the session
  // to that project when safe (see pinWorkspaceSessionToProject) so a chat
  // handed off to the project page runs on the runtime serving its preview;
  // the response's `pinned` tells the caller whether that happened.
  router.post('/workspaces/:workspaceId/sessions/:sessionId/projects', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const body = await c.req.json().catch(() => ({}))
    if (!body?.projectId) {
      return c.json({ error: { code: 'bad_request', message: 'projectId is required' } }, 400)
    }
    try {
      const workspaceId = c.req.param('workspaceId')
      const sessionId = c.req.param('sessionId')
      await assertWorkspaceSessionAccess(workspaceId, sessionId, auth.userId)
      const previous = (await getAttachedProjects(sessionId)).find((item) => item.projectId === body.projectId)
      const attached = await attachProject(
        sessionId,
        body.projectId,
        (body.attachMode as AttachMode) ?? 'readwrite',
      )
      const pin = body.pinAsAnchor === true
        ? await pinWorkspaceSessionToProject(sessionId, body.projectId)
        : { pinned: false, changed: false }
      try {
        // A fresh pin means the session's only project is the anchor, which
        // its `ws:proj:` runtime (possibly already warming for the canvas)
        // mounts anyway, so there's no reason to restart it.
        await refreshSessionRuntime(workspaceId, sessionId, auth.userId, { keepAnchorRuntime: pin.changed })
      } catch (err) {
        // Do not leave a durable scope that the currently selected runtime
        // cannot actually mount. Restore the prior relationship on failure.
        if (pin.changed) await unpinWorkspaceSession(sessionId, body.projectId)
        if (previous) {
          await attachProject(sessionId, previous.projectId, previous.attachMode)
        } else {
          await detachProject(sessionId, body.projectId)
        }
        throw err
      }
      return c.json({ attached, pinned: pin.pinned, runtime: { ready: true } }, 201)
    } catch (err) {
      if (err instanceof WorkspaceRuntimeNotEnabledError) {
        return c.json({ error: { code: 'workspace_runtime_unavailable', message: 'Workspace runtime is unavailable' } }, 503)
      }
      return mapSessionError(c, err)
    }
  })

  // Detach a project from a session.
  router.delete('/workspaces/:workspaceId/sessions/:sessionId/projects/:projectId', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    try {
      const workspaceId = c.req.param('workspaceId')
      const sessionId = c.req.param('sessionId')
      const projectId = c.req.param('projectId')
      await assertWorkspaceSessionAccess(workspaceId, sessionId, auth.userId)
      const previous = (await getAttachedProjects(sessionId)).find((item) => item.projectId === projectId)
      const removed = await detachProject(sessionId, projectId)
      if (removed) {
        try {
          await refreshSessionRuntime(workspaceId, sessionId, auth.userId)
        } catch (err) {
          if (previous) await attachProject(sessionId, previous.projectId, previous.attachMode)
          throw err
        }
      }
      return c.json({ removed, runtime: { ready: true } })
    } catch (err) {
      if (err instanceof WorkspaceRuntimeNotEnabledError) {
        return c.json({ error: { code: 'workspace_runtime_unavailable', message: 'Workspace runtime is unavailable' } }, 503)
      }
      return mapSessionError(c, err)
    }
  })

  // Per-project preview URL within a workspace runtime.
  //
  // A workspace runtime serves every attached project's built app under
  // the `/p/<projectId>/` path prefix on its single port (see the
  // agent-runtime `/p/:projectId/*` routes). This resolves the running
  // workspace runtime (spawning it in host mode if needed) and returns the
  // client-facing preview URL for one attached project. Session-scoped so
  // it shares the chat session's attached-project set.
  router.get('/workspaces/:workspaceId/sessions/:sessionId/projects/:projectId/preview-url', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')
    const projectId = c.req.param('projectId')

    let attachedProjectIds: string[]
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }
    if (!attachedProjectIds.includes(projectId)) {
      return c.json(
        {
          error: {
            code: 'project_not_attached',
            message: `Project ${projectId} is not attached to session ${sessionId}`,
          },
        },
        404,
      )
    }

    // On metal only the project's own runtime serves `/p/<projectId>/`.
    const resolved =
      isMetalSingleRuntime() && runtimeExtra.anchorProjectId !== projectId
        ? await (await import('../lib/resolve-pod-url')).resolveProjectPodUrl(projectId, { logTag: 'WorkspacePreview' })
        : await resolveWorkspaceRuntimeUrl(workspaceId, {
            attachedProjectIds: runtimeMembers(attachedProjectIds),
            logTag: 'WorkspacePreview',
            runtimeManager,
            ...runtimeExtra,
          })

    // On metal this is the preview origin, not the resolved runtime origin: the
    // runtime URL there is the box's public DNAT `http://<ip>:<port>` — internal
    // plumbing the API alone uses (SHO-322). The preview subdomain is what a
    // person opens; the Worker proxies it to the box once its home region is in
    // KV. Other substrates (`/p/<id>/` on a merged-root pod) are not routed by
    // the preview subdomain, and local/desktop's localhost URL already *is* the
    // user's link, so both keep the resolved URL.
    const metalPreviewUrl = resolved.mode === 'metal' ? await projectPreviewUrl(projectId) : null
    if (metalPreviewUrl) {
      await rememberPreviewRegion(projectId).catch((err) =>
        console.warn(`[preview-url] remember region ${projectId.slice(0, 8)} failed (non-fatal): ${err?.message ?? err}`),
      )
    }

    // A workspace hosted on a paired desktop has no URL a person can open: the
    // resolved URL is the host tunnel's loopback address and its secret
    // (`lib/host-tunnel`), so only the mode goes back.
    const { clientRuntimeUrl } = await import('../lib/host-tunnel')
    const runtimeUrl = clientRuntimeUrl(resolved)

    return c.json({
      projectId,
      mode: resolved.mode,
      runtimeUrl,
      // Trailing slash is canonical: the app is built with vite base
      // `/p/<projectId>/`, so its absolute asset URLs resolve under this.
      previewUrl: metalPreviewUrl ?? (runtimeUrl ? `${runtimeUrl}/p/${projectId}/` : null),
    })
  })

  // Runtime status for a workspace (null when not running).
  router.get('/workspaces/:workspaceId/runtime', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const mgr: any = runtimeManager
    const status =
      mgr && typeof mgr.workspaceStatus === 'function'
        ? mgr.workspaceStatus(c.req.param('workspaceId'))
        : null
    return c.json({ runtime: status })
  })

  // Tear down a workspace runtime (idempotent).
  router.delete('/workspaces/:workspaceId/runtime', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const mgr: any = runtimeManager
    if (mgr && typeof mgr.stopWorkspace === 'function') {
      await mgr.stopWorkspace(c.req.param('workspaceId'))
    }
    return c.json({ stopped: true })
  })

  // Preemptively warm a workspace runtime so the merged-root pod is being
  // claimed / cold-started while the user is still composing. The attached
  // project set (resolved from `attachProjectIds` in the body, or from a
  // `sessionId`'s attachments) drives which subfolders the runtime mounts.
  // Returns 202 immediately and resolves in the background (idempotent —
  // `startWorkspace` dedupes concurrent starts).
  router.post('/workspaces/:workspaceId/runtime/prewarm', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const body = await c.req.json().catch(() => ({} as any))

    let attachedProjectIds: string[] = Array.isArray(body?.attachProjectIds)
      ? body.attachProjectIds.filter((x: unknown): x is string => typeof x === 'string')
      : []
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    if (typeof body?.sessionId === 'string' && body.sessionId) {
      try {
        const args = await loadRuntimeArgs(workspaceId, body.sessionId, auth.userId)
        if (attachedProjectIds.length === 0) attachedProjectIds = args.attachedProjectIds
        runtimeExtra = args.extra
      } catch {
        // Session may not exist yet / not a workspace session — warm with an
        // empty set rather than failing the (best-effort) prewarm.
      }
    }

    // Fire-and-forget: don't await so the client gets a snappy 202 and the
    // pod warms while the user keeps composing. Swallow the disabled-flag
    // case (prewarm is best-effort); log everything else.
    const source = prewarmSource(body?.source)
    const startedAt = performance.now()
    const span = chatTracer.startSpan('workspace.runtime.prewarm', {
      attributes: { 'workspace.id': workspaceId, 'prewarm.source': source },
    })
    const record = (outcome: 'ok' | 'error', substrate: string, wake?: WakeInfo) => {
      const ms = Math.round(performance.now() - startedAt)
      const attrs = {
        source,
        substrate,
        outcome,
        'wake.mode': wake?.mode ?? 'none',
        'wake.source': wake?.source ?? 'none',
      }
      prewarmHistogram.record(ms, attrs)
      span.setAttributes({ ...attrs, 'prewarm.ms': ms })
    }
    void captureWake(() =>
      resolveWorkspaceRuntimeUrl(workspaceId, {
        attachedProjectIds: runtimeMembers(attachedProjectIds),
        logTag: 'WorkspacePrewarm',
        runtimeManager,
        ...runtimeExtra,
      }),
    )
      .then(({ value, wake }) => record('ok', value.mode, wake))
      .catch((err) => {
        // A banned owner is an expected refusal, not a prewarm fault (SHO-713):
        // note it as declined, without an exception event on the span.
        if (isSignupTrustHold(err)) {
          record('error', 'refused')
          console.warn(
            `[WorkspaceChat] Prewarm declined for ${workspaceId}: the workspace is held`,
          )
          return
        }
        record('error', 'unknown')
        span.recordException(err)
        span.setStatus({ code: SpanStatusCode.ERROR, message: err?.message })
        console.error(
          `[WorkspaceChat] Background prewarm failed for ${workspaceId}:`,
          err?.message ?? err,
        )
      })
      .finally(() => span.end())

    return c.json({ success: true, workspaceId, status: 'warming' }, 202)
  })

  // Proxy chat to the workspace runtime.
  //
  // Parity with project-chat.ts POST /projects/:projectId/chat: workspace
  // membership auth (above), a usage-balance gate, model-tier downgrade for
  // non-advanced plans, a per-turn billing session keyed on the billing
  // anchor project (first attached, since the AI proxy + runtime default
  // token are project-scoped), decoupled upstream streaming so a client
  // disconnect never aborts the runtime, and trackUsageFromStream for
  // persistence + server-side auto-resume + billing close. Runtime
  // resolution always uses the merged-root workspace runtime.
  router.post('/workspaces/:workspaceId/chat', (c) =>
    chatTracer.startActiveSpan(
      'chat.proxy',
      { attributes: { 'workspace.id': c.req.param('workspaceId'), 'chat.route': 'workspace' } },
      async (span) => {
        try {
          const res = await handleWorkspaceChat(c, new ChatLatency('workspace', span))
          span.setAttribute('chat.status', res.status)
          if (res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR, message: `status ${res.status}` })
          return res
        } catch (err: any) {
          span.recordException(err)
          span.setStatus({ code: SpanStatusCode.ERROR, message: err?.message })
          throw err
        } finally {
          span.end()
        }
      },
    ),
  )

  async function handleWorkspaceChat(
    c: Context<any, '/workspaces/:workspaceId/chat'>,
    latency: ChatLatency,
  ): Promise<Response> {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')

    // Usage gate (workspace-level balance) — mirrors project-chat. A turn
    // starts before its model is known, so it is admitted on any Shogo credit
    // balance ('turn'); each model call inside the turn is gated Hoshi-only in
    // ai-proxy, which is where credit is actually spent (SHO-572).
    const balanceCheck = await billingService.checkUsageBalance(workspaceId, 0.001, auth.userId, {
      shogoCredit: 'turn',
    })
    if (!balanceCheck.ok) {
      const { code, message, status } = billingService.usageLimitErrorPayload(balanceCheck.reason, {
        shogoCreditUsd: balanceCheck.shogoCreditUsd,
      })
      // Records firstCapHitAt + the hit_cap event: this route blocked the most
      // people and used to record nothing (SHO-258 §2).
      const { resetsAt, window } = await buildUsageLimitInfo(workspaceId, {
        userId: auth.userId,
        source: 'workspace-chat',
      })
      return c.json(
        { error: { code, message, resetsAt, window } },
        status,
      )
    }

    let body = await c.req.text()
    let parsedBody: any = {}
    try {
      parsedBody = JSON.parse(body)
    } catch {
      /* not JSON, that's fine */
    }

    // The model the person picked for this turn, read before any guard or
    // run-model downgrade rewrites `agentMode` (SHO-497). It is what their own
    // message row records, so the composer keeps showing the pick after the
    // reply even when the run used something else.
    const requestedAgentMode =
      typeof parsedBody?.agentMode === 'string' ? parsedBody.agentMode.trim() || null : null

    // chat-session id is REQUIRED. Header takes precedence, then
    // `sessionId` / `chatSessionId` in the body. The runtime keys its
    // in-memory SessionManager + durable turn buffer on this id, and the
    // billing session below is opened under it.
    const sessionId: string | null =
      c.req.header('X-Chat-Session-Id') ||
      parsedBody?.sessionId ||
      parsedBody?.chatSessionId ||
      null
    if (!sessionId || typeof sessionId !== 'string' || sessionId.trim() === '') {
      return c.json(
        {
          error: {
            code: 'chat_session_id_required',
            message:
              'sessionId is required — send it as the X-Chat-Session-Id header or as `sessionId` in the JSON body',
          },
        },
        400,
      )
    }
    // Normalize the body so the runtime reads the same session id from
    // `chatSessionId` (its durable buffer + resume key) that we billed under.
    if (parsedBody.chatSessionId !== sessionId) {
      parsedBody.chatSessionId = sessionId
    }

    let attachedProjectIds: string[]
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }

    // A typed turn carries no history of its own beyond the client's page of
    // messages, so a cold or evicted runtime used to answer with no context at
    // all (SHO-137 round 3, R4). Attach the durable seed; the runtime only
    // applies it when its own session is empty.
    if (!parsedBody.historySeed) {
      const seed = await historySeedForTurn(sessionId, lastUserPromptText(parsedBody)).catch(() => null)
      if (seed) {
        parsedBody.historySeed = seed
      }
    }

    // A focused project is a per-turn hint, never a scope expansion, so it may
    // only select from projects attached to this chat session. Clients cache
    // the attachment list and can lag behind detaches made elsewhere; an id
    // that is no longer attached is dropped rather than failing the turn.
    if (parsedBody.focusedProjectId !== undefined && parsedBody.focusedProjectId !== null) {
      if (typeof parsedBody.focusedProjectId !== 'string') {
        return c.json(
          {
            error: {
              code: 'invalid_focused_project',
              message: 'focusedProjectId must be a string.',
            },
          },
          400,
        )
      }
      if (!attachedProjectIds.includes(parsedBody.focusedProjectId)) {
        console.warn(
          `[WorkspaceChat] Dropping focusedProjectId ${parsedBody.focusedProjectId} not attached to session ${sessionId}`,
        )
        delete parsedBody.focusedProjectId
      }
    } else {
      delete parsedBody.focusedProjectId
    }

    // Never trusted from the client: only a personal chat carries
    // `teamWorkspaceNames` (stamped below), so drop anything a client sent.
    delete parsedBody.teamWorkspaceNames

    // Personal companions hide the model picker — one companion per person,
    // not a per-message user pick (see `useWorkspaceExperience`'s
    // `showModelPicker: !isPersonal`) — so the model is a platform-wide
    // super-admin choice (default: Hoshi 2.0; see
    // `lib/personal-companion-model.ts`). It overrides whatever `agentMode`
    // the client sent and is intentionally exempt from the
    // advanced-model-access tier gate below: that gate exists to stop a user
    // from picking an expensive model their plan doesn't cover, which
    // doesn't apply to an explicit admin decision (same reasoning as the
    // title-generation model override, which also ignores plan tier).
    if (auth.kind === 'personal') {
      parsedBody.agentMode = getPersonalCompanionModelId()
      stampModelProvider(parsedBody)
      // A personal companion doesn't build software (SHO-221): it points the
      // user at their Team workspace. Name theirs so it can say which one.
      await stampTeamWorkspaceNames(parsedBody, auth.userId)
    } else if (parsedBody.agentMode) {
      // Model-tier guard: models the workspace's plan doesn't cover fall back
      // to Auto, whose tiers are already entitlement-capped (same as project
      // chat). The access check reads DB tiers, so economy DB models such as
      // Hoshi pass through.
      if (
        !isAutoModel(parsedBody.agentMode) &&
        !(await isModelAccessibleForWorkspace(workspaceId, resolveModelId(parsedBody.agentMode)))
      ) {
        parsedBody.agentMode = AUTO_MODEL_ID
      }
      // Resolve the model's native provider from the registry and stamp it on
      // the forwarded body (after any tier-downgrade) so a UUID-addressed DB
      // model routes natively instead of being inferred as `custom`.
      stampModelProvider(parsedBody)
    }

    // AC5 (SHO-417): the model a run starts with may be above the person
    // chatting with it. This run then uses their default model and the runtime
    // states it in the reply's first line; the agent's saved config is
    // untouched. A personal companion is exempt — its model is a platform-wide
    // super-admin choice, not a per-person pick.
    //
    // The starting model is the person's pick for this turn (SHO-497); the
    // agent's configured model is only the fallback for a body with no
    // `agentMode`.
    if (auth.kind !== 'personal' && auth.userId) {
      const runModel = await resolveAgentRunModelFor(null, workspaceId, auth.userId, parsedBody.agentMode)
      if (runModel) {
        parsedBody.agentMode = runModel.model
        if (runModel.downgrade) parsedBody.modelDowngrade = runModel.downgrade
        if (runModel.autoTiers) parsedBody.autoTiers = runModel.autoTiers
        stampModelProvider(parsedBody)
      }
    }
    // Revalidate after the final entitlement downgrade (or clear a client
    // effort when this request relies on the configured model).
    stampModelProvider(parsedBody)
    await stampWorkspacePlan(parsedBody, workspaceId)
    // Tell the runtime which surface this chat is, so capability toggles and
    // the prompt block resolve for the WORKSPACE agent even when the runtime
    // is anchored on the project the user happens to have open. Never trusted
    // from the client: always overwritten here.
    parsedBody.chatContext = 'workspace'

    // A `<@c:CHAT_ID>` in a workspace chat is a *reference*, not a send
    // (SHO-191): nothing is posted to the tagged chat and no turn starts there.
    // A chat picked from the "@" menu already arrives as a `{type:'chat'}`
    // reference; a token typed, pasted or sent by a client that only encodes the
    // text is promoted to one here, so both reach the enrich step below and get
    // the same pointer block. The chat being written in is never a reference.
    if (auth.userId) {
      const mentionedText = chatHandoffText(parsedBody)
      if (mentionedText.includes('<@c:')) {
        const refs: any[] = Array.isArray(parsedBody?.references) ? parsedBody.references : []
        const knownChatRefs = refs
          .filter((ref: any) => ref?.type === 'chat' && typeof ref.id === 'string')
          .map((ref: any) => ref.id as string)
        const added = chatReferenceIds(mentionedText, { selfSessionId: sessionId, existing: knownChatRefs })
        if (added.length > 0) {
          parsedBody.references = [...refs, ...added.map((id) => ({ type: 'chat', id }))]
        }
      }
    }

    // Harden "@" references before forwarding to the runtime:
    //  - workspace refs: re-derive the summary from the DB after membership;
    //  - project refs: access-check, then DURABLY attach any newly-referenced
    //    same-workspace sibling to this chat's anchor so the merged-root runtime
    //    mounts it (and WORKSPACE.md tells the agent it owns it). New
    //    attachments are env-coupled (LINKED_FOLDERS is parsed once at boot), so
    //    the anchor runtime is restarted before we resolve; refs that are
    //    already attached are a no-op and stay warm.
    //  - chat refs: pointer mode — name the chat and how to read it, and inline
    //    no transcript (SHO-191: this surface never sends to a tagged chat).
    if (Array.isArray(parsedBody?.references) && parsedBody.references.length > 0) {
      const wsChanged = await enrichWorkspaceReferences(parsedBody, auth.userId)
      const projectRefs = await enrichProjectReferences(parsedBody, auth.userId, workspaceId)
      const anchorProjectId = runtimeExtra.anchorProjectId
      const historyChanged = await enrichChatReferences(
        parsedBody,
        auth.userId,
        workspaceId,
        { mode: 'pointer' },
      )
      if (anchorProjectId && projectRefs.attachProjectIds.length > 0) {
        const alreadyAttached = new Set(attachedProjectIds)
        const newIds = projectRefs.attachProjectIds.filter(
          (id) => id !== anchorProjectId && !alreadyAttached.has(id),
        )
        if (newIds.length > 0) {
          try {
            for (const id of newIds) {
              await attachProjectToProject(anchorProjectId, id, 'readwrite')
            }
            // attachProjectToProject only syncs the anchor's pinned session;
            // reconcile THIS session too so loadRuntimeArgs picks up the members.
            await syncPinnedSessionAttachments(anchorProjectId, sessionId)
            // Restart so the new members are admitted as allowed roots, then
            // re-read the (now larger) attached set for the resolve below.
            if (!isMetalSingleRuntime()) await stopAnchorRuntime(anchorProjectId, runtimeManager)
            const reload = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
            attachedProjectIds = reload.attachedProjectIds
            runtimeExtra = reload.extra
          } catch (err: any) {
            console.warn(
              `[WorkspaceChat] attach-on-mention failed for anchor ${anchorProjectId}:`,
              err?.message ?? err,
            )
          }
        }
      }
    }

    // Nothing here delivers a tag to the chat it names: in the workspace chat a
    // `<@c:CHAT_ID>` is context (see the promotion above and `chat_handoff` when
    // the person explicitly wants something sent).

    // The person's message must be durable before the turn starts (SHO-274), on
    // the same contract as project-chat: awaited after every gate (a rejected
    // send writes nothing) and before the first proxy attempt.
    const persistedUserMessage = await persistUserMessageForTurn(
      sessionId,
      parsedBody as Record<string, unknown>,
      {
        model: requestedAgentMode,
        userId: auth.userId,
        surface: 'workspace',
        clientIp: readClientIp(c.req.raw.headers),
        userAgent: c.req.header('user-agent') ?? null,
        // The page this turn came from, for the Meta conversions below
        // (SHO-708). Resolved here because only the route has the request.
        sourceUrl: resolveConversionSourceUrl({
          pageUrl: (parsedBody as Record<string, unknown>).pageUrl,
          referer: c.req.header('referer') ?? null,
        }),
      },
    )

    // A hosted workspace whose desktop is offline queues the turn instead of
    // failing it; the desktop runs it when it is back (SHO-285).
    if (process.env.SHOGO_LOCAL_MODE !== 'true') {
      const { queueTurnIfHostOffline } = await import('../lib/host-tunnel')
      const queued = await queueTurnIfHostOffline({
        workspaceId,
        sessionId,
        userId: auth.userId,
        userMessageId: persistedUserMessage.id,
        body: parsedBody as Record<string, unknown>,
      })
      if (queued) return c.json(queued, 202)
    }

    // Serialise once, after every mutation above. Each of those steps used to
    // re-`JSON.stringify` the whole body, which was fine until attachments rode
    // inside it as base64 (SHO-213) — the same 15 MB string was built six times.
    body = JSON.stringify(parsedBody)

    // Billing anchor: the AI proxy accumulates usage keyed by projectId, and
    // build-workspace-env mints the first attached project's token as the
    // runtime's default AI_PROXY_TOKEN, so we anchor billing on the first
    // attached project. Computed AFTER attach-on-mention so a freshly-attached
    // member is reflected. Per-call multi-project attribution is Phase 2b.
    const billingProjectId: string | null = attachedProjectIds[0] ?? null

    // Resolve the unconditional merged-root workspace runtime.
    const runtimeRes = await chatTracer.startActiveSpan(
      'chat.get_pod_url',
      { attributes: { 'workspace.id': workspaceId } },
      async (podSpan) => {
        try {
          const { value, wake } = await captureWake(() =>
            resolveOr501(c, workspaceId, attachedProjectIds, 'WorkspaceChat', runtimeExtra, auth.kind),
          )
          latency.resolved(wake)
          podSpan.setAttribute('wake.mode', wake?.mode ?? 'none')
          return value
        } catch (err: any) {
          podSpan.recordException(err)
          podSpan.setStatus({ code: SpanStatusCode.ERROR, message: err?.message })
          throw err
        } finally {
          podSpan.end()
        }
      },
    )
    if ('res' in runtimeRes) return runtimeRes.res
    let podUrl = runtimeRes.url
    let podRuntimeKey: string | null = runtimeRes.runtimeKey ?? null

    // The caller already passed hasWorkspaceAccess, so attribute billing +
    // Composio identity to the authenticated user.
    const billingUserId =
      parsedBody?.userId || c.req.header('X-Billing-User-Id') || auth.userId
    if (billingProjectId && billingUserId && billingUserId !== 'system') {
      setProjectUser(billingProjectId, billingUserId)
    }

    // Open the billing session (anchor project) so the AI proxy accumulates
    // tokens across the agentic loop instead of charging per-call. Only when
    // we have an anchor project; a zero-attachment session degrades to a bare
    // proxy. trackUsageFromStream closes the session after the stream ends;
    // the finally guard closes an orphaned session on early exit.
    // trackUsageFromStream owns the stream (persistence, billing close when
    // anchored, active-turn end) once handed off, with or without a project.
    let streamHandedOff = false
    if (billingProjectId) {
      await openSession(billingProjectId, workspaceId, billingUserId || 'system', sessionId)
    }
    let activityTurnId: string | null = null
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      headers['x-runtime-token'] = deriveWorkspaceRuntimeToken(workspaceId)

      const authHeader = c.req.header('Authorization')
      if (authHeader) headers['Authorization'] = authHeader
      const sessHeader = c.req.header('X-Session-Id')
      if (sessHeader) headers['X-Session-Id'] = sessHeader
      if (billingUserId && billingUserId !== 'system') {
        headers['X-Billing-User-Id'] = billingUserId
      }
      // The caller passed workspace membership above, so X-User-Id is trusted.
      headers['X-User-Id'] = auth.userId
      // Signed proof of who started this turn. Internal project tools trust
      // this over any userId the runtime puts in a request body. Schedules
      // and triggers reach this route as `auth.userId`, so they act as their
      // owner with no extra wiring.
      Object.assign(
        headers,
        requesterTicketHeader(workspaceTicketKey(workspaceId), auth.userId, {
          kind: 'chat',
          ...(sessionId ? { chatSessionId: sessionId } : {}),
        }),
      )
      // Runtime keys its durable-turn + billing state on the chat session id.
      headers['x-chat-session-id'] = sessionId

      // Everything a turn creates or changes after this instant belongs to it.
      // The build-ready nudge asks for a project touched since then (SHO-258 §4).
      const turnStartedAt = new Date()
      const MAX_RETRIES = 30
      const BASE_DELAY_MS = 500
      const MAX_DELAY_MS = 4000
      // A runtime that refuses this call as addressed to someone else gets ONE
      // fresh address (SHO-699). Retrying the same one 30 times is what turned a
      // routing fault into "your session has expired" for 35 workspaces.
      const MAX_MISROUTE_RETRIES = 1
      let misrouteRetries = 0
      /** Re-resolve the session's runtime, keeping the key that came with the URL. */
      const refreshRuntimeTarget = async (logTag: string) => {
        try {
          const refreshed = await resolveWorkspaceRuntimeUrl(workspaceId, {
            attachedProjectIds: runtimeMembers(attachedProjectIds),
            logTag,
            runtimeManager,
            ...runtimeExtra,
          })
          podUrl = refreshed.url
          podRuntimeKey = refreshed.runtimeKey ?? null
        } catch (err: any) {
          // A ban is a refusal, not a failed re-resolve (SHO-713): rethrow so
          // the route answers 403 instead of carrying on against the stale pod.
          if (isSignupTrustHold(err)) throw err
          console.warn(
            `[${logTag}] Could not re-resolve the runtime for ${workspaceId}:`,
            err?.message ?? err,
          )
        }
      }
      const FETCH_TIMEOUT_MS = parseInt(
        process.env.CHAT_UPSTREAM_FETCH_TIMEOUT_MS || '14400000',
        10,
      )
      // A client disconnect must NOT abort the upstream fetch — the runtime
      // keeps the agent running so the client can resume, and
      // trackUsageFromStream needs the full stream for billing/persistence.
      const clientSignal = c.req.raw.signal
      const fetchSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
      let lastError: Error | null = null
      // The guard's two answers a chat POST has to act on (SHO-699): the
      // runtime's refusal, and the error raised when the guard dropped a foreign
      // body.
      const {
        runtimeFetch,
        isRuntimeMisrouteRefusal,
        invalidateRuntimeUrlCache,
        isRuntimeMisroutedError,
        recordRuntimeMisroute,
      } = await import('../lib/runtime-fetch')

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        if (clientSignal?.aborted) {
          return new Response(null, { status: 499 })
        }
        try {
          const upstream = await chatTracer.startActiveSpan(
            'chat.upstream_connect',
            { attributes: { attempt } },
            async (connectSpan) => {
              try {
                propagation.inject(context.active(), headers)
                // Guarded (SHO-699) — a misroute throws into the retry loop,
                // which re-resolves `podUrl` and tries again.
                const r = await runtimeFetch({
                  logTag: 'workspace-chat',
                  retryOnMisroute: false,
                  runtimeKey: podRuntimeKey,
                  init: { method: 'POST', headers, body, signal: fetchSignal },
                  resolve: async () => `${podUrl}/agent/chat`,
                })
                connectSpan.setAttribute('http.status_code', r.status)
                return r
              } catch (err: any) {
                connectSpan.recordException(err)
                connectSpan.setStatus({ code: SpanStatusCode.ERROR, message: err?.message })
                throw err
              } finally {
                connectSpan.end()
              }
            },
          )

          if (!upstream.ok) {
            // A refusal that says "this is not my call" is a routing fault, not
            // an auth failure (SHO-699). Drop the body unread, forget the cached
            // address and try ONE fresh target; a second refusal is a retryable
            // 503 the client can retry — never the runtime's 401, which the
            // panel would show as "your session has expired".
            if (await isRuntimeMisrouteRefusal(upstream)) {
              await upstream.body?.cancel().catch(() => {})
              console.error(
                `[WorkspaceChat] runtime refused ${workspaceId}/${sessionId} as misrouted ` +
                  `(${upstream.status}, meant for ${podRuntimeKey ?? 'an unnamed runtime'})`,
              )
              recordRuntimeMisroute(podRuntimeKey, `chat_${upstream.status}`)
              if (podRuntimeKey) await invalidateRuntimeUrlCache(podRuntimeKey)
              if (misrouteRetries < MAX_MISROUTE_RETRIES) {
                misrouteRetries++
                await refreshRuntimeTarget('WorkspaceChatMisroute')
                continue
              }
              return c.json(
                {
                  error: {
                    code: 'runtime_misrouted',
                    message: "Couldn't reach your agent — retrying",
                    retryable: true,
                  },
                },
                503,
              )
            }
            const errorText = await upstream.text()
            console.error(
              `[WorkspaceChat] Runtime returned error: ${upstream.status} ${errorText}`,
            )
            const isTransient =
              upstream.status === 401 ||
              upstream.status === 403 ||
              upstream.status === 404 ||
              upstream.status >= 500
            if (isTransient && attempt < MAX_RETRIES) {
              const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
              await new Promise((r) => setTimeout(r, delay))
              // Re-resolve in case the runtime port/host changed mid-retry.
              await refreshRuntimeTarget('WorkspaceChat')
              continue
            }
            return c.json(
              {
                error: {
                  code: 'runtime_error',
                  message: `Runtime error: ${upstream.status}`,
                  detail: errorText.slice(0, 200),
                },
              },
              // The caller already passed authorize(); a runtime that refuses the
              // API's own token is an upstream failure, and passing its 401/403
              // through reads as "this user is not allowed" (event deliveries
              // treat that as terminal and disable the trigger).
              (upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status) as any,
            )
          }

          latency.upstreamHeaders(upstream)
          // Copy response headers (minus hop-by-hop), add CORS + expose the
          // turn-ledger headers so the browser can read them cross-origin.
          const responseHeaders = new Headers()
          upstream.headers.forEach((value, key) => {
            if (
              !['content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())
            ) {
              responseHeaders.set(key, value)
            }
          })
          responseHeaders.set('Access-Control-Allow-Origin', '*')
          responseHeaders.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
          responseHeaders.set(
            'Access-Control-Allow-Headers',
            'Content-Type, Authorization, X-Session-Id',
          )
          responseHeaders.set(
            'Access-Control-Expose-Headers',
            'X-Turn-Id, X-Chat-Session-Id, X-Last-Seq, X-Turn-Status',
          )

          if (!upstream.body) {
            return new Response(null, { status: upstream.status, headers: responseHeaders })
          }

          try {
            // A turn the server replayed from the chat queue is not a person
            // typing in a window, so no other window attaches to it (SHO-53:
            // a window nobody is looking at must not start the task watch).
            // The dispatcher marks its internal calls with `X-Queue-User-Id`.
            //
            // The id is the upstream's when it sent one (SHO-486). A hosted
            // workspace's turn runs on the desktop, and a second id invented
            // here recorded a turn nothing was running: the activity panel
            // showed it, and it matched no reply because the reply carries the
            // desktop's id.
            activityTurnId = await markTurnStarted(sessionId, upstream.headers.get('x-turn-id')?.trim() || undefined, {
              announce: !c.req.header("X-Queue-User-Id"),
            })
          } catch (error) {
            // Activity is observational; a schema/database issue must not block chat.
            console.warn(`[WorkspaceChat] Failed to mark active chat ${sessionId}:`, error)
          }

          // Decoupled fan-out (same pattern as project-chat): read the
          // upstream body in a background loop and independently push chunks
          // to both the client stream and a tracking queue, so billing +
          // persistence always see the full stream even if the client drops.
          const bgReader = upstream.body.getReader()
          const streamTrace = createStreamTrace(`workspace-chat:${sessionId.slice(0, 8)}`, ['upstream', 'keepalive', 'response'])
          const trackingChunks: Uint8Array[] = []
          let trackingDone = false
          let trackingNotify: (() => void) | null = null
          const trackingWait = () =>
            new Promise<void>((res) => {
              trackingNotify = res
            })
          const trackingStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              while (trackingChunks.length === 0 && !trackingDone) {
                await trackingWait()
              }
              if (trackingChunks.length > 0) {
                controller.enqueue(trackingChunks.shift()!)
                return
              }
              controller.close()
            },
            cancel() {
              trackingDone = true
              trackingNotify?.()
              trackingNotify = null
            },
          })

          // A push is only worth sending to someone who is not watching this
          // stream. `clientGone` flips the first time the browser's stream is
          // already closed when we try to write to it.
          let clientGone = false
          // Write-ahead journal (SHO-274), same contract as project-chat: a
          // chunk reaches the client only after the batch holding it is
          // durable. Workspace-scoped turns are the ones a channel reply and
          // the personal companion run through, so without this their reply had
          // no durable copy until it settled.
          const journal = activityTurnId
            ? new TurnJournalWriter(sessionId, activityTurnId)
            : null
          let clientController: ReadableStreamDefaultController<Uint8Array> | null = null
          const forwarder = createJournalledForwarder({
            journal,
            forward(chunk) {
              trackingChunks.push(chunk)
              trackingNotify?.()
              trackingNotify = null
              latency.observe(chunk)
              try {
                clientController?.enqueue(chunk)
              } catch {
                /* client gone — stream continues for tracking */
                clientGone = true
              }
            },
          })
          const clientStream = new ReadableStream<Uint8Array>({
            start(controller) {
              clientController = controller
              ;(async () => {
                try {
                  while (true) {
                    const { done, value } = await bgReader.read()
                    if (done) break
                    streamTrace.mark('upstream', value.byteLength)
                    forwarder.push(value)
                  }
                  // Everything still held must be durable (and out) before the
                  // client is told the stream ended.
                  await forwarder.drain()
                } catch (err: any) {
                  try {
                    await forwarder.drain()
                  } catch {
                    /* already logged */
                  }
                  try {
                    controller.error(err)
                  } catch {
                    /* client gone */
                  }
                } finally {
                  trackingDone = true
                  trackingNotify?.()
                  trackingNotify = null
                  try {
                    controller.close()
                  } catch {
                    /* already closed */
                  }
                }
              })()
            },
          })

          // trackUsageFromStream owns persistence (+ tool-call logging) always,
          // and additionally billing close + auto-checkpoint when there's an
          // anchor project. Workspace-scoped chats with nothing attached yet
          // (e.g. a brand-new personal companion space) pass `project: null`
          // — there's no billing session to close and no project workspace
          // to checkpoint, but the assistant's reply must still be saved so
          // chat history survives a page reload. See the doc comment on
          // `trackUsageFromStream` in project-chat.ts.
          streamHandedOff = true
          const turnId = activityTurnId
          const stopTurnHeartbeat = turnId ? startTurnHeartbeat(sessionId, turnId) : null
          trackUsageFromStream(
            trackingStream,
            parsedBody,
            billingProjectId ? { id: billingProjectId, workspaceId } : null,
            {
              chatSessionId: sessionId,
              journalTurnId: turnId,
              userId: billingUserId && billingUserId !== 'system' ? billingUserId : undefined,
              workspaceId,
              projectName: 'Workspace project',
              resume: async (fromSeq) => {
                try {
                  return await fetchFromWorkspaceRuntime(
                    workspaceId,
                    attachedProjectIds,
                    `/agent/chat/${encodeURIComponent(sessionId)}/stream?fromSeq=${fromSeq}`,
                    { method: 'GET' },
                    runtimeExtra,
                  )
                } catch (err: any) {
                  console.warn(
                    `[WorkspaceChat] Resume fetch failed for ${workspaceId}/${sessionId}:`,
                    err?.message || err,
                  )
                  return null
                }
              },
              fetchWorkspaceFile: (path) =>
                fetchFromWorkspaceRuntime(
                  workspaceId,
                  attachedProjectIds,
                  workspaceDownloadPath(path),
                  { method: 'GET' },
                  runtimeExtra,
                ).catch(() => null),
            },
          ).then(async () => {
            // The workspace chat is where most people build, but only project
            // chats used to announce a finished turn. Fire the "build ready"
            // nudge for a turn that created or changed a project while the
            // person was away (SHO-258 §4).
            try {
              const touched = await (prisma as any).project?.findFirst?.({
                where: {
                  workspaceId,
                  OR: [
                    { createdAt: { gte: turnStartedAt } },
                    { lastMessageAt: { gte: turnStartedAt } },
                  ],
                },
                orderBy: { lastMessageAt: 'desc' },
                select: { id: true, name: true },
              })
              const notifyUserId = billingUserId && billingUserId !== 'system' ? billingUserId : null
              if (touched && notifyUserId) {
                const lastAssistant = await (prisma as any).chatMessage?.findFirst?.({
                  where: { sessionId, role: 'assistant' },
                  orderBy: { createdAt: 'desc' },
                  select: { content: true },
                })
                const summary = String(lastAssistant?.content ?? '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 160)
                const { notifyBuildReady } = await import('../lib/lifecycle-notifications')
                await notifyBuildReady({
                  userId: notifyUserId,
                  workspaceId,
                  chatSessionId: sessionId,
                  projectId: touched.id,
                  projectName: touched.name || 'Your project',
                  summary,
                  userAway: clientGone,
                })
              }
            } catch (err: any) {
              console.warn('[WorkspaceChat] build-ready nudge failed:', err?.message ?? err)
            }
          }).catch((err) => console.error('[WorkspaceChat] Usage tracking error:', err)).finally(() => {
            stopTurnHeartbeat?.()
            // Clearing the turn hands the session on (chat-turn-state): its own
            // queue first, then the thread's wakes. Every ender does it there.
            void endTurnAndDrain(sessionId, turnId).catch((error) =>
              console.warn(`[WorkspaceChat] Failed to finish queued chat ${sessionId}:`, error),
            )
          })

          // Multi-project auto-checkpoint for the NON-anchor attached projects
          // (the anchor is checkpointed by trackUsageFromStream). Best-effort,
          // fires on clean client-stream close.
          const checkpointTargets = attachedProjectIds.filter((id) => id !== billingProjectId)
          let outBody: ReadableStream<Uint8Array> = traceStream(streamTrace, 'keepalive', wrapSseStreamWithKeepalive(clientStream))
          if (checkpointTargets.length > 0) {
            const checkpointWatcher = new TransformStream<Uint8Array, Uint8Array>({
              flush() {
                autoCheckpointWorkspaceProjects(checkpointTargets, {
                  workspacesDir: WORKSPACES_DIR,
                  message: `AI: workspace turn (session ${sessionId.slice(0, 8)})`,
                }).catch((err) =>
                  console.warn(
                    '[WorkspaceChat] Auto-checkpoint failed (non-blocking):',
                    err?.message ?? err,
                  ),
                )
              },
            })
            outBody = outBody.pipeThrough(checkpointWatcher)
          }

          outBody = traceStream(streamTrace, 'response', outBody, true)
          return new Response(outBody, { status: upstream.status, headers: responseHeaders })
        } catch (fetchError: any) {
          lastError = fetchError
          const isClientAbort = fetchError.name === 'AbortError' && clientSignal?.aborted
          if (isClientAbort) return new Response(null, { status: 499 })

          // The guard dropped a foreign body and the cached address for it: one
          // fresh target, then a retryable answer the panel retries — never the
          // other runtime's error (SHO-699).
          if (isRuntimeMisroutedError(fetchError)) {
            if (misrouteRetries < MAX_MISROUTE_RETRIES) {
              misrouteRetries++
              await refreshRuntimeTarget('WorkspaceChatMisroute')
              continue
            }
            return c.json(
              {
                error: {
                  code: 'runtime_misrouted',
                  message: "Couldn't reach your agent — retrying",
                  retryable: true,
                },
              },
              503,
            )
          }

          const isTransient =
            fetchError.code === 'ECONNREFUSED' ||
            fetchError.code === 'ECONNRESET' ||
            fetchError.code === 'ETIMEDOUT' ||
            fetchError.cause?.code === 'ECONNREFUSED' ||
            fetchError.cause?.code === 'ECONNRESET' ||
            fetchError.cause?.code === 'ETIMEDOUT' ||
            fetchError.name === 'TimeoutError'
          if (isTransient && attempt < MAX_RETRIES) {
            const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
            await refreshRuntimeTarget('WorkspaceChat')
            await new Promise((r) => setTimeout(r, delay))
            continue
          }
          throw fetchError
        }
      }

      return c.json(
        { error: { code: 'proxy_error', message: lastError?.message || 'Max retries exceeded' } },
        503,
      )
    } catch (error: any) {
      // A banned workspace owner reaches here from a mid-retry re-resolve
      // (SHO-713): answer 403, not a 500.
      const holdResponse = signupTrustHoldResponse(error)
      if (holdResponse) {
        console.warn('[WorkspaceChat] Refused: the workspace is owned by a banned account')
        return holdResponse
      }
      console.error('[WorkspaceChat] Proxy error:', error)
      return c.json(
        { error: { code: 'proxy_error', message: error.message || 'Proxy failed' } },
        500,
      )
    } finally {
      // Guard: close the billing session if trackUsageFromStream never took
      // ownership (retry exhaustion, client disconnect, thrown error).
      if (billingProjectId && !streamHandedOff) {
        closeSession(billingProjectId, { chatSessionId: sessionId }).catch((err: any) =>
          console.error(
            `[WorkspaceChat] Failed to close orphaned billing session for ${billingProjectId}:`,
            err,
          ),
        )
      }
      if (!streamHandedOff) {
        void endTurnAndDrain(sessionId, activityTurnId).catch((error) =>
          console.warn(`[WorkspaceChat] Failed to finish queued chat ${sessionId}:`, error),
        )
      }
    }
  }

  // Resume an active workspace turn stream (AI SDK resume URL pattern:
  // ${chatPostUrl}/${sessionId}/stream). Optional ?fromSeq=N for delta replay,
  // ?snapshot=1 for a message snapshot instead of a stream replay.
  router.get('/workspaces/:workspaceId/chat/:sessionId/stream', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')
    const fromSeq = c.req.query('fromSeq')

    let attachedProjectIds: string[]
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }
    const runtimeRes = await resolveOr501(c, workspaceId, attachedProjectIds, 'WorkspaceResume', runtimeExtra, auth.kind)
    if ('res' in runtimeRes) return runtimeRes.res

    const runtimeQuery = new URLSearchParams()
    if (fromSeq !== undefined && fromSeq !== '') runtimeQuery.set('fromSeq', fromSeq)
    if (c.req.query('snapshot') === '1') runtimeQuery.set('snapshot', '1')
    const runtimePath =
      runtimeQuery.toString()
        ? `/agent/chat/${encodeURIComponent(sessionId)}/stream?${runtimeQuery}`
        : `/agent/chat/${encodeURIComponent(sessionId)}/stream`
    try {
      const response = await fetchFromWorkspaceRuntime(workspaceId, attachedProjectIds, runtimePath, {
        method: 'GET',
      }, runtimeExtra)
      if (response.status === 204 || !response.body) {
        return new Response(null, { status: 204 })
      }
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      responseHeaders.set('Access-Control-Allow-Origin', '*')
      responseHeaders.set('Access-Control-Expose-Headers', 'X-Turn-Id, X-Last-Seq, X-Turn-Status')
      responseHeaders.set('X-Accel-Buffering', 'no')
      return new Response(response.body, { status: response.status, headers: responseHeaders })
    } catch (err: any) {
      // A proxy failure is not "nothing buffered": a 204 here tells the client
      // the turn is over (or never started), so a flaky link strands the window
      // idle over a turn that is still running. 502 makes the probe retry, and
      // the stream's own reconnect path treat it as a failure (SHO-287).
      console.warn(
        `[WorkspaceChat] resume proxy error for ${workspaceId}/${sessionId}:`,
        err?.message || err,
      )
      return new Response(null, { status: 502 })
    }
  })

  // Read-only durable turn snapshot (poll without opening a stream).
  router.get('/workspaces/:workspaceId/chat/:sessionId/turn', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')

    let attachedProjectIds: string[]
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }
    const runtimeRes = await resolveOr501(c, workspaceId, attachedProjectIds, 'WorkspaceTurn', runtimeExtra, auth.kind)
    if ('res' in runtimeRes) return runtimeRes.res
    try {
      const response = await fetchFromWorkspaceRuntime(
        workspaceId,
        attachedProjectIds,
        `/agent/chat/${encodeURIComponent(sessionId)}/turn`,
        { method: 'GET' },
        runtimeExtra,
      )
      if (response.status === 404) return c.json({ status: 'unknown' as const }, 404)
      const data = await response.json()
      return c.json(data, response.status as any)
    } catch (err: any) {
      // Not a 404: the runtime may well be holding a live turn, and a 404 is
      // the client's "no buffer, stop looking" answer — its retry budget never
      // runs, so a dropped request on open leaves the window idle over a turn
      // that is still running (SHO-287).
      console.warn(
        `[WorkspaceChat] turn snapshot proxy error for ${workspaceId}/${sessionId}:`,
        err?.message || err,
      )
      return c.json(
        { error: { code: 'proxy_error', message: 'Failed to reach the workspace runtime' } },
        502,
      )
    }
  })

  // The tasks a chat still has running. A window polls this to learn that
  // background work is in flight and, once the list empties, that a
  // `[Task update]` wake is about to be queued for the session (SHO-31).
  router.get('/workspaces/:workspaceId/chat/:sessionId/tasks', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const sessionId = c.req.param('sessionId')

    let attachedProjectIds: string[]
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }
    const runtimeRes = await resolveOr501(c, workspaceId, attachedProjectIds, 'WorkspaceTasks', runtimeExtra, auth.kind)
    if ('res' in runtimeRes) return runtimeRes.res
    try {
      let response = await fetchFromWorkspaceRuntime(
        workspaceId,
        attachedProjectIds,
        `/agent/chat/${encodeURIComponent(sessionId)}/tasks`,
        { method: 'GET' },
        runtimeExtra,
      )
      // Runtimes that predate tasks only list shell processes.
      if (response.status === 404) {
        response = await fetchFromWorkspaceRuntime(
          workspaceId,
          attachedProjectIds,
          `/agent/chat/${encodeURIComponent(sessionId)}/processes`,
          { method: 'GET' },
          runtimeExtra,
        )
        // Neither endpoint exists: the runtime has no task concept at all.
        if (response.status === 404) return c.json({ tasks: [] }, 200)
      }
      // "Unknown" and "nothing running" are different answers: the client
      // holds its wait on a failed read, and would arm a wake probe on an
      // empty one.
      if (!response.ok) return c.json({ error: 'task list unavailable' as const }, 502)
      const data = await response.json()
      return c.json(
        { tasks: Array.isArray(data?.tasks) ? data.tasks : data?.processes ?? [] },
        200,
      )
    } catch (err: any) {
      console.warn(
        `[WorkspaceChat] task list proxy error for ${workspaceId}/${sessionId}:`,
        err?.message || err,
      )
      return c.json({ error: 'task list unavailable' as const }, 502)
    }
  })

  // "Retry now": skip the rest of the active turn's retry backoff.
  router.post('/workspaces/:workspaceId/chat/retry-now', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')
    const body = await c.req.text()
    let parsed: any = {}
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      /* noop */
    }
    const sessionId: string | undefined =
      c.req.header('X-Chat-Session-Id') || parsed?.sessionId || parsed?.chatSessionId
    if (!sessionId) return c.json({ error: 'chatSessionId is required' }, 400)
    let attachedProjectIds: string[] = []
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }
    const runtimeRes = await resolveOr501(c, workspaceId, attachedProjectIds, 'WorkspaceRetryNow', runtimeExtra, auth.kind)
    if ('res' in runtimeRes) return runtimeRes.res
    try {
      const response = await fetchFromWorkspaceRuntime(workspaceId, attachedProjectIds, '/agent/retry-now', {
        method: 'POST',
        body: JSON.stringify({ chatSessionId: sessionId }),
      }, runtimeExtra)
      return c.json(await response.json(), response.status as any)
    } catch (error: any) {
      console.warn('[WorkspaceChat] retry-now error:', error?.message || error)
      return c.json({ success: false, error: error?.message }, 502)
    }
  })

  // "Summarize now" on a workspace-scoped chat (SHO-230).
  //
  // The dock used to call the project compact route for every chat. A
  // workspace chat's session lives on the *workspace* runtime, so that request
  // reached a runtime that had never heard of it, took the "evicted" branch,
  // and folded the entire ChatMessage history inline — minutes of spinner on a
  // long chat, and never the `queued` answer a live turn should get.
  router.post('/workspaces/:workspaceId/chat/compact', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')

    let parsed: any = {}
    try {
      parsed = JSON.parse((await c.req.text()) || '{}')
    } catch {
      /* empty body */
    }
    const sessionId: string | undefined =
      c.req.header('X-Chat-Session-Id') || parsed?.chatSessionId || parsed?.sessionId
    if (!sessionId) {
      return c.json({ compacted: false, queued: false, reason: 'missing chatSessionId' }, 400)
    }

    let attachedProjectIds: string[] = []
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    try {
      const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
      attachedProjectIds = args.attachedProjectIds
      runtimeExtra = args.extra
    } catch (err) {
      return mapSessionError(c, err)
    }
    const runtimeRes = await resolveOr501(
      c,
      workspaceId,
      attachedProjectIds,
      'WorkspaceCompact',
      runtimeExtra,
      auth.kind,
    )
    if ('res' in runtimeRes) return runtimeRes.res

    const { body, status } = await compactChatSession({
      chatSessionId: sessionId,
      logTag: '[WorkspaceChat]',
      signal: c.req.raw.signal,
      fetchRuntime: (path, init) =>
        fetchFromWorkspaceRuntime(workspaceId, attachedProjectIds, path, init, runtimeExtra),
    })
    return c.json(body, status as any)
  })

  // Stop/interrupt active generation on the workspace runtime.
  router.post('/workspaces/:workspaceId/chat/stop', async (c) => {
    const auth = await authorize(c)
    if ('res' in auth) return auth.res
    const workspaceId = c.req.param('workspaceId')

    const body = await c.req.text()
    let parsed: any = {}
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      /* noop */
    }
    // sessionId resolves the attached project set for runtime resolution.
    const sessionId: string | undefined =
      c.req.header('X-Chat-Session-Id') || parsed?.sessionId || parsed?.chatSessionId
    let attachedProjectIds: string[] = []
    let runtimeExtra: { anchorProjectId?: string; localFolders?: string[]; readonlyProjectIds?: string[] } = {}
    if (sessionId) {
      try {
        const args = await loadRuntimeArgs(workspaceId, sessionId, auth.userId)
        attachedProjectIds = args.attachedProjectIds
        runtimeExtra = args.extra
      } catch (err) {
        return mapSessionError(c, err)
      }
    }
    const runtimeRes = await resolveOr501(c, workspaceId, attachedProjectIds, 'WorkspaceStop', runtimeExtra, auth.kind)
    if ('res' in runtimeRes) return runtimeRes.res
    try {
      const response = await fetchFromWorkspaceRuntime(workspaceId, attachedProjectIds, '/agent/stop', {
        method: 'POST',
        body: body || '{}',
        // The runtime resolves a stop from the header or the body; the client
        // sends `chatSessionId` in the body, while a caller that only sends the
        // header would otherwise reach it with nothing to stop (SHO-494).
        ...(sessionId ? { headers: { 'x-chat-session-id': sessionId } } : {}),
      }, runtimeExtra)
      const result = await response.json()
      if (sessionId) {
        const { silenceSessionTasks } = await import('../services/background-tasks.service')
        await silenceSessionTasks(sessionId).catch((error) =>
          console.warn(`[WorkspaceChat] Failed to silence stopped chat ${sessionId}:`, error),
        )
      }
      if (sessionId && response.ok) {
        await clearActiveTurn(
          {
            id: sessionId,
            OR: [{ workspaceId }, { project: { workspaceId } }],
          },
          // Send now dispatches the row itself and answers with the outcome;
          // starting the queue here too would race it for the same turn.
          { handOff: parsed?.handOff === 'caller' ? 'caller' : 'queue' },
        ).catch((error) =>
          console.warn(`[WorkspaceChat] Failed to clear stopped chat ${sessionId}:`, error),
        )
      }
      // A refused stop is the caller's to see: answering 200 around the
      // runtime's 400 made a stop that stopped nothing look like it worked.
      return c.json(result, response.ok ? 200 : (response.status as any))
    } catch (error: any) {
      console.error('[WorkspaceChat] Stop error:', error)
      return c.json({ success: false, error: error.message }, 500)
    }
  })

  return router
}
