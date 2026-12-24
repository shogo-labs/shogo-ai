// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Voice / EZ Mode Routes
 *
 * Endpoints that back the "EZ Mode" overlay (voice + text
 * translator). Mounted under `/api`:
 *
 *   - GET  /api/voice/signed-url
 *       → short-lived ElevenLabs signed URL for the browser convai
 *         session (voice modality).
 *
 *   - POST /api/voice/translator/chat/:chatSessionId
 *       → streaming AI SDK chat route that serves the same translator
 *         persona for the text modality AND persists every user /
 *         assistant UIMessage as a `ChatMessage` row tagged
 *         `agent="voice"`. Rows are keyed by `UIMessage.id` so retries
 *         / resumes upsert cleanly.
 *
 *   - POST /api/voice/transcript/:chatSessionId
 *       → records a single voice-mode transcript entry (user speech,
 *         agent speech, or agent-activity narration) as a `ChatMessage`
 *         row with `agent="voice"`. Called by the client whenever the
 *         voice SDK / ChatBridge surfaces an event.
 *
 * All endpoints require an authenticated user. Session-scoped endpoints
 * additionally verify that the user is a member of the workspace that
 * owns the `ChatSession`. `ELEVENLABS_API_KEY` never leaves the server;
 * the browser only ever sees a short-lived signed URL.
 *
 * Persistence rationale
 * ---------------------
 * EZ Mode's thread is stored in the same `chat_messages` table as
 * the technical agent's thread, discriminated by a `agent` column
 * (`"technical"` | `"voice"`). The two threads share one `ChatSession`
 * per chat tab but never leak into each other's reads:
 *
 *   - Tech-thread callers filter `agent: 'technical'`.
 *   - EZ Mode filters `agent: 'voice'`.
 *
 * The `parts` column on voice rows carries a tiny JSON envelope that
 * discriminates sub-kinds and preserves AI-SDK UIMessage parts for text
 * messages:
 *
 *   { kind: 'shogo-text',      uiParts: [...] }   // AI-SDK text turn
 *   { kind: 'voice' }                              // spoken turn (user/agent)
 *   { kind: 'agent-activity' }                     // narration mirror
 *   { kind: 'agent-reply' }                        // technical agent final reply mirror
 *
 * The client is read-only on `chat_messages` — it hydrates via the
 * generated `/api/chat-messages` route (filtered to
 * `agent=voice&sessionId=...`) and relies on these endpoints for all
 * writes.
 */

import { Hono } from 'hono'
import {
  streamText,
  generateText,
  convertToModelMessages,
  type ModelMessage,
  type UIMessage,
} from 'ai'
import { stripOrphanToolParts } from '../lib/strip-orphan-tool-parts'
import { resolveLanguageModel, DEFAULT_ASSISTANT_MODEL } from '../lib/resolve-language-model'
import { ElevenLabsClient } from '@shogo-ai/sdk/voice'
import { AUTO_MODEL_ID } from '@shogo/model-catalog'
import {
  TRANSLATOR_SYSTEM_PROMPT,
  TRANSLATOR_AI_SDK_TOOLS,
  TRANSLATOR_LIVE_CONVERSATION_PROMPT,
  TRANSLATOR_LIVE_DELEGATION_SUFFIX,
} from '@shogo/agent-runtime/src/voice-mode/translator-persona'
import { generateProxyToken } from '../lib/ai-proxy-token'
import { resolveApiBaseUrl } from '../lib/internal-proxy-config'
import { resolveAutoTierModel } from '../lib/runtime/agent-model-defaults'
import { prisma } from '../lib/prisma'
import { loadAccess } from '../lib/authz'
import { apiKeyOrSession, authorizeProject, type AuthContext } from '../middleware/auth'
import {
  DEFAULT_PROJECT_AGENT_VOICE_ID as DEFAULT_PROJECT_VOICE_ID,
  resolveShogoElevenLabsClient,
} from './voice-media'
import { resolveVoiceContext, composeVoiceSystemPrompt } from '../lib/voice-context'
import { resolveShogoTwilioClient, verifyTwilioSignature } from '../lib/twilio'
import { createLiveWebRtcSession } from '../lib/live-webrtc'
import { DEFAULT_OPENAI_LIVE_MODEL, type LiveSessionStart } from '../lib/live-session'
import { createLiveSessionTicket } from '../lib/live-session-ticket'
import { resolveEzModeVoiceProvider } from '../lib/ez-mode-voice-provider'
import { DEFAULT_EZ_MODE_GEMINI_MODEL } from '../lib/ez-mode-gemini'
import {
  getUsdBalance,
  resolvePlanIdForWorkspace,
  calculateVoiceNumberCost,
  calculateVoiceMinuteCost,
} from '../lib/voice-cost'
import { consumeUsage } from '../services/billing.service'
import { SHOGO_FEE_PERCENT, splitUsageCost } from '../lib/usage-cost'
import {
  recordCallUsage,
  verifyElevenLabsSignature,
} from '../lib/voice-meter'
import type { Context as HonoContext } from 'hono'

/**
 * Normalize a Date to the first UTC instant of its month — the
 * watermark written to `VoiceProjectConfig.monthlyRateDebitedFor` so
 * the monthly rebiller can tell whether the current period is already
 * paid for.
 */
function startOfMonthUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0))
}

/**
 * Resolve an auth context member id for metering. We use the user id
 * as the member id for API-key callers (their member row may not
 * match 1:1 with the workspace the key is scoped to, so user id is
 * the most stable key). For session callers we also use user id for
 * consistency. `consumeUsage` doesn't care about the shape of this
 * string beyond it being stable.
 *
 * Runtime-token callers carry a real project-owner userId stamped by
 * `authMiddleware` (see `lib/runtime-token.md` §3), so no special
 * normalization is needed here — their usage attributes to the
 * project owner.
 */
function auditMemberId(c: HonoContext): string {
  const auth = c.get('auth')
  return auth?.userId ?? 'voice-system'
}

const TRANSLATOR_MODEL_ID =
  process.env.SHOGO_VOICE_TRANSLATOR_MODEL || DEFAULT_ASSISTANT_MODEL

/**
 * Resolve the translator LLM via the shared multi-provider resolver
 * (`lib/resolve-language-model.ts`), which routes Anthropic models through the
 * proxy's `/ai/anthropic/v1` endpoint and custom OpenAI-compatible models
 * (e.g. Hoshi) through `/ai/v1`, with a direct `ANTHROPIC_API_KEY` local-dev
 * fallback. Returns `null` when no transport is configured.
 *
 * `proxy` is the chat session's own project/workspace token, so the translator
 * turn is metered to the workspace that owns the session instead of spending
 * the server's token on the caller's messages (SHO-725).
 */
function resolveTranslatorModel(proxy?: { url: string; token: string }) {
  return resolveLanguageModel(TRANSLATOR_MODEL_ID, proxy ? { proxy } : undefined)?.model ?? null
}

function resolveElevenLabsClient(): { client: ElevenLabsClient; agentId: string } | { error: string } {
  const apiKey = process.env.ELEVENLABS_API_KEY
  if (!apiKey) {
    return {
      error:
        'ELEVENLABS_API_KEY is not configured. Voice mode is unavailable until the server sets this env var.',
    }
  }
  const agentId = process.env.ELEVENLABS_VOICE_MODE_AGENT_ID
  if (!agentId) {
    return {
      error:
        'ELEVENLABS_VOICE_MODE_AGENT_ID is not configured. Run the create-voice-mode-agent script and set this env var.',
    }
  }
  return { client: new ElevenLabsClient({ apiKey }), agentId }
}

/**
 * Resolve Shogo's pooled ElevenLabs client for Mode B agent + phone
 * operations. Unlike `resolveElevenLabsClient` this does NOT require a
 * shared-agent id — per-project agents are lazily provisioned.
 *
 * Exported so Phase 3/4/5 handlers (provision-number, outbound,
 * webhooks) can reuse the same construction.
 */
/**
 * Resolve Shogo's pooled ElevenLabs client for Mode B agent + phone
 * operations. Unlike `resolveElevenLabsClient` this does NOT require a
 * shared-agent id — per-project agents are lazily provisioned.
 *
 * Defined in `voice-media.ts` (where the hosted media routes live) so there
 * is one implementation; re-exported here for the Phase 3/4/5 handlers
 * (provision-number, outbound, webhooks) that already import it.
 */
export { resolveShogoElevenLabsClient }

// Voice id used by the auto-provisioned per-project agent. Shared with the
// hosted media routes so a project's default voice means the same thing
// everywhere.
const DEFAULT_PROJECT_AGENT_VOICE_ID = DEFAULT_PROJECT_VOICE_ID

// New project agents start on Eleven v4 Turbo: current-generation, ~100 ms,
// accepted by convai, and understands audio tags. Override per deployment
// with `ELEVENLABS_DEFAULT_TTS_MODEL`.
const DEFAULT_PROJECT_AGENT_TTS_MODEL =
  process.env.ELEVENLABS_DEFAULT_TTS_MODEL || 'eleven_v4_turbo'

const DEFAULT_PROJECT_AGENT_SYSTEM_PROMPT = `You are the Shogo Voice assistant for this project. You help the user by speaking conversationally, answering questions about the project, and relaying requests to the technical agent via tool calls. Be concise — voice output is slow, so prefer short sentences and avoid reading long lists aloud.`

const DEFAULT_PROJECT_AGENT_FIRST_MESSAGE =
  "Hey, I'm your project voice agent. How can I help?"

/**
 * Lazily provision (or return) the ElevenLabs agent bound to `projectId`.
 * Writes the resulting agent id to `VoiceProjectConfig.elevenlabsAgentId`
 * so subsequent calls reuse the same agent without hitting EL's
 * agent-create endpoint.
 *
 * Safe under races: a second caller that lands between the first
 * caller's `findUnique` and `upsert` will simply overwrite the agent
 * id with its own newly-created agent id, leaking at most one EL agent
 * per collision (acceptable trade-off — agents are cheap to create).
 */
