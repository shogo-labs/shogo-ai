// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace channels API: conversations, members, messages, threads,
 * reactions, files, read state, and the realtime socket/SSE endpoints.
 *
 * Mounted under `/api` for both the cloud and desktop composers.
 */

import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Permission } from '@shogo/authz'
import { AudioTranscodeError, getTranscodedAudio } from '../lib/audio-transcode'
import { forwardToShogoCloud } from '../lib/cloud-request-forward'
import { isShogoCloudAuthed } from '../lib/cloud-forwarding'
import { prisma } from '../lib/prisma'
import { enforceAbility, loadAccess as loadAuthzAccess } from '../lib/authz'
import { canReceive, subscribeWorkspaceEvents } from '../lib/conversation-bus'
import {
  MAX_CONVERSATION_FILE_BYTES,
  buildConversationFileKey,
  conversationFileUrl,
  deleteConversationFile,
  loadConversationFileBytes,
  parseAttachmentDurationMs,
  parseAttachmentPeaks,
  parseByteRange,
  putConversationFile,
  putConversationFileStream,
  readConversationFile,
  readConversationFileStream,
  verifyAttachmentToken,
  wantsInlineBytes,
} from '../lib/conversation-files'
import { formatUploadLimit, uploadLimitBytes } from '../lib/upload-limits'
import {
  ConversationError,
  addAgentMember,
  assertAgentInWorkspace,
  setAgentMuted,
  agentDisplayName,
  addUserMembers,
  createChannel,
  deleteConversation,
  deleteMessage,
  editMessage,
  getConversationForUser,
  getMessage,
  getMessages,
  getWorkspaceRole,
  joinConversation,
  leaveConversation,
  listConversationsForUser,
  listMentionables,
  listMessages,
  loadAccess,
  markRead,
  openDirectConversation,
  postMessage,
  removeMember,
  requirePost,
  normalizeLinkPreviewOptOuts,
  parseFromParam,
  serializeConversation,
  setAttachmentUrlBuilder,
  setReaction,
  updateConversation,
  updateMembership,
} from '../services/conversation.service'
import { getArchiveForAgent, getDocForAgent, listArchivesForAgent, updateDocAsAgent } from '../services/conversation-doc.service'
import { afterMessagePosted } from '../services/conversation-pipeline'
import { AgentMessageError, postAgentMessage, updateAgentMessage } from '../services/chat-providers/outbound'
import { blocksForKind, cardToMarkdown, normalizeCard, normalizeKind, normalizeQuestionDrafts, questionsOf, questionsToMarkdown } from '../services/conversation-message-kind'
import { answerQuestion, attachQuestions, dismissQuestion, listQuestions, readQuestionSecret } from '../services/conversation-questions'
import { registerQuestionDesigner } from '../services/conversation-question-designer'
import { listInstallations } from '../services/chat-providers/installations'
import { CHAT_RATE_LIMITS, takeRateLimit } from '../lib/chat-limits'
import { getFrontendUrl } from '../lib/cloud-urls'
import { adoptSlackRouting } from '../services/chat-providers/slack-adopt'
import { catchUp, registerConversationActivity } from '../services/conversation-activity'
import { agentPostTargets, respondToPermission, stopAgentReply } from '../services/conversation-agent-dispatcher'
import { agentReplySlotState, agentReplySlotStates, drainAgentReplyWaiters, slotSnapshot } from '../services/agent-reply-slots'
import { invalidateAgentReplyCapacity, resolveAgentReplyCapacity } from '../services/agent-reply-capacity'
import { createReplyTasks } from '../services/background-tasks.service'
import { decideApproval, listPendingApprovals } from '../services/conversation-approvals'
import { liveActivityApprovalAnswered } from '../services/approval-live-activity'
import { loadWorkLog } from '../services/agent-work-log'
import { chainForAgentPost, rootChain, setThreadOwner } from '../services/conversation-agent-chain'
import { loadAgentCard, loadTeamDirectory, loadUserCard, setAgentBuddyLook } from '../services/conversation-directory'
import { listTeamChannels, syncTeamChannelOwnership, TeamChannelError, upsertTeamChannel } from '../services/conversation-team-channels'
import { huddleUserIds } from '../services/huddle.service'
import { getPresence } from '../services/conversation-presence'
import { getChannelMetrics } from '../services/conversation-metrics'
import { searchMessages } from '../services/conversation-search'
import { askWorkspace, semanticSearch } from '../services/conversation-semantic'
import { canExtract, extractAndStoreAttachmentText } from '../services/conversation-file-text'
import { publicPreview } from '../services/conversation-file-preview'
import { attachmentIdsFrom, readAgentUpload, storeAgentAttachment } from '../services/agent-attachments'
import { loadVisibleFile, type FilePrincipal } from '../services/conversation-file-access'
import { agentCanSeeConversation, agentPeopleDmIds, isPeopleDm } from '../services/conversation-agent-access'
import { readFileText, searchFiles } from '../services/conversation-file-index'
import {
  listFileConversations,
  listFiles,
  parseFileKind,
  serializeFileForAgent,
  serializeFileForUser,
} from '../services/conversation-files.service'
import { registerConversationNotifications } from '../services/conversation-notifications'
import { registerConversationUnfurls } from '../services/conversation-unfurl'
import { listStatuses } from '../services/chat-settings'
import { listGroups } from '../services/chat-customization'
import { mountConversationExtras } from './conversation-extras'
import { mountHuddleRoutes } from './huddles'
import { agentChatEnabled, assertNativeChat, getWorkspaceChatConfig, setWorkspaceChatConfig } from '../services/chat-mode'
import { REQUESTER_TICKET_HEADER, verifyRequesterTicketInWorkspace } from '../lib/requester-ticket'
import type { ConversationSocketData } from '../realtime/conversation-socket'

const db = prisma as any

/**
 * What the buffered multipart attachment route will accept. The parser hands
 * the handler a complete `File`, so this number is a memory ceiling, not an
 * upload ceiling: big files go up the streamed PUT instead (SHO-702).
 */
const MULTIPART_ATTACHMENT_MAX_BYTES = 40 * 1024 * 1024

setAttachmentUrlBuilder(conversationFileUrl)

export interface ConversationRoutesConfig {
  resolveUserId: (c: any) => Promise<string | null>
}

function errorResponse(c: any, err: unknown) {
  if (err instanceof ConversationError) {
    return c.json({ error: { code: err.code, message: err.message, ...err.details } }, err.status)
  }
  throw err
}

function respondWithFileBytes(
  bytes: Uint8Array,
  headers: Record<string, string>,
  rangeHeader: string | undefined,
): Response {
  const range = parseByteRange(rangeHeader, bytes.byteLength)
  if (range.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: { ...headers, 'Content-Range': `bytes */${bytes.byteLength}` },
    })
  }
  if (range.kind === 'range') {
    return new Response(bytes.slice(range.start, range.end + 1) as any, {
      status: 206,
      headers: {
        ...headers,
        'Content-Length': String(range.end - range.start + 1),
        'Content-Range': `bytes ${range.start}-${range.end}/${bytes.byteLength}`,
      },
    })
  }
  return new Response(bytes as any, {
    headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
  })
}

type ChatLimit = (typeof CHAT_RATE_LIMITS)[keyof typeof CHAT_RATE_LIMITS]

/** A 429 response once `key` is over its limit, else null. */
async function rateLimited(c: any, key: string, limit: ChatLimit): Promise<Response | null> {
  const result = await takeRateLimit(key, limit.max, limit.windowMs)
  if (result.allowed) return null
  c.header('Retry-After', String(result.retryAfterSeconds))
  return c.json({ error: { code: 'rate_limited', message: 'Slow down a little and try again in a moment.' } }, 429)
}

async function readJson(c: any): Promise<Record<string, any>> {
  try {
    const body = await c.req.json()
    return body && typeof body === 'object' ? body : {}
  } catch {
    return {}
  }
}

async function userCan(userId: string, permission: Permission, workspaceId: string): Promise<boolean> {
  return (await loadAuthzAccess({ userId, via: 'session' }, { workspaceId })).permissions.has(permission)
}

