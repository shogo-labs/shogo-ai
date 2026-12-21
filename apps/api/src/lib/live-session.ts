// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import type { ProxyTokenPayload } from './ai-proxy-token'
import { getMergedModelEntrySync } from '../services/model-registry.service'
import {
  isModelProviderConfigured,
  resolveVisibleModelsForWorkspace,
} from '../services/visible-models.service'
import { checkModelAccess } from '../services/access-policy.service'
import { getModelEntry, type ModelEntry } from '@shogo/model-catalog'

export interface LiveSessionStart {
  model?: string
  instructions?: string
  audio?: Record<string, unknown>
  input?: unknown
  store?: boolean
  delegation?: {
    type?: 'responses' | 'client'
    responses?: {
      model?: string
      instructions?: string
      tools?: unknown[]
      tool_choice?: unknown
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  [key: string]: unknown
}

/**
 * A Google Live session's opening message (`BidiGenerateContent`). Gemini has
 * its own protocol and no session-start object, so the first frame a client
 * sends is the Gemini `setup` itself.
 */
export interface GeminiLiveSetup {
  model?: string
  generationConfig?: Record<string, unknown>
  systemInstruction?: unknown
  tools?: unknown[]
  inputAudioTranscription?: Record<string, unknown>
  outputAudioTranscription?: Record<string, unknown>
  realtimeInputConfig?: Record<string, unknown>
  sessionResumption?: Record<string, unknown>
  contextWindowCompression?: Record<string, unknown>
  [key: string]: unknown
}

export interface GeminiLiveSessionStart {
  setup: GeminiLiveSetup
}

export type LiveSessionInput = LiveSessionStart | GeminiLiveSessionStart

/** Whether the opening message is a Gemini `setup` rather than `session.start`. */
export function isGeminiLiveSession(session: LiveSessionInput): session is GeminiLiveSessionStart {
  const setup = (session as GeminiLiveSessionStart)?.setup
  return !!setup && typeof setup === 'object' && !Array.isArray(setup)
}

/** Providers whose Live sessions this gateway can run. */
const LIVE_SESSION_PROVIDERS = new Set(['openai', 'google'])

const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  google: 'Google',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  local: 'Local',
  custom: 'Custom',
}

function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider
}

/** `models/gemini-4-live` and `gemini-4-live` name the same catalog model. */
export function normalizeLiveModelId(id: string): string {
  return id.startsWith('models/') ? id.slice('models/'.length) : id
}

/**
 * The OpenAI Live model a session falls back to when the caller names none:
 * EZ Mode's WebRTC default and the relay meter's fallback. One constant so the
 * two sites cannot drift (SHO-681).
 */
export const DEFAULT_OPENAI_LIVE_MODEL = 'gpt-live-1.1'

export type LiveValidation = {
  ok: true
  model: ModelEntry
  backendModel?: string
  upstreamModel: string
  upstreamBackendModel?: string
} | {
  ok: false
  status: 400 | 403 | 503
  code: string
  message: string
}

type VisibleCandidate = {
  id: string
  provider?: string
  kind?: string
  /** Former slugs of a DB row (carried since SHO-497). Absent on a payload
   *  from an older cloud. */
  aliases?: string[]
}

/**
 * Is `model` in this workspace's visible-models list?
 *
 * Matched in order:
 *
 *  1. Same id — a static-catalog slug, or a DB row resolving to this model.
 *  2. A live candidate naming the model another way: its `aliases` (a DB row's
 *     former slugs, shipped since SHO-497) contain the model id or its
 *     `apiModel`, or the candidate id *is* the `apiModel`.
 *  3. Legacy kind+provider fallback, for a cloud-connected desktop whose
 *     upstream predates SHO-497: that payload keys entries by an opaque DB id
 *     which can never id-match a locally resolved slug, and carries no
 *     aliases. It applies only when the candidate has no aliases, is the only
 *     live candidate for that provider, and its id is not a code-shipped
 *     catalog slug naming a *different* model — that last check is what lets
 *     two OpenAI live models coexist, so hiding one actually hides it.
 */