export async function ensureProjectElevenLabsAgent(params: {
  projectId: string
  workspaceId: string
  client: ElevenLabsClient
}): Promise<string> {
  const existing = await prisma.voiceProjectConfig.findUnique({
    where: { projectId: params.projectId },
    select: { elevenlabsAgentId: true },
  })
  if (existing?.elevenlabsAgentId) return existing.elevenlabsAgentId

  const agentId = await params.client.createAgent({
    displayName: `shogo-project-${params.projectId.slice(0, 8)}`,
    characterName: 'Shogo',
    voiceId: DEFAULT_PROJECT_AGENT_VOICE_ID,
    ttsModelId: DEFAULT_PROJECT_AGENT_TTS_MODEL,
    systemPrompt: DEFAULT_PROJECT_AGENT_SYSTEM_PROMPT,
    firstMessage: DEFAULT_PROJECT_AGENT_FIRST_MESSAGE,
    memoryBlock: null,
    language: 'en',
  })

  await prisma.voiceProjectConfig.upsert({
    where: { projectId: params.projectId },
    create: {
      projectId: params.projectId,
      workspaceId: params.workspaceId,
      elevenlabsAgentId: agentId,
    },
    update: { elevenlabsAgentId: agentId },
  })

  return agentId
}

/**
 * Handler for `GET /api/voice/signed-url?projectId=...&agentName=...`.
 *
 * Resolves the requested named agent on the project (default: the
 * `default` agent), lazily provisions an EL agent id if the row has
 * a `voiceId` but no agent yet, then mints a signed URL using
 * Shogo's pooled EL API key. The browser connects directly to EL via
 * the signed URL — Shogo never proxies convai media.
 *
 * `agentName` is optional. When omitted, falls back to the project's
 * `default` agent in `project_agents`; pre-migration projects fall
 * through to the legacy `voice_project_configs.elevenlabsAgentId`
 * column via {@link ensureProjectElevenLabsAgent}.
 */
async function projectSignedUrlHandler(
  c: import('hono').Context,
  params: { projectId: string; workspaceId: string },
) {
  const resolved = resolveShogoElevenLabsClient()
  if ('error' in resolved) {
    return c.json({ error: resolved.error }, 503)
  }

  // Lazy import to avoid a tight circular at module-eval time —
  // `projectAgent.service.ts` imports `ensureProjectElevenLabsAgent`
  // from this file, so any top-level import here would cycle.
  const { resolveVoiceAgentForSignedUrl, listProjectAgentNames } = await import(
    '../services/projectAgent.service'
  )

  const requestedName = c.req.query('agentName')

  try {
    const resolvedAgent = await resolveVoiceAgentForSignedUrl({
      projectId: params.projectId,
      workspaceId: params.workspaceId,
      agentName: requestedName,
      client: resolved.client,
    })
    if (!resolvedAgent) {
      const knownAgents = await listProjectAgentNames(params.projectId)
      return c.json(
        {
          error: `Voice agent '${requestedName}' is not configured for this project. Run \`shogo deploy\` to provision it.`,
          knownAgents,
        },
        404,
      )
    }
    const signedUrl = await resolved.client.getSignedUrl(resolvedAgent.agentId)
    return c.json({
      signedUrl,
      agentId: resolvedAgent.agentId,
      agentName: resolvedAgent.agentName,
    })
  } catch (err: any) {
    console.error(
      '[Voice] project signed-url failed:',
      err?.message || err,
    )
    return c.json(
      {
        error: 'Failed to mint signed URL',
        detail: err?.message ?? String(err),
      },
      502,
    )
  }
}

// ---------------------------------------------------------------------
// Shogo persistence helpers
// ---------------------------------------------------------------------

type ShogoPartsEnvelope =
  | { kind: 'shogo-text'; uiParts: unknown[] }
  | { kind: 'voice' }
  | { kind: 'agent-activity' }
  | { kind: 'agent-reply' }

type AuthzResult =
  | {
      ok: true
      /**
       * Who pays for model calls the session triggers: the owning project when
       * the session has one, else the session's workspace (see
       * `resolveChatSessionProject`).
       */
      projectId: string | null
      workspaceId: string
    }
  | { ok: false; status: 404 | 403; message: string }

/**
 * Verify the authenticated user has access to the chat session: read
 * access to the owning project, else workspace membership. Returns `{ok:true}` or
 * an error response payload.
 *
 * Runtime-token callers (`via === 'runtimeToken'`) are rejected
 * explicitly: the translator overlay is a per-end-user resource, but
 * runtime tokens are project-scoped capabilities with no end-user
 * identity. The `via`-based check (not a userId-shape check) is the
 * canonical pattern — `authMiddleware` now stamps a real project-owner
 * userId for runtime callers, so string-prefix checks would silently
 * miss. See `apps/api/src/lib/runtime-token.md §7`.
 */
async function authorizeChatSession(
  chatSessionId: string,
  userId: string,
  via: AuthContext['via'] | undefined,
): Promise<AuthzResult> {
  if (via === 'runtimeToken') {
    return {
      ok: false,
      status: 403,
      message: 'Chat session access requires a user session; runtime tokens are project-scoped',
    }
  }
  const session = await prisma.chatSession.findUnique({
    where: { id: chatSessionId },
    select: {
      id: true,
      workspaceId: true,
      project: { select: { id: true, workspaceId: true } },
    },
  })
  if (!session) {
    return { ok: false, status: 404, message: 'Chat session not found' }
  }
  // Workspace chat sessions may be pinned to a project via `contextId` while
  // retaining their explicit workspace relation. The project relation is not
  // reliable for every local SQLite database created before that relation was
  // added, so use the session workspace as the authorization fallback.
  const workspaceId = session.project?.workspaceId ?? session.workspaceId
  if (!workspaceId) {
    return {
      ok: false,
      status: 403,
      message: 'Chat session is not accessible to this user',
    }
  }
  const access = await loadAccess(
    { userId, via: 'session' },
    session.project ? { projectId: session.project.id } : { workspaceId },
  )
  if (!access.permissions.has(session.project ? 'project:read' : 'workspace:read')) {
    return {
      ok: false,
      status: 403,
      message: 'Chat session is not accessible to this user',
    }
  }
  return { ok: true, projectId: session.project?.id ?? null, workspaceId }
}

/**
 * The project a chat session belongs to. Workspace sessions may carry the
 * project only as `contextId` (see `authorizeChatSession`).
 */
async function resolveChatSessionProject(
  chatSessionId: string,
): Promise<{ id: string; workspaceId: string } | null> {
  const session = await prisma.chatSession.findUnique({
    where: { id: chatSessionId },
    select: {
      contextId: true,
      contextType: true,
      project: { select: { id: true, workspaceId: true } },
    },
  })
  if (session?.project) return session.project
  if (session?.contextType === 'workspace' && session.contextId) {
    return prisma.project.findUnique({
      where: { id: session.contextId },
      select: { id: true, workspaceId: true },
    })
  }
  return null
}

/** Voice context for GPT-Live prompts; an empty block if the runtime is unreachable. */
async function resolveVoiceContextSafe(projectId: string, signal: AbortSignal): Promise<string> {
  try {
    return await resolveVoiceContext({ projectId, signal })
  } catch (err: any) {
    console.warn(
      '[Voice] live: resolveVoiceContext failed, falling back to bare persona:',
      err?.message || err,
    )
    return ''
  }
}

/** Extract the plain-text content of a UIMessage by concatenating its `text` parts. */
function uiMessageText(m: UIMessage): string {
  const parts = (m as any).parts
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p: any) => p && p.type === 'text')
    .map((p: any) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
}

/**
 * Upsert a Shogo text (AI-SDK) turn as a `ChatMessage` row. Keyed by
 * `UIMessage.id` so a retry of the same stream is idempotent.
 */
async function upsertShogoTextMessage(params: {
  chatSessionId: string
  uiMessage: UIMessage
  /** The signed-in person; stamped on their own prompts so they stay attributable. */
  userId?: string | null
}): Promise<void> {
  const { chatSessionId, uiMessage, userId } = params
  const content = uiMessageText(uiMessage)
  const envelope: ShogoPartsEnvelope = {
    kind: 'shogo-text',
    uiParts: (uiMessage as any).parts ?? [],
  }
  const partsJson = JSON.stringify(envelope)
  const role = (uiMessage.role === 'assistant' ? 'assistant' : 'user') as
    | 'assistant'
    | 'user'
  const id =
    typeof uiMessage.id === 'string' && uiMessage.id
      ? uiMessage.id
      : undefined

  try {
    const authorUserId = role === 'user' ? userId ?? null : null
    if (id) {
      await prisma.chatMessage.upsert({
        where: { id },
        create: {
          id,
          sessionId: chatSessionId,
          role,
          content,
          parts: partsJson,
          agent: 'voice',
          authorUserId,
        },
        update: {
          content,
          parts: partsJson,
        },
      })
    } else {
      await prisma.chatMessage.create({
        data: {
          sessionId: chatSessionId,
          role,
          content,
          parts: partsJson,
          agent: 'voice',
          authorUserId,
        },
      })
    }
  } catch (err: any) {
    console.error(
      '[Voice] failed to persist Shogo text message:',
      err?.message || err,
    )
  }
}