function numberParam(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** A delta-read cursor (`?changedSince=<ISO>`, SHO-260); ignored when unparseable. */
function isoDateParam(value: string | undefined): Date | undefined {
  if (!value) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/**
 * Read a channel attachment this computer does not hold (SHO-494).
 *
 * A workspace hosted on a paired computer is written by both sides: an
 * attachment a cloud client uploads is stored in the cloud's object store and
 * only its row syncs here, so the local disk answers ENOENT and the agent that
 * runs on this computer — whose API is this one — would get a 404 for a file
 * the message names. Fetch it from the cloud instead, forwarding the caller's
 * own request (its capability token is the credential, and the cloud re-checks
 * it). This is the reverse of what a `share_file` link does, and only for a
 * desktop signed in to the cloud.
 */
function forwardMissingConversationFile(c: any): Promise<Response> | null {
  if (!isShogoCloudAuthed()) return null
  return forwardToShogoCloud(c, {
    pathname: `/conversation-files/${encodeURIComponent(c.req.param('attachmentId'))}`,
    search: new URL(c.req.url).search,
  })
}

export function conversationRoutes(config: ConversationRoutesConfig): Hono {
  const router = new Hono()
  registerConversationNotifications()
  registerConversationUnfurls()
  registerConversationActivity()
  registerQuestionDesigner()

  async function requireUser(c: any): Promise<string | Response> {
    const userId = await config.resolveUserId(c)
    if (!userId) return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
    return userId
  }

  async function requireWorkspace(c: any): Promise<{ userId: string; workspaceId: string } | Response> {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const workspaceId = c.req.param('workspaceId')
    if (!(await getWorkspaceRole(workspaceId, userId))) {
      return c.json({ error: { code: 'forbidden', message: 'No access to this workspace' } }, 403)
    }
    try {
      await assertNativeChat(workspaceId)
    } catch (err) {
      return errorResponse(c, err)
    }
    return { userId, workspaceId }
  }

  // Reachable in every mode so clients can learn whether to show team chat.
  router.get('/workspaces/:workspaceId/chat-mode', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const workspaceId = c.req.param('workspaceId')
    const role = await getWorkspaceRole(workspaceId, userId)
    if (!role) return c.json({ error: { code: 'forbidden', message: 'No access to this workspace' } }, 403)
    const [config, installations, canManage] = await Promise.all([
      getWorkspaceChatConfig(workspaceId),
      listInstallations(workspaceId),
      userCan(userId, 'workspace.settings:manage', workspaceId),
    ])
    return c.json({
      ...config,
      canManage,
      installations: installations.map((i: any) => ({ provider: i.provider, tenantName: i.tenantName, createdAt: i.createdAt })),
    })
  })

  router.patch('/workspaces/:workspaceId/chat-mode', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const workspaceId = c.req.param('workspaceId')
    if (!(await userCan(userId, 'workspace.settings:manage', workspaceId))) {
      return c.json({ error: { code: 'forbidden', message: 'Only workspace admins can change team chat settings' } }, 403)
    }
    const body = await readJson(c)
    try {
      const config = await setWorkspaceChatConfig(workspaceId, { mode: body.mode, provider: body.provider })
      if (config.provider === 'slack') await adoptSlackRouting(workspaceId)
      const installations = await listInstallations(workspaceId)
      return c.json({
        ...config,
        canManage: true,
        installations: installations.map((i: any) => ({ provider: i.provider, tenantName: i.tenantName, createdAt: i.createdAt })),
      })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  mountConversationExtras(router, { requireUser, requireWorkspace, errorResponse, readJson })
  mountHuddleRoutes(router, { optionalUser: (c) => config.resolveUserId(c), requireUser, requireWorkspace, errorResponse })

  /**
   * How many agent replies may work at once, and how busy the queue is now. The
   * banner and the Chat settings stepper read this; the same route serves
   * desktop and cloud, so neither surface can drift.
   */
  router.get('/workspaces/:workspaceId/agent-capacity', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    try {
      const [capacity, snapshot, canManage] = await Promise.all([
        resolveAgentReplyCapacity(auth.workspaceId),
        slotSnapshot(auth.workspaceId),
        userCan(auth.userId, 'workspace.settings:manage', auth.workspaceId),
      ])
      return c.json({
        ...capacity,
        running: snapshot.running,
        parked: snapshot.parked,
        queued: snapshot.queued,
        canManage,
      })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * Set how many agent replies may work at once (`null` = the maximum). An admin
   * may lower it; only local mode allows raising it past the default, and the
   * plan is the ceiling in the cloud.
   */
  router.put('/workspaces/:workspaceId/agent-capacity', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    if (!(await userCan(auth.userId, 'workspace.settings:manage', auth.workspaceId))) {
      return c.json({ error: { code: 'forbidden', message: 'Only workspace admins can change how many agents work at once' } }, 403)
    }
    const body = await readJson(c)
    const raw = body.agentReplyConcurrency
    if (!(raw === null || (typeof raw === 'number' && Number.isInteger(raw)))) {
      return c.json({ error: { code: 'invalid', message: 'agentReplyConcurrency must be a whole number or null' } }, 400)
    }
    const { max, source, planId } = await resolveAgentReplyCapacity(auth.workspaceId)
    if (raw !== null && (raw < 1 || raw > max)) {
      const planName = planId.charAt(0).toUpperCase() + planId.slice(1)
      return c.json({
        error: {
          code: 'above_max',
          message: source === 'local'
            ? `Choose between 1 and ${max} agents at once.`
            : `Your ${planName} plan allows at most ${max} agents working at once. Upgrade to raise it.`,
        },
      }, 400)
    }
    try {
      await db.workspace.update({ where: { id: auth.workspaceId }, data: { agentReplyConcurrency: raw } })
      invalidateAgentReplyCapacity(auth.workspaceId)
      // A raised limit should start the replies that were waiting on it, not
      // wait for the next run to release a slot.
      await drainAgentReplyWaiters(auth.workspaceId).catch(() => {})
      const [capacity, snapshot] = await Promise.all([
        resolveAgentReplyCapacity(auth.workspaceId),
        slotSnapshot(auth.workspaceId),
      ])
      return c.json({
        ...capacity,
        configured: raw,
        running: snapshot.running,
        parked: snapshot.parked,
        queued: snapshot.queued,
        canManage: true,
      })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  // ─── Workspace-level ─────────────────────────────────────────────────────

  router.get('/workspaces/:workspaceId/conversations', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    // `since` is the reconnect/foreground catch-up: only what changed, merged
    // into the list the client already has, instead of a full re-download.
    const sinceRaw = c.req.query('since')
    const parsed = sinceRaw ? new Date(sinceRaw) : null
    const since = parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined
    try {
      return c.json({
        conversations: await listConversationsForUser(auth.workspaceId, auth.userId, { since }),
        syncedAt: new Date().toISOString(),
      })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /** Approvals agents are waiting on that this person can answer (viewers see none). */
  router.get('/workspaces/:workspaceId/approvals/pending', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    if ((await getWorkspaceRole(auth.workspaceId, auth.userId)) === 'viewer') return c.json({ approvals: [] })
    try {
      return c.json({ approvals: await listPendingApprovals(auth.workspaceId, auth.userId) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * Questions agents asked in channels this person can read. `scope=mine` (default) is the ones for
   * them; `status` is open (default), answered, or all. Open lists also carry pending approvals, so the
   * inbox shows everything waiting on this person in one place.
   */
  router.get('/workspaces/:workspaceId/questions', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const status = c.req.query('status')
    const scope = c.req.query('scope') === 'all' ? 'all' : 'mine'
    try {
      const result = await listQuestions(auth.workspaceId, auth.userId, {
        status: status === 'answered' || status === 'all' ? status : 'open',
        scope,
      })
      const role = await getWorkspaceRole(auth.workspaceId, auth.userId)
      // Approvals are best-effort here so a failure never hides the questions.
      const approvals = status === 'answered' || role === 'viewer'
        ? []
        : await listPendingApprovals(auth.workspaceId, auth.userId).catch(() => [])
      return c.json({ questions: result.items, openCount: result.openCount, approvals })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/workspaces/:workspaceId/conversations', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    // A private channel is the ability; a public one is not (SHO-417).
    if (body.kind === 'private') {
      const denied = await enforceAbility(c, auth.workspaceId, auth.userId, 'channels.private:create')
      if (denied) return denied
    }
    try {
      const conversation = await createChannel({
        workspaceId: auth.workspaceId,
        userId: auth.userId,
        name: String(body.name ?? ''),
        kind: body.kind === 'private' ? 'private' : 'public',
        topic: typeof body.topic === 'string' ? body.topic : null,
        memberUserIds: Array.isArray(body.memberUserIds) ? body.memberUserIds : [],
      })
      return c.json({ conversation: serializeConversation(conversation, { joined: true }) }, 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/workspaces/:workspaceId/dms', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const limited = await rateLimited(c, `dm:${auth.userId}`, CHAT_RATE_LIMITS.dmOpen)
    if (limited) return limited
    const body = await readJson(c)
    try {
      const agent = body.agent && typeof body.agent === 'object'
        ? { projectId: typeof body.agent.projectId === 'string' ? body.agent.projectId : null }
        : null
      if (agent) {
        // An agent DM is a project chat with that agent now (SHO-412). Older
        // clients get the chat to open instead of a DM.
        //
        // A shipped client cannot be taught to follow `chatSessionId`, so the
        // only thing it will show is `error.message` — make it an instruction
        // the person can act on rather than a description of our data model,
        // and carry the store links for a client that can render them
        // (SHO-433: v2.5.x clients hit this on every message to an agent).
        await assertAgentInWorkspace(auth.workspaceId, agent, auth.userId)
        const { openAgentChatSession } = await import('../services/agent-chat.service')
        const chat = await openAgentChatSession(auth.workspaceId, auth.userId, agent.projectId)
        return c.json(
          {
            error: {
              code: 'moved_to_project_chat',
              message: 'Update Shogo to keep messaging your agents — this version can no longer start an agent chat.',
            },
            chatSessionId: chat.id,
            projectId: agent.projectId,
            upgrade: {
              required: true,
              playStoreUrl: 'https://play.google.com/store/apps/details?id=ai.shogo.mobile',
            },
          },
          410,
        )
      }
      const conversation = await openDirectConversation(auth.workspaceId, auth.userId, Array.isArray(body.userIds) ? body.userIds : [])
      return c.json({ conversation: await getConversationForUser(conversation.id, auth.userId) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * The person's chat with an agent: a project chat for a project agent, a
   * workspace chat for the workspace agent. Finds or creates it (SHO-412).
   */
  router.post('/workspaces/:workspaceId/agent-chat', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null
    try {
      await assertAgentInWorkspace(auth.workspaceId, { projectId }, auth.userId)
      const { openAgentChatSession } = await import('../services/agent-chat.service')
      const chat = await openAgentChatSession(auth.workspaceId, auth.userId, projectId)
      return c.json({ chatSessionId: chat.id, projectId })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * The person's most recently active agent chats (workspace + project).
   * Returns up to `limit` (default 5, max 100) chats ordered by lastActiveAt.
   * Pass `perAgent=1` to keep at most one chat per agent, `includePinned=1` to
   * lead with pinned chats (so one is returned even when it is older than the
   * limit).
   */
  router.get('/workspaces/:workspaceId/agent-chats/recent', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const rawLimit = c.req.query('limit')
    const perAgent = c.req.query('perAgent') === '1'
    const includePinned = c.req.query('includePinned') === '1'
    const limit = rawLimit !== undefined ? parseInt(rawLimit, 10) : 5
    if (Number.isNaN(limit) || limit < 1 || limit > 100) {
      return c.json({ error: { code: 'invalid_request', message: 'limit must be 1–100' } }, 400)
    }
    try {
      const { listRecentAgentChats } = await import('../services/agent-chat.service')
      const chats = await listRecentAgentChats(auth.workspaceId, auth.userId, { limit, perAgent, includePinned })
      return c.json({ chats })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/workspaces/:workspaceId/mentionables', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const [mentionables, statuses, groups] = await Promise.all([
      listMentionables(auth.workspaceId, auth.userId),
      listStatuses(auth.workspaceId),
      listGroups(auth.workspaceId),
    ])
    return c.json({ ...mentionables, statuses, groups })
  })

  /** Profile card for an agent; `projectId` is empty for the workspace agent. */
  router.get('/workspaces/:workspaceId/agent-card', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const projectId = c.req.query('projectId')?.trim() || null
    const card = await loadAgentCard(auth.workspaceId, projectId, auth.userId)
    if (!card) return c.json({ error: { code: 'not_found', message: 'Agent not found' } }, 404)
    return c.json({ card })
  })

  /** Profile card for a person: identity, status and local time. */
  router.get('/workspaces/:workspaceId/user-card', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const userId = c.req.query('userId')?.trim()
    if (!userId) return c.json({ error: { code: 'invalid_request', message: 'userId is required' } }, 400)
    const card = await loadUserCard(auth.workspaceId, userId, auth.userId)
    if (!card) return c.json({ error: { code: 'not_found', message: 'Person not found' } }, 404)
    return c.json({ card })
  })

  /**
   * Change an agent's Shogo buddy look. `:key` is `ws` (the workspace agent) or a project id;
   * `{ look: null }` goes back to the look generated from the agent's id.
   */
  router.put('/workspaces/:workspaceId/agents/:key/buddy', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    if (!('look' in body)) return c.json({ error: { code: 'invalid_look', message: 'look is required (an object, or null to reset)' } }, 400)
    try {
      return c.json(await setAgentBuddyLook(auth.workspaceId, auth.userId, c.req.param('key'), body.look))
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/workspaces/:workspaceId/presence', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const ids = (c.req.query('userIds') ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 500)
    const [presence, inHuddle] = await Promise.all([
      getPresence(auth.workspaceId, ids),
      huddleUserIds(auth.workspaceId, ids),
    ])
    return c.json({ presence, huddle: [...inHuddle] })
  })

  router.get('/workspaces/:workspaceId/conversations/search', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const q = c.req.query('q') ?? ''
    if (c.req.query('mode') === 'semantic') {
      const { results, available } = await semanticSearch(auth.workspaceId, auth.userId, q, { limit: numberParam(c.req.query('limit')) })
      return c.json({ results, terms: [], hasMore: false, semantic: available })
    }
    return c.json(await searchMessages(auth.workspaceId, auth.userId, q, {
      limit: numberParam(c.req.query('limit')),
      offset: numberParam(c.req.query('offset')),
      sort: c.req.query('sort') === 'recent' ? 'recent' : 'relevance',
      timezone: c.req.query('tz') ?? null,
    }))
  })

  router.post('/workspaces/:workspaceId/conversations/ask', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    try {
      return c.json(await askWorkspace(auth.workspaceId, auth.userId, String(body.question ?? '')))
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/workspaces/:workspaceId/conversations/metrics', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    if (!(await userCan(auth.userId, 'workspace.analytics:read', auth.workspaceId))) {
      return c.json({ error: { code: 'forbidden', message: 'Only workspace admins can view channel metrics' } }, 403)
    }
    return c.json(await getChannelMetrics(auth.workspaceId, { weeks: numberParam(c.req.query('weeks')) }))
  })

  /** Realtime WebSocket. Auth runs through the normal middleware before the upgrade. */
  router.get('/workspaces/:workspaceId/rt', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const server = c.env as any
    if (!server?.upgrade || c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return c.json({ error: { code: 'upgrade_required', message: 'WebSocket upgrade required' } }, 426)
    }
    const user = await db.user.findUnique({ where: { id: auth.userId }, select: { name: true, email: true } })
    const data: ConversationSocketData = {
      kind: 'conversation-rt',
      userId: auth.userId,
      userName: user?.name || user?.email || 'Someone',
      workspaceId: auth.workspaceId,
      server: typeof server.publish === 'function' ? server : undefined,
    }
    if (server.upgrade(c.req.raw, { data })) return new Response(null)
    return c.json({ error: { code: 'upgrade_failed', message: 'WebSocket upgrade failed' } }, 500)
  })

  /** Read-only realtime fallback for clients that cannot hold a WebSocket. */
  router.get('/workspaces/:workspaceId/conversations/events', async (c) => {
    const auth = await requireWorkspace(c)
    if (auth instanceof Response) return auth
    const encoder = new TextEncoder()
    let cleanup = () => {}
    const stream = new ReadableStream({
      start(controller) {
        const send = (chunk: string) => {
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            cleanup()
          }
        }
        send(`data: ${JSON.stringify({ type: 'ready', workspaceId: auth.workspaceId, userId: auth.userId })}\n\n`)
        const unsubscribe = subscribeWorkspaceEvents(auth.workspaceId, (envelope) => {
          if (!canReceive(envelope, auth.userId)) return
          send(`data: ${JSON.stringify(envelope.event)}\n\n`)
        })
        const keepalive = setInterval(() => send(': keepalive\n\n'), 25_000)
        cleanup = () => {
          clearInterval(keepalive)
          unsubscribe()
        }
        c.req.raw.signal?.addEventListener('abort', () => {
          cleanup()
          try { controller.close() } catch {}
        })
      },
      cancel() {
        cleanup()
      },
    })
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  })

  // ─── Conversation-level ──────────────────────────────────────────────────

  router.get('/conversations/:conversationId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      return c.json({ conversation: await getConversationForUser(c.req.param('conversationId'), userId) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.patch('/conversations/:conversationId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    try {
      const updated = await updateConversation(c.req.param('conversationId'), userId, {
        name: typeof body.name === 'string' ? body.name : undefined,
        topic: body.topic === null || typeof body.topic === 'string' ? body.topic : undefined,
        archived: typeof body.archived === 'boolean' ? body.archived : undefined,
        kind: body.kind === 'public' || body.kind === 'private' ? body.kind : undefined,
      })
      return c.json({ conversation: serializeConversation(updated) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.delete('/conversations/:conversationId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      await deleteConversation(c.req.param('conversationId'), userId)
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/join', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      await joinConversation(c.req.param('conversationId'), userId)
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/leave', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      await leaveConversation(c.req.param('conversationId'), userId)
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/members', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    try {
      const added = await addUserMembers(c.req.param('conversationId'), userId, Array.isArray(body.userIds) ? body.userIds : [])
      return c.json({ added })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.delete('/conversations/:conversationId/members/:memberId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      await removeMember(c.req.param('conversationId'), userId, c.req.param('memberId'))
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/agents', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    try {
      const member = await addAgentMember(c.req.param('conversationId'), userId, {
        projectId: typeof body.projectId === 'string' ? body.projectId : null,
        trigger: typeof body.trigger === 'string' ? body.trigger : undefined,
        keywords: typeof body.keywords === 'string' ? body.keywords : null,
      })
      return c.json({ member })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.patch('/conversations/:conversationId/agents', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    if (typeof body.muted !== 'boolean') return c.json({ error: { code: 'invalid_request', message: 'muted must be true or false' } }, 400)
    try {
      await setAgentMuted(c.req.param('conversationId'), userId, { projectId: typeof body.projectId === 'string' ? body.projectId : null }, body.muted)
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.patch('/conversations/:conversationId/membership', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    try {
      await updateMembership(c.req.param('conversationId'), userId, body)
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/conversations/:conversationId/messages', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      return c.json(await listMessages(c.req.param('conversationId'), userId, {
        beforeSeq: numberParam(c.req.query('beforeSeq')),
        afterSeq: numberParam(c.req.query('afterSeq')),
        limit: numberParam(c.req.query('limit')),
        threadRootId: c.req.query('threadRootId') || undefined,
        changedSince: isoDateParam(c.req.query('changedSince')),
        from: parseFromParam(c.req.query('from')),
      }))
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/messages', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const limited = await rateLimited(c, `msg:${userId}`, CHAT_RATE_LIMITS.message)
    if (limited) return limited
    const body = await readJson(c)
    try {
      const threadRootId = typeof body.threadRootId === 'string' ? body.threadRootId : null
      const linkPreviewsOff = normalizeLinkPreviewOptOuts(body.linkPreviewsOff)
      const access = await requirePost(c.req.param('conversationId'), userId, { threadReply: !!threadRootId })
      if (!access.membership && (access.conversation.kind === 'public' || access.conversation.kind === 'activity')) {
        await joinConversation(access.conversation.id, userId)
      }
      const result = await postMessage({
        conversationId: access.conversation.id,
        text: typeof body.text === 'string' ? body.text : '',
        authorType: 'user',
        authorUserId: userId,
        threadRootId,
        alsoSentToChannel: body.alsoSentToChannel === true && access.conversation.kind !== 'activity',
        clientMsgId: typeof body.clientMsgId === 'string' ? body.clientMsgId.slice(0, 100) : null,
        attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds : [],
        // The sender declined a preview for some of this message's links (they
        // point into a closed conversation). Storing the refusal — never the
        // preview — is what keeps the decision, and only the decision, here.
        blocks: linkPreviewsOff.length ? { linkPreviewsOff } : undefined,
      })
      void afterMessagePosted(result, { actorUserId: userId, origin: 'app' })
      return c.json({ message: result.message }, result.duplicate ? 200 : 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/read', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    try {
      return c.json(await markRead(
        c.req.param('conversationId'),
        userId,
        typeof body.seq === 'number' ? body.seq : undefined,
        { advance: body.advance === true },
      ))
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversations/:conversationId/catch-up', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      return c.json(await catchUp(c.req.param('conversationId'), userId))
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * The one place an attachment row is written. The multipart POST below and
   * the streamed PUT both end here, so the empty-file refusal, the metadata
   * parsing and the text preview cannot drift apart.
   */
  async function createAttachmentRow(input: {
    conversationId: string
    userId: string
    key: string
    name: string
    mimeType: string
    size: number
    width: number | null
    height: number | null
    durationMs: number | null
    peaks: string | null
    /** Bytes still in memory from the multipart part; the streamed path has none. */
    bytes?: Uint8Array | null
  }) {
    const row = await db.conversationAttachment.create({
      data: {
        conversationId: input.conversationId,
        uploaderUserId: input.userId,
        storageKey: input.key,
        name: input.name.slice(0, 255),
        mimeType: input.mimeType,
        size: input.size,
        width: input.width,
        height: input.height,
        durationMs: input.durationMs,
        peaks: input.peaks,
      },
    })
    if (canExtract(input.mimeType, input.name, input.size)) {
      if (input.bytes) {
        void extractAndStoreAttachmentText(row.id, input.bytes, input.mimeType, input.name).catch(() => {})
      } else if (input.size <= MAX_CONVERSATION_FILE_BYTES) {
        // The streamed path has no copy in memory; read it back for the
        // preview, but only for a size that could have had one anyway.
        void loadConversationFileBytes(input.key)
          .then((bytes) => extractAndStoreAttachmentText(row.id, bytes, input.mimeType, input.name))
          .catch(() => {})
      }
    }
    return row
  }

  function attachmentResponse(row: any) {
    return {
      attachment: {
        id: row.id, name: row.name, mimeType: row.mimeType, size: row.size,
        width: row.width, height: row.height, url: conversationFileUrl(row),
        durationMs: row.durationMs, peaks: row.peaks,
        // Extraction has not run yet, so this is null on a fresh upload; the
        // message (or a later `message.updated`) carries the real preview.
        preview: publicPreview(row.previewData),
      },
    }
  }

  router.post(
    '/conversations/:conversationId/attachments',
    // The multipart parser hands us a `File`, which means the whole part is in
    // memory before this handler runs — so this route is only for small inline
    // parts (a ≤8 MB base64 image, a voice note). A real video goes up the
    // streamed PUT below, which pipes straight to storage (SHO-702).
    bodyLimit({
      maxSize: MULTIPART_ATTACHMENT_MAX_BYTES,
      onError: (c) =>
        c.json(
          {
            error: {
              code: 'too_large',
              message: `Send files over ${formatUploadLimit(MULTIPART_ATTACHMENT_MAX_BYTES)} as a streamed upload`,
            },
          },
          413,
        ),
    }),
    async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const access = await requirePost(c.req.param('conversationId'), userId, { threadReply: true })
      const form = await c.req.formData().catch(() => null)
      const file = form?.get('file')
      if (!file || typeof file === 'string') {
        return c.json({ error: { code: 'invalid_file', message: 'Attach a file in the "file" field' } }, 400)
      }
      const limit = uploadLimitBytes('conversation-file')
      if (limit !== null && file.size > limit) {
        return c.json({ error: { code: 'too_large', message: `Files are limited to ${formatUploadLimit(limit)}` } }, 413)
      }
      const name = (file as File).name || 'file'
      const mimeType = file.type || 'application/octet-stream'
      // A composer that lost the file's bytes still posts the multipart framing
      // and an empty file part. Storing that row would hand the person an
      // attachment that downloads as 0 bytes days later, with nothing anywhere
      // saying why — so refuse it here, before the bucket or the table see it.
      if (file.size === 0) {
        console.warn('[ConversationFiles] refused empty upload', {
          conversationId: access.conversation.id,
          name,
          mimeType,
          ua: c.req.header('user-agent') ?? null,
        })
        return c.json({ error: { code: 'empty_file', message: `"${name}" is empty (0 bytes), so nothing was uploaded. Attach it again.` } }, 400)
      }
      const key = buildConversationFileKey(access.conversation.workspaceId, access.conversation.id, name)
      const bytes = new Uint8Array(await file.arrayBuffer())
      await putConversationFile(key, bytes, mimeType)
      const row = await createAttachmentRow({
        conversationId: access.conversation.id,
        userId,
        key,
        name,
        mimeType,
        size: file.size,
        width: numberParam(String(form?.get('width') ?? '')) ?? null,
        height: numberParam(String(form?.get('height') ?? '')) ?? null,
        durationMs: parseAttachmentDurationMs(form?.get('durationMs')),
        peaks: parseAttachmentPeaks(form?.get('peaks')),
        bytes,
      })
      return c.json(attachmentResponse(row), 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * Streamed attachment write (SHO-627, SHO-702).
   *
   * The bytes are the raw request body, so no parser ever holds the file:
   * local mode pipes it to a temp file and renames, cloud pipes it to the
   * object store. The metadata the multipart form would have carried comes in
   * the query string. This is the path for anything bigger than the buffered
   * multipart route above — which is every real video.
   */
  router.put('/conversations/:conversationId/attachments', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const access = await requirePost(c.req.param('conversationId'), userId, { threadReply: true })
      const name = (c.req.query('name') || '').trim() || 'file'
      const mimeType = (c.req.query('type') || c.req.header('content-type') || 'application/octet-stream')
        .split(';')[0]!.trim() || 'application/octet-stream'
      const limit = uploadLimitBytes('conversation-file')
      const declared = Number(c.req.header('content-length') || 0)
      if (limit !== null && Number.isFinite(declared) && declared > limit) {
        return c.json({ error: { code: 'too_large', message: `Files are limited to ${formatUploadLimit(limit)}` } }, 413)
      }
      const key = buildConversationFileKey(access.conversation.workspaceId, access.conversation.id, name)
      const size = await putConversationFileStream(key, c.req.raw.body, mimeType, declared)
      if (size === 0) {
        await deleteConversationFile(key)
        console.warn('[ConversationFiles] refused empty upload', {
          conversationId: access.conversation.id,
          name,
          mimeType,
          ua: c.req.header('user-agent') ?? null,
        })
        return c.json({ error: { code: 'empty_file', message: `"${name}" is empty (0 bytes), so nothing was uploaded. Attach it again.` } }, 400)
      }
      const row = await createAttachmentRow({
        conversationId: access.conversation.id,
        userId,
        key,
        name,
        mimeType,
        size,
        width: numberParam(c.req.query('width')) ?? null,
        height: numberParam(c.req.query('height')) ?? null,
        durationMs: parseAttachmentDurationMs(c.req.query('durationMs')),
        peaks: parseAttachmentPeaks(c.req.query('peaks')),
      })
      return c.json(attachmentResponse(row), 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/conversations/:conversationId/files', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const access = await loadAccess(c.req.param('conversationId'), userId)
      const { files, nextCursor } = await listFiles({ kind: 'user', userId }, access.conversation.workspaceId, {
        conversationId: access.conversation.id,
        q: c.req.query('q') || undefined,
        kind: parseFileKind(c.req.query('kind')),
        cursor: c.req.query('cursor') || undefined,
        limit: numberParam(c.req.query('limit')),
      })
      return c.json({ files: files.map(serializeFileForUser), nextCursor })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  // ─── Message-level ───────────────────────────────────────────────────────

  // Quote cards ask for every message a page links to in one request.
  router.get('/conversation-messages', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const ids = (c.req.query('ids') ?? '').split(',').map((id) => id.trim()).filter(Boolean)
      return c.json(await getMessages(ids, userId))
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/conversation-messages/:messageId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      return c.json({ message: await getMessage(c.req.param('messageId'), userId) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.patch('/conversation-messages/:messageId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    try {
      return c.json({ message: await editMessage(c.req.param('messageId'), userId, String(body.text ?? '')) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.delete('/conversation-messages/:messageId', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      return c.json({ message: await deleteMessage(c.req.param('messageId'), userId) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversation-messages/:messageId/reactions', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const limited = await rateLimited(c, `react:${userId}`, CHAT_RATE_LIMITS.reaction)
    if (limited) return limited
    const body = await readJson(c)
    try {
      const reactions = await setReaction(c.req.param('messageId'), userId, String(body.emoji ?? ''), body.on !== false)
      return c.json({ reactions })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post('/conversation-messages/:messageId/stop', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const row = await db.conversationMessage.findUnique({ where: { id: c.req.param('messageId') } })
    if (!row || row.authorType !== 'agent') {
      return c.json({ error: { code: 'not_found', message: 'Agent reply not found' } }, 404)
    }
    try {
      const access = await loadAccess(row.conversationId, userId)
      if (access.role === 'viewer') return c.json({ error: { code: 'forbidden', message: 'Viewers cannot stop agents' } }, 403)
      if (row.agentStatus === 'running') await stopAgentReply(row, userId)
      return c.json({ ok: true })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /** Approve or deny an action an agent is waiting on; the first answer wins. */
  router.post('/conversation-messages/:messageId/approval', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const body = await readJson(c)
    const decision = body.decision === 'approve' || body.decision === 'deny' ? body.decision : null
    if (!decision) return c.json({ error: { code: 'invalid_decision', message: 'decision must be approve or deny' } }, 400)
    const row = await db.conversationMessage.findUnique({ where: { id: c.req.param('messageId') } })
    if (!row || row.authorType !== 'agent') {
      return c.json({ error: { code: 'not_found', message: 'Approval request not found' } }, 404)
    }
    try {
      const access = await loadAccess(row.conversationId, userId)
      if (access.role === 'viewer') return c.json({ error: { code: 'forbidden', message: 'Viewers cannot approve agent actions' } }, 403)
      const user = await db.user.findUnique({ where: { id: userId }, select: { name: true, email: true } }).catch(() => null)
      const result = await decideApproval({
        messageId: row.id,
        decision,
        by: { userId, name: user?.name || user?.email || 'Someone' },
        respond: respondToPermission,
      })
      void liveActivityApprovalAnswered(userId, {
        projectId: result.approval.projectId,
        agentName: row.authorAgentRef?.name?.trim() || 'Agent',
        decision,
      })
      return c.json({ message: result.message, approval: result.approval })
    } catch (err) {
      if (err instanceof AgentMessageError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
      return errorResponse(c, err)
    }
  })

  /**
   * Answer a question an agent asked. The answer goes to the thread as this
   * person, together with their other answers on the card (`relay: 'held'`
   * until they've closed the rest or gone idle).
   */
  router.post('/conversation-messages/:messageId/questions/:questionId/answer', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const limited = await rateLimited(c, `msg:${userId}`, CHAT_RATE_LIMITS.message)
    if (limited) return limited
    const body = await readJson(c)
    try {
      const result = await answerQuestion({
        messageId: c.req.param('messageId'),
        questionId: c.req.param('questionId'),
        userId,
        answer: typeof body.answer === 'string' ? body.answer : undefined,
        secret: typeof body.secret === 'string' ? body.secret : undefined,
      })
      const { secretCipher: _secret, ...question } = result.question
      return c.json({ message: result.message, question, relay: result.relay, reply: result.reply?.message ?? null })
    } catch (err) {
      if (err instanceof AgentMessageError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
      return errorResponse(c, err)
    }
  })

  router.post('/conversation-messages/:messageId/questions/:questionId/dismiss', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const result = await dismissQuestion({ messageId: c.req.param('messageId'), questionId: c.req.param('questionId'), userId })
      const { secretCipher: _secret, ...question } = result.question
      return c.json({ message: result.message, question })
    } catch (err) {
      if (err instanceof AgentMessageError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
      return errorResponse(c, err)
    }
  })

  /** What an agent did before its final message, trimmed for the channel (see agent-work-log). */
  router.get('/conversation-messages/:messageId/work', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    const row = await db.conversationMessage.findUnique({ where: { id: c.req.param('messageId') } })
    if (!row || row.authorType !== 'agent' || row.deletedAt) {
      return c.json({ error: { code: 'not_found', message: 'Message not found' } }, 404)
    }
    try {
      await loadAccess(row.conversationId, userId)
      const log = await loadWorkLog(row)
      if (!log) return c.json({ error: { code: 'not_found', message: 'No work log for this message' } }, 404)
      return c.json(log)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  // ─── Files (viewer) ──────────────────────────────────────────────────────
  //
  // The file viewer asks what a file is before it renders anything, and asks
  // for its text when the file is one it can show. Both go through the same
  // visibility rules as the Files list instead of trusting the capability URL,
  // so a file from a deleted message, another workspace, or a channel the
  // reader isn't in is a plain 404 — an id can't be probed by watching which
  // error comes back. Neither route ever redirects: the S3 redirect on the
  // capability URL is for downloading, and a viewer must not land in a tab.

  router.get('/conversation-files/:attachmentId/meta', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const principal: FilePrincipal = { kind: 'user', userId }
      const { attachment, conversation } = await loadVisibleFile(principal, null, c.req.param('attachmentId'))
      return c.json({
        file: {
          id: attachment.id,
          conversationId: attachment.conversationId,
          messageId: attachment.messageId,
          name: attachment.name,
          mimeType: attachment.mimeType,
          size: attachment.size,
          width: attachment.width ?? null,
          height: attachment.height ?? null,
          durationMs: attachment.durationMs ?? null,
          peaks: attachment.peaks ?? null,
          preview: publicPreview(attachment.previewData),
          createdAt: attachment.createdAt,
          url: conversationFileUrl(attachment),
          // Text the server already holds, or could produce on demand — the
          // viewer only asks the text route for a file it can actually read.
          hasText:
            !!attachment.extractedText ||
            canExtract(attachment.mimeType, attachment.name, attachment.size),
        },
        conversation: { id: conversation.id, name: conversation.name ?? null, kind: conversation.kind },
      })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get('/conversation-files/:attachmentId/text', async (c) => {
    const userId = await requireUser(c)
    if (userId instanceof Response) return userId
    try {
      const principal: FilePrincipal = { kind: 'user', userId }
      const { conversation } = await loadVisibleFile(principal, null, c.req.param('attachmentId'))
      const text = await readFileText(principal, conversation.workspaceId, c.req.param('attachmentId'), {
        offset: numberParam(c.req.query('offset')),
        limit: numberParam(c.req.query('limit')),
        // `?raw=1` is the file as written, for a client that renders it (a
        // pasted markdown plan). The default is the tidied search text.
        raw: c.req.query('raw') === '1',
      })
      return c.json(text)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  // ─── Files (capability URL) ──────────────────────────────────────────────

  router.get('/conversation-files/:attachmentId', async (c) => {
    const id = c.req.param('attachmentId')
    const row = await db.conversationAttachment.findUnique({ where: { id } })
    if (!row) return c.json({ error: { code: 'not_found', message: 'File not found' } }, 404)
    const conversation = await db.conversation.findUnique({ where: { id: row.conversationId }, select: { workspaceId: true } })
    if (!conversation || (await getWorkspaceChatConfig(conversation.workspaceId)).mode === 'off') {
      return c.json({ error: { code: 'chat_disabled', message: 'Team chat is turned off for this workspace' } }, 403)
    }
    let allowed = verifyAttachmentToken(id, c.req.query('t'))
    if (!allowed) {
      const userId = await config.resolveUserId(c)
      if (userId) allowed = await loadAccess(row.conversationId, userId).then(() => true, () => false)
    }
    if (!allowed) return c.json({ error: { code: 'forbidden', message: 'No access to this file' } }, 403)
    // A row stored at 0 bytes is a file that was never really uploaded. Say so
    // instead of redirecting to an empty object, which downloads as a 0-byte
    // file with the right name and looks like a successful download.
    if (row.size === 0) {
      return c.json({
        error: {
          code: 'empty_file',
          message: 'This file was uploaded empty (0 bytes). Ask whoever shared it to attach it again.',
        },
      }, 410)
    }
    try {
      // AVPlayer cannot decode WebM/Opus and Ogg voice notes. Native iOS
      // players request the AAC/MP4 variant while browsers keep using the
      // original recording format.
      if (c.req.query('playback') === 'm4a') {
        const canConvert = /^(?:audio\/(?:webm|ogg|opus)|video\/webm|application\/ogg)(?:;|$)/i.test(row.mimeType)
          || /\.(?:webm|ogg|opus)$/i.test(row.name)
        if (!canConvert) {
          return c.json({ error: { code: 'unsupported_audio', message: 'This audio format cannot be converted for playback' } }, 415)
        }
        if (row.size > MAX_CONVERSATION_FILE_BYTES) {
          return c.json({ error: { code: 'audio_conversion_failed', message: 'Audio file is too large to convert' } }, 413)
        }

        let bytes: Uint8Array
        try {
          bytes = await getTranscodedAudio(id, () => loadConversationFileBytes(row.storageKey))
        } catch (error) {
          if (error instanceof AudioTranscodeError) {
            const status = error.code === 'too_large' ? 413 : error.code === 'failed' ? 422 : 503
            const message = error.code === 'unavailable' || error.code === 'busy'
              ? 'Audio conversion is temporarily unavailable'
              : error.code === 'too_large'
                ? 'Audio file is too large to convert'
                : 'This audio file could not be converted'
            return c.json({ error: { code: 'audio_conversion_failed', message } }, status)
          }
          return c.json({ error: { code: 'not_found', message: 'File not found' } }, 404)
        }

        const baseHeaders = {
          'Content-Type': 'audio/mp4',
          'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(`${row.name.replace(/\.[^.]+$/, '') || 'voice-note'}.m4a`)}`,
          'Cache-Control': 'private, max-age=300',
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
        }
        return respondWithFileBytes(bytes, baseHeaders, c.req.header('range'))
      }

      // `?dl=1` is the download action on an attachment card. Pictures, video,
      // audio and PDFs are served `inline` so they can be previewed in place,
      // so following one of those links would open the file rather than save
      // it — this is what makes the card's download actually download.
      const download = c.req.query('dl') === '1'
      const inline = !download && (/^(image|video|audio)\//.test(row.mimeType) || row.mimeType === 'application/pdf')
      const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name)}`
      const baseHeaders = {
        'Content-Type': row.mimeType,
        'Content-Disposition': disposition,
        'Cache-Control': 'private, max-age=300',
        'Accept-Ranges': 'bytes',
      }
      const file = await readConversationFile(row.storageKey, download ? { downloadName: row.name } : undefined).catch(
        async (err) => {
          // Not on this disk: an attachment uploaded from the cloud for a
          // workspace this computer hosts (SHO-494). Read it from the cloud with
          // the caller's own request, token and all.
          const forwarded = forwardMissingConversationFile(c)
          if (!forwarded) throw err
          return { kind: 'forwarded' as const, response: await forwarded }
        },
      )
      if (file.kind === 'forwarded') return file.response
      if (file.kind === 'redirect') {
        // An <img>, <video>, iframe or link click follows the redirect to object
        // storage happily, and a native client does too. A script fetch does
        // not: the bucket's wildcard ACAO is refused for a credentialed
        // cross-origin request, so the bytes come back through the API instead.
        if (!wantsInlineBytes(c)) return c.redirect(file.url, 302)
        const range = row.size > 0 ? parseByteRange(c.req.header('range'), row.size) : { kind: 'none' as const }
        if (range.kind === 'unsatisfiable') {
          return new Response(null, {
            status: 416,
            headers: { ...baseHeaders, 'Content-Range': `bytes */${row.size}` },
          })
        }
        const stream = await readConversationFileStream(row.storageKey, {
          range: range.kind === 'range' ? range : null,
        })
        return new Response(stream.body as any, {
          status: range.kind === 'range' ? 206 : 200,
          headers: {
            ...baseHeaders,
            'X-Content-Type-Options': 'nosniff',
            ...(stream.contentLength !== null ? { 'Content-Length': String(stream.contentLength) } : {}),
            ...(range.kind === 'range'
              ? { 'Content-Range': `bytes ${range.start}-${range.end}/${row.size}` }
              : {}),
          },
        })
      }
      // Served locally the whole file is in memory, so a range is a slice of
      // it.
      return respondWithFileBytes(file.bytes as Uint8Array, baseHeaders, c.req.header('range'))
    } catch {
      return c.json({ error: { code: 'not_found', message: 'File not found' } }, 404)
    }
  })

  return router
}

// ─── Runtime-facing routes (agent channel tools) ───────────────────────────

export interface AgentChannelAuthContext {
  workspaceId: string
  /** Agent identity from the runtime token: a project id, null for the workspace agent, undefined when unknown (SA). */
  projectId: string | null | undefined
  /**
   * The person this call is made for, when it crosses a workspace boundary
   * (SHO-389). The post is still the agent's, and carries `blocks.onBehalfOf`
   * the same way a person's agent-posted DM does — so a card on a board and a
   * post in a channel are attributed alike.
   */
  userId?: string | null
  /**
   * The same person, when the authorizer is the one that verified them
   * (SHO-493). Kept apart from `userId`, which session callers also set, so
   * `agent_runs_list` / `agent_run_stop` can accept a Personal ticket for a
   * call in another workspace without accepting "any signed-in caller".
   */
  crossWorkspaceRequesterId?: string | null
}

export interface AgentChannelRoutesConfig {
  authorize: (c: any) => Promise<AgentChannelAuthContext | Response>
}

/**
 * `blocks.onBehalfOf` for a post made for a person in another workspace
 * (SHO-389) — the same shape `chat_handoff`/DM posts already use, so the UI
 * renders one attribution and every surface agrees on it. Undefined for an
 * ordinary call in the agent's own workspace, where the author is the agent
 * and nobody is "behind" it.
 */
async function onBehalfOfBlock(
  workspaceId: string,
  userId: string | null | undefined,
): Promise<{ userId: string; name: string } | null> {
  if (!userId) return null
  const member = await db.member
    .findFirst({
      where: { workspaceId, userId, projectId: null },
      select: { userId: true, user: { select: { name: true, email: true } } },
    })
    .catch(() => null)
  if (!member) return null
  return { userId: member.userId, name: member.user.name || member.user.email }
}

const isLocalMode = () => process.env.SHOGO_LOCAL_MODE === 'true'

export function textContains(q: string) {
  return isLocalMode() ? { contains: q } : { contains: q, mode: 'insensitive' as const }
}

/**
 * The conversation an agent names: a channel name (with or without `#`), or a
 * conversation id. Null when it doesn't exist or the agent can't see it.
 *
 * `@person` no longer resolves: an agent's message to a person is that
 * person's chat with the agent, not a DM conversation (SHO-412). Agents reach
 * people through `team_chat_dm`.
 */
export async function resolveAgentConversation(workspaceId: string, channel: string, projectId: string | null) {
  if (channel.startsWith('@')) return null
  channel = channel.replace(/^#/, '')
  const byId = await db.conversation.findUnique({ where: { id: channel } }).catch(() => null)
  const conversation = byId && byId.workspaceId === workspaceId
    ? byId
    : await db.conversation.findFirst({ where: { workspaceId, slug: channel.toLowerCase() } })
  if (!conversation) return null
  return (await agentCanSeeConversation(conversation, projectId)) ? conversation : null
}

const AGENT_MESSAGE_INCLUDE = {
  authorUser: { select: { name: true, email: true } },
  attachments: { select: { id: true, name: true, mimeType: true, size: true } },
}

async function renderForAgent(rows: any[]) {
  const { collectMentionIds, renderMentionsAsText } = await import('../services/conversation-mentions')
  const ids = collectMentionIds(rows.map((r) => r.text))
  const [users, projects] = await Promise.all([
    ids.userIds.length ? db.user.findMany({ where: { id: { in: ids.userIds } }, select: { id: true, name: true, email: true } }) : [],
    ids.projectIds.length ? db.project.findMany({ where: { id: { in: ids.projectIds } }, select: { id: true, name: true } }) : [],
  ])
  const names = {
    users: new Map<string, string>(users.map((u: any) => [u.id, `${u.name || u.email} (<@u:${u.id}>)`])),
    projects: new Map<string, string>(projects.map((p: any) => [p.id, `${p.name} (<@a:p:${p.id}>)`])),
  }
  return rows.map((r) => ({
    id: r.id,
    seq: r.seq,
    author: r.authorType === 'user'
      ? `${r.authorUser?.name || r.authorUser?.email || 'Someone'} (<@u:${r.authorUserId}>)`
      : r.authorType === 'agent' ? `${r.authorAgentRef?.name ?? 'Agent'} (agent)` : r.authorType,
    authorType: r.authorType,
    text: [renderMentionsAsText(r.text, names), questionsToMarkdown(questionsOf(r.blocks), names)].filter(Boolean).join('\n\n'),
    threadRootId: r.threadRootId ?? null,
    replyCount: r.replyCount ?? 0,
    files: (r.attachments ?? []).map((a: any) => ({ id: a.id, name: a.name, mimeType: a.mimeType, size: a.size })),
    createdAt: r.createdAt,
  }))
}

function docUrl(conversationId: string): string {
  return `${getFrontendUrl()}/c/${encodeURIComponent(conversationId)}?doc=1`
}

/** The people in a DM, oldest member first. */
async function peopleNamesIn(conversationId: string): Promise<string[]> {
  const members = await db.conversationMember.findMany({
    where: { conversationId, memberType: 'user', userId: { not: null } },
    select: { user: { select: { name: true, email: true } } },
    orderBy: { createdAt: 'asc' },
  })
  return members.map((m: any) => m.user?.name || m.user?.email).filter(Boolean)
}

/** What an agent calls a conversation: a DM needs its people named, since it has no channel name (SHO-673). */
async function conversationNameForAgent(conversation: any): Promise<string | null> {
  if (conversation.name || !isPeopleDm(conversation)) return conversation.name ?? null
  const names = await peopleNamesIn(conversation.id)
  return names.length ? `Direct message with ${names.join(' and ')}` : 'Direct message'
}

export function agentChannelRoutes(routeConfig: AgentChannelRoutesConfig): Hono {
  const router = new Hono()
  const base = '/workspaces/:workspaceId/agent-channels'
  const config: AgentChannelRoutesConfig = {
    authorize: async (c) => {
      const auth = await routeConfig.authorize(c)
      if (auth instanceof Response) return auth
      if (!agentChatEnabled(await getWorkspaceChatConfig(auth.workspaceId))) {
        return c.json({ error: { code: 'chat_disabled', message: 'Team chat is turned off for this workspace' } }, 403)
      }
      return auth
    },
  }

  async function agentIdentity(auth: AgentChannelAuthContext, claimed: unknown): Promise<string | null> {
    if (auth.projectId !== undefined) return auth.projectId
    if (typeof claimed !== 'string' || !claimed) return null
    const project = await db.project.findUnique({ where: { id: claimed }, select: { workspaceId: true } })
    return project?.workspaceId === auth.workspaceId ? claimed : null
  }

  router.get(base, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const rows = await db.conversation.findMany({
      where: { workspaceId: auth.workspaceId, kind: { in: ['public', 'activity'] }, archivedAt: null },
      orderBy: { lastMessageAt: 'desc' },
      select: { id: true, kind: true, name: true, topic: true, lastMessageAt: true },
    })
    return c.json({ channels: rows })
  })

  router.get(`${base}/directory`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    return c.json({ directory: await loadTeamDirectory(auth.workspaceId, auth.projectId ?? null) })
  })

  router.get(`${base}/team-channels`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    return c.json(await listTeamChannels(auth.workspaceId))
  })

  /**
   * The project whose manifest a team-channel write comes from (`system`,
   * sent by `system_apply`). Runtimes that predate it send none, and their
   * channels stay unmarked rather than marked under a key nothing releases.
   */
  const systemKey = (raw: unknown) => (typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 200) : undefined)

  router.put(`${base}/team-channels/:name`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    try {
      const onBehalfOfUserId = typeof body.onBehalfOfUserId === 'string' && body.onBehalfOfUserId.trim() ? body.onBehalfOfUserId.trim() : undefined
      const result = await upsertTeamChannel(auth.workspaceId, { ...body, name: c.req.param('name'), onBehalfOfUserId }, systemKey(body.system))
      return c.json(result, result.created ? 201 : 200)
    } catch (err) {
      if (err instanceof TeamChannelError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
      return errorResponse(c, err)
    }
  })

  /** `system_apply` sends every channel its manifest declares: those are protected, the rest it had declared are released. */
  router.post(`${base}/team-channels/ownership`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const system = systemKey(body.system)
    const declared = Array.isArray(body.declared) ? body.declared.filter((n: unknown): n is string => typeof n === 'string') : null
    if (!system || !declared) {
      return c.json({ error: { code: 'invalid', message: 'system and a declared list of channel names are required' } }, 400)
    }
    return c.json(await syncTeamChannelOwnership(auth.workspaceId, system, declared))
  })

  /** Chain for an agent's tool post: joins the reply it's running in, and inherits the thread's run id. */
  async function postChain(workspaceId: string, projectId: string | null, body: any, threadRootId: string | null) {
    const runId = typeof body.runId === 'string' && body.runId.trim() ? body.runId.trim().slice(0, 200) : null
    const chain = await chainForAgentPost({
      workspaceId,
      agent: { projectId },
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
      runId,
    })
    if (chain && !chain.runId && threadRootId) {
      const inherited = (await rootChain(threadRootId))?.runId
      if (inherited) chain.runId = inherited
    }
    return chain
  }

  const ISOLATED_ERROR = {
    error: { code: 'isolated', message: 'You review without the discussion: work from the hand-off, the acceptance criteria and the links you were given.' },
  }

  /** Isolated agents (reviewers) must not read the discussion they were kept out of. */
  async function isolatedIn(conversationId: string, projectId: string | null): Promise<boolean> {
    const member = await db.conversationMember.findFirst({
      where: { conversationId, memberType: 'agent', projectId },
      select: { agentContextMode: true },
    })
    return member?.agentContextMode === 'isolated'
  }

  async function isolatedAnywhere(projectId: string | null): Promise<boolean> {
    if (!projectId) return false
    return !!(await db.conversationMember.findFirst({
      where: { memberType: 'agent', projectId, agentContextMode: 'isolated' },
      select: { id: true },
    }))
  }

  router.get(`${base}/search`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const searcher = await agentIdentity(auth, c.req.query('projectId'))
    if (await isolatedAnywhere(searcher)) return c.json(ISOLATED_ERROR, 403)
    const q = (c.req.query('q') ?? '').trim()
    if (!q) return c.json({ results: [] })
    const limit = Math.min(Number(c.req.query('limit')) || 20, 50)
    // Public channels, plus the people DMs this agent was tagged in — never one it wasn't (SHO-673).
    const grantedDms = await agentPeopleDmIds(auth.workspaceId, searcher)
    const rows = await db.conversationMessage.findMany({
      where: {
        workspaceId: auth.workspaceId,
        deletedAt: null,
        text: textContains(q),
        conversation: grantedDms.length
          ? { OR: [{ kind: { in: ['public', 'activity'] } }, { id: { in: grantedDms } }] }
          : { kind: { in: ['public', 'activity'] } },
      },
      include: {
        authorUser: { select: { name: true, email: true } },
        conversation: { select: { id: true, kind: true, name: true, dmKey: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    })
    const rendered = await renderForAgent(rows)
    const dmIds = [...new Set<string>(rows.filter((r: any) => r.conversation && isPeopleDm(r.conversation)).map((r: any) => r.conversation.id))]
    const dmNames = new Map<string, string>(
      await Promise.all(dmIds.map(async (id: string) => {
        const names = await peopleNamesIn(id)
        return [id, names.length ? `Direct message (${names.join(', ')})` : 'Direct message'] as [string, string]
      })),
    )
    return c.json({
      results: rendered.map((r, i) => {
        const conversation = rows[i].conversation
        return { ...r, channel: conversation ? (dmNames.get(conversation.id) ?? conversation.name ?? null) : null }
      }),
    })
  })

  // ─── Files ───────────────────────────────────────────────────────────────
  // Visibility is decided by conversation-file-access, the same rules the Files pane uses.

  const FILE_NOT_VISIBLE = { error: { code: 'not_found', message: 'Conversation not found or not visible to this agent' } }

  /** The agent principal, and the conversation id it named (null when none was named, undefined when it can't see it). */
  async function fileScope(c: any, auth: AgentChannelAuthContext) {
    const projectId = await agentIdentity(auth, c.req.query('projectId'))
    const principal: FilePrincipal = { kind: 'agent', projectId }
    const ref = c.req.query('conversation')?.trim()
    if (!ref) return { principal, conversationId: null as string | null }
    const conversation = await resolveAgentConversation(auth.workspaceId, ref, projectId)
    return { principal, conversationId: conversation?.id as string | undefined }
  }

  router.get(`${base}/files`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const { principal, conversationId } = await fileScope(c, auth)
    if (conversationId === undefined) return c.json(FILE_NOT_VISIBLE, 404)
    const conversations = await listFileConversations(principal, auth.workspaceId)
    const folders = new Map<string, string>(conversations.map((conv: any) => [conv.id, conv.folder]))
    const { files, nextCursor } = await listFiles(principal, auth.workspaceId, {
      conversationId: conversationId ?? undefined,
      q: c.req.query('q') || undefined,
      kind: parseFileKind(c.req.query('kind')),
      cursor: c.req.query('cursor') || undefined,
      limit: numberParam(c.req.query('limit')),
    })
    return c.json({ conversations, files: files.map((f: any) => serializeFileForAgent(f, folders)), nextCursor })
  })

  router.get(`${base}/files/search`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const { principal, conversationId } = await fileScope(c, auth)
    if (conversationId === undefined) return c.json(FILE_NOT_VISIBLE, 404)
    const q = (c.req.query('q') ?? '').trim()
    if (!q) return c.json({ results: [], semantic: false })
    const [{ results, semantic }, conversations] = await Promise.all([
      searchFiles(principal, auth.workspaceId, q, { conversationId: conversationId ?? undefined, limit: numberParam(c.req.query('limit')) }),
      listFileConversations(principal, auth.workspaceId),
    ])
    const byId = new Map(conversations.map((conv: any) => [conv.id, conv]))
    return c.json({
      semantic,
      results: results.map((r) => {
        const conv: any = byId.get(r.conversationId)
        return { ...r, conversation: conv ? { id: conv.id, kind: conv.kind, name: conv.name } : null, folder: conv?.folder ?? r.conversationId }
      }),
    })
  })

  router.get(`${base}/files/:fileId/text`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const { principal } = await fileScope(c, auth)
    try {
      const text = await readFileText(principal, auth.workspaceId, c.req.param('fileId'), {
        offset: numberParam(c.req.query('offset')),
        limit: numberParam(c.req.query('limit')),
      })
      return c.json(text)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.get(`${base}/files/:fileId/content`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const { principal } = await fileScope(c, auth)
    try {
      const { attachment, conversation } = await loadVisibleFile(principal, auth.workspaceId, c.req.param('fileId'))
      const [bytes, conversations] = await Promise.all([
        loadConversationFileBytes(attachment.storageKey),
        listFileConversations(principal, auth.workspaceId),
      ])
      const folder = conversations.find((conv: any) => conv.id === conversation.id)?.folder
      return new Response(bytes as any, {
        headers: {
          'Content-Type': attachment.mimeType,
          'Content-Length': String(bytes.byteLength),
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
          'X-File-Name': encodeURIComponent(attachment.name),
          'X-File-Folder': encodeURIComponent(folder ?? conversation.id),
          'Cache-Control': 'private, no-store',
        },
      })
    } catch (err) {
      if (err instanceof ConversationError) return errorResponse(c, err)
      return c.json({ error: { code: 'not_found', message: 'File not found' } }, 404)
    }
  })

  router.get(`${base}/:channel/messages`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const projectId = await agentIdentity(auth, c.req.query('projectId'))
    const conversation = await resolveAgentConversation(auth.workspaceId, c.req.param('channel'), projectId)
    if (!conversation) return c.json({ error: { code: 'not_found', message: 'Channel not found or not visible to this agent' } }, 404)
    if (await isolatedIn(conversation.id, projectId)) return c.json(ISOLATED_ERROR, 403)
    const limit = Math.min(Number(c.req.query('limit')) || 30, 100)
    const threadRootId = c.req.query('threadRootId')
    const rows = threadRootId
      ? await db.conversationMessage.findMany({
          where: { conversationId: conversation.id, OR: [{ id: threadRootId }, { threadRootId }], deletedAt: null },
          include: AGENT_MESSAGE_INCLUDE,
          orderBy: { seq: 'asc' },
          take: limit,
        })
      : (await db.conversationMessage.findMany({
          where: { conversationId: conversation.id, threadRootId: null, deletedAt: null },
          include: AGENT_MESSAGE_INCLUDE,
          orderBy: { seq: 'desc' },
          take: limit,
        })).reverse()
    return c.json({
      channel: {
        id: conversation.id,
        kind: conversation.kind,
        name: await conversationNameForAgent(conversation),
        topic: conversation.topic,
        lastMessageAt: conversation.lastMessageAt,
      },
      messages: await renderForAgent(rows),
    })
  })

  router.get(`${base}/:channel/doc`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const projectId = await agentIdentity(auth, c.req.query('projectId'))
    const conversation = await resolveAgentConversation(auth.workspaceId, c.req.param('channel'), projectId)
    if (!conversation) return c.json({ error: { code: 'not_found', message: 'Channel not found or not visible to this agent' } }, 404)
    if (await isolatedIn(conversation.id, projectId)) return c.json(ISOLATED_ERROR, 403)
    try {
      const archiveId = c.req.query('archive_id')
      if (archiveId) {
        return c.json({ channel: { id: conversation.id, name: conversation.name }, archive: await getArchiveForAgent(conversation, archiveId) })
      }
      const doc = await getDocForAgent(conversation)
      const wantArchives = c.req.query('include_archive') === '1' || c.req.query('include_archive') === 'true'
      const archives = wantArchives ? await listArchivesForAgent(conversation) : undefined
      return c.json({
        channel: { id: conversation.id, name: conversation.name },
        doc,
        url: docUrl(conversation.id),
        ...(archives ? { archives } : {}),
      })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /**
   * Write to a channel doc as an agent. `archive_section` moves one section into
   * the doc's archive (see SHO-62); every response carries the doc's budget.
   */
  router.put(`${base}/:channel/doc`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const projectId = await agentIdentity(auth, body.projectId)
    const limited = await rateLimited(c, `agent:${auth.workspaceId}:${projectId ?? 'ws'}`, CHAT_RATE_LIMITS.agentPost)
    if (limited) return limited
    const conversation = await resolveAgentConversation(auth.workspaceId, c.req.param('channel'), projectId)
    if (!conversation) return c.json({ error: { code: 'not_found', message: 'Channel not found or not visible to this agent' } }, 404)
    if (await isolatedIn(conversation.id, projectId)) return c.json(ISOLATED_ERROR, 403)
    const mode = ['append', 'patch_section', 'archive_section'].includes(body.mode) ? body.mode : 'replace'
    try {
      const { doc, archive } = await updateDocAsAgent(conversation, projectId, {
        mode,
        content: body.content,
        title: typeof body.title === 'string' ? body.title : undefined,
        section: typeof body.section === 'string' ? body.section : undefined,
        baseVersion: Number.isInteger(body.baseVersion) ? body.baseVersion : undefined,
        force: body.force === true,
      })
      return c.json({ doc, url: docUrl(conversation.id), ...(archive ? { archive } : {}) })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /** An agent uploads a file to attach to its next post (`attachmentIds`) or to link from markdown. */
  router.post(`${base}/:channel/attachments`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    try {
      const { file, form } = await readAgentUpload(c)
      const projectId = await agentIdentity(auth, form.get('projectId'))
      const limited = await rateLimited(c, `agent:${auth.workspaceId}:${projectId ?? 'ws'}`, CHAT_RATE_LIMITS.agentPost)
      if (limited) return limited
      const conversation = await resolveAgentConversation(auth.workspaceId, c.req.param('channel'), projectId)
      if (!conversation || conversation.kind === 'activity' || conversation.archivedAt) {
        return c.json({ error: { code: 'not_found', message: 'Channel not found or not open to agent posts' } }, 404)
      }
      const attachment = await storeAgentAttachment({
        workspaceId: auth.workspaceId,
        conversationId: conversation.id,
        agentRef: projectId ? `project:${projectId}` : 'workspace',
        file,
      })
      return c.json({ attachment }, 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post(`${base}/:channel/messages`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    // Posting as an agent needs the ability (SHO-417). A call with no person
    // behind it (a service account) stays unscoped, like every other check.
    const denied = await enforceAbility(c, auth.workspaceId, auth.userId, 'agent.channels:send')
    if (denied) return denied
    const body = await readJson(c)
    const projectId = await agentIdentity(auth, body.projectId)
    const limited = await rateLimited(c, `agent:${auth.workspaceId}:${projectId ?? 'ws'}`, CHAT_RATE_LIMITS.agentPost)
    if (limited) return limited
    const conversation = await resolveAgentConversation(auth.workspaceId, c.req.param('channel'), projectId)
    if (!conversation || conversation.kind === 'activity' || conversation.archivedAt) {
      return c.json({ error: { code: 'not_found', message: 'Channel not found or not open to agent posts' } }, 404)
    }
    try {
      const threadRootId = typeof body.threadRootId === 'string' ? body.threadRootId : null
      const agentChain = await postChain(auth.workspaceId, projectId, body, threadRootId)
      const card = body.card === undefined || body.card === null ? null : normalizeCard(body.card)
      if (body.card !== undefined && body.card !== null && !card) {
        return c.json({ error: { code: 'invalid_card', message: 'A status card needs a title' } }, 400)
      }
      const questions = normalizeQuestionDrafts(body.questions)
      // A card is routine by default; agents mark it a decision or alert when it needs a person.
      const kind = normalizeKind(body.kind) ?? (questions.length ? 'decision' : card ? 'status' : null)
      const note = String(body.text ?? '')
      const onBehalfOf = await onBehalfOfBlock(auth.workspaceId, auth.userId)
      const blocks = { ...blocksForKind({ kind, card }), ...(onBehalfOf ? { onBehalfOf } : {}) }
      const result = await postAgentMessage({
        conversationId: conversation.id,
        // Plain `@Name` is resolved at the insert point (`conversation.service.postMessage`).
        text: card ? [cardToMarkdown(card), note.trim()].filter(Boolean).join('\n\n') : note,
        agent: { projectId, name: await agentDisplayName(auth.workspaceId, projectId) },
        threadRootId,
        agentChain,
        // The designer leaves alone a message whose agent asked its own questions.
        blocks: questions.length ? { ...blocks, questionScan: 'explicit' } : blocks,
        attachmentIds: attachmentIdsFrom(body.attachmentIds),
      })
      const rootId = result.row.threadRootId ?? result.row.id
      if (!result.duplicate && (body.owner === true || (!result.row.threadRootId && body.owner !== false))) {
        await setThreadOwner(rootId, { projectId }, agentChain?.runId)
      }
      if (!result.duplicate && questions.length) {
        await attachQuestions({ messageId: result.row.id, drafts: questions, source: 'agent' })
          .catch((err) => console.warn('[AgentChannels] questions failed:', (err as Error).message))
      }
      // Created before dispatch, so a fast reply cannot finish ahead of its task.
      const tasks = body.trackReplies === true && typeof body.sessionId === 'string' && !result.duplicate
        ? await trackedReplies(auth.workspaceId, body.sessionId, result, { conversationId: conversation.id, threadRootId: rootId })
        : []
      void afterMessagePosted(result, { actorUserId: null, origin: 'agent' })
      return c.json({
        message: {
          id: result.message.id,
          conversationId: conversation.id,
          threadRootId: rootId,
          runId: agentChain?.runId ?? null,
          url: `${getFrontendUrl()}/c/${encodeURIComponent(conversation.id)}?thread=${encodeURIComponent(rootId)}`,
          ...(tasks.length ? { tasks } : {}),
        },
        ...(result.mentionWarnings?.length ? { mention_warnings: result.mentionWarnings } : {}),
      }, 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  /** Background tasks for the agents a post hands work to, so the poster can wait for their replies. */
  async function trackedReplies(
    workspaceId: string,
    chatSessionId: string,
    result: any,
    where: { conversationId: string; threadRootId: string },
  ) {
    try {
      const targets = await agentPostTargets(result)
      if (!targets.length) return []
      const agents = await Promise.all(targets.map(async (t) => ({ projectId: t.projectId, name: await agentDisplayName(workspaceId, t.projectId) })))
      return await createReplyTasks(chatSessionId, result.row.id, agents, {
        conversationId: where.conversationId,
        threadRootId: where.threadRootId,
        workspaceId,
      })
    } catch (err) {
      console.warn('[AgentChannels] reply tracking failed:', (err as Error).message)
      return []
    }
  }

  /** An agent edits one of its own messages in place: its text, kind, or status card. */
  router.patch(`${base}/messages/:messageId`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const projectId = await agentIdentity(auth, body.projectId)
    const limited = await rateLimited(c, `agent:${auth.workspaceId}:${projectId ?? 'ws'}`, CHAT_RATE_LIMITS.agentPost)
    if (limited) return limited
    const card = body.card === undefined || body.card === null ? null : normalizeCard(body.card)
    if (body.card !== undefined && body.card !== null && !card) {
      return c.json({ error: { code: 'invalid_card', message: 'A status card needs a title' } }, 400)
    }
    const questions = normalizeQuestionDrafts(body.questions)
    try {
      // An edit never goes through `postMessage`, so `updateAgentMessage` resolves plain `@Name` for it.
      const text = typeof body.text === 'string' ? body.text : undefined
      let message: any
      if (text !== undefined || card || normalizeKind(body.kind)) {
        ;({ message } = await updateAgentMessage({
          messageId: c.req.param('messageId'),
          workspaceId: auth.workspaceId,
          projectId,
          text,
          kind: normalizeKind(body.kind),
          card,
        }))
      }
      if (questions.length) {
        const row = await db.conversationMessage.findUnique({ where: { id: c.req.param('messageId') } })
        const own = row && row.workspaceId === auth.workspaceId && row.authorType === 'agent' && (row.authorAgentRef?.projectId ?? null) === projectId
        if (!own) return c.json({ error: { code: 'forbidden', message: 'Agents can only add questions to their own messages' } }, 403)
        await attachQuestions({ messageId: row.id, drafts: questions, source: 'agent' })
        message ??= row
      }
      if (!message) return c.json({ error: { code: 'empty', message: 'Pass text, card, kind or questions to change' } }, 400)
      return c.json({ message: { id: message.id, conversationId: message.conversationId } })
    } catch (err) {
      if (err instanceof AgentMessageError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
      return errorResponse(c, err)
    }
  })

  /** The value a person entered for one of this agent's `secret` questions. */
  router.get(`${base}/messages/:messageId/questions/:questionId/secret`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const projectId = await agentIdentity(auth, c.req.query('projectId'))
    try {
      const secret = await readQuestionSecret({
        workspaceId: auth.workspaceId,
        messageId: c.req.param('messageId'),
        questionId: c.req.param('questionId'),
        projectId,
      })
      return c.json(secret)
    } catch (err) {
      if (err instanceof AgentMessageError) return c.json({ error: { code: err.code, message: err.message } }, err.status)
      return errorResponse(c, err)
    }
  })

  router.post(`${base}/:channel/members`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const projectId = await agentIdentity(auth, body.projectId)
    const users = Array.isArray(body.users) ? body.users.map(String) : typeof body.user === 'string' ? [body.user] : []
    if (!users.length) return c.json({ error: { code: 'invalid_input', message: 'users (emails or user ids) is required' } }, 400)
    const conversation = await resolveAgentConversation(auth.workspaceId, c.req.param('channel'), projectId)
    if (!conversation) return c.json({ error: { code: 'not_found', message: 'Channel not found or not visible to this agent' } }, 404)
    try {
      const { addUserMembersAsAgent } = await import('../services/conversation.service')
      const added = await addUserMembersAsAgent(conversation, users.slice(0, 50), { projectId })
      return c.json({ added, channel: { id: conversation.id, name: conversation.name } })
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  router.post(`${base}/dm`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const projectId = await agentIdentity(auth, body.projectId)
    const limited = await rateLimited(c, `agent:${auth.workspaceId}:${projectId ?? 'ws'}`, CHAT_RATE_LIMITS.agentPost)
      ?? await rateLimited(c, `agent-dm:${auth.workspaceId}:${projectId ?? 'ws'}`, CHAT_RATE_LIMITS.dmOpen)
    if (limited) return limited
    const who = String(body.user ?? '').trim()
    if (!who) return c.json({ error: { code: 'invalid_input', message: 'user is required' } }, 400)
    const member = await db.member.findFirst({
      where: { workspaceId: auth.workspaceId, projectId: null, OR: [{ userId: who }, { user: { email: who.toLowerCase() } }] },
      select: { userId: true, user: { select: { name: true, email: true } } },
    })
    if (!member) return c.json({ error: { code: 'not_found', message: 'No workspace member matches that user' } }, 404)
    try {
      const onBehalfOfUserId = typeof body.onBehalfOfUserId === 'string' ? body.onBehalfOfUserId.trim() : ''
      if (!onBehalfOfUserId || onBehalfOfUserId === member.userId) {
        // An agent writing to a person lands in that person's chat with the
        // agent — a project chat (a workspace chat for the workspace agent) —
        // and pushes a notification (SHO-412).
        const { deliverAgentDirectMessage } = await import('../services/agent-chat.service')
        const delivered = await deliverAgentDirectMessage({
          workspaceId: auth.workspaceId,
          userId: member.userId,
          projectId,
          text: String(body.text ?? ''),
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
        })
        return c.json({
          message: {
            id: delivered.messageId,
            conversationId: delivered.chatSessionId,
            url: projectId
              ? `${getFrontendUrl()}/project-chat/${encodeURIComponent(projectId)}?chatSessionId=${encodeURIComponent(delivered.chatSessionId)}`
              : `${getFrontendUrl()}/agent?chatSessionId=${encodeURIComponent(delivered.chatSessionId)}`,
          },
        }, 201)
      }

      const requester = await db.member.findFirst({
        where: { workspaceId: auth.workspaceId, projectId: null, userId: onBehalfOfUserId },
        select: { userId: true, user: { select: { name: true, email: true } } },
      })
      if (!requester) {
        return c.json({ error: { code: 'not_found', message: 'The requester is not a member of this workspace' } }, 404)
      }
      const conversation = await openDirectConversation(auth.workspaceId, requester.userId, [member.userId])
      const onBehalfOf = {
        userId: requester.userId,
        name: requester.user.name || requester.user.email,
      }
      const result = await postAgentMessage({
        conversationId: conversation.id,
        // Plain `@Name` is resolved at the insert point (`conversation.service.postMessage`).
        text: String(body.text ?? ''),
        agent: { projectId, name: await agentDisplayName(auth.workspaceId, projectId) },
        agentChain: await postChain(auth.workspaceId, projectId, body, null),
        blocks: { onBehalfOf },
      })
      void afterMessagePosted(result, { actorUserId: null, origin: 'agent' })
      return c.json({
        message: {
          id: result.message.id,
          conversationId: conversation.id,
          url: `${getFrontendUrl()}/c/${encodeURIComponent(conversation.id)}`,
        },
      }, 201)
    } catch (err) {
      return errorResponse(c, err)
    }
  })

  // ─── Running agents ──────────────────────────────────────────────────────
  // The workspace agent sees and stops agent runs for the person who asked,
  // with exactly the rights that person has over the Stop button.

  /** The person behind the call, or a 403 when the caller is not the workspace agent or carries no signed requester. */
  async function stopRequester(c: any, auth: AgentChannelAuthContext, claimedProjectId: unknown): Promise<string | Response> {
    const projectCaller = typeof auth.projectId === 'string'
      || (auth.projectId === undefined && typeof claimedProjectId === 'string' && !!claimedProjectId)
    if (projectCaller) {
      return c.json({ error: { code: 'workspace_agent_only', message: 'Only the workspace agent can see and stop other agents' } }, 403)
    }
    // A cross-workspace call's ticket is signed for the caller's Personal
    // workspace, so it cannot verify against this one (SHO-493). The
    // authorizer already verified it there and put the person in the
    // allowance; the per-conversation `loadAccess` limits below still apply.
    if (auth.crossWorkspaceRequesterId) return auth.crossWorkspaceRequesterId
    const ticket = await verifyRequesterTicketInWorkspace(c.req.header(REQUESTER_TICKET_HEADER), auth.workspaceId).catch(() => null)
    if (!ticket) {
      return c.json({ error: { code: 'requester_required', message: 'A signed requester is required to see or stop agents' } }, 403)
    }
    return ticket.userId
  }

  type Access = Awaited<ReturnType<typeof loadAccess>>

  async function accessOrNull(conversationId: string, userId: string, cache: Map<string, Access | null>): Promise<Access | null> {
    if (!cache.has(conversationId)) cache.set(conversationId, await loadAccess(conversationId, userId).catch(() => null))
    return cache.get(conversationId) ?? null
  }

  /** A channel (name or id) the requester can read. */
  async function requesterConversation(workspaceId: string, ref: string, userId: string, cache: Map<string, Access | null>) {
    const key = ref.replace(/^#/, '')
    const byId = await db.conversation.findUnique({ where: { id: key } }).catch(() => null)
    const conversation = byId && byId.workspaceId === workspaceId
      ? byId
      : await db.conversation.findFirst({ where: { workspaceId, slug: key.toLowerCase() } })
    if (!conversation) return null
    const access = await accessOrNull(conversation.id, userId, cache)
    return access ? { conversation, access } : null
  }

  const RUN_NOT_VISIBLE = { error: { code: 'not_found', message: 'Channel not found or not visible to the person who asked' } }
  const inThread = (threadRootId: string) => ({ OR: [{ threadRootId }, { id: threadRootId }] })
  const optionalString = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

  /**
   * One run, as `GET running-agents`, `agent_runs_list` and the agent tools see
   * it. `state` says whether it is working, parked on a tool, or still in line.
   */
  async function runView(
    row: any,
    access: Access,
    /** Pre-resolved queue state, so a list does not ask once per row (SHO-277). */
    knownSlot?: { state: 'running' | 'queued' | 'waiting'; position: number | null } | null,
  ) {
    const queuedAt = (row.blocks as { queued?: { since?: string } } | null | undefined)?.queued?.since ?? null
    const slot = knownSlot !== undefined
      ? knownSlot
      : await agentReplySlotState(row.workspaceId, row.id).catch(() => null)
    const waiting = slot?.state === 'waiting'
    const queued = !!queuedAt || slot?.state === 'queued'
    return {
      messageId: row.id,
      agent: row.authorAgentRef?.name ?? 'Agent',
      projectId: row.authorAgentRef?.projectId ?? null,
      channel: { id: row.conversationId, name: row.conversation?.name ?? null, kind: row.conversation?.kind ?? null },
      threadRootId: row.threadRootId ?? null,
      startedAt: row.createdAt,
      preview: String(row.text ?? '').trim().slice(-200),
      canStop: access.role !== 'viewer',
      state: queued ? 'queued' : waiting ? 'waiting' : 'running',
      position: queued ? slot?.position ?? null : null,
      queuedAt: queuedAt ?? (queued ? row.createdAt : null),
    }
  }

  router.get(`${base}/running-agents`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const userId = await stopRequester(c, auth, c.req.query('projectId'))
    if (userId instanceof Response) return userId
    const cache = new Map<string, Access | null>()
    const channel = optionalString(c.req.query('channel'))
    const threadRootId = optionalString(c.req.query('threadRootId'))
    const sessionId = optionalString(c.req.query('sessionId'))
    let conversationId: string | undefined
    if (channel) {
      const target = await requesterConversation(auth.workspaceId, channel, userId, cache)
      if (!target) return c.json(RUN_NOT_VISIBLE, 404)
      conversationId = target.conversation.id
    }
    const rows = await db.conversationMessage.findMany({
      where: {
        workspaceId: auth.workspaceId,
        authorType: 'agent',
        agentStatus: 'running',
        deletedAt: null,
        ...(conversationId ? { conversationId } : {}),
        ...(threadRootId ? inThread(threadRootId) : {}),
      },
      include: { conversation: { select: { name: true, kind: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    })
    // One queue read for the whole page instead of one per row (SHO-277).
    const slots = await agentReplySlotStates(auth.workspaceId, rows.map((row: any) => row.id))
      .catch(() => new Map())
    const runs = []
    for (const row of rows) {
      if (sessionId && row.agentSessionId === sessionId) continue
      const access = await accessOrNull(row.conversationId, userId, cache)
      if (access) runs.push(await runView(row, access, slots.get(row.id) ?? null))
      if (runs.length >= 50) break
    }
    // The pause is part of the answer: a wake that finds nothing to do still
    // needs to know why nothing starts (SHO-118).
    const { readWorkspacePause } = await import('../services/workspace-pause.service')
    return c.json({ runs, paused: await readWorkspacePause(auth.workspaceId) })
  })

  /** Stop one agent reply (`messageId`), every agent in a thread (`channel` + `threadRootId`), or every lane in the workspace (`scope: 'workspace'`,  which also pauses automatic starts until `resume: true`). */
  router.post(`${base}/running-agents/stop`, async (c) => {
    const auth = await config.authorize(c)
    if (auth instanceof Response) return auth
    const body = await readJson(c)
    const userId = await stopRequester(c, auth, body.projectId)
    if (userId instanceof Response) return userId
    const cache = new Map<string, Access | null>()
    const messageId = optionalString(body.messageId)
    const channel = optionalString(body.channel)
    const threadRootId = optionalString(body.threadRootId)
    const sessionId = optionalString(body.sessionId)
    const scope = optionalString(body.scope)
    const resume = body.resume === true
    const include = { conversation: { select: { name: true, kind: true } } }

    if (scope === 'workspace') {
      const { readWorkspacePause, setWorkspacePause, resumeWorkspaceAgents } = await import('../services/workspace-pause.service')
      if (resume) {
        await resumeWorkspaceAgents(auth.workspaceId)
        return c.json({ paused: null, stopped: [], skipped: [], resumed: true })
      }
      await setWorkspacePause(auth.workspaceId, {
        at: new Date().toISOString(),
        by: userId,
        ...(optionalString(body.reason) ? { reason: optionalString(body.reason)! } : {}),
      })
      const running = await db.conversationMessage.findMany({
        where: { workspaceId: auth.workspaceId, authorType: 'agent', agentStatus: 'running', deletedAt: null },
        include,
        take: 200,
      })
      const stopped: Awaited<ReturnType<typeof runView>>[] = []
      const skipped: Array<{ messageId: string; reason: 'not_running' | 'self' | 'not_visible' }> = []
      for (const row of running) {
        const access = await accessOrNull(row.conversationId, userId, cache)
        if (!access) {
          skipped.push({ messageId: row.id, reason: 'not_visible' })
          continue
        }
        if (access.role === 'viewer') {
          skipped.push({ messageId: row.id, reason: 'not_visible' })
          continue
        }
        if (sessionId && row.agentSessionId === sessionId) {
          skipped.push({ messageId: row.id, reason: 'self' })
          continue
        }
        await stopAgentReply(row, userId)
        stopped.push(await runView(row, access))
      }
      return c.json({ paused: await readWorkspacePause(auth.workspaceId), stopped, skipped, resumed: false })
    }

    let rows: any[]
    if (messageId) {
      const row = await db.conversationMessage.findUnique({ where: { id: messageId }, include })
      const access = row && row.workspaceId === auth.workspaceId && row.authorType === 'agent'
        ? await accessOrNull(row.conversationId, userId, cache)
        : null
      if (!access) return c.json({ error: { code: 'not_found', message: 'Agent reply not found' } }, 404)
      if (access.role === 'viewer') return c.json({ error: { code: 'forbidden', message: 'Viewers cannot stop agents' } }, 403)
      rows = [row]
    } else if (channel && threadRootId) {
      const target = await requesterConversation(auth.workspaceId, channel, userId, cache)
      if (!target) return c.json(RUN_NOT_VISIBLE, 404)
      if (target.access.role === 'viewer') return c.json({ error: { code: 'forbidden', message: 'Viewers cannot stop agents' } }, 403)
      rows = await db.conversationMessage.findMany({
        where: { conversationId: target.conversation.id, authorType: 'agent', agentStatus: 'running', deletedAt: null, ...inThread(threadRootId) },
        include,
        take: 50,
      })
    } else {
      return c.json({ error: { code: 'invalid_input', message: 'Pass messageId, or channel and threadRootId' } }, 400)
    }
    const stopped: Awaited<ReturnType<typeof runView>>[] = []
    const skipped: Array<{ messageId: string; reason: 'not_running' | 'self' }> = []
    for (const row of rows) {
      if (row.agentStatus !== 'running') {
        skipped.push({ messageId: row.id, reason: 'not_running' })
        continue
      }
      if (sessionId && row.agentSessionId === sessionId) {
        skipped.push({ messageId: row.id, reason: 'self' })
        continue
      }
      const access = await accessOrNull(row.conversationId, userId, cache)
      if (!access) continue
      await stopAgentReply(row, userId)
      stopped.push(await runView(row, access))
    }
    return c.json({ stopped, skipped })
  })

  return router
}