function visibleEntry(entries: VisibleCandidate[], model: ModelEntry): boolean {
  const soleLiveForProvider =
    model.kind === 'live'
      ? entries.filter((candidate) => candidate.kind === 'live' && candidate.provider === model.provider)
      : []
  return entries.some((candidate) => {
    if (candidate.id === model.id) return true
    if (model.kind !== 'live' || candidate.kind !== 'live') return false
    const aliases = candidate.aliases ?? []
    if (aliases.includes(model.id) || aliases.includes(model.apiModel)) return true
    if (candidate.id === model.apiModel) return true
    // A candidate that names itself through aliases has already had its
    // chance above — don't let it match a different model by provider alone.
    if (aliases.length > 0) return false
    if (candidate.provider !== model.provider || soleLiveForProvider.length !== 1) return false
    return getModelEntry(candidate.id) === undefined
  })
}

/**
 * The per-member model gate for a live session, or `null` when it may start.
 *
 * Live sessions used to check only the workspace ceiling, so a member narrowed
 * to economy could start a premium live model (SHO-417, §3/§5). The acting
 * person comes from the proxy token the same way the chat routes resolve it.
 */
async function liveModelAccess(
  tokenPayload: ProxyTokenPayload,
  modelId: string,
  code: 'model_not_visible' | 'backend_model_not_visible' = 'model_not_visible',
): Promise<LiveValidation | null> {
  // No acting person still gets the workspace ceiling: it never depended on a
  // member row, and a token without a user id must not skip the allowlist.
  const userId = tokenPayload.actingUserId || tokenPayload.userId || null
  const decision = await checkModelAccess(tokenPayload.workspaceId, userId, modelId, {
    projectId: tokenPayload.projectId,
    actorUserId: tokenPayload.userId ?? null,
  })
  if (decision.allowed) return null
  return {
    ok: false,
    status: 403,
    code,
    message: `Live model '${modelId}' is not available for this workspace.`,
  }
}

/**
 * The shared front half of a Live session gate: resolve the model, prove its
 * provider is reachable, prove the workspace can see it and the acting member
 * may use it. Both the OpenAI and the Google shapes run this unchanged.
 */
async function admitLiveModel(
  tokenPayload: ProxyTokenPayload,
  modelId: string,
  options: { allowCloudForwarding?: boolean },
): Promise<{ ok: true; model: ModelEntry; visible: Awaited<ReturnType<typeof resolveVisibleModelsForWorkspace>> } | Extract<LiveValidation, { ok: false }>> {
  const model = modelId ? getMergedModelEntrySync(normalizeLiveModelId(modelId)) : undefined
  if (!model || model.kind !== 'live') {
    return {
      ok: false,
      status: 400,
      code: 'model_not_found',
      message: `Live model '${modelId || '(missing)'}' is not available.`,
    }
  }
  const cloudConfigured =
    options.allowCloudForwarding &&
    process.env.SHOGO_LOCAL_MODE === 'true' &&
    !!process.env.SHOGO_API_KEY
  if (!LIVE_SESSION_PROVIDERS.has(model.provider) || (!isModelProviderConfigured(model.provider) && !cloudConfigured)) {
    return {
      ok: false,
      status: 503,
      code: 'provider_not_configured',
      message: `The ${providerLabel(model.provider)} provider is not configured for Live Sessions.`,
    }
  }

  const visible = await resolveVisibleModelsForWorkspace(tokenPayload.workspaceId, { includeLive: true })
  if (!visibleEntry(visible.catalogModels, model)) {
    return {
      ok: false,
      status: 403,
      code: 'model_not_visible',
      message: `Live model '${modelId}' is not available for this workspace.`,
    }
  }
  // The per-member gate, not just the workspace ceiling: a member whose role is
  // narrowed to economy must not start a premium live session (SHO-417, §3/§5).
  const liveAccess = await liveModelAccess(tokenPayload, model.id)
  if (liveAccess) return liveAccess as Extract<LiveValidation, { ok: false }>

  return { ok: true, model, visible }
}

/**
 * Validate a Live session before any audio or provider request is started.
 *
 * Two shapes are accepted: the OpenAI `session.start` body, and the Gemini
 * `setup` object Gemini Live opens with. The model may be named with or
 * without its `models/` prefix.
 */