export function voiceRoutes() {
  const router = new Hono()

  // Dual-mode auth on every voice/* route — accepts either a Shogo API
  // key (Authorization: Bearer shogo_sk_*) or a Better Auth session
  // cookie. Returns 401 on neither. Webhook routes (EL post-call +
  // Twilio status callback) opt out — they use their provider's
  // signature-based auth and must be reachable from the public
  // internet without a Shogo key.
  router.use('/voice/*', async (c, next) => {
    const url = new URL(c.req.url)
    const path = url.pathname
    // Strip mount prefix ("/api") if present.
    const relative = path.replace(/^\/api/, '')
    if (
      relative === '/voice/elevenlabs/webhook' ||
      relative.startsWith('/voice/twilio/status/')
    ) {
      return next()
    }
    return apiKeyOrSession(c, next)
  })

  /**
   * GET /voice/signed-url — mint a short-lived ElevenLabs signed URL.
   *
   * Optional `?projectId=<uuid>` selects a per-project EL agent
   * (auto-provisioned on first use, see Phase 2). Without `projectId`,
   * falls back to the shared EZ Mode translator agent identified by
   * `ELEVENLABS_VOICE_MODE_AGENT_ID` — used by the in-app overlay for
   * backwards compatibility.
   */
  router.get('/voice/signed-url', async (c) => {
    const projectId = c.req.query('projectId')
    const chatSessionId = c.req.query('chatSessionId')

    if (projectId) {
      const authz = await authorizeProject(c, projectId, 'project:update')
      if (!authz.ok) {
        return c.json(
          { error: { code: authz.code, message: authz.message } },
          authz.status,
        )
      }
      // Phase 2 replaces this stub with lazy agent provisioning.
      return projectSignedUrlHandler(c, {
        projectId: authz.projectId,
        workspaceId: authz.workspaceId,
      })
    }

    // Shared-agent fallback (no projectId): per runtime-token.md §5,
    // runtime-token callers are refused here. Pre-v1 this was an
    // implicit side-effect of the auth middleware requiring a
    // projectId to mint `via: 'runtimeToken'`; v1 self-identifying
    // tokens removed that implicit gate, so we reject explicitly.
    // Pattern matches the translator route (§7). Runtime tokens are
    // project-scoped capabilities; shared-agent paths are either
    // user-scoped (overlay) or anonymous.
    const auth = c.get('auth')
    if (auth?.via === 'runtimeToken') {
      return c.json(
        {
          error: {
            code: 'forbidden',
            message:
              'runtime-token cannot reach the shared voice agent; pass ?projectId= to use the project-scoped agent',
          },
        },
        403,
      )
    }

    const resolved = resolveElevenLabsClient()
    if ('error' in resolved) {
      return c.json({ error: resolved.error }, 503)
    }

    // If the caller passed `?chatSessionId=`, authorize them against
    // it, look up the owning project, and resolve a per-session
    // prompt override (persona + project metadata + MEMORY.md +
    // USER.md). The override is best-effort — any failure falls back
    // to the bare agent default, which is the same pre-context
    // behavior we shipped originally.
    let agentPromptOverride: string | undefined
    if (chatSessionId && auth?.userId) {
      const authz = await authorizeChatSession(
        chatSessionId,
        auth.userId,
        auth.via,
      )
      if (!authz.ok) {
        return c.json({ error: authz.message }, authz.status)
      }
      try {
        const session = await prisma.chatSession.findUnique({
          where: { id: chatSessionId },
          select: { project: { select: { id: true } } },
        })
        const sessionProjectId = session?.project?.id
        if (sessionProjectId) {
          const contextBlock = await resolveVoiceContext({
            projectId: sessionProjectId,
            signal: c.req.raw.signal,
          })
          agentPromptOverride = composeVoiceSystemPrompt(
            TRANSLATOR_SYSTEM_PROMPT,
            contextBlock,
          )
        }
      } catch (err: any) {
        // Never block voice on context resolution — log and proceed.
        console.warn(
          '[Voice] resolveVoiceContext failed for chatSessionId',
          chatSessionId,
          err?.message || err,
        )
      }
    }

    try {
      const signedUrl = await resolved.client.getSignedUrl(resolved.agentId)
      return c.json({
        signedUrl,
        ...(agentPromptOverride ? { agentPromptOverride } : {}),
      })
    } catch (err: any) {
      console.error('[Voice] getSignedUrl failed:', err?.message || err)
      return c.json(
        { error: 'Failed to mint signed URL', detail: err?.message ?? String(err) },
        502,
      )
    }
  })

  /**
   * POST /voice/live/session/:chatSessionId
   *
   * Browser EZ Mode entry point for a live voice session. The browser supplies
   * only its SDP offer (GPT-Live) or nothing at all (Gemini Live); the
   * conversation prompt and model are composed server-side from the
   * authenticated chat session.
   *
   * The session uses client delegation: the live model runs the spoken
   * conversation only, and the browser answers each delegation through
   * `POST /voice/live/delegate/:chatSessionId`. Responses delegation is not
   * used because the provider runs that backend itself, which limits it to
   * OpenAI models; client delegation lets the translator run on Auto.
   */
  router.post('/voice/live/session/:chatSessionId', async (c) => {
    const auth = c.get('auth')
    if (!auth?.isAuthenticated || !auth.userId) {
      return c.json({ error: 'Authentication required' }, 401)
    }

    const chatSessionId = c.req.param('chatSessionId')
    if (!chatSessionId) {
      return c.json({ error: 'chatSessionId is required' }, 400)
    }
    const authz = await authorizeChatSession(chatSessionId, auth.userId, auth.via)
    if (!authz.ok) {
      return c.json({ error: authz.message }, authz.status)
    }

    let body: { sdp?: string }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const project = await resolveChatSessionProject(chatSessionId)
    if (!project) {
      return c.json({ error: 'Chat session is not accessible to this user' }, 403)
    }

    // Gemini Live is WebSocket-only, and the browser must neither hold a key
    // nor compose the prompt: hand it a short-lived ticket for the relay, which
    // builds the setup from this chat session when the socket opens.
    const { provider } = await resolveEzModeVoiceProvider()
    if (provider === 'gemini-live') {
      const model =
        process.env.SHOGO_EZ_MODE_GEMINI_LIVE_MODEL || DEFAULT_EZ_MODE_GEMINI_MODEL
      const ticket = createLiveSessionTicket({
        workspaceId: project.workspaceId,
        userId: auth.userId,
        projectId: project.id,
        chatSessionId,
        model,
      })
      return c.json({
        transport: 'websocket',
        url: `/api/ai/v1/live/sessions?ticket=${encodeURIComponent(ticket)}`,
      })
    }

    if (typeof body.sdp !== 'string' || !body.sdp.trim()) {
      return c.json({ error: 'sdp is required' }, 400)
    }

    const contextBlock = await resolveVoiceContextSafe(project.id, c.req.raw.signal)
    const liveSession: LiveSessionStart = {
      model: process.env.SHOGO_EZ_MODE_LIVE_MODEL || DEFAULT_OPENAI_LIVE_MODEL,
      instructions: composeVoiceSystemPrompt(TRANSLATOR_LIVE_CONVERSATION_PROMPT, contextBlock),
      audio: {
        // No `format`: WebRTC negotiates media through SDP, and the Live API
        // rejects `audio.format` on anything but a primary WebSocket.
        output: {
          voice: process.env.SHOGO_EZ_MODE_LIVE_VOICE || 'marin',
        },
      },
      delegation: { type: 'client' },
    }
    const now = Math.floor(Date.now() / 1000)
    const tokenPayload = {
      projectId: project.id,
      workspaceId: project.workspaceId,
      userId: auth.userId,
      type: 'ai-proxy' as const,
      authKind: 'session' as const,
      iat: now,
      exp: now + 3600,
    }

    const upstreamResponse = await createLiveWebRtcSession({
      tokenPayload,
      session: liveSession,
      sdp: body.sdp,
      signal: c.req.raw.signal,
    })
    if (!upstreamResponse.ok) return upstreamResponse

    const upstreamBody = await upstreamResponse.json() as {
      session?: { id?: string }
      transport?: { sdp?: string }
    }
    const answerSdp = upstreamBody.transport?.sdp
    const sessionId = upstreamBody.session?.id
    if (!answerSdp || !sessionId) {
      return c.json({ error: 'Live provider returned an invalid session response' }, 502)
    }
    return c.json({ sessionId, sdp: answerSdp })
  })

  /**
   * POST /voice/live/delegate/:chatSessionId
   *
   * Answers one step of a GPT-Live client delegation with the translator
   * persona on the Auto model (the connected cloud's Auto when a local
   * instance forwards to Shogo Cloud). The translator's tools run in the
   * browser, so this route is a manual tool loop: when the model calls a
   * tool the response carries `toolCalls` plus opaque `steps`, and the
   * browser calls again with the same transcript, those `steps`, and its
   * `toolResults`. A response with no `toolCalls` is final; its `text` is
   * what GPT-Live should say.
   *
   * Body: `{ transcript: { role: 'user' | 'assistant', text }[],
   *          steps?: ModelMessage[], toolResults?: { toolCallId, toolName, output }[] }`
   */
  router.post('/voice/live/delegate/:chatSessionId', async (c) => {
    const auth = c.get('auth')
    if (!auth?.isAuthenticated || !auth.userId) {
      return c.json({ error: 'Authentication required' }, 401)
    }

    const chatSessionId = c.req.param('chatSessionId')
    if (!chatSessionId) {
      return c.json({ error: 'chatSessionId is required' }, 400)
    }
    const authz = await authorizeChatSession(chatSessionId, auth.userId, auth.via)
    if (!authz.ok) {
      return c.json({ error: authz.message }, authz.status)
    }

    let body: {
      transcript?: Array<{ role?: string; text?: string }>
      steps?: ModelMessage[]
      toolResults?: Array<{ toolCallId?: string; toolName?: string; output?: string }>
    }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const transcript = (Array.isArray(body.transcript) ? body.transcript : [])
      .filter((turn): turn is { role: 'user' | 'assistant'; text: string } =>
        (turn?.role === 'user' || turn?.role === 'assistant') &&
        typeof turn.text === 'string' && turn.text.trim().length > 0)
    if (transcript.length === 0) {
      return c.json({ error: 'transcript is required' }, 400)
    }
    const steps = Array.isArray(body.steps) ? body.steps : []
    const toolResults = (Array.isArray(body.toolResults) ? body.toolResults : [])
      .filter((r): r is { toolCallId: string; toolName: string; output: string } =>
        typeof r?.toolCallId === 'string' && typeof r.toolName === 'string')
      .map((r) => ({ ...r, output: String(r.output ?? '') }))

    const project = await resolveChatSessionProject(chatSessionId)
    if (!project) {
      return c.json({ error: 'Chat session is not accessible to this user' }, 403)
    }

    const configuredModel = process.env.SHOGO_EZ_MODE_LIVE_BACKEND_MODEL || AUTO_MODEL_ID
    const modelId = configuredModel === AUTO_MODEL_ID
      ? (await resolveAutoTierModel(project.workspaceId)).id
      : configuredModel
    // Meter against the caller's workspace, not the server's own proxy token.
    const proxyToken = await generateProxyToken(
      project.id,
      project.workspaceId,
      auth.userId,
      10 * 60 * 1000,
    )
    const resolved = resolveLanguageModel(modelId, {
      proxy: { url: `${resolveApiBaseUrl()}/api/ai/v1`, token: proxyToken },
    })
    if (!resolved) {
      return c.json({ error: 'Voice delegation model is not configured' }, 503)
    }

    const contextBlock = await resolveVoiceContextSafe(project.id, c.req.raw.signal)
    const toolMessages: ModelMessage[] = toolResults.length > 0
      ? [{
          role: 'tool',
          content: toolResults.map((r) => ({
            type: 'tool-result' as const,
            toolCallId: r.toolCallId,
            toolName: r.toolName,
            output: { type: 'text' as const, value: r.output },
          })),
        }]
      : []
    const priorSteps = [...steps, ...toolMessages]

    try {
      const result = await generateText({
        model: resolved.model,
        system:
          composeVoiceSystemPrompt(TRANSLATOR_SYSTEM_PROMPT, contextBlock) +
          TRANSLATOR_LIVE_DELEGATION_SUFFIX,
        messages: [
          ...transcript.map((turn): ModelMessage => ({ role: turn.role, content: turn.text })),
          ...priorSteps,
        ],
        tools: TRANSLATOR_AI_SDK_TOOLS,
        abortSignal: c.req.raw.signal,
      })
      return c.json({
        text: result.text,
        toolCalls: result.toolCalls.map((call) => ({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          input: call.input,
        })),
        steps: [...priorSteps, ...result.response.messages],
      })
    } catch (err: any) {
      console.error('[Voice] live delegation failed:', err?.message || err)
      return c.json({ error: 'Voice delegation failed', detail: err?.message ?? String(err) }, 502)
    }
  })

  /**
   * POST /voice/translator/chat/:chatSessionId
   *
   * Streaming translator endpoint. In addition to forwarding the AI SDK
   * UI message stream back to the browser, the server persists:
   *
   *   1. The latest user UIMessage from the incoming `messages` array
   *      (upsert by id — if it already exists from a prior retry, we
   *      only refresh content/parts).
   *   2. The final assistant UIMessage (via `toUIMessageStreamResponse`'s
   *      `onFinish` hook).
   *
   * Both are written with `agent: 'voice'` and a `parts` envelope of
   * `{ kind: 'shogo-text', uiParts: [...] }` so the EZ Mode overlay can
   * rehydrate its AI-SDK thread on reload.
   *
   * Request body: `{ messages: UIMessage[] }` (AI SDK v6 format).
   * Response: UI message stream.
   *
   * The two tools (`send_to_chat`, `get_recent_activity`) are declared
   * WITHOUT an `execute` function — they are executed client-side by the
   * overlay, which supplies results via `useChat().addToolOutput` before
   * the translator's next turn.
   */
  router.post('/voice/translator/chat/:chatSessionId', async (c) => {
    const auth = c.get('auth')
    if (!auth?.isAuthenticated || !auth.userId) {
      return c.json({ error: 'Authentication required' }, 401)
    }

    const chatSessionId = c.req.param('chatSessionId')
    if (!chatSessionId) {
      return c.json({ error: 'chatSessionId is required' }, 400)
    }

    // Authorize BEFORE touching model/body state: we don't want to leak
    // "model not configured" (503) or parse errors (400) to callers who
    // aren't allowed to know this chat session exists. In particular,
    // runtime-token callers are rejected here with a 403 — runtime
    // tokens are project-scoped, not user-scoped. See
    // apps/api/src/lib/runtime-token.md §7.
    const authz = await authorizeChatSession(chatSessionId, auth.userId, auth.via)
    if (!authz.ok) {
      return c.json({ error: authz.message }, authz.status)
    }

    const model = resolveTranslatorModel({
      url: `${resolveApiBaseUrl()}/api/ai/v1`,
      token: await generateProxyToken(
        authz.projectId ?? 'workspace',
        authz.workspaceId,
        auth.userId,
        10 * 60 * 1000,
      ),
    })
    if (!model) {
      return c.json(
        {
          error:
            'Translator model is not configured. Set AI_PROXY_URL + AI_PROXY_TOKEN or ANTHROPIC_API_KEY.',
        },
        503,
      )
    }

    let body: { messages?: UIMessage[] }
    try {
      body = (await c.req.json()) as { messages?: UIMessage[] }
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const uiMessages = Array.isArray(body.messages) ? body.messages : []
    if (uiMessages.length === 0) {
      return c.json({ error: 'messages is required' }, 400)
    }

    try {

      // Persist the latest user turn up-front. We persist ALL trailing
      // user messages (walking back from the end until we hit an
      // assistant/tool turn) so that a chain of quick user messages
      // which didn't yet have an assistant reply all land in storage.
      // Each is keyed by UIMessage.id so re-sends upsert.
      for (let i = uiMessages.length - 1; i >= 0; i--) {
        const m = uiMessages[i]
        if (m.role !== 'user') break
        await upsertShogoTextMessage({ chatSessionId, uiMessage: m, userId: auth.userId })
      }

      // Compose the same persona + project context block we send
      // to the voice modality. The session was already authorized
      // above; we still wrap the lookup in try/catch so a Postgres or
      // pod hiccup never blocks the chat reply.
      let systemPrompt = composeVoiceSystemPrompt(TRANSLATOR_SYSTEM_PROMPT, '')
      try {
        const session = await prisma.chatSession.findUnique({
          where: { id: chatSessionId },
          select: { project: { select: { id: true } } },
        })
        const sessionProjectId = session?.project?.id
        if (sessionProjectId) {
          const contextBlock = await resolveVoiceContext({
            projectId: sessionProjectId,
            signal: c.req.raw.signal,
          })
          systemPrompt = composeVoiceSystemPrompt(
            TRANSLATOR_SYSTEM_PROMPT,
            contextBlock,
          )
        }
      } catch (err: any) {
        console.warn(
          '[Voice] translator/chat: resolveVoiceContext failed, falling back to bare persona:',
          err?.message || err,
        )
      }

      // Defensive: a previous turn whose stream was interrupted (page
      // refresh, network blip, heartbeat racing a user send) can leave
      // tool-call parts in the persisted history without matching
      // results. `convertToModelMessages` throws
      // `AI_MissingToolResultsError` on those, wedging the whole
      // session. Drop the orphan parts here so the thread stays usable.
      const { messages: sanitizedUiMessages, droppedCount: droppedOrphans } =
        stripOrphanToolParts(uiMessages)
      if (droppedOrphans > 0) {
        console.warn(
          `[Voice] translator/chat: dropped ${droppedOrphans} orphan tool part(s) before convertToModelMessages (chatSessionId=${chatSessionId})`,
        )
      }
      const modelMessages = await convertToModelMessages(sanitizedUiMessages)
      const result = streamText({
        model,
        system: systemPrompt,
        messages: modelMessages,
        tools: TRANSLATOR_AI_SDK_TOOLS,
      })

      return result.toUIMessageStreamResponse({
        onFinish: async ({ messages }: { messages: UIMessage[] }) => {
          // `messages` is the full resulting thread (input + newly
          // generated assistant message). Persist any assistant/tool
          // messages that weren't in the input. Keyed by id so a
          // resumed stream upserts instead of duplicating.
          const inputIds = new Set(
            uiMessages
              .map((m) => m.id)
              .filter((id): id is string => typeof id === 'string' && !!id),
          )
          for (const m of messages) {
            if (m.role === 'user') continue
            if (typeof m.id === 'string' && inputIds.has(m.id)) continue
            await upsertShogoTextMessage({
              chatSessionId,
              uiMessage: m,
              userId: auth.userId,
            })
          }
        },
      })
    } catch (err: any) {
      console.error('[Voice] translator/chat failed:', err?.message || err)
      return c.json(
        {
          error: 'Translator chat failed',
          detail: err?.message ?? String(err),
        },
        500,
      )
    }
  })

  /**
   * POST /voice/transcript/:chatSessionId
   *
   * Record a single voice-modality transcript entry as a ChatMessage
   * row. Used by the EZ Mode overlay to persist:
   *
   *   - `"voice-user"`    — the human spoke (role=user).
   *   - `"voice-agent"`   — Shogo spoke back (role=assistant).
   *   - `"agent-activity"` — a narration mirror of technical-agent
   *                          activity the overlay surfaced to the user
   *                          mid-turn (role=assistant).
   *
   * Body: `{ kind, text, id?, ts? }`. `id` is optional but strongly
   * recommended — if present, the row is upserted by id so clients can
   * safely retry. `ts` (epoch ms) overrides the server clock for
   * `createdAt`, keeping the display order aligned with what the user
   * heard.
   */
  router.post('/voice/transcript/:chatSessionId', async (c) => {
    const auth = c.get('auth')
    if (!auth?.isAuthenticated || !auth.userId) {
      return c.json({ error: 'Authentication required' }, 401)
    }
    const chatSessionId = c.req.param('chatSessionId')
    if (!chatSessionId) {
      return c.json({ error: 'chatSessionId is required' }, 400)
    }

    // Accept both `application/json` (happy path) and `text/plain` with
    // a JSON payload. The latter is what `navigator.sendBeacon` emits
    // in browsers that strip Blob content-types (Safari in particular),
    // so tolerating it makes the pagehide flush from the client land
    // cleanly instead of 400ing and getting dropped on the floor.
    //
    // We read the raw text once (body streams can only be consumed
    // once) and then try to JSON-parse it. This works regardless of
    // the declared content-type.
    let body: {
      kind?: string
      text?: string
      id?: string
      ts?: number
    }
    try {
      const raw = await c.req.text()
      if (!raw) {
        return c.json({ error: 'Invalid JSON body' }, 400)
      }
      body = JSON.parse(raw) as typeof body
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    const kind = body.kind
    if (
      kind !== 'voice-user' &&
      kind !== 'voice-agent' &&
      kind !== 'agent-activity' &&
      kind !== 'agent-reply'
    ) {
      return c.json(
        {
          error:
            "kind must be one of 'voice-user' | 'voice-agent' | 'agent-activity' | 'agent-reply'",
        },
        400,
      )
    }
    if (typeof body.text !== 'string') {
      return c.json({ error: 'text must be a string' }, 400)
    }
    const MAX_TEXT_BYTES = 64_000
    if (Buffer.byteLength(body.text, 'utf8') > MAX_TEXT_BYTES) {
      return c.json(
        { error: `text exceeds ${MAX_TEXT_BYTES}-byte limit` },
        413,
      )
    }

    const role = kind === 'voice-user' ? 'user' : 'assistant'
    const envelopeKind: ShogoPartsEnvelope['kind'] =
      kind === 'agent-activity'
        ? 'agent-activity'
        : kind === 'agent-reply'
          ? 'agent-reply'
          : 'voice'
    const partsJson = JSON.stringify({ kind: envelopeKind })
    const id =
      typeof body.id === 'string' && body.id ? body.id : undefined
    const createdAt =
      typeof body.ts === 'number' && Number.isFinite(body.ts)
        ? new Date(body.ts)
        : undefined

    try {
      const authz = await authorizeChatSession(chatSessionId, auth.userId, auth.via)
      if (!authz.ok) {
        return c.json({ error: authz.message }, authz.status)
      }

      const authorUserId = role === 'user' ? auth.userId : null
      const row = id
        ? await prisma.chatMessage.upsert({
            where: { id },
            create: {
              id,
              sessionId: chatSessionId,
              role,
              content: body.text,
              parts: partsJson,
              agent: 'voice',
              authorUserId,
              ...(createdAt ? { createdAt } : {}),
            },
            update: {
              content: body.text,
              parts: partsJson,
            },
          })
        : await prisma.chatMessage.create({
            data: {
              sessionId: chatSessionId,
              role,
              content: body.text,
              parts: partsJson,
              agent: 'voice',
              authorUserId,
              ...(createdAt ? { createdAt } : {}),
            },
          })

      return c.json({ ok: true, data: row }, 201)
    } catch (err: any) {
      console.error('[Voice] transcript persist failed:', err?.message || err)
      return c.json(
        {
          error: 'Failed to persist transcript entry',
          detail: err?.message ?? String(err),
        },
        500,
      )
    }
  })

  // -------------------------------------------------------------------
  // Twilio / ElevenLabs telephony (Mode B — Shogo-hosted)
  // -------------------------------------------------------------------

  /**
   * GET /voice/twilio/available-numbers/:projectId
   *
   * Returns a small list of purchasable Twilio numbers so the UI can
   * render a picker. Query params mirror Twilio's
   * AvailablePhoneNumbers/{country}/Local endpoint:
   *   - country (default 'US')
   *   - areaCode
   *   - contains
   *   - limit (default 10, max 30)
   *
   * Auth: standard `authorizeProject` (same as provision-number).
   * No usage is debited — this is a catalog lookup only.
   */
  router.get(
    '/voice/twilio/available-numbers/:projectId',
    async (c) => {
      const projectId = c.req.param('projectId')
      const authz = await authorizeProject(c, projectId, 'project:read')
      if (!authz.ok) {
        return c.json(
          { error: { code: authz.code, message: authz.message } },
          authz.status,
        )
      }

      const twResolved = resolveShogoTwilioClient()
      if ('error' in twResolved) {
        return c.json({ error: twResolved.error }, 503)
      }

      const url = new URL(c.req.url)
      const country = url.searchParams.get('country') ?? undefined
      const areaCode = url.searchParams.get('areaCode') ?? undefined
      const contains = url.searchParams.get('contains') ?? undefined
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw
        ? Math.max(1, Math.min(30, parseInt(limitRaw, 10) || 10))
        : 10

      try {
        const numbers = await twResolved.client.searchAvailable({
          ...(country ? { country } : {}),
          ...(areaCode ? { areaCode } : {}),
          ...(contains ? { contains } : {}),
          limit,
        })
        return c.json({ numbers })
      } catch (err: any) {
        console.error(
          '[Voice] available-numbers: Twilio search failed:',
          err?.message || err,
          err?.body ? `\n  body: ${err.body}` : '',
        )
        return c.json(
          {
            error: 'Twilio number search failed',
            detail: err?.message ?? String(err),
            twilioBody: err?.body ?? undefined,
          },
          502,
        )
      }
    },
  )

  /**
   * POST /voice/twilio/provision-number/:projectId
   *
   * Idempotent. If the project already has a number, returns it.
   * Otherwise:
   *   1. Chooses a number: uses `body.phoneNumber` if provided (from
   *      the picker UI), else searches Twilio for one matching
   *      `{ country?, areaCode? }` and takes the first result.
   *   2. Purchases it under Shogo's Twilio account.
   *   3. Ensures the project has an EL agent (see Phase 2).
   *   4. Registers the Twilio number with the EL agent via EL's
   *      native phone-numbers import + PATCH agent_id endpoints.
   *   5. Debits voice_number_setup + voice_number_monthly USD.
   *   6. Persists Twilio + EL handles in VoiceProjectConfig.
   *
   * Returns 402 if the workspace can't afford setup + first month.
   * On EL link failure after Twilio purchase, the Twilio number is
   * released (compensation) and 502 is returned.
   */
  router.post(
    '/voice/twilio/provision-number/:projectId',
    async (c) => {
      const projectId = c.req.param('projectId')
      const authz = await authorizeProject(c, projectId, 'project.settings:manage')
      if (!authz.ok) {
        return c.json(
          { error: { code: authz.code, message: authz.message } },
          authz.status,
        )
      }

      let body: { areaCode?: string; country?: string; phoneNumber?: string } = {}
      try {
        const raw = await c.req.text()
        if (raw) body = JSON.parse(raw)
      } catch {}

      // Fast path: idempotent re-provision.
      const existing = await prisma.voiceProjectConfig.findUnique({
        where: { projectId: authz.projectId },
      })
      if (existing?.twilioPhoneSid && existing.twilioPhoneNumber) {
        return c.json({
          phoneNumber: existing.twilioPhoneNumber,
          twilioPhoneSid: existing.twilioPhoneSid,
          elevenlabsPhoneId: existing.elevenlabsPhoneId,
          purchasedAt: existing.purchasedAt,
          alreadyProvisioned: true,
        })
      }

      const elResolved = resolveShogoElevenLabsClient()
      if ('error' in elResolved) {
        return c.json({ error: elResolved.error }, 503)
      }
      const twResolved = resolveShogoTwilioClient()
      if ('error' in twResolved) {
        return c.json({ error: twResolved.error }, 503)
      }

      // Pre-flight USD check.
      const planId = await resolvePlanIdForWorkspace(authz.workspaceId)
      const setup = calculateVoiceNumberCost(planId, 'setup')
      const monthly = calculateVoiceNumberCost(planId, 'monthly')
      const totalBilled = setup.billedUsd + monthly.billedUsd
      const balance = await getUsdBalance(authz.workspaceId)
      if (balance < totalBilled) {
        return c.json(
          {
            error: {
              code: 'usage_limit_reached',
              message:
                'Not enough available usage to provision a number. Setup + first month exceeds your included balance. Enable usage-based pricing or upgrade your plan.',
              requiredUsd: totalBilled,
              availableUsd: balance,
            },
          },
          402,
        )
      }

      // Ensure the project has an EL agent.
      let agentId: string
      try {
        agentId = await ensureProjectElevenLabsAgent({
          projectId: authz.projectId,
          workspaceId: authz.workspaceId,
          client: elResolved.client,
        })
      } catch (err: any) {
        console.error(
          '[Voice] provision-number: agent provisioning failed:',
          err?.message || err,
          err?.body ? `\n  body: ${err.body}` : '',
        )
        return c.json(
          {
            error: 'Failed to provision ElevenLabs agent',
            detail: err?.message ?? String(err),
            elBody: err?.body ?? undefined,
          },
          502,
        )
      }

      // 1. Choose a number. If the client supplied `phoneNumber` (picked
      // from the UI from a pre-fetched list), skip the search step and
      // buy that one directly. Otherwise fall back to searching and
      // picking the first match.
      let chosen: { phoneNumber: string; friendlyName?: string } | null = null
      if (body.phoneNumber) {
        chosen = { phoneNumber: body.phoneNumber }
      } else {
        try {
          const results = await twResolved.client.searchAvailable({
            country: body.country,
            areaCode: body.areaCode,
            limit: 5,
          })
          if (!results.length) {
            return c.json(
              {
                error: {
                  code: 'no_numbers_available',
                  message:
                    body.areaCode
                      ? `No numbers available matching areaCode=${body.areaCode}. Try a different area code.`
                      : 'No numbers available from Twilio right now.',
                },
              },
              409,
            )
          }
          chosen = results[0]
        } catch (err: any) {
          console.error(
            '[Voice] provision-number: Twilio search failed:',
            err?.message || err,
            err?.body ? `\n  body: ${err.body}` : '',
          )
          return c.json(
            {
              error: 'Twilio number search failed',
              detail: err?.message ?? String(err),
              twilioBody: err?.body ?? undefined,
            },
            502,
          )
        }
      }

      // 2. Purchase it.
      let purchased: import('../lib/twilio').IncomingNumberResult
      try {
        purchased = await twResolved.client.purchaseNumber({
          phoneNumber: chosen.phoneNumber,
          friendlyName: `Shogo project ${authz.projectId.slice(0, 8)}`,
          statusCallback: buildPublicApiUrl(
            `/api/voice/twilio/status/${encodeURIComponent(authz.projectId)}`,
          ),
          statusCallbackEvent: ['initiated', 'answered', 'completed'],
        })
      } catch (err: any) {
        console.error(
          '[Voice] provision-number: Twilio purchase failed:',
          err?.message || err,
          err?.body ? `\n  body: ${err.body}` : '',
        )
        return c.json(
          {
            error: 'Twilio number purchase failed',
            detail: err?.message ?? String(err),
            twilioBody: err?.body ?? undefined,
            phoneNumber: chosen.phoneNumber,
          },
          502,
        )
      }

      // 3. Link to EL. On failure, release the Twilio number to
      // avoid stranding a paid number that can't be used.
      let elPhoneId: string
      try {
        const created = await elResolved.client.createPhoneNumberTwilio({
          phoneNumber: purchased.phoneNumber,
          label: `shogo-${authz.projectId.slice(0, 8)}`,
          agentId,
          twilioAccountSid: twResolved.accountSid,
          twilioAuthToken: process.env.TWILIO_AUTH_TOKEN!,
        })
        elPhoneId = created.phoneNumberId
      } catch (err: any) {
        console.error(
          '[Voice] provision-number: EL link failed, releasing Twilio number:',
          err?.message || err,
        )
        try {
          await twResolved.client.releaseNumber(purchased.sid)
        } catch (releaseErr: any) {
          console.error(
            '[Voice] compensating release failed (orphaned Twilio number):',
            releaseErr?.message || releaseErr,
            'sid=',
            purchased.sid,
          )
        }
        return c.json(
          {
            error: 'Failed to link Twilio number to ElevenLabs agent',
            detail: err?.message ?? String(err),
          },
          502,
        )
      }

      // 4 + 5. Debit USD (setup then monthly). We debit BEFORE
      // persisting so that if the debit fails we haven't surfaced the
      // number as owned — the Twilio + EL resources are still live
      // and will be picked up by the manual reconciler.
      const now = new Date()
      const period = startOfMonthUtc(now)
      const memberId = auditMemberId(c)

      const setupDebit = await consumeUsage({
        workspaceId: authz.workspaceId,
        projectId: authz.projectId,
        memberId,
        actionType: 'voice_number_setup',
        rawUsd: setup.rawUsd,
        billedUsd: setup.billedUsd,
        actionMetadata: {
          projectId: authz.projectId,
          twilioPhoneSid: purchased.sid,
          twilioPhoneNumber: purchased.phoneNumber,
          elevenlabsPhoneId: elPhoneId,
          elevenlabsAgentId: agentId,
          rawUsd: setup.rawUsd,
          billedUsd: setup.billedUsd,
        },
      })
      if (!setupDebit.success) {
        console.error(
          '[Voice] provision-number: setup debit failed after Twilio purchase:',
          setupDebit.error,
        )
        // Do NOT release — the number is already the customer's; we
        // just failed to bill. Persist anyway so the UI doesn't show
        // a ghost state.
      }

      const monthlyDebit = await consumeUsage({
        workspaceId: authz.workspaceId,
        projectId: authz.projectId,
        memberId,
        actionType: 'voice_number_monthly',
        rawUsd: monthly.rawUsd,
        billedUsd: monthly.billedUsd,
        actionMetadata: {
          projectId: authz.projectId,
          twilioPhoneSid: purchased.sid,
          twilioPhoneNumber: purchased.phoneNumber,
          rawUsd: monthly.rawUsd,
          billedUsd: monthly.billedUsd,
          periodStart: period.toISOString(),
        },
      })
      if (!monthlyDebit.success) {
        console.error(
          '[Voice] provision-number: monthly debit failed:',
          monthlyDebit.error,
        )
      }

      // 6. Persist.
      const config = await prisma.voiceProjectConfig.upsert({
        where: { projectId: authz.projectId },
        create: {
          projectId: authz.projectId,
          workspaceId: authz.workspaceId,
          elevenlabsAgentId: agentId,
          twilioPhoneNumber: purchased.phoneNumber,
          twilioPhoneSid: purchased.sid,
          elevenlabsPhoneId: elPhoneId,
          purchasedAt: now,
          monthlyRateDebitedFor: monthlyDebit.success ? period : null,
        },
        update: {
          elevenlabsAgentId: agentId,
          twilioPhoneNumber: purchased.phoneNumber,
          twilioPhoneSid: purchased.sid,
          elevenlabsPhoneId: elPhoneId,
          purchasedAt: now,
          monthlyRateDebitedFor: monthlyDebit.success ? period : null,
        },
      })

      return c.json({
        phoneNumber: config.twilioPhoneNumber,
        twilioPhoneSid: config.twilioPhoneSid,
        elevenlabsPhoneId: config.elevenlabsPhoneId,
        purchasedAt: config.purchasedAt,
        setupBilledUsd: setup.billedUsd,
        monthlyBilledUsd: monthly.billedUsd,
        usageDebited: {
          setup: setupDebit.success,
          monthly: monthlyDebit.success,
        },
      })
    },
  )

  /**
   * POST /voice/twilio/outbound/:projectId
   *
   * Place an outbound PSTN call and bridge it to the project's EL
   * agent. Body: `{ to: string, dynamicVariables?: Record<string,string> }`.
   *
   * Requires:
   *   - `VoiceProjectConfig.elevenlabsPhoneId` (run provisionNumber first).
   *   - Workspace has >= 1 minute of outbound usage USD.
   *
   * Returns `{ callSid, conversationId, estimatedBilledUsd }` on success.
   * The actual per-minute debit happens asynchronously via the EL
   * post_call webhook (or Twilio status callback) — see Phase 5b.
   */
  router.post('/voice/twilio/outbound/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeProject(c, projectId, 'project:update')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    let body: { to?: string; dynamicVariables?: Record<string, string> } = {}
    try {
      const raw = await c.req.text()
      if (raw) body = JSON.parse(raw)
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const to = typeof body.to === 'string' ? body.to.trim() : ''
    if (!to || !/^\+?[0-9\-\s().]+$/.test(to) || to.replace(/\D/g, '').length < 7) {
      return c.json(
        {
          error: {
            code: 'invalid_to_number',
            message: '`to` must be a valid E.164 phone number',
          },
        },
        400,
      )
    }

    const config = await prisma.voiceProjectConfig.findUnique({
      where: { projectId: authz.projectId },
    })
    if (!config?.elevenlabsPhoneId || !config.elevenlabsAgentId) {
      return c.json(
        {
          error: {
            code: 'no_number',
            message:
              'Project has no provisioned phone number. Call POST /api/voice/twilio/provision-number first.',
          },
        },
        409,
      )
    }

    const elResolved = resolveShogoElevenLabsClient()
    if ('error' in elResolved) {
      return c.json({ error: elResolved.error }, 503)
    }

    // Pre-flight: require at least one minute of outbound USD.
    const planId = await resolvePlanIdForWorkspace(authz.workspaceId)
    const oneMinute = calculateVoiceMinuteCost(planId, 'outbound', 60)
    const balance = await getUsdBalance(authz.workspaceId)
    if (balance < oneMinute.billedUsd) {
      return c.json(
        {
          error: {
            code: 'usage_limit_reached',
            message:
              'Not enough available usage for outbound call. At least one minute of outbound usage is required. Enable usage-based pricing or upgrade your plan.',
            requiredUsd: oneMinute.billedUsd,
            availableUsd: balance,
          },
        },
        402,
      )
    }

    try {
      const result = await elResolved.client.outboundCall({
        phoneNumberId: config.elevenlabsPhoneId,
        agentId: config.elevenlabsAgentId,
        toNumber: to,
        ...(body.dynamicVariables
          ? { dynamicVariables: body.dynamicVariables }
          : {}),
      })

      // Pre-seed a VoiceCallMeter row so the webhook later can upsert
      // in by either key. This keeps outbound / inbound accounting
      // symmetric and lets the UI show "call in progress" before the
      // first webhook lands.
      try {
        await prisma.voiceCallMeter.create({
          data: {
            projectId: authz.projectId,
            workspaceId: authz.workspaceId,
            conversationId: result.conversationId,
            callSid: result.callSid,
            direction: 'outbound',
            durationSeconds: 0,
            billedMinutes: 0,
            startedAt: new Date(),
          },
        })
      } catch (err) {
        // non-fatal — the webhook will upsert later.
        console.warn('[Voice] outbound: pre-seed meter failed:', err)
      }

      return c.json({
        callSid: result.callSid,
        conversationId: result.conversationId,
        estimatedBilledUsd: oneMinute.billedUsd,
        billedUsdPerMinute: oneMinute.billedUsdPerMinute,
      })
    } catch (err: any) {
      console.error(
        '[Voice] outbound: ElevenLabs outbound-call failed:',
        err?.message || err,
      )
      return c.json(
        {
          error: 'Outbound call failed',
          detail: err?.message ?? String(err),
        },
        502,
      )
    }
  })

  /**
   * GET /voice/usage/:projectId?from=&to=
   *
   * Aggregated voice usage for a project. Reads `UsageEvent` filtered
   * to voice_* action types and returns totals by direction plus a
   * per-day breakdown. Used by the SDK `client.voice.telephony.getUsage`
   * helper and the Project Settings > Phone tab.
   */
  /**
   * GET /voice/config/:projectId
   *
   * Returns the project's current VoiceProjectConfig (if any). Used by
   * the PhonePanel to render the assigned number on reload — previously
   * the UI only received this data as a side-effect of provisioning.
   *
   * Returns 200 with `{ provisioned: false }` when the project has no
   * config row yet, rather than 404, so the UI can render its empty
   * state without error-handling a "not found" case.
   *
   * The `twilioAuthToken` is never returned; the response is limited to
   * the public identifiers the UI needs to display.
   */
  router.get('/voice/config/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeProject(c, projectId, 'project:read')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    const row = await prisma.voiceProjectConfig.findUnique({
      where: { projectId: authz.projectId },
      select: {
        projectId: true,
        twilioPhoneNumber: true,
        twilioPhoneSid: true,
        elevenlabsPhoneId: true,
        elevenlabsAgentId: true,
        purchasedAt: true,
        monthlyRateDebitedFor: true,
      },
    })

    if (!row) {
      return c.json({ provisioned: false })
    }

    return c.json({
      provisioned: Boolean(row.twilioPhoneSid && row.twilioPhoneNumber),
      phoneNumber: row.twilioPhoneNumber,
      twilioPhoneSid: row.twilioPhoneSid,
      elevenlabsPhoneId: row.elevenlabsPhoneId,
      elevenlabsAgentId: row.elevenlabsAgentId,
      purchasedAt: row.purchasedAt,
      monthlyRateDebitedFor: row.monthlyRateDebitedFor,
    })
  })

  router.get('/voice/usage/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeProject(c, projectId, 'project:read')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    const parseDate = (s: string | undefined): Date | undefined => {
      if (!s) return undefined
      const d = new Date(s)
      return isNaN(d.getTime()) ? undefined : d
    }
    const fromDate = parseDate(c.req.query('from'))
    const toDate = parseDate(c.req.query('to'))

    const where: Record<string, unknown> = {
      workspaceId: authz.workspaceId,
      projectId: authz.projectId,
      actionType: {
        in: [
          'voice_minutes_inbound',
          'voice_minutes_outbound',
          'voice_number_setup',
          'voice_number_monthly',
          // Pooled-key media (TTS, voice changer, sound effects, …), one row
          // per op call with its unit + quantity in `actionMetadata`. Written
          // by `voice-media.ts`; zero-cost until an op is priced.
          'voice_media_usage',
        ],
      },
    }
    if (fromDate || toDate) {
      (where as any).createdAt = {
        ...(fromDate ? { gte: fromDate } : {}),
        ...(toDate ? { lte: toDate } : {}),
      }
    }

    const events = await prisma.usageEvent.findMany({
      where: where as any,
      orderBy: { createdAt: 'desc' },
      take: 1000,
      select: {
        id: true,
        actionType: true,
        actionMetadata: true,
        billedUsd: true,
        rawUsd: true,
        createdAt: true,
      },
    })

    let minutesInbound = 0
    let minutesOutbound = 0
    let billedUsdInbound = 0
    let billedUsdOutbound = 0
    let billedUsdNumbers = 0
    let modelCostUsd = 0
    let shogoFeeUsd = 0
    let unitemizedUsd = 0
    let inboundCalls = 0
    let outboundCalls = 0

    for (const ev of events) {
      const metaRaw = ev.actionMetadata as unknown
      const meta: Record<string, unknown> =
        metaRaw && typeof metaRaw === 'object'
          ? (metaRaw as Record<string, unknown>)
          : typeof metaRaw === 'string'
            ? (() => {
                try {
                  return JSON.parse(metaRaw)
                } catch {
                  return {}
                }
              })()
            : {}
      const mins = typeof meta.billedMinutes === 'number' ? meta.billedMinutes : 0
      const split = splitUsageCost({
        billedUsd: ev.billedUsd,
        rawUsd: ev.rawUsd,
        actionMetadata: meta,
      })
      modelCostUsd += split.modelCostUsd
      shogoFeeUsd += split.shogoFeeUsd
      unitemizedUsd += split.unitemizedUsd
      if (ev.actionType === 'voice_minutes_inbound') {
        minutesInbound += mins
        billedUsdInbound += ev.billedUsd
        inboundCalls += 1
      } else if (ev.actionType === 'voice_minutes_outbound') {
        minutesOutbound += mins
        billedUsdOutbound += ev.billedUsd
        outboundCalls += 1
      } else {
        billedUsdNumbers += ev.billedUsd
      }
    }

    return c.json({
      projectId: authz.projectId,
      range: {
        from: fromDate?.toISOString() ?? null,
        to: toDate?.toISOString() ?? null,
      },
      totals: {
        minutesInbound,
        minutesOutbound,
        billedUsdInbound,
        billedUsdOutbound,
        billedUsdNumbers,
        billedUsd: billedUsdInbound + billedUsdOutbound + billedUsdNumbers,
        modelCostUsd,
        shogoFeeUsd,
        unitemizedUsd,
        shogoFeePercent: SHOGO_FEE_PERCENT,
        calls: inboundCalls + outboundCalls,
        inboundCalls,
        outboundCalls,
      },
      events,
    })
  })

  /**
   * GET /voice/calls/:projectId?limit=&includeTranscript=
   *
   * Recent voice calls for a project, in reverse-chronological order.
   * Sources rows from VoiceCallMeter (one row per call), which are
   * populated by the ElevenLabs + Twilio webhooks. Transcripts from
   * EL's post_call_transcription webhook are attached inline when
   * `includeTranscript=1` is passed, otherwise only a `hasTranscript`
   * flag and the optional summary are returned (keeps the list payload
   * small for the channel-settings UI).
   */
  router.get('/voice/calls/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeProject(c, projectId, 'project:read')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    const limitRaw = Number(c.req.query('limit') ?? '50')
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(Math.floor(limitRaw), 1), 200)
      : 50
    const includeTranscript =
      c.req.query('includeTranscript') === '1' ||
      c.req.query('includeTranscript') === 'true'

    const rows = await prisma.voiceCallMeter.findMany({
      where: {
        workspaceId: authz.workspaceId,
        projectId: authz.projectId,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    })

    const calls = rows.map((r) => {
      const hasTranscript =
        r.transcript != null &&
        (Array.isArray(r.transcript)
          ? r.transcript.length > 0
          : typeof r.transcript === 'string'
            ? r.transcript.length > 0
            : true)
      return {
        id: r.id,
        conversationId: r.conversationId,
        callSid: r.callSid,
        direction: r.direction,
        durationSeconds: r.durationSeconds,
        billedMinutes: r.billedMinutes,
        startedAt: r.startedAt?.toISOString() ?? null,
        endedAt: r.endedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        billed: !!r.usageEventId,
        hasTranscript,
        transcriptSummary: r.transcriptSummary ?? null,
        transcript: includeTranscript ? r.transcript ?? null : undefined,
      }
    })

    return c.json({ projectId: authz.projectId, calls })
  })

  /**
   * GET /voice/calls/:projectId/:callId
   *
   * Single call row including the full transcript. `callId` can be the
   * VoiceCallMeter id, an ElevenLabs `conversationId`, or a Twilio
   * `CallSid` — whichever the caller has on hand.
   */
  router.get('/voice/calls/:projectId/:callId', async (c) => {
    const projectId = c.req.param('projectId')
    const callId = c.req.param('callId')
    const authz = await authorizeProject(c, projectId, 'project:read')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    const row = await prisma.voiceCallMeter.findFirst({
      where: {
        workspaceId: authz.workspaceId,
        projectId: authz.projectId,
        OR: [
          { id: callId },
          { conversationId: callId },
          { callSid: callId },
        ],
      },
    })
    if (!row) {
      return c.json(
        { error: { code: 'not_found', message: 'Call not found' } },
        404,
      )
    }

    return c.json({
      id: row.id,
      conversationId: row.conversationId,
      callSid: row.callSid,
      direction: row.direction,
      durationSeconds: row.durationSeconds,
      billedMinutes: row.billedMinutes,
      startedAt: row.startedAt?.toISOString() ?? null,
      endedAt: row.endedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      billed: !!row.usageEventId,
      transcriptSummary: row.transcriptSummary ?? null,
      transcript: row.transcript ?? null,
    })
  })

  /**
   * POST /voice/elevenlabs/webhook
   *
   * ElevenLabs post_call_transcription handler. HMAC-verified via
   * `ELEVENLABS_WEBHOOK_SECRET`. Idempotent on `conversation_id` —
   * re-delivery of the same event is a strict no-op once
   * `VoiceCallMeter.usageEventId` is set.
   */
  router.post('/voice/elevenlabs/webhook', async (c) => {
    const secret = process.env.ELEVENLABS_WEBHOOK_SECRET
    if (!secret) {
      console.error(
        '[Voice] elevenlabs webhook received but ELEVENLABS_WEBHOOK_SECRET is not set',
      )
      return c.json({ error: 'Webhook not configured' }, 503)
    }

    const raw = await c.req.text()
    const sig = c.req.header('elevenlabs-signature') || c.req.header('ElevenLabs-Signature')
    if (!verifyElevenLabsSignature({ secret, signatureHeader: sig ?? null, rawBody: raw })) {
      return c.json({ error: { code: 'unauthorized', message: 'Invalid ElevenLabs signature' } }, 401)
    }

    let payload: any
    try {
      payload = JSON.parse(raw)
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }

    // EL post-call webhook shape — the two fields we care about:
    //   type: 'post_call_transcription'
    //   data.conversation_id: string
    //   data.agent_id: string
    //   data.metadata.call_duration_secs: number
    //   data.metadata.phone_call: { direction, external_number?, agent_number?, call_sid? }
    //
    // Some older fixtures flatten these at the top level; be lenient.
    const data = payload?.data ?? payload
    const conversationId: string | undefined =
      data?.conversation_id ?? data?.conversationId
    const agentId: string | undefined = data?.agent_id ?? data?.agentId
    const metadata = data?.metadata ?? {}
    const durationSeconds: number = Number(
      metadata?.call_duration_secs ??
        metadata?.callDurationSecs ??
        data?.duration_secs ??
        0,
    )
    const phoneCall = metadata?.phone_call ?? metadata?.phoneCall ?? {}
    const callSid: string | undefined =
      phoneCall?.call_sid ?? phoneCall?.callSid ?? data?.call_sid
    const directionRaw = String(
      phoneCall?.direction ?? data?.direction ?? '',
    ).toLowerCase()
    const direction: 'inbound' | 'outbound' =
      directionRaw === 'outbound' || directionRaw === 'outbound-api'
        ? 'outbound'
        : 'inbound'
    const fromNumber: string | undefined = phoneCall?.external_number ?? phoneCall?.from
    const toNumber: string | undefined = phoneCall?.agent_number ?? phoneCall?.to

    // Transcript — EL delivers an array of turns on `data.transcript`,
    // and a single-sentence summary on `data.analysis.transcript_summary`
    // (or `data.metadata.transcript_summary` in older fixtures). We
    // persist both on the VoiceCallMeter row so the UI can render them.
    const transcript: unknown = Array.isArray(data?.transcript)
      ? data.transcript
      : undefined
    const transcriptSummary: string | undefined =
      data?.analysis?.transcript_summary ??
      data?.analysis?.transcriptSummary ??
      metadata?.transcript_summary ??
      undefined

    if (!conversationId && !callSid) {
      return c.json({ ok: true, ignored: 'no conversation_id or call_sid' })
    }

    // Resolve the project scope. Prefer: existing VoiceCallMeter row
    // (seeded by outbound pre-seed), else VoiceProjectConfig by agentId.
    let projectId: string | undefined
    let workspaceId: string | undefined
    if (conversationId || callSid) {
      const meter = await prisma.voiceCallMeter.findFirst({
        where: {
          OR: [
            ...(conversationId ? [{ conversationId }] : []),
            ...(callSid ? [{ callSid }] : []),
          ],
        },
        select: { projectId: true, workspaceId: true },
      })
      if (meter) {
        projectId = meter.projectId
        workspaceId = meter.workspaceId
      }
    }
    if ((!projectId || !workspaceId) && agentId) {
      const cfg = await prisma.voiceProjectConfig.findFirst({
        where: { elevenlabsAgentId: agentId },
        select: { projectId: true, workspaceId: true },
      })
      if (cfg) {
        projectId = cfg.projectId
        workspaceId = cfg.workspaceId
      }
    }
    if (!projectId || !workspaceId) {
      console.warn(
        '[Voice] EL webhook: could not resolve project scope',
        { conversationId, callSid, agentId },
      )
      return c.json({ ok: true, ignored: 'no_project_scope' })
    }

    try {
      const result = await recordCallUsage({
        projectId,
        workspaceId,
        direction,
        durationSeconds,
        ...(conversationId ? { conversationId } : {}),
        ...(callSid ? { callSid } : {}),
        ...(agentId ? { agentId } : {}),
        ...(fromNumber ? { fromNumber } : {}),
        ...(toNumber ? { toNumber } : {}),
        ...(transcript ? { transcript } : {}),
        ...(transcriptSummary ? { transcriptSummary } : {}),
        endedAt: new Date(),
      })
      return c.json({
        ok: true,
        billedMinutes: result.billedMinutes,
        billedUsd: result.billedUsd,
        alreadyBilled: result.alreadyBilled,
      })
    } catch (err: any) {
      console.error('[Voice] EL webhook processing failed:', err?.message || err)
      return c.json(
        { error: 'metering_failed', detail: err?.message ?? String(err) },
        500,
      )
    }
  })

  /**
   * POST /voice/twilio/status/:projectId
   *
   * Twilio statusCallback handler. Signature-verified with Shogo's
   * env-configured auth token. Same `VoiceCallMeter` dedupe as the EL
   * webhook — whichever callback arrives first bills, the other is a
   * no-op.
   */
  router.post('/voice/twilio/status/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    const authToken = process.env.TWILIO_AUTH_TOKEN
    if (!authToken) {
      console.error(
        '[Voice] twilio status callback received but TWILIO_AUTH_TOKEN is not set',
      )
      return c.json({ error: 'Webhook not configured' }, 503)
    }

    const raw = await c.req.text()
    const bodyParams: Record<string, string> = {}
    for (const [k, v] of new URLSearchParams(raw).entries()) {
      bodyParams[k] = v
    }

    // Reconstruct the full URL exactly as Twilio signed it. Prefer the
    // x-forwarded-proto/host pair set by the edge proxy; fall back to
    // the Hono-supplied URL.
    const xfProto = c.req.header('x-forwarded-proto')
    const xfHost = c.req.header('x-forwarded-host') ?? c.req.header('host')
    let fullUrl: string
    if (xfProto && xfHost) {
      const path = new URL(c.req.url).pathname + new URL(c.req.url).search
      fullUrl = `${xfProto}://${xfHost}${path}`
    } else {
      fullUrl = c.req.url
    }

    const sig = c.req.header('X-Twilio-Signature') || c.req.header('x-twilio-signature')
    if (
      !verifyTwilioSignature({
        authToken,
        signatureHeader: sig ?? null,
        fullUrl,
        bodyParams,
      })
    ) {
      return c.json(
        { error: { code: 'unauthorized', message: 'Invalid Twilio signature' } },
        401,
      )
    }

    const status = bodyParams.CallStatus
    // Only bill on terminal status.
    if (status !== 'completed' && status !== 'failed' && status !== 'no-answer' && status !== 'busy' && status !== 'canceled') {
      return c.json({ ok: true, ignored: `status=${status}` })
    }

    const callSid = bodyParams.CallSid
    const durationSeconds = Number(bodyParams.CallDuration ?? '0') || 0
    const directionRaw = (bodyParams.Direction ?? '').toLowerCase()
    const direction: 'inbound' | 'outbound' = directionRaw.startsWith('outbound')
      ? 'outbound'
      : 'inbound'

    if (!callSid) {
      return c.json({ ok: true, ignored: 'no CallSid' })
    }

    // Authorize project context — we trust the :projectId segment
    // only after the signature passed. Resolve workspaceId from the
    // config (no user session on a webhook).
    const config = await prisma.voiceProjectConfig.findUnique({
      where: { projectId },
      select: { projectId: true, workspaceId: true },
    })
    if (!config) {
      return c.json({ ok: true, ignored: 'project_not_configured' })
    }

    try {
      const result = await recordCallUsage({
        projectId: config.projectId,
        workspaceId: config.workspaceId,
        direction,
        durationSeconds,
        callSid,
        fromNumber: bodyParams.From,
        toNumber: bodyParams.To,
        endedAt: new Date(),
      })
      return c.json({
        ok: true,
        billedMinutes: result.billedMinutes,
        billedUsd: result.billedUsd,
        alreadyBilled: result.alreadyBilled,
      })
    } catch (err: any) {
      console.error(
        '[Voice] Twilio statusCallback processing failed:',
        err?.message || err,
      )
      return c.json(
        { error: 'metering_failed', detail: err?.message ?? String(err) },
        500,
      )
    }
  })

  /**
   * DELETE /voice/twilio/number/:projectId
   *
   * Releases the Twilio number + EL phone registration, clears the
   * fields in VoiceProjectConfig. Stops recurring monthly debits.
   * Already-consumed monthly USD is not refunded (v1 behavior;
   * matches how most PSTN carriers handle mid-cycle releases).
   */
  router.delete('/voice/twilio/number/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeProject(c, projectId, 'project.settings:manage')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    const config = await prisma.voiceProjectConfig.findUnique({
      where: { projectId: authz.projectId },
    })
    if (!config?.twilioPhoneSid) {
      return c.json({ released: false, reason: 'no_number' })
    }

    const twResolved = resolveShogoTwilioClient()
    const elResolved = resolveShogoElevenLabsClient()
    const errors: string[] = []

    if ('client' in twResolved) {
      try {
        await twResolved.client.releaseNumber(config.twilioPhoneSid)
      } catch (err: any) {
        errors.push(`twilio: ${err?.message ?? String(err)}`)
      }
    } else {
      errors.push(`twilio: ${twResolved.error}`)
    }

    if (config.elevenlabsPhoneId) {
      if ('client' in elResolved) {
        try {
          await elResolved.client.deletePhoneNumber(config.elevenlabsPhoneId)
        } catch (err: any) {
          errors.push(`elevenlabs: ${err?.message ?? String(err)}`)
        }
      } else {
        errors.push(`elevenlabs: ${elResolved.error}`)
      }
    }

    await prisma.voiceProjectConfig.update({
      where: { projectId: authz.projectId },
      data: {
        twilioPhoneNumber: null,
        twilioPhoneSid: null,
        elevenlabsPhoneId: null,
        purchasedAt: null,
        monthlyRateDebitedFor: null,
      },
    })

    return c.json({
      released: true,
      ...(errors.length ? { warnings: errors } : {}),
    })
  })

  /**
   * POST /api/projects/:projectId/agents/sync
   *
   * Reconcile the project's `project_agents` rows against a manifest
   * supplied by `shogo deploy`. Creates rows for new names, patches
   * rows whose manifest fields differ, optionally prunes rows that
   * disappeared from the manifest. Voice-capable rows (with
   * `voiceId`) additionally provision / patch / delete the
   * underlying ElevenLabs agent.
   *
   * Body:
   *   {
   *     agents: Record<string, AgentManifest>,
   *     prune?: boolean,
   *     dryRun?: boolean,
   *   }
   *
   * Response:
   *   { created: string[], updated: string[], deleted: string[],
   *     errors: Array<{ name, message, status?, upstreamBody? }>,
   *     dryRun: boolean }
   *
   * `status` and `upstreamBody` are populated when the failure
   * originated from an external API client (e.g. ElevenLabs returning
   * 4xx on createAgent). They give the deploy CLI the raw provider
   * response so users can see the actual validation error rather than
   * a bare status code.
   */
  router.post('/projects/:projectId/agents/sync', async (c) => {
    const projectId = c.req.param('projectId')
    const authz = await authorizeProject(c, projectId, 'project:update')
    if (!authz.ok) {
      return c.json(
        { error: { code: authz.code, message: authz.message } },
        authz.status,
      )
    }

    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json(
        { error: { code: 'bad_request', message: 'Invalid JSON body' } },
        400,
      )
    }
    if (!body || typeof body !== 'object') {
      return c.json(
        { error: { code: 'bad_request', message: 'Invalid JSON body' } },
        400,
      )
    }
    const manifest = (body.agents ?? {}) as Record<string, unknown>
    const prune = body.prune === true
    const dryRun = body.dryRun === true

    if (!manifest || typeof manifest !== 'object') {
      return c.json(
        { error: { code: 'bad_request', message: '`agents` must be an object' } },
        400,
      )
    }

    const { syncProjectAgents } = await import(
      '../services/projectAgentSync.service'
    )

    const elClient = (() => {
      const r = resolveShogoElevenLabsClient()
      return 'error' in r ? null : r.client
    })()

    try {
      const result = await syncProjectAgents({
        projectId: authz.projectId,
        workspaceId: authz.workspaceId,
        manifest,
        prune,
        dryRun,
        elClient,
      })
      return c.json(result)
    } catch (err: any) {
      console.error('[Agents Sync] failed:', err?.message || err)
      return c.json(
        {
          error: {
            code: 'sync_failed',
            message: 'Failed to reconcile project agents',
            detail: err?.message ?? String(err),
          },
        },
        500,
      )
    }
  })

  return router
}

/**
 * Build a public-facing API URL. Twilio needs to reach our status
 * callback from the internet, so we prefer `SHOGO_PUBLIC_API_URL`
 * (set on every environment) over any local dev URL.
 */
function buildPublicApiUrl(path: string): string {
  const base =
    process.env.SHOGO_PUBLIC_API_URL ||
    process.env.APP_URL ||
    process.env.BETTER_AUTH_URL ||
    ''
  if (!base) return path
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : '/' + path}`
}