export async function validateLiveSessionStart(
  tokenPayload: ProxyTokenPayload,
  session: LiveSessionInput,
  options: { allowCloudForwarding?: boolean } = {},
): Promise<LiveValidation> {
  if (isGeminiLiveSession(session)) {
    return validateGeminiLiveSession(tokenPayload, session.setup, options)
  }
  const openaiSession = session as LiveSessionStart
  const modelId = typeof openaiSession.model === 'string' ? openaiSession.model : ''
  const admitted = await admitLiveModel(tokenPayload, modelId, options)
  if (!admitted.ok) return admitted
  const { model, visible } = admitted

  const delegation = openaiSession.delegation
  if (model.provider !== 'openai') {
    // A Google session is opened with `setup`, never `session.start`, and
    // Google has no server-run backend for `responses` delegation.
    if (delegation?.type === 'responses') {
      return {
        ok: false,
        status: 400,
        code: 'backend_model_not_supported',
        message: `${providerLabel(model.provider)} Live runs the conversation itself; responses delegation is only available on OpenAI Live models.`,
      }
    }
    return {
      ok: false,
      status: 400,
      code: 'gemini_setup_required',
      message: `Open '${modelId}' with a Gemini setup frame — the first message must be { setup: { model } }, not session.start.`,
    }
  }

  if (delegation?.type === 'responses') {
    const backendModelId = delegation.responses?.model
    if (!backendModelId || typeof backendModelId !== 'string') {
      return {
        ok: false,
        status: 400,
        code: 'backend_model_required',
        message: 'Responses delegation requires delegation.responses.model.',
      }
    }
    const backend = getMergedModelEntrySync(backendModelId)
    if (!backend || backend.kind === 'live' || backend.provider !== 'openai') {
      return {
        ok: false,
        status: 400,
        code: 'backend_model_not_supported',
        message: `Backend model '${backendModelId}' must be a visible OpenAI chat model.`,
      }
    }
    if (!visibleEntry(visible.catalogModels, backend)) {
      return {
        ok: false,
        status: 403,
        code: 'backend_model_not_visible',
        message: `Backend model '${backendModelId}' is not available for this workspace.`,
      }
    }
    const backendAccess = await liveModelAccess(tokenPayload, backendModelId, 'backend_model_not_visible')
    if (backendAccess) return backendAccess
    return {
      ok: true,
      model,
      backendModel: backendModelId,
      upstreamModel: model.apiModel,
      upstreamBackendModel: backend.apiModel,
    }
  }

  if (delegation?.type && delegation.type !== 'client') {
    return {
      ok: false,
      status: 400,
      code: 'invalid_delegation',
      message: `Unsupported delegation type '${delegation.type}'. Use 'responses' or 'client'.`,
    }
  }

  return { ok: true, model, upstreamModel: model.apiModel }
}

/**
 * Google Live has no session object: the client's `setup` carries the model and
 * the whole generation configuration, and our only job at the gate is to prove
 * the session is allowed and to rewrite the model to the provider's naming
 * (`models/<id>`). Resumption and context compression are merged in by the
 * relay, which owns the upstream connection.
 */
async function validateGeminiLiveSession(
  tokenPayload: ProxyTokenPayload,
  setup: GeminiLiveSetup,
  options: { allowCloudForwarding?: boolean },
): Promise<LiveValidation> {
  const modelId = typeof setup.model === 'string' ? normalizeLiveModelId(setup.model) : ''
  const admitted = await admitLiveModel(tokenPayload, modelId, options)
  if (!admitted.ok) return admitted
  if (admitted.model.provider !== 'google') {
    return {
      ok: false,
      status: 400,
      code: 'gemini_setup_required',
      message: `'${modelId}' is not a Google Live session model.`,
    }
  }
  // `delegation` belongs to the OpenAI protocol. Reject the one form that asks
  // the server to run a backend model rather than silently dropping it.
  const delegation = (setup as { delegation?: { type?: string } }).delegation
  if (delegation?.type === 'responses') {
    return {
      ok: false,
      status: 400,
      code: 'backend_model_not_supported',
      message: 'Google Live runs the conversation itself; responses delegation is only available on OpenAI Live models.',
    }
  }
  return {
    ok: true,
    model: admitted.model,
    upstreamModel: `models/${admitted.model.apiModel}`,
  }
}
