// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * AI Model Proxy Routes
 *
 * Provides both OpenAI-compatible and Anthropic-native API proxies:
 * - Authenticates requests via project-scoped tokens (no raw API keys exposed)
 * - Routes to Anthropic or OpenAI based on the requested model
 * - Supports streaming (SSE) and non-streaming responses
 * - Logs usage events for analytics and billing
 *
 * Endpoints:
 * - POST /ai/v1/chat/completions       - OpenAI-compatible chat completions
 * - GET  /ai/v1/models                 - List available models
 * - POST /ai/anthropic/v1/messages     - Anthropic-native pass-through (for agent-runtime)
 * - POST /ai/anthropic/v1/messages/count_tokens - Token counting pass-through
 * - GET  /ai/anthropic/v1/models       - Anthropic models pass-through  
 * - POST /ai/proxy/tokens              - Generate a proxy token for a project
 *
 * Authentication:
 * - OpenAI-compatible: `Authorization: Bearer <proxy-token>`
 * - Anthropic-native: `x-api-key: <proxy-token>` (agent-runtime sends this)
 *
 * Environment Variables:
 * - ANTHROPIC_API_KEY: Anthropic API key (server-side only)
 * - OPENAI_API_KEY: OpenAI API key (server-side only)
 * - AI_PROXY_SECRET: Secret for signing proxy tokens (falls back to BETTER_AUTH_SECRET)
 */

import { metrics } from '@opentelemetry/api'
import { Hono } from 'hono'
import { prisma } from '../lib/prisma'
import {
  claimsSystemScope,
  generateProxyToken,
  verifyProxyToken,
  type ProxyTokenPayload,
} from '../lib/ai-proxy-token'
import {
  MAX_TITLE_INPUT_CHARS,
  MAX_TITLE_OUTPUT_TOKENS,
  getTitleGenerationModelId,
} from '../lib/title-model'
import {
  LEARN_COACH_MAX_INPUT_CHARS,
  LEARN_COACH_MAX_OUTPUT_TOKENS,
  LEARN_COACH_MODEL_ID,
} from '../lib/learn-coach-model'
import { MAX_DIGEST_INPUT_CHARS } from '../lib/analytics-digest-collector'
import { getSummarizerModelId } from '../lib/summarizer-model'
import { ABUSE_JUDGE_MAX_INPUT_CHARS, ABUSE_JUDGE_MAX_OUTPUT_TOKENS } from '../config/abuse-config'
import {
  CONTEXT_SUMMARY_MAX_INPUT_CHARS,
  CONTEXT_SUMMARY_MAX_OUTPUT_TOKENS,
} from '../services/chat-history-seed.service'
import { isRuntimeOwnerBanned } from '../lib/runtime-owner-ban'
import { verifyRuntimeToken } from '../lib/runtime-token'
import { resolveApiKey } from './api-keys'
import { resolveApiKeyForRequest } from '../lib/api-key-request'
import { getSignupTrustHold, SignupTrustHoldError } from '../lib/signup-trust'
import { getDbRoutingConfigSync, getMergedModelEntrySync, type ModelUpstreamFallback } from '../services/model-registry.service'
import {
  allowedAutoTiers,
  checkModelAccess,
  getEffectiveAccess,
  isModelAllowedFor,
  recordAccessEvent,
} from '../services/access-policy.service'
import { REQUESTER_TICKET_HEADER, verifyRequesterTicketInWorkspace } from '../lib/requester-ticket'
import { getRbacMode } from '../lib/authz/mode'
import { authorize, denialResponse } from '../lib/authz'
import { SYSTEM_PROJECT_ID, SYSTEM_WORKSPACE_ID } from '../lib/internal-proxy-config'
import { isNonProjectSentinel } from '../lib/project-sentinel'
import { isModelAccessibleForWorkspace } from '../lib/model-access'
import { getNativeProviderApiKeySync } from '../services/provider-credentials.service'
import {
  describeProviderError,
  isRetryableProviderError,
  parseProviderErrorBody,
} from '../lib/provider-error'
import {
  resolveVisibleModelsForWorkspace,
  isModelProviderConfigured,
} from '../services/visible-models.service'
import { wipeCloudKeyIfRejected } from '../lib/cloud-key-wipe'
import {
  USAGE_MEMBER_HEADER,
  USAGE_PROJECT_HEADER,
  USAGE_WORKSPACE_HEADER,
  resolveHostedUsageAttribution,
} from '../lib/hosted-usage-attribution'
import { cloudPassthroughHeaders, forwardToShogoCloud, type CloudUsageAttribution } from '../lib/cloud-request-forward'
import { getShogoCloudUrl } from '../lib/cloud-urls'
import { getRuntimeManager } from '../lib/runtime'
import { beginCapture } from '../lib/proxy-capture'
import {
  buildGeminiNativeBody,
  convertGeminiNativeResponse,
  createGeminiNativeSseRewriter,
  geminiNativeEndpoint,
  hasGeminiVideoTurn,
  type NativeChatMessage,
  type NativeTranslationRequest,
} from '../lib/gemini-native'
import {
  MODEL_CATALOG,
  MODEL_ALIASES,
  IMAGE_MODEL_CATALOG,
  VIDEO_MODEL_CATALOG,
  MUSIC_MODEL_CATALOG,
  AGENT_MODE_DEFAULTS,
  OPENROUTER_MODEL_PREFIX,
  resolveAgentModeDefault,
  getMaxOutputTokens,
  modelSupportsAudioInput,
  modelSupportsVideoInput,
  stripVideoMimeParams,
  isLiveModel,
  isOpenRouterModel,
  isAutoModel,
  stripOpenRouterPrefix,
  supportsAdaptiveThinking,
  type Provider,
  type ImageProvider,
  type ImageModelEntry,
  type ModelOptionField,
  type VideoModelEntry,
  getVideoModelEntry,
  type MusicModelEntry,
  getMusicModelEntry,
  mergeModelOptions,
  endpointsOf,
  supportsLastFrame,
  resolveMediaModelId,
  type AgentMode,
  type ModelTier,
} from '@shogo/model-catalog'
import { countPrefixMismatchDrops, tolerateThinkingPrefixMismatch } from '../lib/anthropic-thinking-binding'
import { randomUUID } from 'node:crypto'
import { openaiSafetyIdentifier } from '../lib/openai-safety-identifier'
import { resolveAutoTierModel, resolveInstanceAgentModelDefaults } from '../lib/runtime/agent-model-defaults'
import { putVideoJob, getVideoJob, claimVideoCharge, type VideoJobRecord } from '../lib/video-job-store'
import { put3dJob, get3dJob, claim3dCharge } from '../lib/3d-job-store'
import {
  DEFAULT_TRIPO_MODEL,
  DEFAULT_TRIPO_RIG_MODEL,
  TRIPO_CONVERT_FORMATS,
  TRIPO_MAX_ANIMATIONS,
  TRIPO_MODELS,
  TRIPO_OPS,
  type TripoOp,
  estimateTripoCredits,
  getTripoModel,
  isFileToken,
  isHttpsUrl,
  isTaskId,
  parseDataUri,
  tripoCreateTask,
  tripoGetTask,
  tripoUploadFile,
  TripoApiError,
} from '../lib/tripo-3d'

// =============================================================================
// Types
// =============================================================================

/**
 * Anthropic prompt-cache directive. Wire shape is `{ type: 'ephemeral', ttl?: '5m' | '1h' }`.
 * Kept loose (string) to avoid going stale if Anthropic adds new variants.
 */
interface AnthropicCacheControl { type: string; ttl?: string }

/** Vercel AI SDK provider-options shape for Anthropic (per-message / per-block / top-level). */
interface AnthropicProviderOptions { cacheControl?: AnthropicCacheControl }
interface ProviderOptionsField {
  anthropic?: AnthropicProviderOptions
  /** Shogo's private provider options namespace for custom upstreams. */
  shogo?: {
    thinking?: { type?: 'enabled' | 'disabled' }
    reasoning_effort?: string
  }
}

/** A content block on a chat-completion message. We accept both OpenAI-shaped
 *  parts and Anthropic-shaped passthrough metadata so SDK clients that set
 *  `providerOptions.anthropic.cacheControl` (or pre-translated `cache_control`)
 *  on individual parts have those preserved through to the Anthropic body. */
interface ChatCompletionContentBlock {
  type: string
  text?: string
  image_url?: { url: string }
  /** OpenAI Chat Completions audio-input shape. Only forwarded as-is to
   *  upstream OpenAI; only models with `capabilities.supportsAudioInput`
   *  (currently `gpt-audio`) accept it — see the `input_audio` validation
   *  in the `/ai/v1/chat/completions` handler below. */
  input_audio?: { data: string; format: string }
  /** OpenRouter video-input shape. Only video-native models
   *  (`capabilities.supportsVideoInput`) accept it — see the `video_url`
   *  validation and the `image_url` → `video_url` bridge in
   *  `buildOpenAICompatibleBody`. */
  video_url?: { url: string }
  /** Anthropic-native passthrough (used when client pre-translated). */
  cache_control?: AnthropicCacheControl
  /** Vercel AI SDK style; translated to wire `cache_control` in convertToAnthropicFormat. */
  providerOptions?: ProviderOptionsField
}

/** OpenAI-compatible chat completion request */
export interface ChatCompletionRequest {
  model: string
  messages: Array<{
    // `developer` is OpenAI's reasoning-model alias for the system prompt;
    // accept it here so callers routed through the OpenAI chat-completions
    // shape (pi-ai's openai-completions provider) don't trip the converter.
    role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
    content: string | Array<ChatCompletionContentBlock>
    name?: string
    tool_call_id?: string
    tool_calls?: Array<{
      id: string
      type: 'function'
      function: { name: string; arguments: string }
    }>
    /** Per-message provider options. The Anthropic cache directive is applied
     *  to the last content block of the message (matching SDK semantics). */
    providerOptions?: ProviderOptionsField
  }>
  temperature?: number
  top_p?: number
  max_tokens?: number
  stream?: boolean
  stop?: string | string[]
  tools?: Array<{
    type: 'function'
    function: {
      name: string
      description?: string
      parameters?: Record<string, unknown>
    }
    /** Anthropic-native passthrough (pi-ai's `cacheControlFormat: 'anthropic'`). */
    cache_control?: AnthropicCacheControl
  }>
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; function: { name: string } }
  /** OpenAI-compatible reasoning controls forwarded to DeepSeek. */
  thinking?: { type: 'enabled' | 'disabled' }
  reasoning_effort?: string
  /** DeepSeek requires this field on replayed assistant tool-call messages. */
  reasoning_content?: string
  /** Server-set on every OpenAI-bound call (SHO-731); never trusted from a client. */
  safety_identifier?: string
  /** Deprecated OpenAI field, stripped on OpenAI-bound bodies (SHO-731). */
  user?: string
  /** Top-level provider options. The Anthropic cache directive is applied to
   *  the last system block AND the last user message's last content block,
   *  matching Anthropic's documented cacheable anchors. */
  providerOptions?: ProviderOptionsField
}

/** Model routing configuration (derived from the shared catalog) */
export interface ModelConfig {
  provider: Provider
  apiModel: string
  displayName: string
  /** Custom-provider (`provider === 'custom'`) OpenAI-compatible base URL. */
  baseUrl?: string
  /** Custom-provider decrypted upstream API key. */
  apiKey?: string
  /** Custom-provider auth style for attaching the key. */
  authStyle?: 'bearer' | 'api-key-header'
  /** Model-configured reasoning effort, used by upstreams such as DeepSeek. */
  reasoningEffort?: string
  /** Optional upstream identifier for provider-specific body compatibility. */
  upstream?: string
  /** Pre-first-byte failover target (DeepSeek direct while Hoshi 2.0 is on OpenRouter). */
  fallback?: ModelUpstreamFallback
  /** OpenRouter `provider` routing preferences from model capabilities. */
  openrouterProvider?: Record<string, unknown>
}

// =============================================================================
// Model Registry — built from the shared catalog
// =============================================================================

const MODEL_REGISTRY: Record<string, ModelConfig> = {}

for (const entry of Object.values(MODEL_CATALOG)) {
  MODEL_REGISTRY[entry.id] = {
    provider: entry.provider,
    apiModel: entry.apiModel,
    displayName: entry.displayName,
  }
}

for (const [alias, canonicalId] of Object.entries(MODEL_ALIASES)) {
  if (MODEL_REGISTRY[canonicalId]) {
    MODEL_REGISTRY[alias] = MODEL_REGISTRY[canonicalId]
  }
}

// =============================================================================
// Provider Routing
// =============================================================================

/**
 * Resolve a model name to its configuration.
 * Supports exact matches and prefix matching (e.g., "claude-3" matches the first claude-3.x model).
 */
export function resolveModel(model: string): ModelConfig | null {
  // Agent mode aliases — resolve via resolveAgentModel (handles local vs cloud)
  if (model === 'basic' || model === 'advanced') {
    const { resolvedModel, isLocal } = resolveAgentModel(model)
    if (isLocal) {
      return { provider: 'local', apiModel: resolvedModel, displayName: model }
    }
    return resolveModel(resolvedModel)
  }

  // OpenRouter — model id has the `openrouter:` prefix; the suffix is the
  // canonical OpenRouter model id (e.g. `meta-llama/llama-3.1-405b-instruct`).
  if (isOpenRouterModel(model)) {
    const apiModel = stripOpenRouterPrefix(model)
    return { provider: 'openrouter', apiModel, displayName: apiModel }
  }

  // DB-defined models (incl. custom OpenAI-compatible providers like MiMo).
  // These augment and override the static catalog, so consult them before
  // the static MODEL_REGISTRY. Resolves DB aliases internally.
  const dbRouting = getDbRoutingConfigSync(model)
  if (dbRouting) {
    return {
      provider: dbRouting.provider as Provider,
      apiModel: dbRouting.apiModel,
      displayName: dbRouting.displayName,
      baseUrl: dbRouting.baseUrl,
      apiKey: dbRouting.apiKey,
      authStyle: dbRouting.authStyle,
      reasoningEffort: dbRouting.reasoningEffort,
      upstream: dbRouting.upstream,
      fallback: dbRouting.fallback,
      openrouterProvider: dbRouting.openrouterProvider,
    }
  }

  // Exact match
  if (MODEL_REGISTRY[model]) {
    return MODEL_REGISTRY[model]
  }

  // Prefix match (e.g., "claude-3.5-sonnet" → "claude-3-5-sonnet-20241022")
  for (const [key, config] of Object.entries(MODEL_REGISTRY)) {
    if (key.startsWith(model) || config.apiModel.startsWith(model)) {
      return config
    }
  }

  // Infer provider from model name
  // Local development may use an arbitrary Ollama model id that is not part
  // of Shogo's static catalog (for example `qwen2.5:3b`). When the local LLM
  // is configured, route unknown ids to the OpenAI-compatible local endpoint
  // instead of rejecting them as unsupported cloud models.
  if (isLocalDev && process.env.LOCAL_LLM_BASE_URL) {
    return {
      provider: 'local',
      apiModel: model,
      displayName: model,
    }
  }
  if (model.startsWith('claude')) {
    return {
      provider: 'anthropic',
      apiModel: model,
      displayName: model,
    }
  }
  if (model.startsWith('gpt')) {
    return {
      provider: 'openai',
      apiModel: model,
      displayName: model,
    }
  }

  return null
}

/**
 * Resolve the access tier for a model id, honoring DB-defined models (incl.
 * custom providers) over the static catalog so admin-configured tiers gate
 * correctly. Falls back to the static heuristic for unknown ids.
 */
export function resolveModelTier(model: string): ModelTier {
  const dbEntry = getMergedModelEntrySync(model)
  if (dbEntry) return dbEntry.tier
  return getModelTier(model)
}

/**
 * Whether a model accepts `input_audio` content blocks natively, honoring
 * DB-defined models (incl. custom OpenAI-compatible providers like MiMo v2.5,
 * which backs the `hoshi-1.0` public alias) over the static catalog.
 *
 * `modelSupportsAudioInput` (from `@shogo/model-catalog`) only knows about
 * the static `MODEL_CATALOG` (e.g. `gpt-audio`) — it can't see admin-entered
 * `capabilities` on `ModelDefinition` rows, since that package can't depend
 * on `model-registry.service.ts`. Mirrors the `resolveModelTier` pattern above.
 */
export function resolveModelSupportsAudioInput(model: string): boolean {
  const dbEntry = getMergedModelEntrySync(model)
  if (dbEntry) return dbEntry.capabilities?.supportsAudioInput === true
  return modelSupportsAudioInput(model)
}

/**
 * Whether a model accepts video input natively, honoring DB-defined models
 * (e.g. GLM 5.3 Flash on OpenRouter) as well as the static catalog (the
 * Google-direct Gemini models, which take video as `image_url` +
 * `data:video/*`). Mirrors `resolveModelSupportsAudioInput`.
 *
 * The catalog is consulted first. A seeded `ModelDefinition` row carries no
 * `capabilities` of its own, and the merged entry replaces the catalog entry
 * wholesale, so reading the DB row first erased video support the catalog
 * declares (SHO-495). A DB row can still grant the flag to a model the
 * catalog does not know.
 *
 * BYOK `openrouter:` ids we have no metadata for are treated as allowed and
 * let upstream decide: OpenRouter drops every endpoint that can't take video
 * from the candidate list, so the worst case is a 400 naming the model rather
 * than video bytes being silently dropped locally.
 */
export function resolveModelSupportsVideoInput(model: string): boolean {
  if (modelSupportsVideoInput(model)) return true
  const dbEntry = getMergedModelEntrySync(model)
  if (dbEntry?.capabilities?.supportsVideoInput === true) return true
  return isOpenRouterModel(model)
}

/**
 * Get the API key for a provider.
 */
export function getProviderApiKey(provider: Provider): string | null {
  switch (provider) {
    case 'anthropic':
    case 'openai':
    case 'google':
    case 'openrouter':
      // DB-stored (admin-entered, encrypted) key first, else the env var.
      return getNativeProviderApiKeySync(provider)
    case 'local':
      return 'local'
    default:
      // 'custom' providers carry their (decrypted) key on the ModelConfig,
      // resolved by `resolveModelApiKey` below — not from an env var.
      return null
  }
}

/**
 * Resolve the upstream API key for a resolved model. Custom providers carry
 * their decrypted key on the config (from the encrypted DB row); everything
 * else reads the server-side env var for its provider.
 */
export function resolveModelApiKey(modelConfig: ModelConfig): string | null {
  if (modelConfig.provider === 'custom') return modelConfig.apiKey || null
  return getProviderApiKey(modelConfig.provider)
}

/**
 * OpenAI-shaped 403 for a model the acting person may not use (SHO-417). The
 * code is `model_not_allowed` so the app can say "ask an admin" instead of
 * showing a raw provider error.
 */
function modelNotVisibleResponse(c: any, model: string) {
  return c.json(
    {
      error: {
        message: `Model '${model}' is not available for you. Ask a workspace admin for access.`,
        type: 'permission_error',
        code: 'model_not_allowed',
      },
    },
    403
  )
}

/**
 * Resolve 'basic' / 'advanced' agent modes to actual model names.
 *
 * When local mode and LOCAL_LLM_BASE_URL are set: use admin-configured local models.
 * Otherwise: use defaults from the shared model catalog.
 */
function resolveAgentModel(model: string): { resolvedModel: string; isLocal: boolean } {
  const localBaseUrl = isLocalDev ? process.env.LOCAL_LLM_BASE_URL : undefined
  if (localBaseUrl) {
    if (model === 'basic') {
      return { resolvedModel: process.env.LOCAL_LLM_BASIC_MODEL || 'llama3', isLocal: true }
    }
    if (model === 'advanced') {
      return { resolvedModel: process.env.LOCAL_LLM_ADVANCED_MODEL || 'llama3', isLocal: true }
    }
    return { resolvedModel: model, isLocal: true }
  }
  if (model === 'basic' || model === 'advanced') {
    return { resolvedModel: resolveAgentModeDefault(model as AgentMode), isLocal: false }
  }
  return { resolvedModel: model, isLocal: false }
}

/**
 * Resolve the model a request actually runs on.
 *
 * Every other Shogo surface accepts `auto` (the model picker, the agent
 * runtime's `AGENT_AUTO_TIER_MAP`, `voice.ts`), but the gateway only mapped
 * `basic`/`advanced`, so `auto` fell through to `resolveModel('auto')` and
 * 400'd with `model_not_found`.
 *
 * `auto` means the workspace's Auto **standard** tier, resolved by
 * `resolveAutoTierModel` — the same map agent runtimes are spawned with: the
 * connected cloud's on a cloud-forwarding desktop, otherwise admin overrides
 * (`getAutoTierOverrides()`) over `AUTO_MODEL_DEFAULTS`, capped to a model the
 * workspace is entitled to. Everything else goes through `resolveAgentModel`
 * unchanged.
 *
 * Call this before anything reads `request.model`, so visibility, tier
 * gating, billing and capture all see the concrete id.
 */
export async function resolveRequestModel(
  model: string,
  workspaceId: string,
  userId?: string | null,
): Promise<{ resolvedModel: string; isLocal: boolean }> {
  if (!isAutoModel(model)) return resolveAgentModel(model)
  // Local dev against an Ollama-style backend: same model `basic` maps to,
  // since the tier map's ids do not exist there.
  if (isLocalDev && process.env.LOCAL_LLM_BASE_URL) {
    return { resolvedModel: process.env.LOCAL_LLM_BASIC_MODEL || 'llama3', isLocal: true }
  }
  // `auto` must resolve inside the acting person's set, not the workspace's
  // (SHO-417, AC3): resolving to the workspace standard-tier model and then
  // 403ing would refuse a request the person could have served. The tiers come
  // from the instance's defaults (the connected cloud's on a desktop), so a
  // cloud id is not narrowed back to a local one (SHO-481).
  if (userId) {
    const defaults = await resolveInstanceAgentModelDefaults(workspaceId)
    const configured = Object.fromEntries(
      Object.entries(defaults.autoTiers).map(([tier, entry]) => [tier, entry.id]),
    )
    const narrowed = await allowedAutoTiers(workspaceId, userId, configured)
    if (narrowed?.standard) return { resolvedModel: narrowed.standard, isLocal: false }
  }
  const entry = await resolveAutoTierModel(workspaceId, 'standard')
  return { resolvedModel: entry.id, isLocal: false }
}

// =============================================================================
// Streaming Resilience — retry + mid-stream error visibility + SSE keepalive
// =============================================================================
//
// These helpers harden the upstream legs that hit Anthropic (or Shogo Cloud,
// which fronts Anthropic). They are modelled on `@anthropic-ai/sdk` (the
// library Claude Code CLI uses internally) and fix the failure modes that
// surface to users as "Claude connection lost":
//
//  1. Transient 429 / 5xx / 529 "overloaded_error" / TCP reset on the initial
//     POST — retried here instead of bubbling to the agent runtime.
//  2. Mid-stream disconnect where Anthropic's response body aborts after
//     `message_start` but before `message_stop`. Previously the SSE pipe
//     closed silently at EOF and the downstream SDK threw an opaque error.
//     We now inject an Anthropic-shaped `event: error` frame so the SDK
//     surfaces a typed, actionable error.
//  3. Opus-specific idle timeouts: Opus pauses tens of seconds during
//     extended thinking. Intermediate proxies (Cloudflare ~100s, AWS ALB
//     default 60s, Kubernetes Ingress often 60s) kill idle TCP in that
//     window. We emit SSE keepalive comments (`: keepalive\n\n`) every
//     KEEPALIVE_INTERVAL_MS when upstream is silent — parsers ignore
//     comments but intermediaries see live traffic.
//
// Parity notes vs @anthropic-ai/sdk (>= v0.30):
//   - SDK default `maxRetries`: 2. We use 2 for cloud hops (where upstream
//     already retries) and 3 for direct Anthropic hops (slightly more
//     aggressive since we are the only retry layer).
//   - SDK retries 408/409/429 + all 5xx. We add 425 (Too Early) + 529
//     (Anthropic Overloaded) which both Claude Code and the Python SDK
//     treat as retryable.
//   - SDK: exponential backoff with jitter honoring Retry-After /
//     Retry-After-Ms. Matching us. Cap at 30s (guard against buggy
//     upstream wedging a worker).
//
// We intentionally DO NOT retry mid-stream: Anthropic's Messages API has no
// resume-by-event-id semantics, so a silent retry would duplicate tokens.
// The agent runtime handles turn-level retries safely (same tool_use ids).

/** HTTP status codes that are worth retrying against Anthropic / Shogo Cloud. */
const ANTHROPIC_RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

/** Node/undici network error codes that indicate a retry-able transient fault. */
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

/** How long upstream can be silent before we send a keepalive comment. */
const KEEPALIVE_INTERVAL_MS = 15_000

/**
 * Env escape-hatch: set to disable retries in the cloud-forwarding path.
 * Prevents 3x (local) * 3x (cloud) = 9 attempt amplification when both
 * layers run this same code. When unset, we use a smaller attempt budget
 * (2) for cloud hops as a safe default.
 */
const SHOGO_CLOUD_DISABLE_LOCAL_RETRY =
  process.env.SHOGO_CLOUD_DISABLE_LOCAL_RETRY === 'true'

export interface RetryOptions {
  /**
   * Max attempts (inclusive of the first try). Defaults: 3 for direct
   * Anthropic hops, 2 for cloud hops (upstream has its own retries).
   */
  maxAttempts?: number
  /** Base delay for exponential backoff, in ms. Default 500. */
  baseDelayMs?: number
  /** Upper bound on a single wait, in ms. Default 8000. */
  maxDelayMs?: number
  /** Label used in logs (e.g. "anthropic" or "shogo-cloud"). */
  label?: string
  /** AbortSignal — when aborted we stop retrying immediately. */
  signal?: AbortSignal
}

export function isRetryableNetworkError(err: any): boolean {
  if (!err) return false
  const code = err.code || err.cause?.code
  if (code && RETRYABLE_ERROR_CODES.has(code)) return true
  // undici surfaces many network faults as { name: 'TypeError', message: 'fetch failed' }
  const msg = String(err.message || '')
  if (/fetch failed|socket hang up|network.*error|terminated/i.test(msg)) return true
  return false
}

/**
 * Parse a `Retry-After` header value (RFC 7231 §7.1.3): integer seconds or
 * HTTP-date. Result is in milliseconds, capped at 30s.
 */
export function parseRetryAfter(header: string | null): number | null {
  if (!header) return null
  const asInt = Number(header)
  if (Number.isFinite(asInt) && asInt >= 0) return Math.min(asInt * 1000, 30_000)
  const asDate = Date.parse(header)
  if (Number.isFinite(asDate)) return Math.max(0, Math.min(asDate - Date.now(), 30_000))
  return null
}

/**
 * Parse Anthropic's `Retry-After-Ms` header (milliseconds, integer).
 * Capped at 30s to avoid wedging a worker on a buggy upstream.
 */
export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null
  const ms = Number(header)
  if (!Number.isFinite(ms) || ms < 0) return null
  return Math.min(ms, 30_000)
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Split-frame-safe terminal-event detector.
 *
 * A TCP read can cleave `"type":"message_stop"` across two chunks, so the
 * caller must scan a rolling tail buffer — not individual chunks. We line-
 * match against `data:` lines so a value that coincidentally quotes the
 * string in a text delta cannot false-positive us.
 */
export const TERMINAL_EVENT_RE =
  /(?:^|\n)data:[^\n]*"type"\s*:\s*"(message_stop|error)"/

/**
 * Terminal markers on an OpenAI-compatible stream: the `[DONE]` sentinel every
 * provider ends with, an `{"error": …}` chunk, or a resolved `finish_reason`.
 * Without this the wrapper would call every completed OpenAI/Google stream
 * "truncated" and append a synthetic error frame after a finished answer.
 */
export const OPENAI_TERMINAL_EVENT_RE =
  /(?:^|\n)data:\s*\[DONE\]|(?:^|\n)data:\s*\{\s*"error"|(?:^|\n)data:[^\n]*"finish_reason"\s*:\s*"(?!null)[a-zA-Z_]+"/

/**
 * Terminal markers on OpenAI's **Responses** API (`/v1/responses`), which ends
 * with a named event rather than `[DONE]`:
 *
 *     event: response.completed
 *     data: {"type":"response.completed","response":{…whole response…}}
 *
 * `response.incomplete` (a `max_output_tokens` stop) and `response.failed` are
 * the other two ways it closes a body. Without this dialect every finished
 * GPT-5.x turn looked truncated and got a retryable error frame appended
 * (SHO-644). The `data:` line carries the entire response, which is why the
 * scan has to see each chunk rather than an 8 KB tail.
 */
export const OPENAI_RESPONSES_TERMINAL_EVENT_RE =
  /(?:^|\n)event:\s*response\.(?:completed|incomplete|failed)|(?:^|\n)data:[^\n]*"type"\s*:\s*"response\.(?:completed|incomplete|failed)"/

/**
 * The ways Google's *native* `generateContent` SSE ends a body on its own
 * terms. There are three, and the OpenAI markers match none of them — which
 * made a completed native video turn look truncated and get retried:
 *
 *  - a candidate's resolved `finishReason` (the normal end);
 *  - a mid-stream `{"error": …}` event, e.g. a 503 the provider raised after it
 *    had already started answering (`FINISH_REASON_UNSPECIFIED` on its own is
 *    not an end);
 *  - a prompt-level block, `promptFeedback.blockReason`, which carries no
 *    candidate at all, so there is no `finishReason` to find.
 *
 * A body with none of these is still reported as truncated.
 */
export const GOOGLE_NATIVE_TERMINAL_EVENT_RE =
  /(?:^|\n)data:\s*\{\s*"error"|(?:^|\n)data:[^\n]*"finishReason"\s*:\s*"(?!FINISH_REASON_UNSPECIFIED)[A-Z_]+"|(?:^|\n)data:[^\n]*"blockReason"\s*:\s*"[A-Z_]+"/

/** How an upstream SSE body announces the end of its stream. */
export type SseTerminalDialect = 'anthropic' | 'openai' | 'openai-responses' | 'google-native'

export function scanForTerminalEvent(
  buffer: string,
  dialect: SseTerminalDialect = 'anthropic',
): boolean {
  if (dialect === 'google-native') {
    return GOOGLE_NATIVE_TERMINAL_EVENT_RE.test(buffer) || TERMINAL_EVENT_RE.test(buffer)
  }
  if (dialect === 'openai') return OPENAI_TERMINAL_EVENT_RE.test(buffer) || TERMINAL_EVENT_RE.test(buffer)
  if (dialect === 'openai-responses') {
    // The Responses API names its own end events; TERMINAL_EVENT_RE keeps a
    // mid-stream `{"type":"error"}` counting as an end, as it does elsewhere.
    return OPENAI_RESPONSES_TERMINAL_EVENT_RE.test(buffer) || TERMINAL_EVENT_RE.test(buffer)
  }
  return TERMINAL_EVENT_RE.test(buffer)
}

/**
 * Fetch wrapper that retries transient failures before any stream bytes flow.
 *
 * Retries are confined to the *connection* phase — once `fetch()` resolves
 * with a 2xx, we return the Response as-is and let the caller stream the
 * body. This preserves idempotency: the upstream has not yet emitted any
 * tokens when we retry, so duplicate-token risk is zero.
 *
 * Retries on:
 *   - Network errors (ECONNRESET, ECONNREFUSED, ETIMEDOUT, EPIPE, "fetch failed")
 *   - HTTP 408 / 409 / 425 / 429 / 500 / 502 / 503 / 504 / 529
 *
 * Does NOT retry on:
 *   - AbortError caused by the caller's signal (client cancel → surface 499)
 *   - 4xx responses other than the transient set above
 *   - Cloud hops when SHOGO_CLOUD_DISABLE_LOCAL_RETRY=true (trust upstream)
 *
 * Honors `Retry-After-Ms` (Anthropic-specific) and `Retry-After` response
 * headers, capped at 30s to avoid wedging a worker on a buggy upstream.
 */
export async function fetchAnthropicWithRetry(
  url: string,
  init: RequestInit,
  opts: RetryOptions = {},
): Promise<Response> {
  const isCloudHop = opts.label === 'shogo-cloud'
  const defaultAttempts = isCloudHop
    ? SHOGO_CLOUD_DISABLE_LOCAL_RETRY ? 1 : 2
    : 3
  const maxAttempts = opts.maxAttempts ?? defaultAttempts
  const baseDelayMs = opts.baseDelayMs ?? 500
  const maxDelayMs = opts.maxDelayMs ?? 8000
  const label = opts.label ?? 'anthropic'
  const signal = opts.signal ?? (init.signal as AbortSignal | undefined)

  let lastError: any = null
  let lastStatus: number | null = null
  let lastRetryAfterMs: number | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }

    try {
      const response = await fetch(url, { ...init, signal })

      // Success or non-retryable client error — return to caller.
      if (response.ok || !ANTHROPIC_RETRYABLE_STATUS.has(response.status)) {
        return response
      }

      // Retryable HTTP status — drain body so we can reuse the connection.
      lastStatus = response.status
      // Anthropic returns `retry-after-ms` (integer ms) in addition to the
      // standard `Retry-After` (seconds or HTTP-date). Prefer the ms one.
      lastRetryAfterMs =
        parseRetryAfterMs(response.headers.get('retry-after-ms')) ??
        parseRetryAfter(response.headers.get('retry-after'))
      try {
        lastError = new Error(await response.text())
      } catch {
        lastError = new Error(`${label} HTTP ${response.status}`)
      }

      if (attempt >= maxAttempts) {
        // Out of attempts — synthesize a Response so the caller can forward
        // the last error body verbatim (preserves Anthropic's error shape).
        return new Response(lastError.message, {
          status: response.status,
          headers: {
            'Content-Type':
              response.headers.get('Content-Type') || 'application/json',
          },
        })
      }
    } catch (err: any) {
      // Client-initiated abort must bubble up; never retry it.
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw err
      }
      if (!isRetryableNetworkError(err)) {
        throw err
      }
      lastError = err
      lastStatus = null
      lastRetryAfterMs = null
      if (attempt >= maxAttempts) break
    }

    // Compute backoff: Retry-After wins; otherwise exponential with full jitter.
    const exp = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs)
    const jittered = Math.floor(Math.random() * exp)
    const delay = lastRetryAfterMs ?? jittered
    console.warn(
      `[AI Proxy] ${label} transient failure (attempt ${attempt}/${maxAttempts}, ` +
        `status=${lastStatus ?? 'network'}): retrying in ${delay}ms — ${lastError?.message || lastError?.code || 'unknown'}`,
    )
    await sleepWithAbort(delay, signal)
  }

  // Network error path exhausted without a Response — rethrow the last error.
  throw lastError ?? new Error(`${label} request failed after ${maxAttempts} attempts`)
}

/**
 * True when the status means the provider refused OUR credential — a 401.
 *
 * A 403 is deliberately NOT one: providers answer 403 for a moderation block or
 * a guardrail flagging the caller's own input (an OpenRouter 403 relays "Input
 * was flagged by moderation"), which the caller can act on. Treating that as
 * "our key is dead" would both hide the actionable reason and report a request
 * error as a gateway failure. Only a 401 is unambiguously the deployment's key.
 */
export function isProviderCredentialRejection(status: number): boolean {
  return status === 401
}

/** The client-visible `error.code` for a rejected provider credential. */
export const PROVIDER_CREDENTIAL_ERROR_CODE = 'provider_credential_rejected'

/** `anthropic` → `Anthropic`, for copy that has to name the provider. */
export function providerDisplayName(provider: string | undefined): string | null {
  if (!provider) return null
  return provider.charAt(0).toUpperCase() + provider.slice(1)
}

/**
 * One line that names the provider and says plainly whose credential failed.
 *
 * A provider's own text ("invalid x-api-key") names a credential the caller
 * never sent: on the chat path it reaches a signed-in person as "your session
 * has expired", which is the one thing that is NOT wrong (SHO-742 §C). The
 * status already says the request failed; this says whose fault it is.
 */
export function providerCredentialRejectionMessage(provider: string | undefined, upstreamStatus: number): string {
  const name = providerDisplayName(provider) ?? 'The model provider'
  return (
    `${name} rejected the API key this deployment uses (upstream ${upstreamStatus}). ` +
    "Your session is fine — a Shogo admin has to replace that provider's credentials."
  )
}

/**
 * The envelope to answer a provider credential rejection with.
 *
 * `type` stays the spec value a rejected key has always had
 * (`authentication_error`, what api.anthropic.com itself answers), because the
 * Anthropic-native passthrough relays this envelope to real Anthropic SDK
 * clients. The signal that makes it NOT the caller's session is the `code`,
 * which is what the chat client reads.
 */
export function providerCredentialRejectionBody(
  provider: string | undefined,
  upstreamStatus: number,
): {
  type: 'error'
  error: { type: string; code: string; message: string; provider?: string; providerName?: string }
} {
  const name = providerDisplayName(provider)
  return {
    type: 'error',
    error: {
      type: 'authentication_error',
      code: PROVIDER_CREDENTIAL_ERROR_CODE,
      message: providerCredentialRejectionMessage(provider, upstreamStatus),
      ...(provider ? { provider } : {}),
      // The client's copy template fills `{providerName}`; sending it avoids
      // rendering a lowercase id mid-sentence.
      ...(name ? { providerName: name } : {}),
    },
  }
}

/**
 * Status to relay for a failed provider call. A provider 401 means the
 * platform's own provider key was rejected; passed through as-is, clients
 * that authenticate with a Shogo key can't tell it from their key being
 * revoked. It becomes a gateway failure (502), which is what it is: our
 * upstream call failed. The caller's own 401 keeps meaning "your session",
 * and a provider 403 keeps its 403 — see isProviderCredentialRejection.
 */
export function relayStatusForProviderError(status: number): number {
  return isProviderCredentialRejection(status) ? 502 : status
}

/**
 * Log a provider's non-2xx response before relaying it. The runtime shows the
 * user a generic "please try again" for these, so the server log is the only
 * place the upstream reason (e.g. Anthropic's 400 on an unsupported thinking
 * shape) is visible.
 */
export function logUpstreamError(upstream: string, status: number, model: string | undefined, body: string): void {
  console.error(`[AI Proxy] ${upstream} upstream error (${status}, model=${model ?? 'unknown'}): ${body.slice(0, 500)}`)
}

/**
 * A provider answered a non-2xx response before any stream bytes flowed.
 *
 * Carries the upstream status so the route's catch block can relay it instead
 * of collapsing every provider failure to a 500. A 400 that reaches the client
 * as a 500 tells it "the server is broken, retry the same request" — which can
 * never succeed for a prompt over the context window — and counts user error
 * as platform 5xx in every SLO that reads this endpoint.
 *
 * `upstreamBody` is kept for the log only. It is never echoed to the caller:
 * providers nest their full request echo under `metadata.raw`, and production
 * served 2 MB error pages because of it.
 */
export class UpstreamProviderError extends Error {
  readonly status: number
  readonly provider: string
  readonly upstreamBody: string

  constructor(provider: string, status: number, upstreamBody: string) {
    super(`${provider} API error (${status}): ${upstreamBody}`)
    this.name = 'UpstreamProviderError'
    this.status = status
    this.provider = provider
    this.upstreamBody = upstreamBody
  }
}

/** Largest error body we will send back to a client (acceptance: < 4 KB). */
export const MAX_PROXY_ERROR_BODY_BYTES = 3072
/** Longest single human-readable message kept from an upstream error. */
const MAX_PROXY_ERROR_MESSAGE_CHARS = 400
/** How much of the upstream body the server log keeps. */
const MAX_LOGGED_UPSTREAM_BODY_CHARS = 600

/**
 * Provider status carried by a caught error, when it carries one. Handles our
 * own {@link UpstreamProviderError} and the AI SDK's `APICallError`, which
 * exposes the same number as `statusCode`.
 */
export function getUpstreamStatusFromError(error: any): number | null {
  const candidates = [error?.status, error?.statusCode, error?.response?.status]
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599) return value
  }
  return null
}

/** Pull the provider's own one-line reason out of its error body, if any. */
function extractUpstreamMessage(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error?.error?.message
      if (typeof message === 'string' && message.trim()) return message.trim()
    } catch {
      // Not JSON after all (an HTML gateway page) — fall through to the raw text.
    }
  }
  return text
}

/**
 * Client-facing `error.type` for a relayed upstream failure.
 *
 * The status is what fixes the defect; the type is a label on top of it. A
 * context-length rejection is the one case where the caller can act differently
 * from "my request is malformed" (shorten instead of correct), so it gets its
 * own type when the provider names it. A bare 400 without that signal stays
 * `invalid_request`.
 */
function classifyUpstreamErrorType(status: number, message: string): string {
  // A 401 is the platform's own provider key being rejected (relayed as a 502);
  // a 403 is the provider refusing this model or account, e.g. an OpenRouter
  // moderation block or a workspace guardrail flagging the input.
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_denied'
  if (status === 408) return 'request_timeout'
  if (status === 429) return 'rate_limit_exceeded'
  if (status === 413) return 'payload_too_large'
  if (status === 402) return 'billing_error'
  if (status === 404) return 'model_not_found'
  if (status === 409) return 'conflict'
  if (status === 415) return 'unsupported_media_type'
  if (status === 422) return 'unprocessable_request'
  if (
    /context[_ ]length[_ ]exceeded|maximum context length|context (window|length) (is )?(exceeded|too)|prompt is too long/i.test(message)
  ) {
    return 'context_length_exceeded'
  }
  return 'invalid_request'
}

export interface ProxyErrorResponse {
  status: number
  body: { error: { message: string; type: string; code: string; provider?: string } }
}

/**
 * Turn any error caught by a proxy route into the status and body to answer with.
 *
 * Relays a provider 4xx as that 4xx with a normalised, size-capped body, except
 * a 401: that is the deployment's own credential being refused, so it is
 * answered as a 502 naming the provider (SHO-742 §C). Keeps 500 for real
 * upstream 5xx, network failures and anything unclassified.
 */
export function buildProxyErrorResponse(error: any): ProxyErrorResponse {
  const upstreamStatus = getUpstreamStatusFromError(error)
  const upstreamBody = String(
    error instanceof UpstreamProviderError ? error.upstreamBody : error?.message ?? '',
  )
  const provider = error instanceof UpstreamProviderError ? error.provider : undefined

  // Every upstream 4xx means "this request, as sent, cannot succeed" — the
  // caller has to see the real status or it retries a config error forever.
  // An allow-list missed statuses the providers actually use (403 for an
  // OpenRouter moderation block, 408, a guardrail 404 on a BYOK slug), so the
  // whole 4xx range is relayed. 5xx, network failures and errors with no
  // status stay a 500: those are ours, and a retry may work.
  const isRelayed = upstreamStatus !== null && upstreamStatus >= 400 && upstreamStatus < 500

  if (!isRelayed) {
    console.error(
      `[AI Proxy] Error (${upstreamStatus ?? 'unclassified'}, provider=${provider ?? 'n/a'}): ` +
        upstreamBody.slice(0, MAX_LOGGED_UPSTREAM_BODY_CHARS),
    )
    return {
      status: 500,
      body: {
        error: {
          message: error?.message
            ? truncateMessage(error.message)
            : 'Internal proxy error',
          type: 'server_error',
          code: 'proxy_error',
          ...(provider ? { provider } : {}),
        },
      },
    }
  }

  const detail = extractUpstreamMessage(upstreamBody) ?? ''
  // A 401 is the deployment's provider key being refused, not the caller's (see
  // relayStatusForProviderError), so the provider's own "invalid api key" text
  // names a credential the caller never sent — and on the chat path it renders
  // as "your session has expired" for someone whose session is fine (SHO-742
  // §C). Say whose credential failed, name the provider, and tag the envelope
  // with a code the client can tell apart from its own refusal.
  const credentialRejected = isProviderCredentialRejection(upstreamStatus)
  const type = classifyUpstreamErrorType(upstreamStatus, detail)
  const body: ProxyErrorResponse['body'] = {
    error: {
      // Never the echoed body: a provider's `metadata.raw` is its own request,
      // and production answered one rejected call with 2 MB of it.
      message: truncateMessage(
        credentialRejected
          ? providerCredentialRejectionMessage(provider, upstreamStatus)
          : detail || `Upstream provider rejected the request (${upstreamStatus}).`,
      ),
      type,
      code: credentialRejected ? PROVIDER_CREDENTIAL_ERROR_CODE : 'proxy_error',
      ...(provider ? { provider } : {}),
    },
  }

  if (Buffer.byteLength(JSON.stringify(body)) > MAX_PROXY_ERROR_BODY_BYTES) {
    body.error.message = `Upstream provider rejected the request (${upstreamStatus}).`
  }

  console.error(
    `[AI Proxy] Upstream rejected request (${upstreamStatus}, type=${type}, provider=${provider ?? 'n/a'}): ` +
      upstreamBody.slice(0, MAX_LOGGED_UPSTREAM_BODY_CHARS),
  )

  return { status: relayStatusForProviderError(upstreamStatus), body }
}

/** Keep an echoed message under the cap. */
function truncateMessage(message: string): string {
  // Slice before collapsing: a provider body can be megabytes and the regex
  // does not need to walk all of it to produce 400 characters.
  const head = message.length > MAX_PROXY_ERROR_MESSAGE_CHARS * 4
    ? message.slice(0, MAX_PROXY_ERROR_MESSAGE_CHARS * 4)
    : message
  const collapsed = head.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= MAX_PROXY_ERROR_MESSAGE_CHARS) return collapsed
  return `${collapsed.slice(0, MAX_PROXY_ERROR_MESSAGE_CHARS - 1)}…`
}

/**
 * Classify a stream error into a typed code for downstream consumers.
 * The code lets the UI decide whether to auto-retry (retryable) or surface
 * a fatal message (non-retryable).
 */
export type StreamErrorCode =
  | 'upstream_truncated'   // clean EOF without message_stop
  | 'network_drop'         // ECONNRESET, socket hang up, etc.
  | 'idle_timeout'         // MAX_IDLE_MS exceeded with no upstream data
  | 'upstream_error'       // catch-all for other errors
  | 'upstream_5xx'         // provider answered 5xx after our headers had gone out
  | 'upstream_rate_limit'  // provider answered 429 after our headers had gone out
  | 'upstream_rejected'    // provider answered 4xx after our headers had gone out
  | 'upstream_timeout'     // provider sent no headers at all within EARLY_SSE_MAX_WAIT_MS

export interface StreamErrorPayload {
  type: 'error'
  error: {
    type: 'stream_error'
    code: StreamErrorCode
    retryable: boolean
    message: string
    meta: {
      chunks: number
      bytes: number
      durationMs: number
      idleMs: number
    }
  }
}

function classifyStreamError(err: any): StreamErrorCode {
  if (!err) return 'upstream_truncated'
  const msg = String(err?.message ?? '')
  if (err?.code === 'ETIMEDOUT' || /idle.?timeout/i.test(msg)) return 'idle_timeout'
  if (/ECONNRESET|socket hang up|terminated|fetch failed/i.test(msg)) return 'network_drop'
  if (err?.code && RETRYABLE_ERROR_CODES.has(err.code)) return 'network_drop'
  return 'upstream_error'
}

/**
 * Maximum time (ms) the upstream can be silent (no real chunks) before we
 * abort and inject a retryable error. 120s is well below the 30min fetch
 * timeout but long enough for Opus extended-thinking pauses (which are
 * covered by keepalive comments, not this watchdog).
 */
const MAX_IDLE_MS = 120_000

export interface StreamWrapOptions {
  /** Idle ms before emitting a SSE keepalive comment. Default 15000. */
  keepaliveMs?: number
  /** Hard idle limit before injecting a retryable error. Default 120000. */
  maxIdleMs?: number
  /** How often to check the watchdog condition, in ms. Default 5000. */
  watchdogIntervalMs?: number
  /**
   * Wire shape of the synthetic error frames. `anthropic` writes
   * `event: error` + `data: {type:'error',…}`; `openai` writes a bare
   * `data: {'error':…}` chunk, which is what the OpenAI SDK's SSE reader
   * throws on. Default `anthropic` (every pre-existing caller).
   */
  dialect?: 'anthropic' | 'openai'
  /**
   * How the *upstream* body marks its end, when that differs from the error
   * frame shape. `google-native` = a Gemini `generateContent` SSE body, which
   * ends on `finishReason` and never sends `[DONE]`. Defaults to `dialect`.
   */
  terminal?: SseTerminalDialect
}

/** One synthetic SSE error frame in the dialect the client's SDK parses. */
function sseErrorFrame(dialect: 'anthropic' | 'openai', payload: StreamErrorPayload): string {
  const json = JSON.stringify(payload)
  return dialect === 'anthropic' ? `event: error\ndata: ${json}\n\n` : `data: ${json}\n\n`
}

/**
 * Characters carried over from the previous chunk when scanning for a terminal
 * event. It only has to cover the longest marker (an `event:` / `data:` prefix
 * plus a response event name), so a marker split across a chunk boundary is
 * still seen; keep it small so the scan stays linear in the stream's length.
 */
const TERMINAL_SCAN_CARRY_CHARS = 512

/**
 * Wrap an upstream SSE body so that (a) mid-stream disconnects surface as
 * explicit `event: error` frames, and (b) an idle upstream does not cause
 * intermediate proxies to drop the TCP connection.
 *
 * Without (a): when Anthropic's TCP connection drops after `message_start`
 * but before `message_stop`, the downstream SDK sees a normal end-of-stream
 * and throws an opaque "connection lost" error. We now inject a structured
 * error event so the SDK surfaces a typed, actionable error.
 *
 * Without (b): Opus streams frequently pause 30–60s during extended
 * thinking. Cloudflare / AWS ALB / Kubernetes Ingress can kill idle TCP in
 * that window. A SSE comment line (`: keepalive\n\n`) is ignored by parsers
 * (per https://html.spec.whatwg.org/multipage/server-sent-events.html) but
 * keeps the socket hot.
 *
 * We track whether a terminal event (`message_stop` or `error`) was observed
 * in a split-frame-safe rolling buffer, so we only inject synthetic errors
 * on actual truncation.
 */
export function wrapSseForErrorVisibility(
  upstream: ReadableStream<Uint8Array>,
  providerLabel: string,
  options: StreamWrapOptions = {},
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const keepaliveMs = options.keepaliveMs ?? KEEPALIVE_INTERVAL_MS
  const maxIdleMs = options.maxIdleMs ?? MAX_IDLE_MS
  const watchdogIntervalMs = options.watchdogIntervalMs ?? 5_000
  const dialect = options.dialect ?? 'anthropic'
  const terminal = options.terminal ?? dialect
  let tailBuffer = ''
  let scanCarry = ''
  let sawTerminalEvent = false
  let chunkCount = 0
  let totalBytes = 0
  const startedAt = Date.now()
  let lastChunkAt = startedAt

  function buildErrorPayload(
    code: StreamErrorCode,
    message: string,
    retryableOverride?: boolean,
  ): StreamErrorPayload {
    const retryable = retryableOverride ?? code !== 'upstream_error'
    // Embed a stable, machine-readable marker so the retryable flag + code
    // survive transport through the provider SDK into pi-ai's `errorMessage`,
    // where the agent-runtime's retry classifier can read them deterministically
    // instead of guessing from prose. Kept in sync with
    // `packages/agent/src/retry-classifier.ts` (parseStreamErrorMarker) and
    // stripped from user-facing text by `formatErrorMessage`.
    const taggedMessage = `${message} [shogo:retryable=${retryable};code=${code}]`
    return {
      type: 'error',
      error: {
        type: 'stream_error',
        code,
        retryable,
        message: taggedMessage,
        meta: {
          chunks: chunkCount,
          bytes: totalBytes,
          durationMs: Date.now() - startedAt,
          idleMs: Date.now() - lastChunkAt,
        },
      },
    }
  }

  function emitErrorFrame(
    controller: ReadableStreamDefaultController<Uint8Array>,
    payload: StreamErrorPayload,
  ) {
    try {
      controller.enqueue(encoder.encode(sseErrorFrame(dialect, payload)))
    } catch { /* downstream gone */ }
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.getReader()
      let idleWatchdogFired = false

      // Keepalive: emit a SSE comment when upstream is silent so intermediate
      // proxies see live traffic and refresh their idle timer.
      const keepaliveTimer = setInterval(() => {
        const idleFor = Date.now() - lastChunkAt
        if (idleFor < keepaliveMs) return
        try {
          controller.enqueue(encoder.encode(`: keepalive ${idleFor}ms\n\n`))
        } catch {
          // Downstream gone or controller closed — nothing to do.
        }
      }, keepaliveMs)

      // Watchdog: if upstream produces zero real chunks for MAX_IDLE_MS,
      // inject a retryable error and cancel. 120s is well beyond any
      // Opus thinking pause (covered by keepalive), so this catches
      // genuinely-stuck upstream connections.
      const watchdogTimer = setInterval(() => {
        const idle = Date.now() - lastChunkAt
        if (idle <= maxIdleMs) return
        idleWatchdogFired = true
        const payload = buildErrorPayload(
          'idle_timeout',
          `No data from ${providerLabel} for ${idle}ms; giving up. Please retry.`,
        )
        emitErrorFrame(controller, payload)
        console.warn(
          `[AI Proxy] ${providerLabel} idle watchdog fired after ${idle}ms. ` +
            `chunks=${chunkCount} bytes=${totalBytes} duration=${Date.now() - startedAt}ms.`,
        )
        try { reader.cancel('idle timeout') } catch { /* noop */ }
        try { controller.close() } catch { /* noop */ }
      }, watchdogIntervalMs)

      try {
        while (true) {
          if (idleWatchdogFired) break
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            chunkCount++
            totalBytes += value.byteLength
            lastChunkAt = Date.now()
            const text = decoder.decode(value, { stream: true })
            // Scan the new chunk plus a short carry-over from the previous one,
            // *before* any trimming: a terminal marker at the start of a single
            // 100 KB+ line (a Responses API `response.completed` carries the
            // whole response) would otherwise be sliced away unseen (SHO-644).
            if (!sawTerminalEvent) {
              const scanned = scanCarry + text
              if (scanForTerminalEvent(scanned, terminal)) sawTerminalEvent = true
              else scanCarry = scanned.slice(-TERMINAL_SCAN_CARRY_CHARS)
            }
            tailBuffer = (tailBuffer + text).slice(-8192)
            controller.enqueue(value)
          }
        }
        // Clean EOF. If we never saw a terminal event (and watchdog didn't
        // already handle this), synthesize a typed error frame.
        if (!sawTerminalEvent && !idleWatchdogFired) {
          const payload = buildErrorPayload(
            'upstream_truncated',
            `Upstream ${providerLabel} stream ended without message_stop after ${Date.now() - startedAt}ms (likely network drop; idle ${Date.now() - lastChunkAt}ms before close). The turn may be incomplete; please retry.`,
          )
          emitErrorFrame(controller, payload)
          console.warn(
            `[AI Proxy] ${providerLabel} stream truncated — injected error frame. ` +
              `chunks=${chunkCount} bytes=${totalBytes} duration=${payload.error.meta.durationMs}ms idle=${payload.error.meta.idleMs}ms. ` +
              `Last bytes: ${tailBuffer.slice(-200).replace(/\n/g, '\\n')}`,
          )
        }
        if (!idleWatchdogFired) {
          try { controller.close() } catch { /* noop */ }
        }
      } catch (err: any) {
        if (idleWatchdogFired) return
        if (err?.name === 'AbortError') {
          try { controller.close() } catch { /* noop */ }
          return
        }
        const code = classifyStreamError(err)
        const payload = buildErrorPayload(
          code,
          `Upstream ${providerLabel} stream dropped after ${Date.now() - startedAt}ms (idle ${Date.now() - lastChunkAt}ms): ${err?.message || err?.code || 'unknown network error'}. Please retry.`,
        )
        emitErrorFrame(controller, payload)
        console.warn(
          `[AI Proxy] ${providerLabel} stream faulted mid-body [${code}]: ${err?.message || err?.code}. ` +
            `chunks=${chunkCount} bytes=${totalBytes} duration=${payload.error.meta.durationMs}ms idle=${payload.error.meta.idleMs}ms. ` +
            `Last bytes: ${tailBuffer.slice(-200).replace(/\n/g, '\\n')}`,
        )
        try { controller.close() } catch { /* noop */ }
      } finally {
        clearInterval(keepaliveTimer)
        clearInterval(watchdogTimer)
        try { reader.releaseLock() } catch { /* noop */ }
      }
    },
    cancel(reason) {
      upstream.cancel(reason).catch(() => { /* noop */ })
    },
  })
}

// =============================================================================
// Early SSE headers — never wait on the provider past the edge timeout
// =============================================================================
//
// Cloudflare closes any request that has produced no response headers within
// 125s (HTTP 524). A streaming request used to send nothing until the provider
// answered, so a slow first byte — Gemini on a 150k–340k-token context writing
// a whole file in one tool call routinely takes minutes — died at the edge, and
// the client got HTML instead of a stream or a typed error. The agent loop then
// ended the turn as incomplete with no auto-continue.
//
// `proxySseWithEarlyHeaders` starts the upstream fetch and, if the provider has
// not answered within the grace window, answers `200 text/event-stream` right
// away with `: keepalive` comments until the real stream arrives. A provider
// that answers inside the window keeps today's behaviour exactly: a real status
// and, for a fast 4xx/429/401/billing error, its real JSON body.

/** How long a streaming request may wait for provider headers. */
const EARLY_HEADERS_GRACE_MS = 10_000

/**
 * Hard ceiling on the wait for provider headers once the early `200` has gone
 * out. Nothing the client can do about a provider that never answers, so the
 * stream must end with a typed `upstream_timeout` frame it can act on instead of
 * leaving it to whatever infrastructure happens to notice first (Knative's
 * 300s activator cut, the desktop local server's 255s socket idle timeout, a
 * Cloudflare reset) — each of which lands as plain text or a raw ECONNRESET,
 * which the agent then retries as a network blip.
 *
 * 240s sits under all of them, and above the longest first byte a huge-context
 * write actually takes in production.
 */
const EARLY_SSE_MAX_WAIT_MS = 240_000

let earlySseTiming = {
  graceMs: EARLY_HEADERS_GRACE_MS,
  keepaliveMs: KEEPALIVE_INTERVAL_MS,
  maxWaitMs: EARLY_SSE_MAX_WAIT_MS,
}

/**
 * Test hook: shrink the grace/keepalive/max-wait windows so a unit test can
 * observe them.
 */
export function __setEarlySseTimingForTests(
  timing?: { graceMs?: number; keepaliveMs?: number; maxWaitMs?: number },
): void {
  earlySseTiming = {
    graceMs: timing?.graceMs ?? EARLY_HEADERS_GRACE_MS,
    keepaliveMs: timing?.keepaliveMs ?? KEEPALIVE_INTERVAL_MS,
    maxWaitMs: timing?.maxWaitMs ?? EARLY_SSE_MAX_WAIT_MS,
  }
}

/**
 * Would this provider status have been retried before the early headers went
 * out? Status-based retryability is unchanged; billing/auth 4xx stay final.
 */
export function isRetryableUpstreamStatus(status: number): boolean {
  return ANTHROPIC_RETRYABLE_STATUS.has(status)
}

function upstreamStatusErrorCode(status: number): StreamErrorCode {
  if (status === 429) return 'upstream_rate_limit'
  if (status === 408 || status === 425 || status >= 500) return 'upstream_5xx'
  return 'upstream_rejected'
}

/**
 * One line of the provider's error body, safe to put in a message: tags
 * stripped, whitespace collapsed, capped. Cloudflare's 524 page is ~2KB of HTML
 * and must never reach a user or a log line whole.
 */
export function upstreamErrorSnippet(raw: string, maxLength = 240): string {
  const text = raw
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

function deferredErrorPayload(
  code: StreamErrorCode,
  message: string,
  retryable: boolean,
): StreamErrorPayload {
  return {
    type: 'error',
    error: {
      type: 'stream_error',
      code,
      retryable,
      message: `${message} [shogo:retryable=${retryable};code=${code}]`,
      meta: { chunks: 0, bytes: 0, durationMs: 0, idleMs: 0 },
    },
  }
}

interface DeferredSseOptions {
  providerLabel: string
  /** Wire shape of the frames this stream writes to the client. */
  dialect: 'anthropic' | 'openai'
  /** How the upstream marks the end of its stream. Defaults to `dialect`. */
  terminal?: SseTerminalDialect
  keepaliveMs: number
  startedAt: number
  /**
   * Ceiling on the wait for provider headers, measured from `startedAt`. When
   * it expires the upstream request is aborted and the client gets one typed
   * `upstream_timeout` frame instead of waiting for a hop to reset the socket.
   */
  maxWaitMs: number
  /** Aborts the in-flight upstream request (used by the cap above). */
  abortUpstream: () => void
  transform?: (body: ReadableStream<Uint8Array>, upstream: Response) => ReadableStream<Uint8Array>
}

/** Keepalives now, the provider's stream (or a typed error frame) when it lands. */
function openDeferredSse(
  pending: Promise<Response>,
  options: DeferredSseOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null
  let capTimer: ReturnType<typeof setTimeout> | null = null
  let innerReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let cancelled = false
  let capped = false

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const stopTimers = () => {
        if (keepaliveTimer) clearInterval(keepaliveTimer)
        keepaliveTimer = null
        if (capTimer) clearTimeout(capTimer)
        capTimer = null
      }
      const emitFrame = (payload: StreamErrorPayload) => {
        if (cancelled) return
        try {
          controller.enqueue(encoder.encode(sseErrorFrame(options.dialect, payload)))
        } catch {
          cancelled = true
        }
      }
      const close = () => {
        try { controller.close() } catch { /* already closed / cancelled */ }
      }
      const keepalive = () => {
        if (cancelled) return
        try {
          controller.enqueue(
            encoder.encode(`: keepalive ${Date.now() - options.startedAt}ms\n\n`),
          )
        } catch {
          cancelled = true
        }
      }

      // Flush the response head *now*. Nothing is written until the first chunk,
      // so waiting for the interval to tick put the "early" 200 out a full
      // keepalive period late (10s grace + 15s tick = 25s) — most of the edge's
      // header budget spent for nothing.
      keepalive()
      keepaliveTimer = setInterval(keepalive, options.keepaliveMs)

      capTimer = setTimeout(() => {
        if (cancelled || capped) return
        capped = true
        stopTimers()
        options.abortUpstream()
        const seconds = Math.round(options.maxWaitMs / 1000)
        console.warn(
          `[AI Proxy] ${options.providerLabel} sent no response headers within ${options.maxWaitMs}ms — aborting the upstream request`,
        )
        // Nothing was generated, so nothing is metered: the caller's completion
        // hook only runs off the upstream body, which never existed.
        emitFrame(
          deferredErrorPayload(
            'upstream_timeout',
            `The model did not start responding within ${seconds}s. Split large tool calls (e.g. write_file then append).`,
            true,
          ),
        )
        close()
      }, Math.max(0, options.maxWaitMs - (Date.now() - options.startedAt)))

      try {
        const upstream = await pending
        stopTimers()
        if (capped || cancelled) {
          try { upstream.body?.cancel() } catch { /* noop */ }
          return
        }

        if (!upstream.ok) {
          const raw = await upstream.text().catch(() => '')
          const code = upstreamStatusErrorCode(upstream.status)
          const retryable = isRetryableUpstreamStatus(upstream.status)
          const detail = upstreamErrorSnippet(raw)
          console.warn(
            `[AI Proxy] ${options.providerLabel} answered ${upstream.status} after early SSE headers (retryable=${retryable}): ${detail}`,
          )
          emitFrame(
            deferredErrorPayload(
              code,
              `The model provider rejected the request after the stream had started (HTTP ${upstream.status})${detail ? `: ${detail}` : ''}.`,
              retryable,
            ),
          )
          close()
          return
        }

        if (!upstream.body) {
          emitFrame(
            deferredErrorPayload(
              'upstream_error',
              `The model provider returned no stream body. Please retry.`,
              false,
            ),
          )
          close()
          return
        }

        // Keepalives + mid-stream error framing come from the same wrapper every
        // other streaming path uses, so an early stream and a fast stream end
        // exactly the same way. The cap above only ever covers the wait *for
        // headers*: a stream that has started is never cut (SHO-529).
        const wrapped = wrapSseForErrorVisibility(upstream.body, options.providerLabel, {
          keepaliveMs: options.keepaliveMs,
          dialect: options.dialect,
          terminal: options.terminal,
        })
        const body = options.transform ? options.transform(wrapped, upstream) : wrapped
        innerReader = body.getReader()
        while (!cancelled) {
          const { done, value } = await innerReader.read()
          if (done) break
          if (value && value.byteLength > 0) controller.enqueue(value)
        }
        close()
      } catch (err: any) {
        stopTimers()
        if (capped || cancelled || err?.name === 'AbortError') {
          close()
          return
        }
        const code = classifyStreamError(err)
        const retryable = code !== 'upstream_error'
        console.warn(
          `[AI Proxy] ${options.providerLabel} failed before its stream began (after early SSE headers) [${code}]: ${err?.message || err?.code}`,
        )
        emitFrame(
          deferredErrorPayload(
            code,
            `The model provider connection failed before it answered: ${err?.message || err?.code || 'unknown network error'}. Please retry.`,
            retryable,
          ),
        )
        close()
      } finally {
        stopTimers()
      }
    },
    cancel(reason) {
      cancelled = true
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      if (capTimer) clearTimeout(capTimer)
      try { innerReader?.cancel(reason) } catch { /* noop */ }
      pending.then((upstream) => {
        try { upstream.body?.cancel() } catch { /* noop */ }
      }).catch(() => { /* noop */ })
    },
  })
}

export interface EarlySseOptions {
  /** Human label for logs and synthetic error text. */
  providerLabel: string
  /** Wire dialect for the wrapped upstream body. Default `anthropic`. */
  dialect?: 'anthropic' | 'openai'
  /**
   * Wire dialect of the frames this call writes straight to the client (the
   * post-header provider error). Defaults to `dialect`; differs when the
   * upstream speaks Anthropic SSE but the client speaks OpenAI chunks
   * (`proxyAnthropicStream`).
   */
  clientDialect?: 'anthropic' | 'openai'
  /** How the upstream marks the end of its stream. Defaults to `dialect`. */
  terminal?: SseTerminalDialect
  /** Response headers for the streamed 200. */
  headers?: Record<string, string>
  /**
   * Applied to the upstream SSE body after keepalive + error framing. Receives
   * the upstream response because several callers pick their rewriter from it
   * (`served` provider, cache headers, …).
   */
  transform?: (body: ReadableStream<Uint8Array>, upstream: Response) => ReadableStream<Uint8Array>
  /**
   * Fast path: the provider answered non-2xx inside the grace window, so we
   * still hold the real status. Callers that throw or rewrap keep doing so.
   */
  onUpstreamError?: (response: Response) => Response | Promise<Response>
  /** Grace override (tests). */
  graceMs?: number
  /** Keepalive override (tests). */
  keepaliveMs?: number
  /** Ceiling on the wait for provider headers, measured from the request start. */
  maxWaitMs?: number
  /**
   * The caller's own abort signal (usually `c.req.raw.signal`). It is combined
   * with the cap's controller and handed to `startUpstream`, so a client cancel
   * and an `upstream_timeout` abort both reach the provider fetch.
   */
  signal?: AbortSignal
  /**
   * Called exactly once when the body this returns is finished with: a clean
   * end, the client cancelling (Stop, tunnel cut), an idle-watchdog teardown or
   * an upstream error. Lets a streamed call record the tokens it already saw,
   * which is the only trace of a call the provider billed (SHO-599).
   */
  onStreamEnd?: (outcome: StreamUsageOutcome) => void
}

/**
 * Start a streaming upstream request and make sure the client gets response
 * headers before the edge's 125s header timeout.
 *
 * - Provider answers inside the grace window → identical to fetching directly:
 *   real status, real body; a non-2xx is handed to `onUpstreamError`.
 * - Provider is slower → `200 text/event-stream` immediately (flushed with the
 *   first `: keepalive` comment), `: keepalive` comments every `keepaliveMs`,
 *   then the provider's stream (or one typed `[shogo:retryable=…;code=…]` error
 *   frame if it fails after headers).
 * - Provider still silent at `maxWaitMs` → the upstream request is aborted and
 *   the client gets one `upstream_timeout` frame, so the agent can reshape the
 *   call instead of waiting for a hop to drop the socket.
 */
export async function proxySseWithEarlyHeaders(
  startUpstream: (signal: AbortSignal) => Promise<Response>,
  options: EarlySseOptions,
): Promise<Response> {
  const dialect = options.dialect ?? 'anthropic'
  const clientDialect = options.clientDialect ?? dialect
  const graceMs = options.graceMs ?? earlySseTiming.graceMs
  const keepaliveMs = options.keepaliveMs ?? earlySseTiming.keepaliveMs
  const maxWaitMs = options.maxWaitMs ?? earlySseTiming.maxWaitMs
  const startedAt = Date.now()
  const capController = new AbortController()
  const upstreamSignal = options.signal
    ? AbortSignal.any([options.signal, capController.signal])
    : capController.signal
  const pending = startUpstream(upstreamSignal)

  // Race the headers, not the body. A rejection inside the window is the
  // caller's problem (throw it); a rejection after it becomes an SSE frame.
  let settled: { response: Response } | null = null
  await new Promise<void>((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolve()
    }, graceMs)
    pending.then(
      (response) => {
        if (done) return
        done = true
        clearTimeout(timer)
        settled = { response }
        resolve()
      },
      (err) => {
        if (done) return
        done = true
        clearTimeout(timer)
        reject(err)
      },
    )
  })

  const sseHeaders = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    ...options.headers,
  }

  const fast = settled as { response: Response } | null
  if (fast) {
    const upstream = fast.response
    if (!upstream.ok) {
      return options.onUpstreamError ? options.onUpstreamError(upstream) : upstream
    }
    // The provider answered inside the window, so its own headers can still be
    // relayed — `request-id` is what support traces a bad generation by, and
    // callers read it off this response. Nothing here can be added once the
    // deferred path has already sent its headers.
    const headers: Record<string, string> = { ...sseHeaders }
    const contentType = upstream.headers.get('Content-Type')
    if (contentType && contentType.toLowerCase().includes('text/event-stream')) {
      headers['Content-Type'] = contentType
    }
    const requestId = upstream.headers.get('request-id')
    if (requestId) headers['request-id'] = requestId
    const wrapped = wrapSseForErrorVisibility(upstream.body!, options.providerLabel, {
      keepaliveMs,
      dialect,
      terminal: options.terminal,
    })
    const body = options.transform ? options.transform(wrapped, upstream) : wrapped
    return new Response(withStreamEnd(body, options.onStreamEnd), { status: upstream.status, headers })
  }

  console.warn(
    `[AI Proxy] ${options.providerLabel} sent no response headers within ${graceMs}ms — answering 200 SSE now, streaming when the provider answers`,
  )
  return new Response(
    withStreamEnd(
      openDeferredSse(pending, {
        providerLabel: options.providerLabel,
        dialect: clientDialect,
        terminal: options.terminal,
        keepaliveMs,
        startedAt,
        maxWaitMs,
        abortUpstream: () => {
          capController.abort(new Error('upstream_timeout'))
        },
        transform: options.transform,
      }),
      options.onStreamEnd,
    ),
    { status: 200, headers: sseHeaders },
  )
}

// =============================================================================
// Anthropic Proxy
// =============================================================================

/**
 * Map a Vercel AI SDK `cacheControl` to the Anthropic wire `cache_control`.
 * 1:1 today; isolates future spec drift (e.g. additional `ttl` variants).
 */
function mapCacheControl(cc?: AnthropicCacheControl): AnthropicCacheControl | undefined {
  if (!cc?.type) return undefined
  return cc.ttl ? { type: cc.type, ttl: cc.ttl } : { type: cc.type }
}

/**
 * Opt-in diagnostic: when AI_PROXY_LOG_CACHE=1, log how many system / last-user
 * content blocks carry `cache_control` immediately before the outbound Anthropic
 * fetch. Lets us confirm cache directives actually reach the wire without
 * relying on an Anthropic SDK trace.
 */
function logCacheControlIfEnabled(body: Record<string, unknown>, where: string): void {
  if (process.env.AI_PROXY_LOG_CACHE !== '1') return
  const system = (body as { system?: unknown }).system
  const sysArr = Array.isArray(system) ? system as Array<{ cache_control?: unknown }> : []
  const sysCC = sysArr.filter(b => b?.cache_control).length
  const sysShape = typeof system === 'string' ? 'string' : (Array.isArray(system) ? `array(${sysArr.length})` : 'none')
  const msgs = (body as { messages?: Array<{ role?: string; content?: unknown }> }).messages || []
  const lastUser = [...msgs].reverse().find(m => m.role === 'user')
  const lastUserContent = Array.isArray(lastUser?.content)
    ? lastUser!.content as Array<{ cache_control?: unknown }>
    : []
  const lastUserCC = lastUserContent.filter(b => b?.cache_control).length
  console.log(
    `[AI Proxy] [cache:${where}] system=${sysShape} system_cache_control=${sysCC}, ` +
    `lastUserMsg blocks=${lastUserContent.length} cache_control=${lastUserCC}`
  )
}

/**
 * Convert OpenAI-format messages to Anthropic format.
 * Anthropic uses a separate `system` parameter and has different message structure.
 *
 * When the incoming request carries Vercel AI SDK `providerOptions.anthropic.cacheControl`
 * (top-level, per-message, or per-content-block) OR pre-translated Anthropic `cache_control`
 * on content parts, we promote `system` to a block array and propagate `cache_control` onto
 * the appropriate Anthropic blocks so prompt caching takes effect. Without cache metadata,
 * we keep the simpler string-system fast path for full backwards compatibility with every
 * existing chat-completions caller.
 */
/** Translate OpenAI content parts to Anthropic blocks, carrying cache metadata. */
function toAnthropicBlocks(content: ChatCompletionContentBlock[]): any[] {
  const blocks: any[] = []
  for (const b of content) {
    if (b.type === 'text' && !b.text) continue
    const bcc = b.cache_control ?? mapCacheControl(b.providerOptions?.anthropic?.cacheControl)
    let out: Record<string, unknown>
    if (b.type === 'image_url' && b.image_url?.url) {
      const url = b.image_url.url
      const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(url)
      out = {
        type: 'image',
        source: dataUrl
          ? { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] }
          : { type: 'url', url },
      }
    } else {
      out = { ...b }
      delete out.providerOptions
      delete out.cache_control
    }
    if (bcc) out.cache_control = bcc
    blocks.push(out)
  }
  return blocks
}

function parseToolArguments(args: string | undefined): Record<string, unknown> {
  if (!args) return {}
  try {
    const parsed = JSON.parse(args)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function convertToAnthropicFormat(request: ChatCompletionRequest) {
  // Detect whether ANY cache metadata is present. If not, take the fast path.
  const topCC = mapCacheControl(request.providerOptions?.anthropic?.cacheControl)
  const anyCacheMeta = !!topCC || request.messages.some(m => {
    if (m.providerOptions?.anthropic?.cacheControl) return true
    if (Array.isArray(m.content)) {
      return m.content.some(b => b.cache_control || b.providerOptions?.anthropic?.cacheControl)
    }
    return false
  })

  const systemBlocks: Array<{ type: 'text'; text: string; cache_control?: AnthropicCacheControl }> = []
  let systemPromptString: string | undefined
  const messages: Array<{ role: string; content: string | Array<any> }> = []

  for (const msg of request.messages) {
    // Anthropic has no `developer` role — OpenAI reasoning models use it as the
    // system-prompt channel — so fold `developer` into the `system` parameter.
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map(p => p.text || '').join('\n')

      if (anyCacheMeta) {
        // Prefer per-message providerOptions; fall back to the last content block's
        // cache_control / providerOptions when the message-level field is absent.
        let cc = mapCacheControl(msg.providerOptions?.anthropic?.cacheControl)
        if (!cc && Array.isArray(msg.content) && msg.content.length) {
          const last = msg.content[msg.content.length - 1]
          cc = mapCacheControl(last.cache_control ?? last.providerOptions?.anthropic?.cacheControl)
        }
        systemBlocks.push({ type: 'text', text, ...(cc ? { cache_control: cc } : {}) })
      } else {
        // Fast path: merge multiple system messages into a single string, as before.
        systemPromptString = systemPromptString
          ? `${systemPromptString}\n${text}`
          : text
      }
      continue
    }

    const msgCC = mapCacheControl(msg.providerOptions?.anthropic?.cacheControl)

    // OpenAI tool results → Anthropic `tool_result` blocks on a user turn.
    // Parallel calls produce consecutive `tool` messages; Anthropic wants all
    // of an assistant turn's results together in the following user message.
    if (msg.role === 'tool') {
      const resultContent = typeof msg.content === 'string'
        ? msg.content
        : toAnthropicBlocks(msg.content ?? [])
      const block: Record<string, unknown> = { type: 'tool_result', tool_use_id: msg.tool_call_id }
      if (resultContent.length) block.content = resultContent
      if (msgCC) block.cache_control = msgCC
      const prev = messages[messages.length - 1]
      if (prev?.role === 'user' && Array.isArray(prev.content) && prev.content.every((b: any) => b.type === 'tool_result')) {
        prev.content.push(block)
      } else {
        messages.push({ role: 'user', content: [block] })
      }
      continue
    }

    const role = msg.role === 'assistant' ? 'assistant' : 'user'
    const toolUses = role === 'assistant'
      ? (msg.tool_calls ?? []).map(tc => ({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input: parseToolArguments(tc.function.arguments),
        }))
      : []

    if (Array.isArray(msg.content) || toolUses.length || msg.content == null) {
      const blocks: any[] = [
        ...(Array.isArray(msg.content)
          ? toAnthropicBlocks(msg.content)
          : msg.content ? [{ type: 'text', text: msg.content }] : []),
        ...toolUses,
      ]
      // Anthropic rejects empty content (e.g. an assistant turn that was
      // `content: null` with no tool calls), so drop the message entirely.
      if (!blocks.length) continue
      // Per-message providerOptions applies to the last block (matches SDK semantics).
      if (msgCC) {
        const last = blocks[blocks.length - 1] as { cache_control?: AnthropicCacheControl }
        if (!last.cache_control) last.cache_control = msgCC
      }
      messages.push({ role, content: blocks })
    } else if (typeof msg.content === 'string' && msgCC) {
      // Coerce string content to a single text block so cache_control has a home.
      messages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: [{ type: 'text', text: msg.content, cache_control: msgCC }],
      })
    } else {
      // No cache metadata on this message — pass through unchanged.
      messages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: msg.content,
      })
    }
  }

  // Top-level cache_control: apply to the last system block AND the last user
  // message's last content block — matches Anthropic's documented cacheable
  // anchors and lets clients enable caching with a single top-level directive.
  if (topCC) {
    if (systemBlocks.length && !systemBlocks[systemBlocks.length - 1].cache_control) {
      systemBlocks[systemBlocks.length - 1].cache_control = topCC
    }
    const lastUser = [...messages].reverse().find(m => m.role === 'user')
    if (lastUser && Array.isArray(lastUser.content) && lastUser.content.length) {
      const lastBlock = lastUser.content[lastUser.content.length - 1] as { cache_control?: AnthropicCacheControl }
      if (!lastBlock.cache_control) lastBlock.cache_control = topCC
    } else if (lastUser && typeof lastUser.content === 'string') {
      // Promote to a text block so the cache anchor has a place to live.
      lastUser.content = [{ type: 'text', text: lastUser.content, cache_control: topCC }]
    }
  }

  const body: Record<string, unknown> = {
    model: request.model,
    messages,
    max_tokens: request.max_tokens || getMaxOutputTokens(request.model),
  }

  if (anyCacheMeta && systemBlocks.length) body.system = systemBlocks
  else if (systemPromptString) body.system = systemPromptString
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.top_p !== undefined) body.top_p = request.top_p
  if (request.stop) body.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop]
  if (request.stream) body.stream = true

  // Convert tools to Anthropic format
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map(tool => {
      const cc = mapCacheControl(tool.cache_control)
      return {
        name: tool.function.name,
        description: tool.function.description || '',
        input_schema: tool.function.parameters || { type: 'object', properties: {} },
        ...(cc ? { cache_control: cc } : {}),
      }
    })
  }

  if (request.tool_choice) {
    if (request.tool_choice === 'auto') {
      body.tool_choice = { type: 'auto' }
    } else if (request.tool_choice === 'required') {
      body.tool_choice = { type: 'any' }
    } else if (request.tool_choice === 'none') {
      // Anthropic doesn't have "none", omit tools instead
      delete body.tools
    } else if (typeof request.tool_choice === 'object') {
      body.tool_choice = { type: 'tool', name: request.tool_choice.function.name }
    }
  }

  return body
}

/** Anthropic accepts at most four `cache_control` breakpoints per request. */
const MAX_CACHE_BREAKPOINTS = 4
const UNCACHEABLE_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking'])

function countCacheBreakpoints(body: Record<string, any>): number {
  let n = 0
  const countBlocks = (blocks: unknown) => {
    if (!Array.isArray(blocks)) return
    for (const b of blocks) {
      if (b?.cache_control) n++
      if (b?.type === 'tool_result') countBlocks(b.content)
    }
  }
  countBlocks(body.system)
  countBlocks(body.tools)
  for (const m of body.messages ?? []) countBlocks(m?.content)
  return n
}

/** Last block of a message that may carry `cache_control`, promoting string content. */
function lastCacheableBlock(message: { content: unknown } | undefined): Record<string, any> | undefined {
  if (!message) return undefined
  if (typeof message.content === 'string') {
    if (!message.content) return undefined
    message.content = [{ type: 'text', text: message.content }]
  }
  if (!Array.isArray(message.content)) return undefined
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i]
    if (!block || UNCACHEABLE_BLOCK_TYPES.has(block.type)) continue
    if (block.type === 'text' && !block.text) continue
    return block
  }
  return undefined
}

/**
 * Backstop prompt caching for chat-completions requests routed to Anthropic.
 *
 * The OpenAI wire format has no caching concept, so callers that never send
 * cache markers (older desktop runtimes routing Anthropic models by DB id
 * through this endpoint) were billed full input price on every step of a
 * long agent turn. Clients that do send markers (pi-ai's anthropic compat)
 * place the last-message marker on the latest user/assistant *text*, which in
 * a tool loop is the original prompt, leaving every tool result uncached.
 *
 * Caching never changes model output, so fill breakpoints up to Anthropic's
 * limit, in priority order: the final message (the rolling anchor that makes
 * each step's growth cacheable), the stable system prompt, the last tool, and
 * the second-to-last message. Also strips the runtime's `<|CACHE_BOUNDARY|>`
 * marker from the system prompt, which would otherwise reach the model as text.
 *
 * `AI_PROXY_AUTO_CACHE=0` disables adding breakpoints.
 */
export function applyDefaultCacheBreakpoints(body: Record<string, any>): void {
  const autoCache = process.env.AI_PROXY_AUTO_CACHE !== '0'
  let stableSystemBlock: Record<string, any> | undefined
  if (typeof body.system === 'string' && (autoCache || body.system.includes(CACHE_BOUNDARY))) {
    if (body.system) body.system = [{ type: 'text', text: body.system }]
    else delete body.system
  }
  if (Array.isArray(body.system)) {
    const blocks: any[] = []
    for (const block of body.system) {
      if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.includes(CACHE_BOUNDARY)) {
        blocks.push(block)
        continue
      }
      const idx = block.text.indexOf(CACHE_BOUNDARY)
      const stableText = block.text.slice(0, idx).trimEnd()
      const dynamicText = block.text.slice(idx + CACHE_BOUNDARY.length).trimStart()
      if (stableText) {
        const stable: Record<string, any> = { type: 'text', text: stableText }
        if (block.cache_control) stable.cache_control = block.cache_control
        blocks.push(stable)
        stableSystemBlock ??= stable
      }
      if (dynamicText) blocks.push({ type: 'text', text: dynamicText })
    }
    body.system = blocks
    stableSystemBlock ??= [...blocks].reverse().find(b => b?.type === 'text' && b.text)
  }

  if (!autoCache) return

  const messages: Array<{ role: string; content: unknown }> = body.messages ?? []
  const tools: Array<Record<string, any>> | undefined = Array.isArray(body.tools) ? body.tools : undefined
  const candidates = [
    () => lastCacheableBlock(messages[messages.length - 1]),
    () => stableSystemBlock,
    () => tools?.[tools.length - 1],
    () => lastCacheableBlock(messages[messages.length - 2]),
  ]
  let budget = MAX_CACHE_BREAKPOINTS - countCacheBreakpoints(body)
  for (const pick of candidates) {
    if (budget <= 0) break
    const target = pick()
    if (!target || target.cache_control) continue
    target.cache_control = { type: 'ephemeral' }
    budget--
  }
}

/**
 * Convert Anthropic non-streaming response to OpenAI format.
 */
function convertAnthropicResponseToOpenAI(anthropicResponse: any, model: string) {
  const content = anthropicResponse.content || []
  const textParts = content.filter((c: any) => c.type === 'text')
  const toolParts = content.filter((c: any) => c.type === 'tool_use')

  const message: any = {
    role: 'assistant',
    content: textParts.map((t: any) => t.text).join('') || null,
  }

  if (toolParts.length > 0) {
    message.tool_calls = toolParts.map((t: any, i: number) => ({
      id: t.id,
      type: 'function',
      function: {
        name: t.name,
        arguments: JSON.stringify(t.input),
      },
    }))
  }

  return {
    id: anthropicResponse.id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapAnthropicStopReason(anthropicResponse.stop_reason),
      },
    ],
    usage: anthropicUsageToOpenAI(
      anthropicResponse.usage?.input_tokens || 0,
      anthropicResponse.usage?.cache_read_input_tokens || 0,
      anthropicResponse.usage?.cache_creation_input_tokens || 0,
      anthropicResponse.usage?.output_tokens || 0,
    ),
  }
}

/**
 * OpenAI-format usage for an Anthropic response, shared by the streaming
 * terminal chunk and the non-stream converter. Follows OpenRouter's cache
 * convention, which is what the runtime's OpenAI-completions parser reads:
 * `prompt_tokens` and `cached_tokens` both include cache writes, and
 * `cache_write_tokens` carries them separately. `splitOpenAIPromptUsage`
 * reverses it. Top-level `cache_creation_input_tokens` stays for clients that
 * read the older shape.
 */
export function anthropicUsageToOpenAI(
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
) {
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  return {
    prompt_tokens: promptTokens,
    completion_tokens: outputTokens,
    total_tokens: promptTokens + outputTokens,
    prompt_tokens_details: cacheWriteTokens > 0
      ? { cached_tokens: cacheReadTokens + cacheWriteTokens, cache_write_tokens: cacheWriteTokens }
      : { cached_tokens: cacheReadTokens },
    ...(cacheWriteTokens > 0 ? { cache_creation_input_tokens: cacheWriteTokens } : {}),
  }
}

function mapAnthropicStopReason(reason: string | undefined): string {
  switch (reason) {
    case 'end_turn':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool_calls'
    default:
      return 'stop'
  }
}

// =============================================================================
// Anthropic <-> OpenAI Format Conversion (for local LLM providers)
// =============================================================================

function convertAnthropicRequestToOpenAIMessages(anthropicReq: any): any[] {
  const messages: any[] = []
  if (anthropicReq.system) {
    const systemText = typeof anthropicReq.system === 'string'
      ? anthropicReq.system
      : anthropicReq.system.map((b: any) => b.text || '').join('\n')
    messages.push({ role: 'system', content: systemText })
  }
  for (const msg of anthropicReq.messages || []) {
    if (msg.role === 'user' || msg.role === 'assistant') {
      if (typeof msg.content === 'string') {
        messages.push({ role: msg.role, content: msg.content })
      } else if (Array.isArray(msg.content)) {
        const textParts = msg.content
          .filter((b: any) => b.type === 'text')
          .map((b: any) => b.text)
          .join('\n')
        if (textParts) {
          messages.push({ role: msg.role, content: textParts })
        }
        for (const block of msg.content) {
          if (block.type === 'tool_use') {
            messages.push({
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: block.id,
                type: 'function',
                function: { name: block.name, arguments: JSON.stringify(block.input) },
              }],
            })
          }
          if (block.type === 'tool_result') {
            const resultContent = typeof block.content === 'string'
              ? block.content
              : (block.content || []).map((c: any) => c.text || '').join('\n')
            messages.push({
              role: 'tool',
              tool_call_id: block.tool_use_id,
              content: resultContent,
            })
          }
        }
      }
    }
  }
  return messages
}

function convertOpenAIResponseToAnthropic(openaiResp: any, model: string): any {
  const choice = openaiResp.choices?.[0]
  const content: any[] = []
  if (choice?.message?.content) {
    content.push({ type: 'text', text: choice.message.content })
  }
  if (choice?.message?.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${Date.now()}`,
        name: tc.function.name,
        input: JSON.parse(tc.function.arguments || '{}'),
      })
    }
  }
  return {
    id: openaiResp.id || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model,
    stop_reason: choice?.finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn',
    usage: {
      input_tokens: openaiResp.usage?.prompt_tokens || 0,
      output_tokens: openaiResp.usage?.completion_tokens || 0,
    },
  }
}

/**
 * Rewrite an OpenAI chat-completions SSE stream into Anthropic message events.
 *
 * `onUsage` receives the token counts an `include_usage` chunk carries, and
 * `onOutputChars` the size of each streamed delta, so a cancelled conversion
 * can still be priced (SHO-599). Both are optional: the local LLM route uses
 * this converter without metering because it is not a paid provider.
 */
export function convertOpenAIStreamToAnthropicStream(
  body: ReadableStream<Uint8Array>,
  model: string,
  onUsage?: (usage: Partial<StreamUsageTotals>) => void,
  onOutputChars?: (chars: number) => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let sseBuffer = ''
  let contentIndex = 0
  // Block 0 is the text block opened up front. Tool calls open later blocks;
  // only one block is open at a time (OpenAI streams tool calls sequentially).
  let nextBlockIndex = 1
  let openBlock: number | null = 0
  let sawToolCall = false
  const toolBlockByOpenAIIndex = new Map<number, number>()

  const event = (name: string, data: unknown) => encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  const closeOpenBlock = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (openBlock === null) return
    controller.enqueue(event('content_block_stop', { type: 'content_block_stop', index: openBlock }))
    openBlock = null
  }

  return new ReadableStream({
    start(controller) {
      controller.enqueue(event('message_start', {
        type: 'message_start',
        message: {
          id: `msg_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }))
      controller.enqueue(event('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }))
    },
    async pull(controller) {
      const reader = body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          sseBuffer += decoder.decode(value, { stream: true })
          const lines = sseBuffer.split('\n')
          sseBuffer = lines.pop() || ''
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const data = line.slice(6).trim()
            if (data === '[DONE]') {
              closeOpenBlock(controller)
              controller.enqueue(event('message_delta', {
                type: 'message_delta',
                delta: { stop_reason: sawToolCall ? 'tool_use' : 'end_turn' },
                usage: { output_tokens: contentIndex },
              }))
              controller.enqueue(event('message_stop', { type: 'message_stop' }))
              controller.close()
              return
            }
            try {
              const chunk = JSON.parse(data)
              const delta = chunk.choices?.[0]?.delta
              if (chunk.usage) {
                const prompt = splitOpenAIPromptUsage(chunk.usage)
                const completion = splitOpenAICompletionUsage(chunk.usage)
                onUsage?.({
                  inputTokens: prompt.inputTokens,
                  cachedInputTokens: prompt.cachedInputTokens,
                  cacheWriteTokens: prompt.cacheWriteTokens,
                  outputTokens: completion.outputTokens,
                  reasoningTokens: completion.reasoningTokens,
                })
              }
              const chars = streamedCharsFromOpenAIChunk(chunk)
              if (chars) onOutputChars?.(chars)
              if (delta?.content && openBlock === 0) {
                contentIndex += delta.content.length
                controller.enqueue(event('content_block_delta', {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: delta.content },
                }))
              }
              for (const call of delta?.tool_calls ?? []) {
                const openAIIndex = typeof call.index === 'number' ? call.index : 0
                let blockIndex = toolBlockByOpenAIIndex.get(openAIIndex)
                if (blockIndex === undefined) {
                  closeOpenBlock(controller)
                  blockIndex = nextBlockIndex++
                  toolBlockByOpenAIIndex.set(openAIIndex, blockIndex)
                  openBlock = blockIndex
                  sawToolCall = true
                  controller.enqueue(event('content_block_start', {
                    type: 'content_block_start',
                    index: blockIndex,
                    content_block: {
                      type: 'tool_use',
                      id: call.id || `toolu_${Date.now()}_${blockIndex}`,
                      name: call.function?.name ?? '',
                      input: {},
                    },
                  }))
                }
                const args = call.function?.arguments
                if (args) {
                  controller.enqueue(event('content_block_delta', {
                    type: 'content_block_delta',
                    index: blockIndex,
                    delta: { type: 'input_json_delta', partial_json: args },
                  }))
                }
              }
            } catch { /* ignore malformed chunks */ }
          }
        }
        controller.close()
      } catch (err) {
        controller.error(err)
      }
    },
  })
}

/**
 * Proxy a streaming request to Anthropic and convert SSE to OpenAI format.
 */
export async function proxyAnthropicStream(
  request: ChatCompletionRequest,
  apiKey: string,
  modelConfig: ModelConfig,
  onComplete?: (
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens: number,
    cacheWriteTokens: number,
    options?: StreamRecordOptions,
  ) => void,
  signal?: AbortSignal,
): Promise<Response> {
  const body = convertToAnthropicFormat({
    ...request,
    model: modelConfig.apiModel,
    stream: true,
  })
  applyDefaultCacheBreakpoints(body)

  logCacheControlIfEnabled(body, 'stream')

  // Transform Anthropic SSE stream to OpenAI SSE format
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const completionId = `chatcmpl-${Date.now()}`
  let inputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0

  const meter = createStreamUsageMeter((usage, outcome, usageEstimated) => {
    onComplete?.(
      usage.inputTokens,
      usage.outputTokens,
      usage.cachedInputTokens,
      usage.cacheWriteTokens,
      streamRecordOptions(outcome, usageEstimated),
    )
  }, { estimatedInputTokens: estimateTokensFromChars(JSON.stringify(body).length) })

  const transformStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true })
      const lines = text.split('\n')

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const data = line.slice(6).trim()
        if (data === '[DONE]') continue

        try {
          const event = JSON.parse(data)
          const openAIChunk = convertAnthropicStreamEvent(event, completionId, request.model)
          if (openAIChunk) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(openAIChunk)}\n\n`))
          }

          const outputChars = streamedCharsFromAnthropicEvent(event)
          if (outputChars) meter.noteOutputChars(outputChars)

          if (event.type === 'message_start' && event.message?.usage) {
            const usage = event.message.usage
            inputTokens = usage.input_tokens || 0
            cacheWriteTokens = usage.cache_creation_input_tokens || 0
            cachedInputTokens = usage.cache_read_input_tokens || 0
            meter.note({ inputTokens, cachedInputTokens, cacheWriteTokens })
          }
          if (event.type === 'message_delta' && event.usage) {
            outputTokens = event.usage.output_tokens || 0
            meter.note({ outputTokens })
          }
        } catch {
          // Skip unparseable lines
        }
      }
    },
    flush(controller) {
      // OpenAI-compatible clients (pi-ai sets `stream_options.include_usage`)
      // read token usage from a terminal chunk that has empty `choices` and a
      // `usage` object. Anthropic carries usage out-of-band (on `message_start`
      // / `message_delta`), so we synthesize that terminal chunk here. Without
      // it the agent runtime parses `completion_tokens: 0` and misreports a
      // fully-streamed answer as "Agent produced no output — possible provider
      // error" once the turn completes.
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: request.model,
            choices: [],
            usage: anthropicUsageToOpenAI(inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens),
          })}\n\n`,
        ),
      )
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      meter.settle('complete')
    },
  })

  // Wrap upstream with keepalive + mid-stream error visibility before the
  // OpenAI translator runs, so truncation-related `event: error` frames flow
  // through `convertAnthropicStreamEvent` and surface as typed errors.
  //
  // Headers go out within the grace window even while Anthropic is still
  // thinking: Cloudflare drops a headerless request at 125s, which a large
  // context writing a whole file in one tool call easily exceeds.
  return proxySseWithEarlyHeaders(
    (upstreamSignal) => fetchAnthropicWithRetry(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: upstreamSignal,
      },
      { label: 'anthropic', signal: upstreamSignal },
    ),
    {
      providerLabel: 'anthropic',
      dialect: 'anthropic',
      // The client reads OpenAI chunks; a provider error after the headers have
      // gone out never reaches `transformStream`, so it must be written in the
      // dialect the caller's SDK parses.
      clientDialect: 'openai',
      signal,
      headers: {
        'X-Proxy-Provider': 'anthropic',
        'X-Proxy-Model': modelConfig.apiModel,
      },
      transform: (upstreamBody) => upstreamBody.pipeThrough(transformStream),
      onStreamEnd: (outcome) => meter.settle(outcome),
      onUpstreamError: async (response) => {
        const errorText = await response.text()
        throw new UpstreamProviderError('anthropic', response.status, errorText)
      },
    },
  )
}

/**
 * Convert a single Anthropic SSE event to OpenAI SSE chunk format.
 */
function convertAnthropicStreamEvent(event: any, id: string, model: string): any | null {
  switch (event.type) {
    case 'content_block_start':
      if (event.content_block?.type === 'text') {
        return {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '' },
              finish_reason: null,
            },
          ],
        }
      }
      if (event.content_block?.type === 'tool_use') {
        return {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: event.index || 0,
                    id: event.content_block.id,
                    type: 'function',
                    function: {
                      name: event.content_block.name,
                      arguments: '',
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }
      }
      return null

    case 'content_block_delta':
      if (event.delta?.type === 'text_delta') {
        return {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              delta: { content: event.delta.text },
              finish_reason: null,
            },
          ],
        }
      }
      if (event.delta?.type === 'input_json_delta') {
        return {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: event.index || 0,
                    function: { arguments: event.delta.partial_json },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }
      }
      // Anthropic streams extended thinking as `thinking_delta`. Map it to the
      // OpenAI-compatible `reasoning_content` delta field that pi-ai reads, so
      // reasoning is surfaced on the chat-completions conversion path instead of
      // being silently dropped. (`signature_delta` carries the opaque thinking
      // signature; it has no place in the OpenAI stream shape and is not echoed
      // back on this path, so we drop it.)
      if (event.delta?.type === 'thinking_delta') {
        return {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              delta: { reasoning_content: event.delta.thinking ?? '' },
              finish_reason: null,
            },
          ],
        }
      }
      return null

    case 'message_delta':
      return {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: mapAnthropicStopReason(event.delta?.stop_reason),
          },
        ],
      }

    // Synthetic `event: error` frames produced by `wrapSseForErrorVisibility`
    // (or returned verbatim by Anthropic on hard errors). We surface the
    // structured error payload at the chunk level while keeping
    // `finish_reason: 'stop'` — strict OpenAI SDKs reject non-standard
    // finish_reason values, and the `error` field on the chunk is what the
    // Vercel AI SDK and `@anthropic-ai/sdk` consumers inspect.
    case 'error': {
      const msg =
        event.error?.message ||
        event.message ||
        'Upstream stream dropped'
      const errType = event.error?.type || 'stream_error'
      return {
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        error: { type: errType, message: msg },
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: 'stop',
          },
        ],
      }
    }

    default:
      return null
  }
}

/**
 * Proxy a non-streaming request to Anthropic.
 */
export async function proxyAnthropicNonStream(
  request: ChatCompletionRequest,
  apiKey: string,
  modelConfig: ModelConfig,
  signal?: AbortSignal,
) {
  const body = convertToAnthropicFormat({
    ...request,
    model: modelConfig.apiModel,
    stream: false,
  })
  applyDefaultCacheBreakpoints(body)

  logCacheControlIfEnabled(body, 'nonstream')

  const response = await fetchAnthropicWithRetry(
    'https://api.anthropic.com/v1/messages',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal,
    },
    { label: 'anthropic', signal },
  )

  if (!response.ok) {
    const errorText = await response.text()
    throw new UpstreamProviderError('anthropic', response.status, errorText)
  }

  const anthropicResponse = await response.json()
  return convertAnthropicResponseToOpenAI(anthropicResponse, request.model)
}

// =============================================================================
// OpenAI Proxy (pass-through)
// =============================================================================

export function getOpenAICompatibleBaseUrl(modelConfig: ModelConfig): string {
  if (modelConfig.provider === 'local' && process.env.LOCAL_LLM_BASE_URL) {
    return `${process.env.LOCAL_LLM_BASE_URL.replace(/\/$/, '')}/v1/chat/completions`
  }
  if (modelConfig.provider === 'openrouter') {
    const base = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '')
    return `${base}/chat/completions`
  }
  // Gemini ships an OpenAI-compatible endpoint, so a `provider: 'google'` model
  // rides the same pass-through as OpenAI (Bearer auth, chat-completions body).
  if (modelConfig.provider === 'google') {
    const base = (process.env.GOOGLE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, '')
    return `${base}/chat/completions`
  }
  // Custom OpenAI-compatible providers (e.g. MiMo): the admin-configured
  // base URL already includes the version path (e.g. .../v1), so we just
  // append the chat-completions route.
  if (modelConfig.provider === 'custom' && modelConfig.baseUrl) {
    return `${modelConfig.baseUrl.replace(/\/$/, '')}/chat/completions`
  }
  return 'https://api.openai.com/v1/chat/completions'
}

function isOpenRouterHost(modelConfig: ModelConfig): boolean {
  return modelConfig.provider === 'openrouter' || modelConfig.baseUrl?.includes('openrouter.ai') === true
}

/** Hoshi stays DeepSeek-shaped for the runtime. BYOK `openrouter:` models keep OpenRouter's native payload. */
function shouldRewriteOpenRouterReasoning(modelConfig: ModelConfig): boolean {
  return modelConfig.upstream === 'deepseek' && isOpenRouterHost(modelConfig)
}

// ---------------------------------------------------------------------------
// Gemini thought signatures
// ---------------------------------------------------------------------------

/**
 * Gemini 3 and newer enforce thought signatures on function calls: every
 * `tool_call` the model emitted has to come back carrying the
 * `extra_content.google.thought_signature` it was issued with, or the next
 * request fails with a 400 ("Function call is missing a thought_signature in
 * functionCall parts") and the model silently loses reasoning continuity.
 *
 * pi-ai's OpenAI-completions provider has no field for `extra_content`, but it
 * does round-trip `reasoning_details` entries of `type: 'reasoning.encrypted'`,
 * matching them back to tool calls by `id`. So the proxy carries the signature
 * in that slot: lift it off the tool call in the response, put it back on the
 * tool call in the next request.
 *
 * A call we have no signature for (history imported from another model, a
 * trimmed conversation) gets Google's documented escape hatch rather than
 * being sent bare.
 */
const GOOGLE_SKIP_SIGNATURE = 'skip_thought_signature_validator'

function googleThoughtSignature(toolCall: any): string | undefined {
  const signature = toolCall?.extra_content?.google?.thought_signature
  return typeof signature === 'string' && signature.length > 0 ? signature : undefined
}

/**
 * Move `tool_calls[].extra_content.google.thought_signature` onto
 * `reasoning_details`, where the runtime will persist it. Returns true when the
 * payload changed.
 */
export function liftGoogleThoughtSignatures(payload: any): boolean {
  const choices = payload?.choices
  if (!Array.isArray(choices)) return false
  let changed = false
  for (const choice of choices) {
    for (const field of ['delta', 'message'] as const) {
      const part = choice?.[field]
      const toolCalls = part?.tool_calls
      if (!Array.isArray(toolCalls)) continue
      const details: any[] = Array.isArray(part.reasoning_details) ? [...part.reasoning_details] : []
      let added = false
      for (const toolCall of toolCalls) {
        const signature = googleThoughtSignature(toolCall)
        if (!signature) continue
        delete toolCall.extra_content
        const id = typeof toolCall.id === 'string' && toolCall.id ? toolCall.id : undefined
        if (!id || details.some((detail) => detail?.id === id)) continue
        details.push({ type: 'reasoning.encrypted', id, data: signature })
        added = true
      }
      if (!added) continue
      part.reasoning_details = details
      changed = true
    }
  }
  return changed
}

/**
 * Put stored thought signatures back on the assistant tool calls of an outgoing
 * request, and drop the fields Gemini's OpenAI layer has no use for.
 */
export function applyGoogleThoughtSignatures(messages: any[]): any[] {
  return messages.map((message: any) => {
    const normalized: any = { ...message }
    if (normalized.role === 'developer') normalized.role = 'system'
    if (normalized.role !== 'assistant') return normalized

    // Gemini replays its reasoning through signatures, not reasoning text.
    const details = Array.isArray(normalized.reasoning_details) ? normalized.reasoning_details : []
    delete normalized.reasoning_details
    delete normalized.reasoning_content
    delete normalized.reasoning

    if (!Array.isArray(normalized.tool_calls) || normalized.tool_calls.length === 0) return normalized
    const signatureById = new Map<string, string>()
    for (const detail of details) {
      if (detail?.type === 'reasoning.encrypted' && typeof detail.id === 'string' && typeof detail.data === 'string') {
        signatureById.set(detail.id, detail.data)
      }
    }
    normalized.tool_calls = normalized.tool_calls.map((toolCall: any) => ({
      ...toolCall,
      extra_content: {
        google: {
          thought_signature: (typeof toolCall?.id === 'string' ? signatureById.get(toolCall.id) : undefined) ?? GOOGLE_SKIP_SIGNATURE,
        },
      },
    }))
    return normalized
  })
}

// ---------------------------------------------------------------------------
// Gemini thinking summaries
// ---------------------------------------------------------------------------

/**
 * Gemini's OpenAI-compatible layer reports its thinking summary as ordinary
 * `content`, wrapped in `<thought>` … `</thought>` and (usually) flagged with
 * `extra_content.google.thought`. pi-ai has no notion of either, so without
 * this the summary is rendered as reply text. The proxy rewrites it into
 * `reasoning_content`, the field pi-ai already turns into a thinking block.
 *
 * A tag can be split across two SSE chunks ("…</thou" then "ght>The ball
 * costs…"), so one state object per response carries the open/closed state and
 * whatever trailing tag prefix is being held back.
 */
const GOOGLE_THOUGHT_OPEN = '<thought>'
const GOOGLE_THOUGHT_CLOSE = '</thought>'

interface GoogleThoughtState {
  /** A `</thought>` is still owed before the text is reply content again. */
  inside: boolean
  /** Content or a tool call has been seen; an opening tag is only valid before that. */
  started: boolean
  /** A trailing prefix of a tag, held until the next chunk completes or denies it. */
  held: string
}

/** Length of the longest suffix of `text` that is a proper prefix of `tag`. */
function heldTagPrefix(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length -= 1) {
    if (text.endsWith(tag.slice(0, length))) return length
  }
  return 0
}

/**
 * Split one chunk of Gemini `content` into thinking (`reasoning`) and reply
 * (`content`) text.
 *
 *  - A chunk Google flagged as a thought is thinking, with its `<thought>`
 *    opener stripped.
 *  - Otherwise `<thought>` only opens a thought at the very start of the
 *    stream, so a reply that quotes the literal text passes through untouched.
 *  - While a thought is open, everything up to `</thought>` is thinking. The
 *    text after the closing tag is reply content, which is why one chunk can
 *    produce both.
 */
function splitGoogleThoughtChunk(
  state: GoogleThoughtState,
  text: string,
  thoughtFlagged: boolean,
): { state: GoogleThoughtState; reasoning: string; content: string } {
  let buffer = state.held + text
  let inside = state.inside
  let started = state.started

  if (!inside && (thoughtFlagged || !started)) {
    if (buffer.startsWith(GOOGLE_THOUGHT_OPEN)) {
      inside = true
      started = true
      buffer = buffer.slice(GOOGLE_THOUGHT_OPEN.length)
    } else if (!thoughtFlagged && !started && GOOGLE_THOUGHT_OPEN.startsWith(buffer)) {
      // Wholly a prefix of the opening tag — hold it until the next chunk.
      return { state: { inside, started, held: buffer }, reasoning: '', content: '' }
    } else if (thoughtFlagged) {
      inside = true
      started = true
    }
  }

  if (!inside) {
    return { state: { inside, started: started || buffer.length > 0, held: '' }, reasoning: '', content: buffer }
  }

  const close = buffer.indexOf(GOOGLE_THOUGHT_CLOSE)
  if (close >= 0) {
    return {
      state: { inside: false, started: true, held: '' },
      reasoning: buffer.slice(0, close),
      content: buffer.slice(close + GOOGLE_THOUGHT_CLOSE.length),
    }
  }

  const held = heldTagPrefix(buffer, GOOGLE_THOUGHT_CLOSE)
  return {
    state: { inside, started: true, held: buffer.slice(buffer.length - held) },
    reasoning: buffer.slice(0, buffer.length - held),
    content: '',
  }
}

/** Cursor over one response's thought state, shared by the stream and non-stream paths. */
function createGoogleThoughtReader() {
  let state: GoogleThoughtState = { inside: false, started: false, held: '' }
  return {
    push(text: string, thoughtFlagged = false) {
      const part = splitGoogleThoughtChunk(state, text, thoughtFlagged)
      state = part.state
      return { reasoning: part.reasoning, content: part.content }
    },
    /** A tool call counts as content for the "opening tag must be first" rule. */
    markStarted() {
      state = { ...state, started: true }
    },
    /** Release whatever was held back when the stream ends. */
    drain() {
      const { held, inside } = state
      state = { ...state, held: '' }
      return inside ? { reasoning: held, content: '' } : { reasoning: '', content: held }
    },
  }
}

/**
 * Move a complete (non-streamed) message's thought summary out of `content`
 * and into `reasoning_content`, dropping the marker Google attaches to it.
 */
export function splitGoogleThoughtMessage(payload: any): boolean {
  const choices = Array.isArray(payload?.choices) ? payload.choices : []
  let changed = false
  for (const choice of choices) {
    const message = choice?.message
    if (!message || typeof message.content !== 'string' || message.content.length === 0) continue
    const flagged = message?.extra_content?.google?.thought === true
    if (!flagged && !message.content.includes(GOOGLE_THOUGHT_OPEN)) continue
    const reader = createGoogleThoughtReader()
    const head = reader.push(message.content, flagged)
    const tail = reader.drain()
    const reasoning = head.reasoning + tail.reasoning
    const content = head.content + tail.content
    delete message.extra_content
    if (reasoning) {
      message.reasoning_content = typeof message.reasoning_content === 'string'
        ? message.reasoning_content + reasoning
        : reasoning
    }
    message.content = content || null
    changed = true
  }
  return changed
}

/**
 * A line rewriter may need to emit more than one line, and may hold text back.
 *
 * Every returned string is written as **one complete SSE event** by the proxy
 * (that is the only consumer), so a rewriter can answer one upstream line with
 * several `data:` chunks without them collapsing into a single event whose
 * data is the lines joined with `\n`. Non-`data:` lines it hands back are sent
 * unchanged.
 */
export interface SseLineRewriter {
  (line: string): string | string[]
  /** Lines owed when the upstream stream ends (text held back mid-tag). */
  flush?: () => string | string[]
}

/**
 * Per-stream rewriter for Gemini SSE. Two jobs:
 *
 *  - A thought signature can arrive in the same chunk as its tool call or in a
 *    later chunk that only carries the call's `index`, so the id is remembered
 *    across lines.
 *  - Thinking summaries are moved into `reasoning_content`.
 *
 * A chunk carrying `"</thought>answer"` has to become two lines: pi-ai reads
 * `content` before `reasoning_content` within one delta, so a single delta
 * would emit the answer's text block in front of the thinking block.
 */
export function createGoogleSseRewriter(): SseLineRewriter {
  const idByIndex = new Map<number, string>()
  const thoughts = createGoogleThoughtReader()
  let envelope: Record<string, unknown> | null = null

  const standalone = (data: Record<string, unknown>): string =>
    `data: ${JSON.stringify({
      ...(envelope ?? { id: null, object: 'chat.completion.chunk', created: 0, model: 'unknown' }),
      choices: [{ index: 0, delta: data, finish_reason: null }],
    })}`

  const rewriter = (line: string): string | string[] => {
    if (!line.startsWith('data: ')) return line
    const raw = line.slice(6).trim()
    if (!raw) return line
    if (raw === '[DONE]') {
      // Same field choice as `flush` below: a held prefix of `<thought>` that
      // never completed is reply text, not thinking.
      const owed = thoughts.drain()
      if (!owed.reasoning && !owed.content) return line
      const tail = owed.reasoning ? { reasoning_content: owed.reasoning } : { content: owed.content }
      return [standalone(tail), line]
    }
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      return line
    }
    if (parsed?.id !== undefined || parsed?.model !== undefined) {
      envelope = {
        id: parsed.id ?? envelope?.id ?? null,
        object: parsed.object ?? envelope?.object ?? 'chat.completion.chunk',
        created: parsed.created ?? envelope?.created ?? 0,
        model: parsed.model ?? envelope?.model ?? 'unknown',
      }
    }
    const choices = Array.isArray(parsed?.choices) ? parsed.choices : []
    const reasoningChunks: string[] = []
    let changed = false
    for (const choice of choices) {
      const delta = choice?.delta
      if (!delta) continue
      const toolCalls = delta.tool_calls
      if (Array.isArray(toolCalls)) {
        thoughts.markStarted()
        const found: Array<{ id: string; data: string }> = []
        for (const toolCall of toolCalls) {
          const index = typeof toolCall?.index === 'number' ? toolCall.index : undefined
          const id = typeof toolCall?.id === 'string' && toolCall.id ? toolCall.id : undefined
          if (index !== undefined && id) idByIndex.set(index, id)
          const signature = googleThoughtSignature(toolCall)
          if (!signature) continue
          delete toolCall.extra_content
          const owner = id ?? (index === undefined ? undefined : idByIndex.get(index))
          if (!owner) continue
          found.push({ id: owner, data: signature })
          changed = true
        }
        if (found.length > 0) {
          const details: any[] = Array.isArray(delta.reasoning_details) ? [...delta.reasoning_details] : []
          for (const item of found) {
            if (details.some((detail) => detail?.id === item.id)) continue
            details.push({ type: 'reasoning.encrypted', id: item.id, data: item.data })
          }
          delta.reasoning_details = details
        }
      }

      const flagged = delta?.extra_content?.google?.thought === true
      if (typeof delta.content === 'string' && (flagged || delta.content.length > 0)) {
        const { reasoning, content } = thoughts.push(delta.content, flagged)
        if (flagged) {
          delete delta.extra_content.google.thought
          if (Object.keys(delta.extra_content.google).length === 0) delete delta.extra_content
        }
        if (reasoning || content !== delta.content) {
          changed = true
          if (content) {
            delta.content = content
          } else {
            delete delta.content
          }
          if (reasoning) {
            const handed = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
            if (content) {
              // Emit the reasoning as its own line so it lands before the text
              // block pi-ai builds for this delta's content.
              reasoningChunks.push(standaloneChoice(parsed, choice, handed + reasoning))
              delete delta.reasoning_content
            } else {
              delta.reasoning_content = handed + reasoning
            }
          }
        }
      }
    }
    if (!changed) return line
    const lines = [...reasoningChunks.map((payload) => `data: ${payload}`), `data: ${JSON.stringify(parsed)}`]
    return lines.length === 1 ? lines[0] : lines
  }

  rewriter.flush = () => {
    const owed = thoughts.drain()
    const extra = owed.reasoning || owed.content
    if (!extra) return []
    return [standalone(owed.reasoning ? { reasoning_content: extra } : { content: extra })]
  }

  return rewriter
}

/** A standalone reasoning line for a delta that also carries reply text. */
function standaloneChoice(parsed: any, choice: any, reasoning: string): string {
  const payload: any = {
    ...parsed,
    choices: [{ index: choice?.index ?? 0, delta: { reasoning_content: reasoning }, finish_reason: null }],
  }
  delete payload.usage
  return JSON.stringify(payload)
}

/**
 * OpenRouter accepts at most two categories per request. From
 * https://openrouter.ai/docs/app-attribution, section
 * **X-OpenRouter-Categories**: "Pass a comma-separated list of up to 2
 * categories per request. … Categories are merged with any existing ones (up
 * to 10 total)." Anything past the second value is dropped without an error,
 * so a longer configured list would only ever get its head recorded.
 */
export const OPENROUTER_MAX_CATEGORIES_PER_REQUEST = 2

/**
 * Pick the attribution categories to send on one request.
 *
 * Categories are merged across requests on OpenRouter's side (up to 10), so
 * rather than sending the whole configured list and losing its tail we send a
 * rotating window of `OPENROUTER_MAX_CATEGORIES_PER_REQUEST` and let the union
 * of consecutive requests record every category. A list that already fits is
 * sent as-is.
 *
 * `configured` is the raw env value: split on `,`, trimmed, lowercased,
 * de-duplicated, empties dropped.
 */
export function openRouterCategoriesForRequest(configured: string, slot: number): string {
  const seen = new Set<string>()
  const categories = configured
    .split(',')
    .map((category) => category.trim().toLowerCase())
    .filter((category) => {
      if (!category || seen.has(category)) return false
      seen.add(category)
      return true
    })
  const perRequest = OPENROUTER_MAX_CATEGORIES_PER_REQUEST
  if (categories.length <= perRequest) return categories.join(',')
  // The last window may wrap around to the head of the list (5 items →
  // [a,b], [c,d], [e,a]) so every category is covered.
  const windows = Math.ceil(categories.length / perRequest)
  const window = ((Math.trunc(slot) % windows) + windows) % windows
  const picked: string[] = []
  for (let i = 0; i < perRequest; i++) {
    picked.push(categories[(window * perRequest + i) % categories.length])
  }
  return picked.join(',')
}

let openRouterCategorySlot = 0

function getOpenAICompatibleHeaders(apiKey: string, modelConfig: ModelConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  // Custom providers can authenticate via `api-key` header instead of a
  // Bearer token (MiMo accepts either); honor the configured auth style.
  if (modelConfig.provider === 'custom' && modelConfig.authStyle === 'api-key-header') {
    headers['api-key'] = apiKey
  } else if (modelConfig.provider !== 'local') {
    headers['Authorization'] = `Bearer ${apiKey}`
  }
  if (isOpenRouterHost(modelConfig)) {
    // App attribution — OpenRouter groups every request under the app
    // identified by `HTTP-Referer` (https://shogo.ai → app 3892443) and
    // uses the rest to name it and file it in marketplace categories.
    // `X-Title` is the legacy name header, kept for backwards
    // compatibility; `X-OpenRouter-Title` is the current one.
    // Categories are lowercase, hyphenated and comma-separated; OpenRouter
    // drops unknown values silently and merges categories across requests.
    // It also takes at most 2 per request (see
    // `OPENROUTER_MAX_CATEGORIES_PER_REQUEST`), so with the 3-category default
    // we rotate a window of two and rely on the merge to record all three.
    // `X-OpenRouter-App-Visibility` is deliberately NOT sent: Shogo's app
    // page stays public. All three values are env-overridable. Custom
    // providers whose base URL is OpenRouter (Hoshi 2.0) need these too;
    // the native `openrouter:` provider is BYOK.
    const title = process.env.OPENROUTER_X_TITLE || 'Shogo'
    headers['HTTP-Referer'] = process.env.OPENROUTER_HTTP_REFERER || 'https://shogo.ai'
    headers['X-Title'] = title
    headers['X-OpenRouter-Title'] = title
    const categories = openRouterCategoriesForRequest(
      process.env.OPENROUTER_CATEGORIES || 'cloud-agent,native-app-builder,personal-agent',
      openRouterCategorySlot++,
    )
    if (categories) headers['X-OpenRouter-Categories'] = categories
  }
  return headers
}

/**
 * Build the JSON body sent to an OpenAI-compatible endpoint, translating the
 * client-facing `max_tokens` field to whatever the upstream provider expects.
 *
 * OpenAI's GPT-5+ generation (gpt-5-mini, gpt-5.4-mini/nano, gpt-5.5,
 * gpt-5.6-sol/terra/luna, gpt-6-astra, o1/o3/o4, ...) rejects `max_tokens`
 * with a 400 ("Unsupported parameter: 'max_tokens' is not supported with
 * this model. Use 'max_completion_tokens' instead"). `max_completion_tokens`
 * is accepted by every current OpenAI model — including the legacy
 * gpt-4/gpt-4o/gpt-4-turbo family that still accepts `max_tokens` too — so
 * it's safe to always rewrite the field when calling native OpenAI. Other
 * OpenAI-*compatible* backends routed through this same function (local
 * runtimes, OpenRouter, admin-configured custom providers) generally only
 * understand `max_tokens`, so leave those untouched.
 */
/**
 * Remove the runtime's `<|CACHE_BOUNDARY|>` canary from wire text.
 *
 * The canary exists so the Anthropic request builder can split the system
 * prompt into a cached stable block and an uncached dynamic block. Every other
 * provider caches implicitly (OpenAI and DeepSeek by prefix, Gemini implicitly)
 * so there is no breakpoint to place — the marker would just ride along inside
 * the system message as literal prompt text, costing tokens and making the
 * boundary useless as a canary. Stripping it here, at the proxy boundary, keeps
 * that decision in one place instead of in every converter.
 */
const CACHE_BOUNDARY_RE = /\s*<\|CACHE_BOUNDARY\|>\s*/g

export function stripCacheBoundaryText(text: string): string {
  return text.includes(CACHE_BOUNDARY) ? text.replace(CACHE_BOUNDARY_RE, '\n\n') : text
}

/**
 * Drop cache hints a chat-completions upstream has no use for: the Anthropic
 * `cache_control` markers pi-ai's compat layer adds, and the
 * `<|CACHE_BOUNDARY|>` canary described above. Collapses a single marked text
 * part back to a plain string so strict upstreams see plain content.
 */
function stripCacheMarkersFromMessage(
  message: ChatCompletionRequest['messages'][number],
): ChatCompletionRequest['messages'][number] {
  if (typeof message.content === 'string') {
    if (!message.content.includes(CACHE_BOUNDARY)) return message
    return { ...message, content: stripCacheBoundaryText(message.content) }
  }
  if (!Array.isArray(message.content)) return message
  const hasCacheControl = message.content.some(p => p.cache_control)
  const hasBoundary = message.content.some(
    p => typeof (p as { text?: string }).text === 'string' && (p as { text: string }).text.includes(CACHE_BOUNDARY),
  )
  if (!hasCacheControl && !hasBoundary) return message
  const parts = message.content.map(({ cache_control: _cc, ...part }) => (
    part.type === 'text' && typeof part.text === 'string'
      ? { ...part, text: stripCacheBoundaryText(part.text) }
      : part
  ))
  const only = parts.length === 1 ? parts[0] : undefined
  const content = only?.type === 'text' && Object.keys(only).length === 2 && typeof only.text === 'string'
    ? only.text
    : parts
  return { ...message, content }
}

/**
 * Drop the frame-rate parameters from every video block.
 *
 * `read_file` carries a caller's `fps`/`start`/`end` on the block's MIME type
 * (`data:video/mp4;fps=10;base64,…`) because that is the only field pi-ai
 * passes through untouched. Only Google's *native* API understands them (as
 * `videoMetadata`); every other endpoint sees `video/mp4;fps=10` as an unknown
 * media type and rejects the request, so the parameters are stripped here —
 * once, for all the routes that are not the native one.
 *
 * Returns the same array reference when nothing needed stripping, so
 * prompt-cache hashes stay stable for every turn that carries no video.
 */
export function stripVideoMimeParamsFromMessages(
  messages: ChatCompletionRequest['messages'],
): ChatCompletionRequest['messages'] {
  let mutated = false
  const next = messages.map((message) => {
    if (!Array.isArray(message.content)) return message
    let contentMutated = false
    const content = message.content.map((block) => {
      const url = block?.type === 'image_url' ? block.image_url?.url : block?.type === 'video_url' ? block.video_url?.url : undefined
      if (typeof url !== 'string' || !url.startsWith('data:video/')) return block
      const comma = url.indexOf(',')
      if (comma === -1) return block
      const meta = url.slice('data:'.length, comma)
      if (!meta.endsWith(';base64')) return block
      const bare = `${stripVideoMimeParams(meta.slice(0, -';base64'.length))};base64`
      if (bare === meta) return block
      contentMutated = true
      const stripped = `data:${bare},${url.slice(comma + 1)}`
      return block.type === 'video_url'
        ? { ...block, video_url: { url: stripped } }
        : { ...block, image_url: { url: stripped } }
    })
    if (!contentMutated) return message
    mutated = true
    return { ...message, content }
  })
  return mutated ? next : messages
}

/**
 * Rewrite pi-ai's `image_url` carrying a `data:video/*` payload into
 * OpenRouter's `video_url` block.
 *
 * pi-ai only models `text` and `image` content, so a video read from disk
 * arrives here as an `ImageContent` and pi-ai turns it into
 * `{ type: 'image_url', image_url: { url: 'data:video/mp4;base64,…' } }`.
 * OpenRouter rejects that shape and only accepts video under `video_url`.
 * Anything else (real images, text, tool calls) passes through untouched, and
 * the message/array references are preserved when nothing needed rewriting so
 * prompt-cache hashes stay stable.
 *
 * OpenRouter has no frame-rate setting, so any MIME parameters the runtime
 * attached are stripped: it would read `video/mp4;fps=10` as an unknown
 * media type.
 */
export function bridgeVideoContentBlocks(
  messages: ChatCompletionRequest['messages'],
): ChatCompletionRequest['messages'] {
  let mutated = false
  const next = stripVideoMimeParamsFromMessages(messages).map((message) => {
    if (!Array.isArray(message.content)) return message
    let contentMutated = false
    const content = message.content.map((block) => {
      if (block.type !== 'image_url' || !block.image_url?.url?.startsWith('data:video/')) return block
      contentMutated = true
      return { type: 'video_url', video_url: { url: block.image_url.url } } as ChatCompletionContentBlock
    })
    if (!contentMutated) return message
    mutated = true
    return { ...message, content }
  })
  return mutated ? next : messages
}

/**
 * Thinking levels each Gemini text model accepts, and the lowest one it will
 * run at. Thinking cannot be turned off on Gemini 3 and newer, so `off` — and
 * every other "less than the minimum" effort — becomes that model's floor
 * instead of a disabled config.
 *
 * The Flash family keeps `minimal`: `gemini-3.5-flash-lite` is billed at the
 * `minimal` rate, so flooring it at `low` would quietly make our cheapest model
 * more expensive on every call. `xhigh` is accepted only by Neon and Hydrogen.
 *
 * Do not widen a set without probing it — an unsupported level is a 400, not a
 * silent downgrade. To re-check a model, send one request per level:
 *
 *   curl -s -o /dev/null -w '%{http_code}\n' \
 *     -H "Authorization: Bearer $GOOGLE_API_KEY" -H 'Content-Type: application/json' \
 *     -d '{"model":"<model>","max_tokens":1,"messages":[{"role":"user","content":"hi"}],
 *          "extra_body":{"google":{"thinking_config":{"thinking_level":"<level>","include_thoughts":true}}}}' \
 *     "$GOOGLE_BASE_URL/chat/completions"
 */
const GOOGLE_THINKING_LEVELS: Record<string, { levels: readonly string[]; lowest: string }> = {
  'gemini-4-carbon': { levels: ['low', 'medium', 'high'], lowest: 'low' },
  'gemini-4-argon': { levels: ['low', 'medium', 'high'], lowest: 'low' },
  'gemini-4-neon': { levels: ['low', 'medium', 'high', 'xhigh'], lowest: 'low' },
  'gemini-4-hydrogen': { levels: ['low', 'medium', 'high', 'xhigh'], lowest: 'low' },
  'gemini-3.1-pro-preview': { levels: ['low', 'medium', 'high'], lowest: 'low' },
  'gemini-3.8-flash': { levels: ['minimal', 'low', 'medium', 'high'], lowest: 'minimal' },
  'gemini-3.5-flash-lite': { levels: ['minimal', 'low', 'medium', 'high'], lowest: 'minimal' },
}

/** A model this table has never seen: the levels every Gemini text model takes. */
const DEFAULT_GOOGLE_THINKING = { levels: ['low', 'medium', 'high'], lowest: 'low' } as const

/** Map a caller's reasoning effort onto a `thinking_level` the model accepts. */
export function googleThinkingLevel(apiModel: string, effort?: string): string {
  const { levels, lowest } = GOOGLE_THINKING_LEVELS[apiModel] ?? DEFAULT_GOOGLE_THINKING
  const requested = (effort ?? 'medium').trim().toLowerCase()
  if (requested === 'off' || requested === 'none') return lowest
  if (requested === 'minimal') return levels.includes('minimal') ? 'minimal' : lowest
  if (requested === 'xhigh') return levels.includes('xhigh') ? 'xhigh' : 'high'
  return levels.includes(requested) ? requested : 'medium'
}

export function buildOpenAICompatibleBody(
  request: ChatCompletionRequest,
  modelConfig: ModelConfig,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const { max_tokens, ...rest } = request
  const body: Record<string, unknown> = { ...rest, model: modelConfig.apiModel, ...extra }
  // `safety_identifier` is OpenAI's field only: Google rejects unknown fields
  // and custom/DeepSeek/xAI/OpenRouter BYOK must not see it. OpenAI bodies
  // drop the deprecated `user` field (it is OpenAI's fallback identity).
  if (modelConfig.provider === 'openai' && !isOpenRouterHost(modelConfig)) {
    delete body.user
  } else {
    delete body.safety_identifier
  }
  // OpenRouter honors Anthropic-style markers for the models that cache;
  // other OpenAI-compatible upstreams get the payload shape they always had.
  if (!isOpenRouterHost(modelConfig)) {
    body.messages = request.messages.map(stripCacheMarkersFromMessage)
    if (request.tools) body.tools = request.tools.map(({ cache_control: _cc, ...tool }) => tool)
  } else if (resolveModelSupportsVideoInput(request.model)) {
    // pi-ai can only emit `image_url`; OpenRouter wants `video_url` for video.
    body.messages = bridgeVideoContentBlocks(request.messages)
  }
  if (modelConfig.provider === 'google') {
    // Google rejects a body carrying both fields ("max_tokens and
    // max_completion_tokens cannot both be set"), and pi-ai's chat-completions
    // client sends max_completion_tokens on every turn, so fold it into the one
    // field Gemini gets.
    const requested = max_tokens ?? (rest as { max_completion_tokens?: number }).max_completion_tokens
    delete body.max_completion_tokens
    // Gemini's synchronous completions endpoint silently truncates output at
    // 65 536 tokens; exceeding it requires background execution (not supported
    // here). Inject the catalog cap so callers that omit a limit still get a
    // predictable one instead of relying on Google's server default.
    body.max_tokens = requested ?? getMaxOutputTokens(request.model)
  } else if (max_tokens !== undefined) {
    if (modelConfig.provider === 'openai') body.max_completion_tokens = max_tokens
    else body.max_tokens = max_tokens
  }

  // Chat Completions is the compatibility fallback for native OpenAI models.
  // OpenAI rejects reasoning_effort on older GPT models outright and rejects
  // it on GPT-5+ whenever function tools are present. Reasoning-capable
  // runtime turns should use /v1/responses; if a caller still reaches this
  // endpoint, omitting the field preserves tool calling instead of failing
  // before the first tool invocation.
  if (modelConfig.provider === 'openai') {
    delete body.reasoning_effort
  }

  // Gemini's OpenAI-compatibility endpoint takes the standard chat body but
  // rejects OpenAI-only bookkeeping fields, cannot disable thinking on 3 and
  // newer, and enforces thought signatures on replayed function calls.
  if (modelConfig.provider === 'google') {
    // Read the effort before the provider-options bag is dropped: pi-ai's
    // shogo namespace is the caller's explicit override, ahead of the field it
    // sends itself and the catalog default.
    const providerOptions = body.providerOptions as ProviderOptionsField | undefined
    // `modelConfig.reasoningEffort` only carries a value for DB-routed rows, so
    // fall back to the merged catalog entry: it is the same table the picker
    // reads, and it is what keeps Flash-Lite on `minimal`.
    const catalogEffort = modelConfig.reasoningEffort ?? getMergedModelEntrySync(modelConfig.apiModel)?.reasoningEffort
    const requestedEffort =
      providerOptions?.shogo?.reasoning_effort ??
      (typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined) ??
      catalogEffort ??
      'medium'

    delete body.store
    delete body.providerOptions
    delete body.thinking
    delete body.reasoning_content
    // Google rejects `reasoning_effort` alongside a custom `thinking_config`
    // ("Expected one of either reasoning_effort or custom thinking_config;
    // found both"), so the level is the only control we send.
    delete body.reasoning_effort

    // Thinking cannot be turned off on Gemini 3 and newer, and a turn that
    // thinks with no summaries is a user staring at an empty bubble until the
    // first tool call. Always ask for the summary, at the level the model will
    // accept.
    const existingExtra =
      body.extra_body && typeof body.extra_body === 'object' && !Array.isArray(body.extra_body)
        ? (body.extra_body as Record<string, unknown>)
        : {}
    const existingGoogle =
      existingExtra.google && typeof existingExtra.google === 'object' && !Array.isArray(existingExtra.google)
        ? (existingExtra.google as Record<string, unknown>)
        : {}
    const existingThinking =
      existingGoogle.thinking_config && typeof existingGoogle.thinking_config === 'object'
        ? (existingGoogle.thinking_config as Record<string, unknown>)
        : {}
    body.extra_body = {
      ...existingExtra,
      google: {
        ...existingGoogle,
        thinking_config: {
          ...existingThinking,
          thinking_level: googleThinkingLevel(modelConfig.apiModel, requestedEffort),
          include_thoughts: true,
        },
      },
    }

    if (Array.isArray(body.messages)) {
      body.messages = applyGoogleThoughtSignatures(
        stripVideoMimeParamsFromMessages(body.messages as ChatCompletionRequest['messages']) as any[],
      )
    }
    return body
  }

  // Every OpenRouter-hosted row must send its routing block, not only the
  // DeepSeek-shaped ones. Without it OpenRouter load-balances across every
  // endpoint that advertises the model and picks one that accepts a field and
  // then drops it (Venice takes `video_url` and returns no video).
  if (isOpenRouterHost(modelConfig) && modelConfig.openrouterProvider) {
    body.provider = modelConfig.openrouterProvider
  }

  const isDeepSeek =
    modelConfig.upstream === 'deepseek' ||
    (modelConfig.provider === 'custom' && modelConfig.baseUrl?.includes('api.deepseek.com') === true)
  if (!isDeepSeek) return body

  // DeepSeek's OpenAI-compatible endpoint uses the legacy max_tokens field,
  // even when the caller/runtime emitted OpenAI's max_completion_tokens.
  // OpenRouter's chat completions endpoint accepts the same field.
  if (body.max_completion_tokens !== undefined && body.max_tokens === undefined) {
    body.max_tokens = body.max_completion_tokens
    delete body.max_completion_tokens
  }

  // DeepSeek rejects OpenAI-only request fields and requires developer prompts
  // to use the system role. The proxy is the compatibility boundary, so keep
  // this normalization here rather than making every client know the
  // upstream-specific wire format.
  delete body.store
  const providerOptions = body.providerOptions as ProviderOptionsField | undefined
  const shogoOptions = providerOptions?.shogo
  delete body.providerOptions

  const explicitThinking = request.thinking ?? shogoOptions?.thinking
  const thinking = (explicitThinking ?? { type: 'enabled' }) as { type?: 'enabled' | 'disabled' }
  const reasoningEffort =
    shogoOptions?.reasoning_effort ??
    modelConfig.reasoningEffort ??
    request.reasoning_effort

  // OpenRouter does not speak DeepSeek's `thinking` / `reasoning_content`
  // fields. Hoshi stays a DeepSeek-shaped model to the runtime; only the
  // upstream body changes. `reasoning_details` is what OpenRouter asks callers
  // to replay so a tool-call turn can continue the same reasoning trace.
  if (isOpenRouterHost(modelConfig)) {
    delete body.thinking
    delete body.reasoning_effort
    body.reasoning = thinking.type === 'disabled'
      ? { enabled: false }
      : reasoningEffort
        ? { effort: reasoningEffort }
        : { enabled: true }
    if (Array.isArray(body.messages)) {
      body.messages = body.messages.map((message: any) => {
        const normalized: any = { ...stripCacheMarkersFromMessage(message) }
        if (normalized.role === 'developer') normalized.role = 'system'
        if (normalized.role === 'assistant') {
          const text = typeof normalized.reasoning === 'string'
            ? normalized.reasoning
            : typeof normalized.reasoning_content === 'string'
              ? normalized.reasoning_content
              : ''
          normalized.reasoning = text
          delete normalized.reasoning_content
          if (text && normalized.reasoning_details === undefined) {
            normalized.reasoning_details = [{ type: 'reasoning.text', text }]
          }
        }
        return normalized
      })
    }
    return body
  }

  body.thinking = thinking
  if (reasoningEffort && thinking.type !== 'disabled') {
    body.reasoning_effort = reasoningEffort
  } else if (thinking.type === 'disabled') {
    delete body.reasoning_effort
  }

  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((message: any) => {
      const normalized = { ...message }
      if (normalized.role === 'developer') normalized.role = 'system'
      if (normalized.role === 'assistant' && normalized.reasoning_content === undefined) {
        // With tools present, DeepSeek requires reasoning_content on every
        // replayed assistant message, including messages from before the
        // thinking-enabled model was introduced.
        normalized.reasoning_content = ''
      }
      return normalized
    })
  }

  return body
}

const aiProxyMeter = metrics.getMeter('shogo-ai-proxy')
const upstreamFailoverCounter = aiProxyMeter.createCounter('ai_proxy.upstream_failovers', {
  description: 'Chat completions retried on a configured fallback upstream before any response bytes were sent',
})

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return err instanceof Error && err.name === 'AbortError'
}

const OPENAI_TOOLS_NEED_NO_REASONING = /function tools with reasoning_effort are not supported/i
const reasoningNoneRetryCounter = aiProxyMeter.createCounter('ai_proxy.reasoning_none_retries', {
  description: 'OpenAI Chat Completions tool calls sent with reasoning_effort=none, by whether the model was already known to need it',
})
/**
 * OpenAI models that rejected tools with default reasoning on Chat
 * Completions. Remembered per process so only the first call pays the 400.
 */
const modelsNeedingReasoningNone = new Set<string>()

export function __resetReasoningNoneCacheForTests(): void {
  modelsNeedingReasoningNone.clear()
}

function isFailoverStatus(status: number): boolean {
  return status === 429 || status >= 500
}

/**
 * Fallback is a different upstream. Retrying the same host and model only
 * doubles latency during an outage, and it would change behavior for a
 * DeepSeek-direct row whose capabilities still name that same provider.
 */
function fallbackModelConfig(modelConfig: ModelConfig): ModelConfig | null {
  const fallback = modelConfig.fallback
  if (!fallback?.apiKey || !fallback.baseUrl || !fallback.apiModel) return null
  const norm = (url: string) => url.replace(/\/$/, '')
  if (norm(fallback.baseUrl) === norm(modelConfig.baseUrl || '') && fallback.apiModel === modelConfig.apiModel) {
    return null
  }
  return {
    provider: 'custom',
    apiModel: fallback.apiModel,
    displayName: modelConfig.displayName,
    baseUrl: fallback.baseUrl,
    apiKey: fallback.apiKey,
    authStyle: fallback.authStyle,
    reasoningEffort: modelConfig.reasoningEffort,
    upstream: modelConfig.upstream,
  }
}

function recordUpstreamFailover(reason: string, from: ModelConfig, to: ModelConfig): void {
  upstreamFailoverCounter.add(1, { reason })
  console.warn(
    `[AI Proxy] failover ${from.apiModel} @ ${from.baseUrl ?? from.provider} → ${to.apiModel} @ ${to.baseUrl} (${reason})`,
  )
}

async function fetchOpenAICompatible(
  request: ChatCompletionRequest,
  apiKey: string,
  modelConfig: ModelConfig,
  extra: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ response: Response; served: ModelConfig }> {
  const attempt = (config: ModelConfig, key: string, overrides?: Record<string, unknown>) => fetch(getOpenAICompatibleBaseUrl(config), {
    method: 'POST',
    headers: getOpenAICompatibleHeaders(key, config),
    body: JSON.stringify({ ...buildOpenAICompatibleBody(request, config, extra), ...overrides }),
    signal,
  })

  const fallback = fallbackModelConfig(modelConfig)
  try {
    const knownNeedsNone =
      modelConfig.provider === 'openai' && !!request.tools?.length && modelsNeedingReasoningNone.has(modelConfig.apiModel)
    if (knownNeedsNone) {
      reasoningNoneRetryCounter.add(1, { model: modelConfig.apiModel, provider: modelConfig.provider, known: 'true' })
    }
    let response = await attempt(modelConfig, apiKey, knownNeedsNone ? { reasoning_effort: 'none' } : undefined)
    if (
      !knownNeedsNone &&
      response.status === 400 &&
      modelConfig.provider === 'openai' &&
      request.tools?.length &&
      OPENAI_TOOLS_NEED_NO_REASONING.test(await response.clone().text().catch(() => ''))
    ) {
      // Some OpenAI reasoning models (gpt-6-*) reason by default, so omitting
      // reasoning_effort isn't enough to allow function tools on Chat
      // Completions — they must be told to skip reasoning explicitly.
      await response.text().catch(() => {})
      modelsNeedingReasoningNone.add(modelConfig.apiModel)
      reasoningNoneRetryCounter.add(1, { model: modelConfig.apiModel, provider: modelConfig.provider, known: 'false' })
      console.warn(`[AI Proxy] ${modelConfig.apiModel} rejected tools with default reasoning on chat completions; retrying with reasoning_effort=none`)
      response = await attempt(modelConfig, apiKey, { reasoning_effort: 'none' })
    }
    if (response.ok || !fallback || !isFailoverStatus(response.status)) {
      return { response, served: modelConfig }
    }
    await response.text().catch(() => {})
    const reason = response.status === 429 ? 'http_429' : 'http_5xx'
    recordUpstreamFailover(reason, modelConfig, fallback)
    return { response: await attempt(fallback, fallback.apiKey!), served: fallback }
  } catch (err) {
    if (!fallback || isAbortError(err, signal)) throw err
    recordUpstreamFailover('network', modelConfig, fallback)
    return { response: await attempt(fallback, fallback.apiKey!), served: fallback }
  }
}

function openAIProxyHeaders(modelConfig: ModelConfig): Record<string, string> {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Proxy-Provider': modelConfig.provider,
    'X-Proxy-Model': modelConfig.apiModel,
  }
}

// ---------------------------------------------------------------------------
// Gemini native video turns (§A of SHO-591)
// ---------------------------------------------------------------------------

const geminiNativeVideoCounter = aiProxyMeter.createCounter('ai_proxy.gemini_native_video_turns', {
  description: 'Gemini chat turns routed through native generateContent so videoMetadata.fps is honoured',
  unit: '{turn}',
})

/**
 * Whether this request must take Google's native endpoint.
 *
 * Only a Google-served turn that actually carries video does: that is the one
 * case the compat endpoint cannot serve correctly, because it samples every
 * clip at 1 fps with no setting to change it (#2268). Every other Google turn
 * keeps the compat path byte-for-byte.
 */
export function usesGeminiNativeVideo(request: ChatCompletionRequest, modelConfig: ModelConfig): boolean {
  if (modelConfig.provider !== 'google') return false
  return hasGeminiVideoTurn(request.messages as unknown as NativeChatMessage[])
}

/** The generation options both native routes share, resolved the way the compat block resolves them. */
function geminiNativeTurnOptions(
  request: ChatCompletionRequest,
  modelConfig: ModelConfig,
): { apiModel: string; thinkingLevel: string; maxOutputTokens: number } {
  // Same precedence as `buildOpenAICompatibleBody`: the caller's explicit
  // shogo namespace, then the field pi-ai sends, then the DB/catalog effort.
  const providerOptions = (request as { providerOptions?: ProviderOptionsField }).providerOptions
  const catalogEffort = modelConfig.reasoningEffort ?? getMergedModelEntrySync(modelConfig.apiModel)?.reasoningEffort
  const requestedEffort =
    providerOptions?.shogo?.reasoning_effort ??
    (typeof request.reasoning_effort === 'string' ? request.reasoning_effort : undefined) ??
    catalogEffort ??
    'medium'
  const requestedMax =
    request.max_tokens ?? (request as { max_completion_tokens?: number }).max_completion_tokens
  return {
    apiModel: modelConfig.apiModel,
    thinkingLevel: googleThinkingLevel(modelConfig.apiModel, requestedEffort),
    maxOutputTokens: requestedMax ?? getMaxOutputTokens(request.model),
  }
}

/**
 * POST a native `generateContent` / `streamGenerateContent` call.
 *
 * Deliberately not retried on a fallback upstream: a fallback re-sends the
 * clip down a path that samples it at 1 fps, which is the bug this route
 * exists to avoid. A failure here is surfaced as-is.
 */
async function fetchGeminiNative(
  request: ChatCompletionRequest,
  apiKey: string,
  modelConfig: ModelConfig,
  stream: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  const options = geminiNativeTurnOptions(request, modelConfig)
  const body = buildGeminiNativeBody(request as unknown as NativeTranslationRequest, options)
  geminiNativeVideoCounter.add(1, { route: 'gemini_native_video', model: modelConfig.apiModel })
  const response = await fetch(geminiNativeEndpoint(modelConfig.apiModel, stream), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const errorText = await response.text().catch(() => '')
    throw new UpstreamProviderError(modelConfig.provider, response.status, errorText)
  }
  return response
}

/** Copy OpenRouter's `reasoning` / `reasoning_details` onto DeepSeek's `reasoning_content`. */
function rewriteOpenRouterReasoningPayload(payload: any): boolean {
  const choices = payload?.choices
  if (!Array.isArray(choices)) return false
  let changed = false
  for (const choice of choices) {
    for (const field of ['delta', 'message'] as const) {
      const part = choice?.[field]
      if (!part || typeof part !== 'object' || typeof part.reasoning_content === 'string') continue
      const fromDetails = Array.isArray(part.reasoning_details)
        ? part.reasoning_details
            .map((detail: any) => (typeof detail?.text === 'string' ? detail.text : ''))
            .join('')
        : ''
      const text = typeof part.reasoning === 'string' ? part.reasoning : fromDetails
      if (!text && typeof part.reasoning !== 'string') continue
      part.reasoning_content = text
      if (typeof part.reasoning === 'string') delete part.reasoning
      changed = true
    }
  }
  return changed
}

function rewriteOpenRouterSseLine(line: string): string {
  if (!line.startsWith('data: ')) return line
  const data = line.slice(6).trim()
  if (!data || data === '[DONE]') return line
  try {
    const parsed = JSON.parse(data)
    if (!rewriteOpenRouterReasoningPayload(parsed)) return line
    return `data: ${JSON.stringify(parsed)}`
  } catch {
    return line
  }
}

/**
 * Split an OpenAI-format `usage` object into non-cached input, cache-read and
 * cache-write tokens so each is billed at its own rate.
 *
 * Cache writes follow OpenRouter's convention (also emitted by
 * `anthropicUsageToOpenAI`): `prompt_tokens_details.cache_write_tokens` is
 * counted inside both `prompt_tokens` and `cached_tokens`. This must parse
 * the same way as the runtime's pi-ai OpenAI-completions parser so billing
 * and the runtime's reported turn usage agree.
 */
export function splitOpenAIPromptUsage(usage: any): {
  inputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
} {
  const totalPrompt = usage?.prompt_tokens || 0
  const reportedCached =
    usage?.prompt_tokens_details?.cached_tokens ??
    usage?.prompt_cache_hit_tokens ??
    0
  const cacheWriteTokens = usage?.prompt_tokens_details?.cache_write_tokens || 0
  const cachedInputTokens = Math.max(0, reportedCached - cacheWriteTokens)
  const inputTokens =
    usage?.prompt_cache_miss_tokens ??
    Math.max(0, totalPrompt - cachedInputTokens - cacheWriteTokens)
  return { inputTokens, cachedInputTokens, cacheWriteTokens }
}

/**
 * Split an OpenAI-format `usage` object into billable output tokens and
 * reasoning tokens. The completion-side half of `splitOpenAIPromptUsage`.
 *
 * Some providers report only the visible answer in `completion_tokens` and
 * leave their thinking tokens in `total_tokens` alone — Google's
 * OpenAI-compatible endpoint does this for every Gemini model, and xAI does
 * the same. The provider still bills those tokens at the output rate, so the
 * unreported gap (`total_tokens - prompt_tokens - completion_tokens`) is
 * folded into the output count and priced through the normal
 * `calculateUsageCost` path.
 *
 * It is provider-agnostic on purpose: bill every token the provider says it
 * counted. OpenAI already includes reasoning inside `completion_tokens` (and
 * reports it again in `completion_tokens_details.reasoning_tokens`), so the
 * gap is 0 there and nothing is counted twice. Same for DeepSeek cache
 * misses and `anthropicUsageToOpenAI`, whose `total_tokens` is exactly
 * `prompt_tokens + completion_tokens`.
 */
export function splitOpenAICompletionUsage(usage: any): {
  outputTokens: number
  reasoningTokens: number
} {
  const promptTokens = usage?.prompt_tokens || 0
  const completionTokens = usage?.completion_tokens || 0
  const totalTokens = usage?.total_tokens || 0
  const unreportedTokens = Math.max(0, totalTokens - promptTokens - completionTokens)
  return {
    outputTokens: completionTokens + unreportedTokens,
    reasoningTokens:
      usage?.completion_tokens_details?.reasoning_tokens ??
      usage?.reasoning_tokens ??
      unreportedTokens,
  }
}

/**
 * Proxy a streaming request to an OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio).
 */
export async function proxyOpenAIStream(
  request: ChatCompletionRequest,
  apiKey: string,
  modelConfig: ModelConfig,
  onComplete?: (
    inputTokens: number,
    outputTokens: number,
    cachedInputTokens: number,
    reasoningTokens: number,
    cacheWriteTokens: number,
    options?: StreamRecordOptions,
  ) => void,
  signal?: AbortSignal,
): Promise<Response> {
  let served: ModelConfig = modelConfig
  /** Video turns take Google's native API; see `usesGeminiNativeVideo`. */
  const nativeVideo = usesGeminiNativeVideo(request, modelConfig)

  const pickLineRewriter = (config: ModelConfig) =>
    // Gemini also needs a per-line rewrite: it returns the thought signature on
    // the tool call, while the runtime persists it in `reasoning_details`.
    shouldRewriteOpenRouterReasoning(config)
      ? rewriteOpenRouterSseLine
      : config.provider === 'google'
        ? createGoogleSseRewriter()
        : null

  // Parse SSE to extract usage from the final chunk, then call onComplete.
  // OpenRouter streams are re-chunked by line so `reasoning` can be rewritten
  // to `reasoning_content` before the client (and the capture pipeline) see it.
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let inputTokens = 0
  let outputTokens = 0
  let cachedInputTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let loggedOpenRouterCost = false
  let sseBuffer = ''

  const meter = createStreamUsageMeter((usage, outcome, usageEstimated) => {
    onComplete?.(
      usage.inputTokens,
      usage.outputTokens,
      usage.cachedInputTokens,
      usage.reasoningTokens,
      usage.cacheWriteTokens,
      streamRecordOptions(outcome, usageEstimated),
    )
  }, { estimatedInputTokens: estimateTokensFromChars(JSON.stringify(request).length) })

  const noteUsage = (parsed: any) => {
    meter.noteOutputChars(streamedCharsFromOpenAIChunk(parsed))
    if (!parsed?.usage) return
    const usage = parsed.usage
    ;({ inputTokens, cachedInputTokens, cacheWriteTokens } = splitOpenAIPromptUsage(usage))
    ;({ outputTokens, reasoningTokens } = splitOpenAICompletionUsage(usage))
    meter.note({ inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens })
    if (
      shouldRewriteOpenRouterReasoning(served) &&
      typeof usage.cost === 'number' &&
      !loggedOpenRouterCost
    ) {
      loggedOpenRouterCost = true
      console.log(`[AI Proxy] OpenRouter usage cost $${usage.cost} model=${served.apiModel}`)
    }
  }

  /**
   * Write one rewritten piece as one complete SSE event.
   *
   * A rewriter answers an upstream line with several OpenAI chunk lines (the
   * Gemini rewriters push a content chunk and a usage chunk, sometimes a
   * reasoning chunk as well), and under the SSE spec consecutive `data:` lines
   * are *one* event whose data is those lines joined with `\n`. Writing the
   * pieces as `piece\n` and letting the upstream blank line end the event made
   * the client `JSON.parse("{…}\n{…}")` and die with "Could not parse message
   * into JSON" on the very first chunk of every native video turn. So each
   * piece carries its own terminating blank line, and the upstream separator
   * that follows is dropped instead of being re-emitted as an empty event.
   */
  const emit = (
    controller: TransformStreamDefaultController<Uint8Array>,
    rewritten: string | string[] | undefined,
  ) => {
    if (rewritten === undefined) return
    for (const piece of Array.isArray(rewritten) ? rewritten : [rewritten]) {
      if (piece.trim() === '') continue
      if (!piece.startsWith('data:')) {
        // `event:`, `id:`, `retry:` and comments go through untouched; the
        // data line that follows closes the event they belong to.
        controller.enqueue(encoder.encode(`${piece}\n`))
        continue
      }
      const data = piece.slice('data:'.length).trim()
      if (data && data !== '[DONE]') {
        try {
          noteUsage(JSON.parse(data))
        } catch {
          // Skip unparseable lines
        }
      }
      // A CRLF body leaves the upstream `\r` on the piece; the event's own
      // terminator makes it redundant, so the output stays canonical `\n\n`.
      const framed = piece.endsWith('\r') ? piece.slice(0, -1) : piece
      controller.enqueue(encoder.encode(`${framed}\n\n`))
    }
  }

  const buildTransformStream = (lineRewriter: SseLineRewriter | null) =>
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const rewrite = lineRewriter
        if (!rewrite) {
          controller.enqueue(chunk)
          sseBuffer += decoder.decode(chunk, { stream: true })
          const lines = sseBuffer.split('\n')
          sseBuffer = lines.pop() || ''
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const data = line.slice(6).trim()
            if (data === '[DONE]') continue
            try {
              noteUsage(JSON.parse(data))
            } catch {
              // Skip unparseable lines
            }
          }
          return
        }

        // A rewriter can turn one upstream line into several (the Gemini
        // thought rewriter splits "</thought>answer" into thinking then text),
        // so each piece is enqueued and counted on its own — as its own event.
        sseBuffer += decoder.decode(chunk, { stream: true })
        const lines = sseBuffer.split('\n')
        sseBuffer = lines.pop() ?? ''
        for (const line of lines) {
          emit(controller, rewrite(line))
        }
      },
      flush(controller) {
        const rewrite = lineRewriter
        if (rewrite && sseBuffer) emit(controller, rewrite(sseBuffer))
        if (rewrite?.flush) emit(controller, rewrite.flush())
        meter.settle('complete')
      },
    })

  // Headers go out within the grace window even while the provider is still
  // thinking: Cloudflare drops a headerless request at 125s, and a Gemini call
  // on a huge context writing a whole file emits nothing for longer than that.
  return proxySseWithEarlyHeaders(
    async (upstreamSignal) => {
      if (nativeVideo) {
        return fetchGeminiNative(request, apiKey, modelConfig, true, upstreamSignal)
      }
      const { response, served: upstreamServed } = await fetchOpenAICompatible(
        request,
        apiKey,
        modelConfig,
        { stream: true, stream_options: { include_usage: true } },
        upstreamSignal,
      )
      served = upstreamServed
      return response
    },
    {
      providerLabel: modelConfig.provider,
      dialect: 'openai',
      terminal: nativeVideo ? 'google-native' : undefined,
      signal,
      headers: openAIProxyHeaders(modelConfig),
      transform: (upstreamBody) => {
        // A native video turn already speaks our chunks: its rewriter replaces
        // the compat one wholesale rather than running after it.
        const lineRewriter = nativeVideo
          ? createGeminiNativeSseRewriter({ model: modelConfig.apiModel })
          : pickLineRewriter(served)
        if (!onComplete && !lineRewriter) return upstreamBody
        return upstreamBody.pipeThrough(buildTransformStream(lineRewriter))
      },
      onStreamEnd: (outcome) => meter.settle(outcome),
      onUpstreamError: async (response) => {
        const errorText = await response.text()
        throw new UpstreamProviderError(served.provider, response.status, errorText)
      },
    },
  )
}

/**
 * Proxy a non-streaming request to an OpenAI-compatible endpoint.
 */
export async function proxyOpenAINonStream(
  request: ChatCompletionRequest,
  apiKey: string,
  modelConfig: ModelConfig,
  signal?: AbortSignal,
) {
  if (usesGeminiNativeVideo(request, modelConfig)) {
    const nativeResponse = await fetchGeminiNative(request, apiKey, modelConfig, false, signal)
    return convertGeminiNativeResponse(await nativeResponse.json(), modelConfig.apiModel)
  }

  const { response, served } = await fetchOpenAICompatible(
    request,
    apiKey,
    modelConfig,
    { stream: false },
    signal,
  )

  if (!response.ok) {
    const errorText = await response.text()
    throw new UpstreamProviderError(served.provider, response.status, errorText)
  }

  const result = await response.json()
  if (served.provider === 'google') {
    liftGoogleThoughtSignatures(result)
    // Non-streamed Gemini reports its summary the same way the stream does —
    // inside `content`, wrapped in <thought> tags.
    splitGoogleThoughtMessage(result)
  }
  if (shouldRewriteOpenRouterReasoning(served)) {
    rewriteOpenRouterReasoningPayload(result)
    if (typeof result?.usage?.cost === 'number') {
      console.log(`[AI Proxy] OpenRouter usage cost $${result.usage.cost} model=${served.apiModel}`)
    }
  }
  return result
}

// =============================================================================
// Prompt Cache Boundary Splitting
// =============================================================================

const CACHE_BOUNDARY = '<|CACHE_BOUNDARY|>'

/**
 * Split system prompt blocks at the CACHE_BOUNDARY marker so that the stable
 * prefix gets `cache_control` (enabling Anthropic prompt caching) while the
 * dynamic suffix does not. Without this, the entire system prompt is one block
 * whose cache is invalidated every turn because the dynamic content changes.
 *
 * Mutates `parsed.system` in place.
 */
function splitSystemBlocksForCaching(parsed: any): void {
  if (!parsed.system || !Array.isArray(parsed.system)) return
  const newSystem: any[] = []
  for (const block of parsed.system) {
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text.includes(CACHE_BOUNDARY)) {
      newSystem.push(block)
      continue
    }
    const idx = block.text.indexOf(CACHE_BOUNDARY)
    const stableText = block.text.slice(0, idx).trimEnd()
    const dynamicText = block.text.slice(idx + CACHE_BOUNDARY.length).trimStart()
    if (stableText) {
      newSystem.push({ type: 'text', text: stableText, cache_control: block.cache_control || { type: 'ephemeral' } })
    }
    if (dynamicText) {
      newSystem.push({ type: 'text', text: dynamicText })
    }
  }
  parsed.system = newSystem
}

/** Map a budget-based thinking allocation to an adaptive effort bucket. */
function budgetTokensToEffort(budgetTokens: number | undefined): 'low' | 'medium' | 'high' {
  if (!budgetTokens || budgetTokens < 4096) return 'low'
  if (budgetTokens < 16000) return 'medium'
  return 'high'
}

/**
 * Normalize the thinking config for the resolved upstream model.
 *
 * Two distinct problems, both rooted in the agent-runtime addressing DB-defined
 * models by an opaque UUID (so pi-ai can't substring-match the id against its
 * adaptive-thinking allowlist):
 *
 *  1. Legacy shape rejected. When pi-ai treats the model as non-adaptive it
 *     emits the budget-based `thinking.type: "enabled"` block, which Opus
 *     4.6+/Sonnet 4.6 reject with a 400 ("thinking.type.enabled is not
 *     supported for this model"). We rewrite it to `type: "adaptive"` +
 *     `output_config.effort`.
 *
 *  2. Thinking invisible. When an adaptive block arrives *without* a `display`
 *     field, Opus 4.7/4.8 (and Mythos) default `display` to `"omitted"` — the
 *     model still thinks (and bills) but returns empty thinking blocks, so the
 *     client shows no reasoning. Opus 4.6 / Sonnet 4.6 default to `"summarized"`
 *     so they look fine, which is why the symptom is Opus-only. We default the
 *     display to `"summarized"` so reasoning is surfaced, matching the product's
 *     pre-adaptive behavior. An explicit `display` (incl. `"omitted"`) is
 *     respected.
 *
 * Since the proxy is the boundary that knows the real `apiModel`, both fixes
 * live here. Idempotent. Mutates `parsed` in place.
 */
function normalizeThinkingForModel(parsed: any, apiModel: string): void {
  const thinking = parsed?.thinking
  if (!thinking || typeof thinking !== 'object') return
  if (!supportsAdaptiveThinking(apiModel)) return

  if (thinking.type === 'enabled') {
    const effort = budgetTokensToEffort(thinking.budget_tokens)
    parsed.thinking = {
      type: 'adaptive',
      display: thinking.display ?? 'summarized',
    }
    parsed.output_config = { ...(parsed.output_config ?? {}), effort }
    return
  }

  if (thinking.type === 'adaptive') {
    // Surface summarized reasoning unless the caller explicitly chose a mode.
    // Without this, Opus 4.7/4.8 omit thinking content by default.
    if (thinking.display === undefined) {
      parsed.thinking = { ...thinking, display: 'summarized' }
    }
  }
}

// =============================================================================
// Billing
// =============================================================================

import { generateLyriaMusic } from '../lib/lyria'
import { calculateUsageCost, calculateMusicUsageCost, proxyModelToBillingModel, getModelTier } from '../lib/usage-cost'
import * as billingService from '../services/billing-runtime'
import { accumulateUsage, accumulateImageUsage, accumulateVideoUsage, accumulate3dUsage, accumulateMusicUsage, getPendingBilledUsd, hasActiveSession } from '../lib/proxy-billing-session-runtime'
import { placeHold as placeMediaHold, releaseHold as releaseMediaHold, sumHolds as sumMediaHolds, withSpendLock as withMediaSpendLock } from '../lib/media-spend-hold'
import { isShogoCloudForwarding } from '../lib/cloud-forwarding'
import { buildUsageLimitInfo } from '../lib/usage-limit-info'
import { invalidateAnalyticsCache } from '../lib/analytics-cache'
export { buildUsageLimitInfo }

/**
 * The seat a proxied request meters against. The live AI allowance is per
 * member (SHO-312), so the balance preflight must resolve the same identity the
 * UsageEvent is attributed to: the person the request acts for (SHO-417),
 * else the token's user. `undefined` means there is no seat (internal usage)
 * and the workspace's free allowance applies.
 *
 * `getProjectUser` is deliberately gone: it was an in-memory "last person who
 * chatted in this project" guess, wrong for concurrent people in one project,
 * for multiple API pods and for schedule runs. The acting user is stamped on
 * the payload once per request by `stampActingUser`.
 */
/**
 * The metering seat for a proxied request: the person the call acts for.
 *
 * Exported for the RBAC tests (AC4): the whole point of the change is that two
 * people in one project resolve to two different seats, so the test drives this
 * function rather than a copy of it.
 */
export function resolveUsageMemberId(tokenPayload: {
  projectId: string
  userId?: string | null
  actingUserId?: string
}): string | undefined {
  return tokenPayload.actingUserId || tokenPayload.userId || undefined
}

/**
 * The person a `UsageEvent` records for this call (SHO-590).
 *
 * Separate from {@link resolveUsageMemberId} on purpose: that one decides the
 * *seat* — balance preflight, model access and per-member limits must keep
 * reading the credential's own acting user, never a hint the request carried.
 * This one only labels the ledger row, and only ever sees a member the proxy
 * auth validator already proved is in the hosted workspace.
 */
export function resolveUsageAttributionMemberId(tokenPayload: ProxyTokenPayload): string | undefined {
  return tokenPayload.usageMemberId || resolveUsageMemberId(tokenPayload)
}

/**
 * Where a proxied call's `UsageEvent` / wallet debit is booked (SHO-590).
 *
 * `workspaceId` / `projectId` on the token are the *credential's* scope: gates,
 * balance preflight and per-member limits read those, and for a device key they
 * name the paying workspace, not the workspace the turn ran in. A paired desktop
 * additionally proves which hosted workspace (and project) the call belongs to;
 * that is attribution, and it is what the usage writers must record, because
 * otherwise every desktop turn lands on the paying workspace as "no project" and
 * the hosted workspace's Analytics reads nothing.
 *
 * The wallet does not move: whenever the attribution differs from the
 * credential's scope, the resolver also names the credential's own workspace as
 * `payerWorkspaceId`, and `consumeUsage` resolves the wallet from *that* through
 * `resolveBillingWorkspaceId` — the same payer, and the same parent/host hop, as
 * before the hint existed. The hint is proved by membership, which is weaker
 * than SEC-29's owner-or-billing-admin check on the paying workspace, so relying
 * on the hop from the attributed workspace would move the debit onto the hosted
 * workspace's own unpaid wallet exactly when SEC-29 refuses it (a plain member,
 * an owner demoted after pairing).
 */
export function resolveUsageAttribution(tokenPayload: ProxyTokenPayload): {
  /** Workspace the usage is recorded against. */
  workspaceId: string
  /** Real project row, or null (workspace agent / no proof). */
  projectId: string | null
  /**
   * Workspace whose billing relationship decides the wallet. Set only when the
   * attribution moved, so `consumeUsage` never re-derives the payer from the
   * hosted workspace.
   */
  payerWorkspaceId?: string
} {
  if (tokenPayload.usageWorkspaceId) {
    const attributedProject = tokenPayload.usageProjectId
    return {
      workspaceId: tokenPayload.usageWorkspaceId,
      projectId: attributedProject && !isNonProjectSentinel(attributedProject) ? attributedProject : null,
      payerWorkspaceId: tokenPayload.workspaceId,
    }
  }
  // No proof: the credential's own scope, exactly as before SHO-590.
  return {
    workspaceId: tokenPayload.workspaceId,
    projectId: isNonProjectSentinel(tokenPayload.projectId) ? null : (tokenPayload.projectId || null),
  }
}

/**
 * Resolve the person a proxied request acts for and stamp it on the payload.
 *
 * A valid requester ticket wins — the runtime sends it on LLM calls too, so a
 * turn started by person A in a project whose token belongs to person B is
 * still A's turn. Without a ticket the token's user is the actor (a direct
 * SDK call, a schedule run, a heartbeat). Never falls back to the workspace
 * owner.
 */
async function stampActingUser(c: any, payload: ProxyTokenPayload): Promise<void> {
  try {
    const ticket = await verifyRequesterTicketInWorkspace(
      c.req.header(REQUESTER_TICKET_HEADER),
      payload.workspaceId,
    )
    payload.actingUserId = ticket?.userId || payload.userId || undefined
  } catch {
    payload.actingUserId = payload.userId || undefined
  }
}

/**
 * The three attribution hints a paired desktop sends on a forwarded call
 * (SHO-590). `null` when it sends none — every other caller — so the proxy can
 * skip the lookup entirely.
 */
function readHostedUsageHints(
  c: any,
): { workspaceId: string; projectId: string | null; memberId: string | null } | null {
  const workspaceId = c.req.header(USAGE_WORKSPACE_HEADER)
  if (!workspaceId) return null
  return {
    workspaceId,
    projectId: c.req.header(USAGE_PROJECT_HEADER) || null,
    memberId: c.req.header(USAGE_MEMBER_HEADER) || null,
  }
}

/**
 * Stamp the hosted workspace a device key's call belongs to on the payload.
 *
 * Attribution only — nothing here changes which workspace is charged or which
 * seat the gates meter; `payload.workspaceId` and `payload.actingUserId` stay
 * exactly as the credential resolved them. A hint `resolveHostedUsageAttribution`
 * cannot prove is ignored, so the call records as it did before SHO-590.
 */
async function stampHostedUsageAttribution(
  c: any,
  payload: ProxyTokenPayload,
  resolved: { workspaceId: string; userId: string; kind: string; deviceId?: string | null },
): Promise<void> {
  const hints = readHostedUsageHints(c)
  if (!hints) return
  const attribution = await resolveHostedUsageAttribution(
    {
      workspaceId: resolved.workspaceId,
      userId: resolved.userId,
      kind: resolved.kind,
      deviceId: resolved.deviceId,
    },
    hints,
  )
  if (!attribution.ok) return
  payload.usageWorkspaceId = attribution.attribution.workspaceId
  payload.usageProjectId = attribution.attribution.projectId
  payload.usageMemberId = attribution.attribution.memberId
}

/**
 * The model gate for one proxied request (SHO-417). Returns a denial response
 * when the acting person may not use `modelId`, or `null` to proceed.
 *
 * The decision itself is `checkModelAccess` in the policy service — this only
 * shapes the OpenAI-style 403 the proxy's callers expect. `auto` is not exempt:
 * callers pass the concrete model `auto` resolved to.
 */
export async function enforceModelAccess(
  c: any,
  tokenPayload: ProxyTokenPayload,
  modelId: string,
): Promise<Response | null> {
  // The workspace ceiling is checked even when no acting person can be
  // resolved: it never depended on a member row, and a token without a user id
  // must not be a way around the allowlist.
  const userId = resolveUsageMemberId(tokenPayload)
  const decision = await checkModelAccess(tokenPayload.workspaceId, userId, modelId, {
    projectId: tokenPayload.projectId,
    actorUserId: tokenPayload.userId ?? null,
  })
  if (decision.allowed) return null
  return c.json(
    {
      error: {
        message: decision.message,
        type: 'permission_error',
        code: decision.code,
      },
    },
    403,
  )
}

/**
 * Spend cap and rate limit for the acting person (SHO-417), checked in the same
 * preflight as the balance check. Caps are an admin ceiling *under* the plan's
 * per-seat allowance, never above it. Returns a denial response or `null`.
 */
async function enforceSpendAndRate(
  c: any,
  tokenPayload: ProxyTokenPayload,
): Promise<Response | null> {
  const userId = resolveUsageMemberId(tokenPayload)
  if (!userId) return null
  const access = await getEffectiveAccess(tokenPayload.workspaceId, userId)
  if (!access) return null

  if (access.requestsPerHour != null) {
    const since = new Date(Date.now() - 60 * 60 * 1000)
    const count = await prisma.usageEvent.count({
      where: { workspaceId: tokenPayload.workspaceId, memberId: userId, createdAt: { gte: since } },
    })
    if (count >= access.requestsPerHour) {
      await recordAccessEvent({
        workspaceId: tokenPayload.workspaceId,
        kind: 'denied',
        actorUserId: tokenPayload.userId ?? null,
        onBehalfOfUserId: userId,
        permission: 'models:use_all',
        detail: { reason: 'rate_limited', limit: access.requestsPerHour, count },
      })
      return c.json(
        {
          error: {
            message: `Rate limit reached (${access.requestsPerHour}/hour). Try again later or ask a workspace admin.`,
            type: 'permission_error',
            code: 'rate_limited',
            requestsPerHour: access.requestsPerHour,
            retryAfterSeconds: 60,
          },
        },
        429,
      )
    }
  }

  if (access.spendCapUsd != null) {
    const windowStart = spendWindowStart(access.spendPeriod)
    const spent = await prisma.usageEvent.aggregate({
      where: { workspaceId: tokenPayload.workspaceId, memberId: userId, createdAt: { gte: windowStart } },
      _sum: { billedUsd: true },
    })
    const used = Number(spent._sum.billedUsd ?? 0)
    if (used >= access.spendCapUsd) {
      await recordAccessEvent({
        workspaceId: tokenPayload.workspaceId,
        kind: 'denied',
        actorUserId: tokenPayload.userId ?? null,
        onBehalfOfUserId: userId,
        permission: 'models:use_all',
        detail: { reason: 'spend_cap_reached', cap: access.spendCapUsd, used, period: access.spendPeriod },
      })
      return c.json(
        {
          error: {
            message: `You've reached your $${access.spendCapUsd} ${access.spendPeriod ?? 'month'} spend cap. Ask a workspace admin to raise it.`,
            type: 'permission_error',
            code: 'spend_cap_reached',
          },
        },
        402,
      )
    }
  }
  return null
}

function spendWindowStart(period: 'day' | 'week' | 'month' | null): Date {
  const now = new Date()
  if (period === 'day') return new Date(now.getTime() - 24 * 60 * 60 * 1000)
  if (period === 'week') return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
  return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
}

/**
 * Record token usage for billing.
 *
 * If there's an active billing session for this project (opened by
 * project-chat or /api/chat), tokens are accumulated and charged once
 * when the session closes. Otherwise, charge immediately per-call.
 *
 * `chatSessionId` should be the value of the `X-Chat-Session-Id` header
 * the runtime forwards on each outbound call. It scopes the session
 * lookup to `(projectId, chatSessionId)` so concurrent turns on the
 * same project bill independently. When omitted the legacy
 * projectId-only key is used (back-compat with older runtimes).
 */
/**
 * Header a server-initiated request sets to mark a completion as internal +
 * non-billable (recorded for admin cost-tracking only). See `resolveInternalUsage`.
 */
const INTERNAL_USAGE_TAG_HEADER = 'x-shogo-usage-tag'

/**
 * What a server token may do, per internal usage tag.
 *
 * A system-scoped token (`projectId` or `workspaceId` is the `system`
 * sentinel) is never billed — `recordUsage` skips every call for the `system`
 * workspace. So the token is a spending credential with no ceiling unless the
 * proxy imposes one, and a copy of it (self-signed with a leaked proxy secret,
 * or leaked from the process) turns into free Opus streaming: that is exactly
 * what SHO-725 found, ~$10k of streamed `title_generation` traffic from outside
 * clients. This table is the ceiling. `enforceSystemTokenPolicy` applies it to
 * every request a system token makes:
 *
 * - the model is FORCED to the policy's model (the caller's choice is ignored),
 * - streaming is refused (the output is a short, single-shot completion),
 * - output tokens are clamped, an absent limit is set from the policy,
 * - input text over `maxInputChars` is refused (413),
 * - a tag that is missing or not in this table is refused (403),
 * - only the LLM endpoints below are reachable at all.
 *
 * Every limit is imported from the module that sends the call, so the caller
 * and the proxy cannot drift apart. Adding a sixth internal caller means adding
 * its tag here — an untagged system call is refused by design.
 */
export interface InternalUsagePolicy {
  /** Model every call carrying this tag runs on, whatever the caller asked for. */
  model: () => string | Promise<string>
  /** Most completion tokens the call may ask for. */
  maxOutputTokens: () => number
  /** Most prompt text (messages + system) the call may send. */
  maxInputChars: number
}

export const INTERNAL_USAGE_POLICIES: Record<string, InternalUsagePolicy> = {
  /** Chat/project titles and the other short labeling calls (see `lib/title-model.ts`). */
  title_generation: {
    model: () => getTitleGenerationModelId(),
    maxOutputTokens: () => MAX_TITLE_OUTPUT_TOKENS,
    maxInputChars: MAX_TITLE_INPUT_CHARS,
  },
  /** `POST /api/learn/coach` (see `lib/learn-coach-model.ts`). */
  learn_coach: {
    model: () => LEARN_COACH_MODEL_ID,
    maxOutputTokens: () => LEARN_COACH_MAX_OUTPUT_TOKENS,
    maxInputChars: LEARN_COACH_MAX_INPUT_CHARS,
  },
  /** The daily admin analytics digest (see `lib/analytics-digest-collector.ts`). */
  analytics_digest: {
    model: () => resolveAgentModeDefault('basic'),
    maxOutputTokens: () => getMaxOutputTokens(resolveAgentModeDefault('basic')),
    maxInputChars: MAX_DIGEST_INPUT_CHARS,
  },
  /** The daily abuse check's judge (see `services/abuse/judge.ts`). */
  abuse_check: {
    model: () => resolveAgentModeDefault('basic'),
    maxOutputTokens: () => ABUSE_JUDGE_MAX_OUTPUT_TOKENS,
    maxInputChars: ABUSE_JUDGE_MAX_INPUT_CHARS,
  },
  /** The conversation summary a server-initiated turn carries (see `services/chat-history-seed.service.ts`). */
  context_summary: {
    model: () => getSummarizerModelId(),
    maxOutputTokens: () => CONTEXT_SUMMARY_MAX_OUTPUT_TOKENS,
    maxInputChars: CONTEXT_SUMMARY_MAX_INPUT_CHARS,
  },
}

/** Allowlisted internal usage tags the server may request via the header. */
const INTERNAL_USAGE_TAGS = new Set<string>(Object.keys(INTERNAL_USAGE_POLICIES))

/** Longest lifetime `POST /ai/proxy/tokens` will mint. */
const MAX_MINTED_TOKEN_HOURS = 24

/**
 * Runtime keys whose idle clocks a model call from this token should reset.
 * Workspace runtimes are keyed `ws:<workspaceId>` and carry either the
 * 'workspace' sentinel or their first attached project's token, so the
 * project key alone never reaches them.
 */
export function runtimeTouchKeys(payload: ProxyTokenPayload | null): string[] {
  if (!payload?.projectId || payload.projectId === 'api-key' || payload.projectId === 'system') return []
  const keys: string[] = []
  if (payload.workspaceId) keys.push(`ws:${payload.workspaceId}`)
  if (!isNonProjectSentinel(payload.projectId)) keys.push(payload.projectId)
  return keys
}

/**
 * The only endpoints a system token may reach. Internal callers are all
 * single-shot text completions; media, 3D and audio are user-billed surfaces
 * and nobody internal spends them (`authorizeMediaSpend` is skipped for the
 * `system` workspace, so allowing them would be another free path).
 */
const SYSTEM_TOKEN_ENDPOINTS = new Set(['chat.completions', 'responses', 'anthropic.messages'])

/**
 * Denial body, in the shape the endpoint's clients already parse: Anthropic
 * wraps errors in `{type:'error', error}`, the OpenAI-compatible endpoints use
 * `{error}`.
 */
function policyError(
  c: any,
  endpoint: string,
  status: 400 | 403 | 413,
  code: string,
  message: string,
): Response {
  const error = { message, type: status === 403 ? 'permission_error' : 'invalid_request_error', code }
  return c.json(endpoint === 'anthropic.messages' ? { type: 'error', error } : { error }, status)
}

/** Characters of text in a value: every string, at any depth. */
function textChars(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce((total, entry) => total + textChars(entry), 0)
  if (value && typeof value === 'object') {
    return Object.values(value).reduce((total, entry) => total + textChars(entry), 0)
  }
  return 0
}

/**
 * Total prompt text a request body sends. Counts every string in the body, not
 * an allowlist of prompt fields: tool schemas (`tools[0].function.description`)
 * and response formats are prompt text the provider tokenizes, so an allowlist
 * left a 200k-char tool description past the cap (QA, SHO-725). No internal
 * caller sends anything but prompt text, and counting the whole body cannot
 * drift again when a caller starts using a field nobody listed.
 *
 * Input caps carry a small envelope allowance for the handful of short strings
 * a request adds around the prompt (the model id, tool names).
 */
function requestInputChars(body: any): number {
  return textChars(body)
}

/**
 * Apply `INTERNAL_USAGE_POLICIES` to a request made with a system-scoped token.
 *
 * Returns a denial response when the request is outside policy, or `null` after
 * rewriting `body` in place (forced model, clamped output) so the caller sends
 * what the policy allows. Endpoints must run this straight after auth and
 * BEFORE any billing pre-flight, cloud forwarding or provider call: for a
 * system token the whole point is that the request is shaped by policy before
 * anything spends money.
 *
 * A non-system token passes straight through — that is every pod, runtime and
 * minted token, and those are billed like any other call.
 */
export async function enforceSystemTokenPolicy(
  c: any,
  tokenPayload: ProxyTokenPayload,
  endpoint: string,
  body?: any,
): Promise<Response | null> {
  if (!claimsSystemScope(tokenPayload)) return null

  if (!SYSTEM_TOKEN_ENDPOINTS.has(endpoint)) {
    return policyError(
      c,
      endpoint,
      403,
      'system_token_endpoint_forbidden',
      `A server proxy token may not call ${endpoint}. Internal calls are text completions only; use a project or workspace token.`,
    )
  }

  const tag = c.req.header(INTERNAL_USAGE_TAG_HEADER)
  const policy = tag ? INTERNAL_USAGE_POLICIES[tag] : undefined
  if (!policy) {
    return policyError(
      c,
      endpoint,
      403,
      'system_token_untagged',
      tag
        ? `Unknown internal usage tag '${tag}'. Server tokens may only use: ${[...INTERNAL_USAGE_TAGS].join(', ')}.`
        : `Server tokens must set the ${INTERNAL_USAGE_TAG_HEADER} header to one of: ${[...INTERNAL_USAGE_TAGS].join(', ')}.`,
    )
  }

  if (body?.stream) {
    return policyError(
      c,
      endpoint,
      400,
      'internal_usage_no_stream',
      `Internal usage ('${tag}') is single-shot only; streaming is refused.`,
    )
  }

  const model = await policy.model()
  if (body && body.model !== model) {
    console.warn(`[AI Proxy] Internal '${tag}' asked for '${body.model ?? '(none)'}'; forcing '${model}'`)
    body.model = model
  }

  if (body) {
    const limit = policy.maxOutputTokens()
    // Clamp whichever limit fields the caller sent, and make sure the
    // endpoint's own field carries a limit when the caller sent none.
    let sawLimit = false
    for (const field of ['max_tokens', 'max_output_tokens', 'max_completion_tokens'] as const) {
      if (typeof body[field] !== 'number') continue
      sawLimit = true
      if (body[field] > limit) body[field] = limit
    }
    if (!sawLimit) body[endpoint === 'responses' ? 'max_output_tokens' : 'max_tokens'] = limit
  }

  const inputChars = requestInputChars(body)
  if (inputChars > policy.maxInputChars) {
    return policyError(
      c,
      endpoint,
      413,
      'internal_usage_input_too_large',
      `Internal usage ('${tag}') accepts at most ${policy.maxInputChars} characters of input; this request sent ${inputChars}.`,
    )
  }

  return null
}

/**
 * Resolve the internal (non-billable) usage tag for a request, if any.
 *
 * Security: only the API server's own proxy JWT — `authKind === 'proxy-jwt'`
 * minted for the `system` project and workspace by `lib/internal-proxy-config`
 * — may mark a completion non-billable. Every other proxy JWT (the one each
 * pod gets as `AI_PROXY_TOKEN`, workspace runtime and meeting tokens, tokens
 * from `POST /ai/proxy/tokens`) is held by code a user controls, as are
 * workspace API keys (`api-key`) and pod runtime tokens (`runtime`), so the
 * header is ignored for all of them and the call is billed.
 */
export function resolveInternalUsage(c: any, tokenPayload: ProxyTokenPayload): { actionType: string } | null {
  if (tokenPayload.authKind !== 'proxy-jwt') return null
  if (tokenPayload.projectId !== SYSTEM_PROJECT_ID || tokenPayload.workspaceId !== SYSTEM_WORKSPACE_ID) return null
  const tag = c.req.header(INTERNAL_USAGE_TAG_HEADER)
  if (tag && INTERNAL_USAGE_TAGS.has(tag)) return { actionType: tag }
  return null
}

/**
 * Whether this proxied call belongs to an already-admitted chat turn that is
 * still in flight (a billing session is open for it).
 *
 * A chat turn is gated for usage exactly once, at turn start
 * (project-chat / workspace-chat). It then makes up to AGENT_MAX_ITERATIONS
 * proxied LLM/image calls. Re-running the 402 usage pre-flight on every one of
 * those would drop a long build halfway ("model did not produce a final answer
 * after tool execution"). When a session is open the turn already passed the
 * start gate, so the per-call pre-flight is skipped and the message is allowed
 * to finish; the overage is billed at session close and gates the NEXT turn.
 *
 * Resolves the billing project id the same way `recordUsage` does (the
 * `'api-key'` / `'system'` / `'workspace'` sentinels are not real projects
 * and never carry a chat billing session), and keys the lookup on the forwarded
 * `x-chat-session-id` header when present.
 */
async function isTurnInFlight(c: any, tokenPayload: ProxyTokenPayload): Promise<boolean> {
  const billingProjectId = isNonProjectSentinel(tokenPayload.projectId)
    ? null
    : (tokenPayload.projectId || null)
  if (!billingProjectId) return false
  return hasActiveSession(billingProjectId, c.req.header('x-chat-session-id') || null)
}

// =============================================================================
// Streamed usage metering (SHO-599)
// =============================================================================

export interface StreamUsageTotals {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

export type StreamUsageOutcome = 'complete' | 'cancelled'

/** Flags that ride along into `recordUsage`'s `actionMetadata`. */
export interface StreamRecordOptions {
  streamOutcome?: 'cancelled'
  usageEstimated?: boolean
}

export interface StreamUsageMeter {
  /** Provider-reported usage for one frame; only the keys present are set. */
  note(usage: Partial<StreamUsageTotals>): void
  /** Streamed output characters seen so far, for the cancel estimate. */
  noteOutputChars(chars: number): void
  /** Records once, from every exit: `flush`, client cancel, watchdog, error. */
  settle(outcome: StreamUsageOutcome): void
}

/** Rough token count for text a provider has not priced yet (~4 chars/token). */
export function estimateTokensFromChars(chars: number): number {
  return chars > 0 ? Math.ceil(chars / 4) : 0
}

/** Options for `recordUsage`, or `undefined` when the call completed cleanly. */
export function streamRecordOptions(
  outcome: StreamUsageOutcome,
  usageEstimated: boolean,
): StreamRecordOptions | undefined {
  if (outcome !== 'cancelled' && !usageEstimated) return undefined
  return {
    ...(outcome === 'cancelled' ? { streamOutcome: 'cancelled' as const } : {}),
    ...(usageEstimated ? { usageEstimated: true } : {}),
  }
}

/**
 * Characters an Anthropic frame adds to the answer. A stream cut before
 * `message_delta` never reports output tokens, so the text the client already
 * saw is the only way to price it.
 */
export function streamedCharsFromAnthropicEvent(event: any): number {
  const delta = event?.delta
  if (!delta) return 0
  if (typeof delta.text === 'string') return delta.text.length
  if (typeof delta.thinking === 'string') return delta.thinking.length
  if (typeof delta.partial_json === 'string') return delta.partial_json.length
  return 0
}

/** Characters an OpenAI-compatible chunk adds to the answer (content, reasoning, tool arguments). */
export function streamedCharsFromOpenAIChunk(chunk: any): number {
  let chars = 0
  for (const choice of chunk?.choices ?? []) {
    const delta = choice?.delta
    if (!delta) continue
    if (typeof delta.content === 'string') chars += delta.content.length
    if (typeof delta.reasoning === 'string') chars += delta.reasoning.length
    if (typeof delta.reasoning_content === 'string') chars += delta.reasoning_content.length
    for (const call of delta.tool_calls ?? []) {
      const args = call?.function?.arguments
      if (typeof args === 'string') chars += args.length
    }
  }
  return chars
}

/**
 * In-flight usage for one streamed provider call.
 *
 * Usage arrives in pieces (`message_start` carries the input and cache tokens,
 * `message_delta` the cumulative output), and a stream can end without either:
 * a client Stop, an idle-watchdog teardown, a tunnel cut or an upstream error
 * cancels it before any `flush()` runs. Before this existed only `flush()`
 * recorded, so a cancelled stream dropped the input and cache tokens Anthropic
 * had already billed (SHO-599). `settle()` records what was seen — estimating
 * and flagging whatever the provider never reported — exactly once, on every
 * exit.
 */
export function createStreamUsageMeter(
  record: (usage: StreamUsageTotals, outcome: StreamUsageOutcome, usageEstimated: boolean) => void,
  opts: { estimatedInputTokens?: number } = {},
): StreamUsageMeter {
  const totals: StreamUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  }
  let sawProviderUsage = false
  let outputChars = 0
  let settled = false

  return {
    note(usage: Partial<StreamUsageTotals>) {
      let sawValue = false
      for (const key of Object.keys(usage) as Array<keyof StreamUsageTotals>) {
        const value = usage[key]
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        totals[key] = value
        if (value > 0) sawValue = true
      }
      if (sawValue) sawProviderUsage = true
    },
    noteOutputChars(chars: number) {
      if (chars > 0) outputChars += chars
    },
    settle(outcome: StreamUsageOutcome) {
      if (settled) return
      settled = true
      let usageEstimated = false
      if (!sawProviderUsage) {
        totals.inputTokens = opts.estimatedInputTokens ?? 0
        totals.outputTokens = estimateTokensFromChars(outputChars)
        usageEstimated = true
      } else if (totals.outputTokens === 0 && outputChars > 0) {
        totals.outputTokens = estimateTokensFromChars(outputChars)
        usageEstimated = true
      }
      const total = totals.inputTokens + totals.outputTokens
        + totals.cachedInputTokens + totals.cacheWriteTokens + totals.reasoningTokens
      if (total === 0) return
      try {
        record({ ...totals }, outcome, usageEstimated)
      } catch (err) {
        console.error('[AI Proxy] stream usage meter failed to record:', err)
      }
    },
  }
}

/**
 * Call `onEnd` exactly once when a response body is finished with, however it
 * ends: a clean EOF, the client cancelling (Stop, tunnel cut) or an error.
 * Deliberately a pass-through reader rather than a `TransformStream`, whose
 * `cancel` is not a reliable terminal signal.
 */
function withStreamEnd(
  body: ReadableStream<Uint8Array>,
  onEnd?: (outcome: StreamUsageOutcome) => void,
): ReadableStream<Uint8Array> {
  if (!onEnd) return body
  const reader = body.getReader()
  let settled = false
  const settle = (outcome: StreamUsageOutcome) => {
    if (settled) return
    settled = true
    try {
      onEnd(outcome)
    } catch {
      // Metering must never break the stream it is watching.
    }
  }
  return new ReadableStream<Uint8Array>({
    // Demand-driven: the pass-through keeps the caller's backpressure instead of
    // draining the whole upstream body into memory as fast as it arrives.
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          settle('complete')
          try { controller.close() } catch { /* downstream gone */ }
          try { reader.releaseLock() } catch { /* noop */ }
          return
        }
        if (value && value.byteLength > 0) controller.enqueue(value)
      } catch (err) {
        settle('cancelled')
        try { controller.error(err) } catch { /* downstream gone */ }
        try { reader.releaseLock() } catch { /* noop */ }
      }
    },
    cancel(reason) {
      settle('cancelled')
      try { reader.cancel(reason) } catch { /* noop */ }
    },
  })
}

export async function recordUsage(
  tokenPayload: ProxyTokenPayload,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number = 0,
  cacheWriteTokens: number = 0,
  chatSessionId?: string | null,
  internalUsage?: { actionType: string } | null,
  reasoningTokens: number = 0,
  options?: StreamRecordOptions,
  requestedModel?: string | null,
) {
  // For API-key auth the projectId is a sentinel ('api-key'), the API
  // server's own internal proxy token uses 'system', and a project-less
  // workspace runtime's fallback token uses 'workspace' — none of these are
  // a real Project row. Pass null so the UsageEvent projectId FK is satisfied.
  const billingProjectId = isNonProjectSentinel(tokenPayload.projectId)
    ? null
    : (tokenPayload.projectId || null)
  // What the ledger records. For every caller but a paired desktop's forwarded
  // call these are the credential's own scope; for that call they are the
  // hosted workspace and project the turn ran in (SHO-590).
  const attribution = resolveUsageAttribution(tokenPayload)
  const attributedMemberId = resolveUsageAttributionMemberId(tokenPayload)

  // Internal, non-billable completion (e.g. server-initiated title generation):
  // record the real cost for ADMIN cost-tracking only — never debit a wallet,
  // never accumulate into a billing session. The dedicated `actionType` keeps it
  // out of the user-facing usage log/summary (which whitelist only
  // `ai_proxy_completion` / `chat_message` / `voice_*`), while admin analytics
  // (`getUsageAnalytics`, scoped by action type) still see it.
  if (internalUsage) {
    const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
    if (totalTokens === 0) return
    try {
      // The server's internal token attributes usage to the `system` sentinel
      // workspace, which must exist as a real row for this UsageEvent to satisfy
      // its workspaceId FK. Ensure it (idempotent, memoized) before recording.
      if (attribution.workspaceId === billingService.SYSTEM_WORKSPACE_ID) {
        await billingService.ensureSystemWorkspace()
      }
      const billingModel = proxyModelToBillingModel(model)
      const { rawUsd, pricingUnknown, pricedAs } = calculateUsageCost(inputTokens, outputTokens, model, cachedInputTokens, cacheWriteTokens)
      // Record the model the cost was actually priced as (the real id for a
      // DB-priced model), not the collapsed bucket — Hoshi is not Haiku.
      const recordedModel = pricedAs ?? billingModel
      const billingUserId = attributedMemberId || 'system'
      await prisma.usageEvent.create({
        data: {
          workspaceId: attribution.workspaceId,
          projectId: attribution.projectId,
          memberId: billingUserId,
          actionType: internalUsage.actionType,
          rawUsd,
          billedUsd: 0,
          source: 'daily',
          balanceBefore: 0,
          balanceAfter: 0,
          actionMetadata: { model, billingModel: recordedModel, rawUsd, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens, totalTokens, internal: true, billable: false, ...(options ?? {}), ...(chatSessionId ? { chatSessionId } : {}), ...(pricingUnknown ? { pricingUnknown } : {}) },
        },
      })
      console.log(`[AI Proxy] 🗒️ Recorded internal '${internalUsage.actionType}' usage (raw $${rawUsd.toFixed(4)}, ${totalTokens} tokens, model: ${recordedModel}) — not billed`)
      invalidateAnalyticsCache({ workspaceId: attribution.workspaceId, projectId: attribution.projectId ?? undefined })
    } catch (err) {
      console.error('[AI Proxy] Failed to record internal usage:', err)
    }
    return
  }

  // If a billing session is open, accumulate — the session closer will charge.
  // Keyed on the credential's own project: a desktop-forwarded call has no
  // cloud billing session of its own, and per-call debiting must not start
  // folding into one just because its attribution names a real project
  // (SHO-590).
  if (billingProjectId && await accumulateUsage(billingProjectId, model, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, chatSessionId, reasoningTokens, requestedModel)) {
    const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
    // Per-request cache breakdown — same gate as the agent-runtime cache-debug
    // logs so a single env flag turns the whole picture on. This is the
    // authoritative signal for cache health; the agent-runtime fingerprint
    // tells us WHAT the prefix looked like, this tells us whether Anthropic
    // actually read the cache for that prefix.
    console.log(`[AI Proxy] 📊 Accumulated ${totalTokens} tokens for session (project: ${billingProjectId}${chatSessionId ? `, chat: ${chatSessionId}` : ''})`)
    return
  }

  // No billing session — charge immediately (direct proxy usage)
  const totalTokens = inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens
  if (totalTokens === 0) return

  try {
    const billingModel = proxyModelToBillingModel(model)
    // Bill on the real model id so `calculateUsageCost` can apply a DB-defined
    // model's own per-token pricing (custom providers / admin-added models).
    // Passing the collapsed `billingModel` bucket here billed every DB model at
    // the `sonnet` fallback rate. `billingModel` is kept only for display.
    const { rawUsd, billedUsd, pricingUnknown, pricedAs } = calculateUsageCost(inputTokens, outputTokens, model, cachedInputTokens, cacheWriteTokens)
    // Record the model the cost was actually priced as (the real id for a
    // DB-priced model), not the collapsed bucket — Hoshi is not Haiku.
    const recordedModel = pricedAs ?? billingModel
    const billedMemberId = attributedMemberId || 'system'
    // The seat is the credential's own acting user, always: attribution names
    // the person on the ledger row, but the device key holder is who pays.
    const seatMemberId = resolveUsageMemberId(tokenPayload) || 'system'
    if (billedMemberId === 'system') {
      console.warn(`[AI Proxy] ⚠️ No real userId for project ${tokenPayload.projectId} — billing as 'system'. Token userId: ${tokenPayload.userId}`)
    }

    const result = await billingService.consumeUsage({
      workspaceId: attribution.workspaceId,
      projectId: attribution.projectId,
      ...(attribution.payerWorkspaceId ? { payerWorkspaceId: attribution.payerWorkspaceId } : {}),
      memberId: billedMemberId,
      ...(seatMemberId !== billedMemberId ? { seatMemberId } : {}),
      actionType: 'ai_proxy_completion',
      rawUsd,
      billedUsd,
      // Direct proxy usage is token-only, so the whole charge is model spend:
      // Shogo credit may pay for it when the call ran on Hoshi (SHO-572).
      // `requestedModel` is the name the caller asked for, before the alias was
      // resolved — that is what the credit gate reads.
      shogoCreditModel: requestedModel ?? model,
      actionMetadata: { model, billingModel: recordedModel, rawUsd, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens, totalTokens, ...(options ?? {}), ...(chatSessionId ? { chatSessionId } : {}), ...(pricingUnknown ? { pricingUnknown } : {}) },
    })

    if (result.success) {
      console.log(`[AI Proxy] 💰 Charged $${billedUsd.toFixed(4)} (raw $${rawUsd.toFixed(4)}) — ${inputTokens} in, ${cacheWriteTokens} cache-write, ${cachedInputTokens} cache-read, ${outputTokens} out (${totalTokens} total, model: ${recordedModel}) — remaining included: $${result.remainingIncludedUsd?.toFixed(4)}`)
    } else {
      console.warn(`[AI Proxy] ⚠️ Could not charge usage: ${result.error}`)
    }
  } catch (err) {
    console.error('[AI Proxy] Failed to charge usage:', err)
  }
}

// =============================================================================
// Image Generation
// =============================================================================

interface ImageModelConfig {
  provider: ImageProvider
  apiModel: string
  displayName: string
  /** Catalog entry; absent for the env-configured local model. */
  entry?: ImageModelEntry
}

interface ImageGenerationResponse {
  created: number
  data: Array<{ b64_json?: string; url?: string; revised_prompt?: string; content_type?: string }>
}

const IMAGE_MODEL_REGISTRY: Record<string, ImageModelConfig> = {}

for (const entry of Object.values(IMAGE_MODEL_CATALOG) as ImageModelEntry[]) {
  IMAGE_MODEL_REGISTRY[entry.id] = {
    provider: entry.provider,
    apiModel: entry.apiModel,
    displayName: entry.displayName,
    entry,
  }
}

function resolveImageModel(model: string): ImageModelConfig | null {
  if (IMAGE_MODEL_REGISTRY[model]) return IMAGE_MODEL_REGISTRY[model]

  for (const [key, config] of Object.entries(IMAGE_MODEL_REGISTRY)) {
    if (key.startsWith(model) || config.apiModel.startsWith(model)) return config
  }

  const localBaseUrl = process.env.LOCAL_IMAGE_GEN_BASE_URL
  if (localBaseUrl && (model === 'local' || model === process.env.LOCAL_IMAGE_GEN_MODEL)) {
    return { provider: 'local', apiModel: model, displayName: 'Local Image Model' }
  }

  return null
}

function getImageProviderApiKey(provider: ImageProvider): string | null {
  switch (provider) {
    case 'openai': return getNativeProviderApiKeySync('openai')
    case 'google': return getNativeProviderApiKeySync('google')
    case 'higgsfield': return getNativeProviderApiKeySync('higgsfield')
    case 'local': return 'local'
    default: return null
  }
}

/**
 * `quality` is a shared tool-level param ("standard" | "hd") modeled on
 * dall-e-3, but GPT image models (gpt-image-1, gpt-image-1.5, ...) only
 * accept "low" | "medium" | "high" | "auto" and 400 on "standard"/"hd" with
 * `Invalid value: 'standard'. Supported values are: 'low', 'medium', 'high', and 'auto'.`
 * Map the dall-e-3 vocabulary onto the nearest GPT image equivalent instead
 * of forwarding it verbatim.
 */
export function normalizeQualityForModel(model: string, quality?: string): string | undefined {
  if (!quality) return undefined
  if (!model.startsWith('gpt-image')) return quality
  if (quality === 'standard') return 'medium'
  if (quality === 'hd') return 'high'
  return quality
}

/**
 * dall-e-3's portrait/landscape sizes ("1024x1792" / "1792x1024" — the ones
 * our `generate_image` tool schema documents) aren't valid for GPT image
 * models, which use "1024x1536" / "1536x1024" instead. Map onto the nearest
 * equivalent rather than forwarding a size the model will reject.
 */
export function normalizeSizeForModel(model: string, size: string): string {
  if (!model.startsWith('gpt-image')) return size
  if (size === '1024x1792') return '1024x1536'
  if (size === '1792x1024') return '1536x1024'
  return size
}

const HIGGSFIELD_IMAGE_POLL_DEADLINE_MS = 5 * 60_000

/**
 * Charge for one Higgsfield request: the estimate captured at submit, marked
 * up. Returns `null` when no estimate came back — the caller then refuses the
 * request instead of running it unpriced, because a catalog guess is off by up
 * to 23× and "no price" must never mean "free".
 */
function higgsfieldCharge(
  estimateRawUsd: number | null,
): { rawUsd: number; billedUsd: number } | null {
  if (estimateRawUsd === null) return null
  return calculateHiggsfieldUsageCost({ rawUsd: estimateRawUsd })
}

function recordHiggsfieldImageUsage(
  tokenPayload: ProxyTokenPayload,
  entry: ImageModelEntry,
  charge: { rawUsd: number; billedUsd: number },
  n: number,
  chatSessionId?: string | null,
) {
  return recordMediaUsage(tokenPayload, {
    kind: 'image',
    model: entry.id,
    rawUsd: charge.rawUsd,
    billedUsd: charge.billedUsd,
    actionType: 'ai_image_generation',
    metadata: { n, provider: 'higgsfield', priceSource: 'estimate' },
  }, chatSessionId)
}

/**
 * Run a Higgsfield image model: price it, submit one request per output image,
 * poll each to a terminal state, then download the outputs. Pricing happens
 * *before* submitting, so a model whose price we cannot get never runs. A
 * `failed`, `nsfw` or `canceled` request surfaces a readable error and is never
 * billed.
 */
async function generateImageHiggsfield(
  apiKey: string,
  entry: ImageModelEntry,
  params: {
    prompt: string
    size?: string
    quality?: string
    n?: number
    referenceImages?: string[]
    options?: Record<string, unknown>
  },
  signal?: AbortSignal,
  /**
   * Runs once the vendor has quoted a price and before the first image is
   * submitted, so the workspace can be charged-for before it is spent. Throw to
   * refuse the job (nothing is submitted).
   */
  authorize?: (charge: { rawUsd: number; billedUsd: number }) => Promise<void>,
): Promise<{ result: ImageGenerationResponse; charge: { rawUsd: number; billedUsd: number } }> {
  const n = Math.max(1, Math.min(4, params.n || 1))
  const referenceUrls = await Promise.all(
    (params.referenceImages ?? []).map((ref) => higgsfieldEnsurePublicUrl(apiKey, ref, signal)),
  )
  const request = buildHiggsfieldImageRequest(entry, {
    prompt: params.prompt,
    size: params.size,
    quality: params.quality,
    referenceUrls,
    options: params.options,
  })

  const estimate = await higgsfieldEstimate(apiKey, request.endpoint, request.input, signal).catch((err) => {
    throw new HiggsfieldError(
      `Could not get a price for this image (${err?.message ?? 'no estimate'}). Nothing was generated or charged; try again.`,
      'unavailable',
    )
  })
  const charge = higgsfieldCharge(estimate.rawUsd * n)
  if (!charge) {
    throw new HiggsfieldError('Higgsfield returned no price for this image. Nothing was generated or charged; try again.', 'unavailable')
  }

  if (authorize) await authorize(charge)

  const submissions = await Promise.all(
    Array.from({ length: n }, () =>
      higgsfieldSubmit(apiKey, request.endpoint, request.input, {
        idempotencyKey: `img_${randomUUID()}`,
        signal,
      }),
    ),
  )

  let settled: Awaited<ReturnType<typeof pollHiggsfieldRequest>>[]
  try {
    settled = await Promise.all(
      submissions.map((submission) =>
        pollHiggsfieldRequest(apiKey, submission.statusUrl, {
          deadlineMs: Date.now() + HIGGSFIELD_IMAGE_POLL_DEADLINE_MS,
          signal,
        }),
      ),
    )
  } catch (err) {
    // The caller went away mid-render: cancel upstream so we don't pay for an
    // image nobody is waiting for. Best effort — a started request may refuse.
    if (signal?.aborted) {
      await Promise.allSettled(submissions.map((submission) => higgsfieldCancel(apiKey, submission.requestId)))
    }
    throw err
  }

  const failed = settled.find((outcome) => outcome.status !== 'completed')
  if (failed) {
    const reason = failed.error ?? `the request ended ${failed.status}`
    throw new HiggsfieldError(`Image generation failed: ${reason}`, 'validation')
  }

  const urls = settled.flatMap((outcome) => outcome.imageUrls)
  if (urls.length === 0) throw new HiggsfieldError('Higgsfield returned no images', 'http')

  const data = await Promise.all(
    urls.map(async (url) => {
      const { b64, contentType } = await fetchAsBase64(url, signal)
      return { b64_json: b64, revised_prompt: params.prompt, content_type: contentType }
    }),
  )

  return {
    result: { created: Math.floor(Date.now() / 1000), data },
    charge,
  }
}

async function generateImageOpenAI(
  apiKey: string,
  model: string,
  params: { prompt: string; size?: string; quality?: string; n?: number },
  safetyIdentifier: string,
  signal?: AbortSignal,
): Promise<ImageGenerationResponse> {
  const body: Record<string, unknown> = {
    model,
    prompt: params.prompt,
    size: normalizeSizeForModel(model, params.size || '1024x1024'),
    n: params.n || 1,
    safety_identifier: safetyIdentifier,
  }
  // GPT image models (gpt-image-1, gpt-image-1.5, ...) always return
  // base64-encoded images and reject `response_format` outright with
  // "Unknown parameter: 'response_format'" (400). Only dall-e-2/dall-e-3
  // support (and need) this parameter to get b64_json instead of a URL.
  if (!model.startsWith('gpt-image')) body.response_format = 'b64_json'
  const quality = normalizeQualityForModel(model, params.quality)
  if (quality) body.quality = quality

  const response = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  })

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(`OpenAI image generation error (${response.status}): ${errorText}`)
  }

  return await response.json() as ImageGenerationResponse
}

async function generateImageGoogle(
  apiKey: string,
  model: string,
  params: { prompt: string; size?: string; n?: number },
  signal?: AbortSignal,
): Promise<ImageGenerationResponse> {
  const sizeToAspect: Record<string, string> = {
    '1024x1024': '1:1',
    '1024x1792': '9:16',
    '1792x1024': '16:9',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
  }

  const body = {
    instances: [{ prompt: params.prompt }],
    parameters: {
      sampleCount: params.n || 1,
      aspectRatio: sizeToAspect[params.size || '1024x1024'] || '1:1',
    },
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:predict`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal,
    }
  )

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(`Google Imagen error (${response.status}): ${errorText}`)
  }

  const googleResult = await response.json() as {
    predictions?: Array<{ bytesBase64Encoded: string; mimeType?: string }>
  }

  return {
    created: Math.floor(Date.now() / 1000),
    data: (googleResult.predictions || []).map(p => ({
      b64_json: p.bytesBase64Encoded,
      revised_prompt: params.prompt,
    })),
  }
}

async function generateImageLocal(
  _model: string,
  params: { prompt: string; size?: string; quality?: string; n?: number },
  signal?: AbortSignal,
): Promise<ImageGenerationResponse> {
  const baseUrl = process.env.LOCAL_IMAGE_GEN_BASE_URL
  if (!baseUrl) throw new Error('LOCAL_IMAGE_GEN_BASE_URL is not configured')

  const localModel = process.env.LOCAL_IMAGE_GEN_MODEL || _model
  const body: Record<string, unknown> = {
    model: localModel,
    prompt: params.prompt,
    size: params.size || '1024x1024',
    n: params.n || 1,
    response_format: 'b64_json',
  }
  if (params.quality) body.quality = params.quality

  const response = await fetch(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })

  if (!response.ok) {
    const errorText = await response.text()
    throw new Error(`Local image generation error (${response.status}): ${errorText}`)
  }

  return await response.json() as ImageGenerationResponse
}

import {
  calculateGenjutsuUsageCost,
  calculateGoogleVideoUsageCost,
  calculateHiggsfieldUsageCost,
  calculateImageUsageCost,
  calculateTranscriptionUsageCost,
  calculate3dUsageCost,
  calculateMarkedUpUsageCost,
  estimateTripoTaskCost,
  googleVideoInputAllowanceUsd,
  TRIPO_USD_PER_CREDIT,
} from '../lib/usage-cost'
import {
  OMNI_MAX_IMAGES,
  OMNI_MAX_TOTAL_SECONDS,
  OMNI_TASKS,
  OMNI_UPSCALE_INSTRUCTION,
  OmniError,
  buildOmniRequest,
  getOmniInteraction,
  mapOmniStatus,
  omniImageBlock,
  readOmniText,
  readOmniUsage,
  readOmniVideo,
  submitOmni,
  type OmniInteraction,
  type OmniTask,
} from '../lib/google-omni'
import {
  HiggsfieldError,
  HIGGSFIELD_UPLOAD_CONTENT_TYPES,
  buildHiggsfieldEstimateBody,
  buildHiggsfieldImageRequest,
  buildHiggsfieldVideoRequest,
  fetchAsBase64,
  higgsfieldEnsurePublicUrl,
  higgsfieldEstimate,
  higgsfieldCancel,
  higgsfieldPresets,
  higgsfieldStatus,
  higgsfieldSubmit,
  higgsfieldUpload,
  pollHiggsfieldRequest,
  parseHiggsfieldEstimate,
  type HiggsfieldEstimate,
} from '../lib/higgsfield-media'

/**
 * One billable media output. Images fold into the open billing session's image
 * totals; video folds into its video totals; 3D folds into its own. With no
 * session open, it is charged as its own usage event.
 */
interface MediaCharge {
  kind: 'image' | 'video' | '3d' | 'music'
  model: string
  rawUsd: number
  billedUsd: number
  /** Output seconds (video only). */
  seconds?: number
  actionType: 'ai_image_generation' | 'ai_video_generation' | 'ai_3d_generation' | 'ai_music_generation'
  metadata: Record<string, unknown>
}

async function recordMediaUsage(tokenPayload: ProxyTokenPayload, charge: MediaCharge, chatSessionId?: string | null) {
  const { kind, model, rawUsd, billedUsd } = charge
  try {
    if (billedUsd === 0) return

    const billingProjectId = isNonProjectSentinel(tokenPayload.projectId)
      ? null
      : (tokenPayload.projectId || null)
    const attribution = resolveUsageAttribution(tokenPayload)
    const billedMemberId = resolveUsageAttributionMemberId(tokenPayload) || 'system'
    const seatMemberId = resolveUsageMemberId(tokenPayload) || 'system'

    // If a billing session is open for this project, fold the USD into the
    // session so the chat turn produces a single `chat_message` wallet debit
    // instead of an extra per-media row. The credential's own project decides
    // that, never the attribution (SHO-590).
    if (billingProjectId) {
      const accumulated = kind === 'video'
        ? await accumulateVideoUsage(billingProjectId, model, charge.seconds ?? 0, rawUsd, billedUsd, chatSessionId)
        : kind === '3d'
          ? await accumulate3dUsage(billingProjectId, model, rawUsd, billedUsd, chatSessionId)
          : kind === 'music'
            ? await accumulateMusicUsage(billingProjectId, model, rawUsd, billedUsd, chatSessionId)
            : await accumulateImageUsage(billingProjectId, model, rawUsd, billedUsd, chatSessionId)
      if (accumulated) {
        console.log(`[AI Proxy] 🎨 Accumulated ${charge.actionType} for session ($${billedUsd.toFixed(4)}, model: ${model}, project: ${billingProjectId}${chatSessionId ? `, chat: ${chatSessionId}` : ''})`)
        return
      }
    }

    const result = await billingService.consumeUsage({
      workspaceId: attribution.workspaceId,
      projectId: attribution.projectId,
      ...(attribution.payerWorkspaceId ? { payerWorkspaceId: attribution.payerWorkspaceId } : {}),
      memberId: billedMemberId,
      ...(seatMemberId !== billedMemberId ? { seatMemberId } : {}),
      actionType: charge.actionType,
      rawUsd,
      billedUsd,
      actionMetadata: { model, ...charge.metadata, rawUsd, ...(chatSessionId ? { chatSessionId } : {}) },
    })

    if (result.success) {
      console.log(`[AI Proxy] 🎨 Charged $${billedUsd.toFixed(4)} (${charge.actionType}, model: ${model}) — remaining included: $${result.remainingIncludedUsd?.toFixed(4)}`)
    } else {
      console.warn(`[AI Proxy] ⚠️ Could not charge ${kind} usage: ${result.error}`)
    }
  } catch (err) {
    console.error(`[AI Proxy] Failed to charge ${kind} usage:`, err)
  }
}

function recordImageUsage(
  tokenPayload: ProxyTokenPayload,
  model: string,
  quality: string,
  size: string,
  n: number,
  chatSessionId?: string | null,
) {
  const single = calculateImageUsageCost(model, quality, size)
  return recordMediaUsage(tokenPayload, {
    kind: 'image',
    model,
    rawUsd: single.rawUsd * n,
    billedUsd: single.billedUsd * n,
    actionType: 'ai_image_generation',
    metadata: { quality, size, n },
  }, chatSessionId)
}

/** The cheap 30-second clip; a full song is an explicit choice. */
const DEFAULT_MUSIC_MODEL = 'lyria-3-clip'

const DEFAULT_VIDEO_MODEL = 'hf-hailuo-2.3'
/** Video is Higgsfield-only; a server without its key answers 503 provider_not_configured. */
function defaultVideoModel(): string {
  return DEFAULT_VIDEO_MODEL
}

const DEFAULT_IMAGE_MODEL = 'hf-soul-v2'
const FALLBACK_IMAGE_MODEL = 'gpt-image-2.5-flare'

/** Higgsfield when its key is configured (the product default), else OpenAI. */
function defaultImageModel(): string {
  return getImageProviderApiKey('higgsfield') ? DEFAULT_IMAGE_MODEL : FALLBACK_IMAGE_MODEL
}

/** `genjutsu` workflow → model, so a caller can name the edit instead of the model id. */
const GENJUTSU_MODEL_BY_WORKFLOW: Record<string, string> = {
  motion_transfer: 'hf-genjutsu-motion-transfer',
  object_swap: 'hf-genjutsu-object-swap',
  restyle: 'hf-genjutsu-restyle',
}

function roundUsd(usd: number): number {
  return Math.round(usd * 10_000) / 10_000
}

/** HTTP status for a media failure: Higgsfield's own semantics first, then the legacy string match. */
type MediaErrorStatus = 400 | 402 | 429 | 502 | 503 | 504

function mediaErrorStatus(error: any): MediaErrorStatus | 0 {
  if (error instanceof OmniError) {
    switch (error.status) {
      case 400: return 400
      case 401:
      case 403: return 503
      case 429: return 429
      case 504: return 504
      default: return 502
    }
  }
  if (error instanceof HiggsfieldError) {
    switch (error.code) {
      case 'provider_busy': return 429
      case 'credits': return 402
      case 'validation':
      case 'invalid_option':
      case 'option_unsupported':
      case 'invalid_duration':
      case 'invalid_resolution':
      case 'invalid_aspect_ratio':
      case 'audio_not_supported':
      case 'image_to_video_unsupported':
      case 'end_image_unsupported':
      case 'invalid_end_image':
      case 'text_to_video_unsupported':
      case 'reference_images_unsupported':
        return 400
      case 'auth': case 'blocked': case 'unavailable': return 503
      case 'timeout': return 504
      default: return 502
    }
  }
  if (error?.message?.includes('429')) return 429
  if (error?.message?.includes('503')) return 503
  return 0
}

/**
 * `3–15` for a contiguous range, `6, 10` for a menu. Kling 3.0 documents 3–15 s
 * as thirteen values, and listing them all reads worse than the range.
 */
function describeDurationMenu(durations: readonly number[]): string {
  if (durations.length === 0) return '(none)'
  const contiguous = durations.every((value, index) => index === 0 || value === durations[index - 1] + 1)
  return contiguous && durations.length > 2
    ? `${durations[0]}–${durations[durations.length - 1]}`
    : durations.join(', ')
}

/** Error code for the OpenAI-shaped error body. */
function mediaErrorCode(error: any, fallback: string): string {
  if (error instanceof HiggsfieldError) return error.code
  if (error instanceof OmniError) {
    if (error.status === 429) return 'provider_busy'
    if (error.status === 400) return 'invalid_option'
  }
  return fallback
}

/**
 * Free `/estimate` lookups backing the listing's per-clip prices. Higgsfield
 * prices per request and the amount depends on parameters, so the catalog's
 * list price is only a fallback; the estimates are cached (they cost nothing
 * but are still a round trip) and a failure degrades to the catalog value.
 */
const higgsfieldEstimateCache = new Map<string, { value: HiggsfieldEstimate | null; expiresAt: number }>()
const HIGGSFIELD_LIST_ESTIMATE_TTL_MS = 10 * 60_000

async function cachedHiggsfieldEstimate(
  apiKey: string,
  entry: ImageModelEntry | VideoModelEntry,
  request: { endpoint: string; input: Record<string, unknown> },
  signal?: AbortSignal,
): Promise<HiggsfieldEstimate | null> {
  const key = `${entry.id}:${JSON.stringify(request.input)}`
  const hit = higgsfieldEstimateCache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  const body = buildHiggsfieldEstimateBody(entry, request.input)
  if (!body) return null
  let value: HiggsfieldEstimate | null = null
  try {
    value = await higgsfieldEstimate(apiKey, request.endpoint, body, signal, { entry })
  } catch {
    value = null
  }
  higgsfieldEstimateCache.set(key, { value, expiresAt: Date.now() + HIGGSFIELD_LIST_ESTIMATE_TTL_MS })
  return value
}

/** Test seam — drops cached estimates between cases. */
export const _resetHiggsfieldEstimateCache = () => higgsfieldEstimateCache.clear()

/** JSON view of one documented option field, as `list_media_models` shows it. */
function publicOption(field: ModelOptionField): Record<string, unknown> {
  return {
    name: field.name,
    type: field.type,
    ...(field.required ? { required: true } : {}),
    ...(field.enum ? { values: field.enum } : {}),
    ...(field.minimum !== undefined ? { min: field.minimum } : {}),
    ...(field.maximum !== undefined ? { max: field.maximum } : {}),
    ...(field.multipleOf !== undefined ? { multiple_of: field.multipleOf } : {}),
    ...(field.default !== undefined ? { default: field.default } : {}),
    ...(field.title ? { title: field.title } : {}),
    ...(field.items ? { items: field.items } : {}),
    ...(field.minItems !== undefined ? { min_items: field.minItems } : {}),
    ...(field.maxItems !== undefined ? { max_items: field.maxItems } : {}),
    ...(field.maxLength !== undefined ? { max_length: field.maxLength } : {}),
    ...(field.itemFields
      ? { item_fields: Object.values(field.itemFields).map((nested) => publicOption(nested)) }
      : {}),
    ...(field.endpoints ? { endpoints: field.endpoints } : {}),
  }
}

/**
 * Response body of `GET /ai/v1/media/models`. Exported for tests.
 *
 * `model` narrows the answer to one model's full option list, which is what an
 * agent needs before filling in a call; without it every model is listed with
 * its options, endpoints and price.
 */
export async function listMediaModels(
  signal?: AbortSignal,
  filter: {
    model?: string
    kind?: 'image' | 'video' | 'music'
    /**
     * Whether the workspace has a paid plan. Video needs one, so a free
     * workspace's video entries are listed with `available: false` and
     * `requires: 'paid_plan'` — still visible, so the agent can explain the
     * upgrade instead of inventing a reason. Defaults to true (paid).
     */
    paidPlan?: boolean
  } = {},
) {
  const paidPlan = filter.paidPlan !== false
  const videoUnavailable = paidPlan ? {} : { available: false, requires: 'paid_plan' }
  const higgsfieldKey = getImageProviderApiKey('higgsfield')
  const wanted = filter.model ? resolveMediaModelId(filter.model) : undefined

  const images = filter.kind === 'video' || filter.kind === 'music'
    ? []
    : await mapWithLimit(
        (Object.values(IMAGE_MODEL_CATALOG) as ImageModelEntry[])
          .filter((entry) => !entry.retired && !!getImageProviderApiKey(entry.provider))
          .filter((entry) => !wanted || entry.id === wanted),
        4,
        async (entry) => {
          const options = mergeModelOptions(entry)
          const base = {
            id: entry.id,
            name: entry.displayName,
            provider: entry.provider,
            best_for: entry.bestFor,
            text_to_image: entry.capabilities.textToImage,
            image_to_image: entry.capabilities.imageToImage,
            max_reference_images: entry.capabilities.maxReferenceImages,
            endpoints: endpointsOf(entry),
            ...(entry.referenceField ? { reference_field: entry.referenceField.name } : {}),
            options: options.map(publicOption),
            parameters: {
              size: entry.provider === 'openai'
                ? '1024x1024, 1024x1792, 1792x1024'
                : 'any WxH; mapped to the closest supported aspect ratio',
              quality: ['standard', 'hd'],
              options: '1-4',
            },
            ...(entry.deprecated ? { deprecated: true, replacement: entry.replacement } : {}),
          }
          if (entry.provider === 'higgsfield' && higgsfieldKey) {
            // A catalog entry whose request shape is unknown (or whose estimate
            // throws) must never blank the whole listing: one bad model falls back
            // to its catalog price and the other seventeen still list.
            let request: { endpoint: string; input: Record<string, unknown> } | null = null
            try {
              request = buildHiggsfieldImageRequest(entry, { prompt: 'a product photo on a plain background', size: '1024x1024', quality: 'standard' })
            } catch (error) {
              console.warn(`[AI Proxy] No image request shape for ${entry.id}; listing it from its catalog price only:`, error)
            }
            const estimate = request
              ? await cachedHiggsfieldEstimate(higgsfieldKey, entry, request, signal)
              : null
            const rawUsd = estimate?.rawUsd ?? entry.usdPerRequest
            return {
              ...base,
              price: {
                unit: 'image',
                usd: rawUsd !== undefined ? roundUsd(calculateHiggsfieldUsageCost({ rawUsd }).billedUsd) : null,
                source: estimate?.rawUsd !== undefined ? estimate.source ?? 'estimate' : rawUsd !== undefined ? 'catalog' : 'unknown',
              },
            }
          }
          // The price ladder is model × quality × size, so publish the marked-up
          // numbers an agent needs to budget: `usd`/`hd_usd`/`low_usd` at 1024²
          // (the keys agents already read) plus the standard price per size.
          const priceAt = (quality: string, size: string) =>
            roundUsd(calculateImageUsageCost(entry.id, quality, size).billedUsd)
          return {
            ...base,
            price: {
              unit: 'image',
              usd: priceAt('standard', '1024x1024'),
              hd_usd: priceAt('hd', '1024x1024'),
              low_usd: priceAt('low', '1024x1024'),
              usd_by_size: {
                '1024x1024': priceAt('standard', '1024x1024'),
                '1024x1536': priceAt('standard', '1024x1536'),
                '1536x1024': priceAt('standard', '1536x1024'),
              },
            },
          }
        },
      )

  const videoEntries = (Object.values(VIDEO_MODEL_CATALOG) as VideoModelEntry[])
    // A configured provider's models are the ones this server can run. Google is
    // the exception: Omni is a documented choice worth explaining even when the
    // key is missing, so it lists with `available:false` instead of vanishing.
    .filter((entry) => entry.provider === 'google' || !!getImageProviderApiKey(entry.provider))
    .filter((entry) => !wanted || entry.id === wanted)
  const videos = filter.kind === 'image' || filter.kind === 'music'
    ? []
    : await mapWithLimit(videoEntries, 4, async (entry) => {
      const base = {
        id: entry.id,
        name: entry.displayName,
        provider: entry.provider,
        best_for: entry.bestFor,
        text_to_video: !!entry.textToVideoApiModel || !!entry.modes?.includes('text_to_video'),
        image_to_video: !!entry.imageToVideoApiModel || !!entry.modes?.includes('image_to_video'),
        source_video: !!entry.sourceVideo,
        ...(entry.modes ? { modes: entry.modes } : {}),
        max_reference_images: entry.maxReferenceImages,
        max_reference_audio: entry.maxReferenceAudio,
        last_frame: supportsLastFrame(entry),
        audio: !!entry.audio,
        endpoints: endpointsOf(entry),
        options: mergeModelOptions(entry).map(publicOption),
        parameters: {
          durations: entry.durations,
          default_duration: entry.defaultDuration,
          aspect_ratios: entry.aspectRatios,
          ...(entry.resolutions ? { resolutions: entry.resolutions, default_resolution: entry.defaultResolution } : {}),
          ...(entry.sourceVideo
            ? { source_video: `workspace .mp4, ${entry.minSourceSeconds ?? 4}–${entry.maxSourceSeconds ?? 30} s` }
            : {}),
          ...(entry.genjutsu === 'restyle' ? { preset_id: 'required (see presets)' } : {}),
          ...(entry.provider === 'google'
            ? { previous_job_id: 'optional — continue an earlier job of this model (upscale / edit / extend)' }
            : {}),
        },
        ...(entry.deprecated ? { deprecated: true, replacement: entry.replacement } : {}),
        ...videoUnavailable,
      }
      if (entry.provider === 'google') {
        // Google publishes a rate card per output second and bills by usage
        // tokens on completion, so the advertised price is the rate card.
        const byResolution: Record<string, number> = {}
        for (const resolution of entry.resolutions ?? []) {
          const rate = calculateGenjutsuUsageCost(entry.usdPerSecondByResolution, resolution, 1)
          if (rate) byResolution[resolution] = roundUsd(rate.billedUsd)
        }
        const at = entry.defaultResolution ?? Object.keys(byResolution)[0]
        const defaultClip = calculateGenjutsuUsageCost(
          entry.usdPerSecondByResolution,
          at,
          entry.defaultDuration,
        )
        const configured = !!getImageProviderApiKey('google')
        return {
          ...base,
          price: {
            unit: 'second',
            usd: byResolution[at] ?? null,
            by_resolution: byResolution,
            ...(defaultClip
              ? { default_clip_usd: roundUsd(defaultClip.billedUsd), default_duration: entry.defaultDuration }
              : {}),
            source: 'rate_card',
          },
          ...(paidPlan && !configured ? { available: false, requires: 'provider_not_configured' } : {}),
        }
      }
      if (entry.provider === 'higgsfield' && higgsfieldKey) {
        // Genjutsu bills per source second, so its price is a rate, not a clip
        // total: show the marked-up per-second rate for each resolution.
        if (entry.usdPerSecondByResolution) {
          const byResolution: Record<string, number> = {}
          for (const resolution of Object.keys(entry.usdPerSecondByResolution).sort()) {
            const rate = calculateGenjutsuUsageCost(entry.usdPerSecondByResolution, resolution, 1)
            if (rate) byResolution[resolution] = roundUsd(rate.billedUsd)
          }
          const at = entry.defaultResolution ?? Object.keys(byResolution)[0]
          return {
            ...base,
            price: {
              unit: 'second',
              usd: byResolution[at] ?? null,
              by_resolution: byResolution,
              source: 'rate_card',
            },
          }
        }
        let request: { endpoint: string; input: Record<string, unknown> } | null = null
        // An image-to-video-only family has no text-to-video request to quote;
        // its price comes from the catalog rather than a made-up start image.
        if (entry.textToVideoApiModel) {
          try {
            request = buildHiggsfieldVideoRequest(entry, {
              prompt: 'a product rotating on a table, soft studio light',
              duration: entry.defaultDuration,
              resolution: entry.defaultResolution,
            })
          } catch (error) {
            console.warn(`[AI Proxy] No video request shape for ${entry.id}; listing it from its catalog price only:`, error)
          }
        }
        const estimate = request
          ? await cachedHiggsfieldEstimate(higgsfieldKey, entry, request, signal)
          : null
        const rawUsd = estimate?.rawUsd ?? entry.usdPerRequest
        // A reference-to-video call is priced on its own endpoint, so quote that
        // one too. An endpoint that requires a reference image answers a
        // media-less estimate with a validation error, which reads as `null`
        // rather than a guessed figure.
        let referenceUsd: number | null = null
        if (entry.referenceToVideoApiModel) {
          const referenceEstimate = await cachedHiggsfieldEstimate(
            higgsfieldKey,
            entry,
            {
              endpoint: entry.referenceToVideoApiModel,
              input: {
                prompt: 'a person talking to camera',
                duration: entry.defaultDuration,
                ...(entry.defaultResolution ? { resolution: entry.defaultResolution } : {}),
              },
            },
            signal,
          )
          referenceUsd = referenceEstimate?.rawUsd !== undefined
            ? roundUsd(calculateHiggsfieldUsageCost({ rawUsd: referenceEstimate.rawUsd }).billedUsd)
            : null
        }
        return {
          ...base,
          price: {
            unit: 'clip',
            usd: rawUsd !== undefined ? roundUsd(calculateHiggsfieldUsageCost({ rawUsd }).billedUsd) : null,
            ...(estimate?.rawUsd !== undefined ? { default_clip_usd: roundUsd(calculateHiggsfieldUsageCost({ rawUsd: estimate.rawUsd }).billedUsd), default_duration: entry.defaultDuration } : {}),
            ...(entry.referenceToVideoApiModel
              ? {
                  reference_clip_usd: referenceUsd,
                  reference_note:
                    referenceUsd === null
                      ? 'the vendor quotes no price for a reference-to-video call without media — ask /ai/v1/media/estimate with your reference_images / reference_audio_urls'
                      : 'quoted with the default prompt and no reference media',
                }
              : {}),
            source: estimate ? estimate.source ?? 'estimate' : rawUsd !== undefined ? 'catalog' : 'unknown',
          },
        }
      }
      if (entry.usdPerRequest !== undefined) {
        return {
          ...base,
          price: { unit: 'clip', usd: roundUsd(calculateHiggsfieldUsageCost({ rawUsd: entry.usdPerRequest }).billedUsd) },
        }
      }
      return { ...base, price: { unit: 'clip', usd: null, source: 'unknown' } }
    })

  const music = filter.kind && filter.kind !== 'music'
    ? []
    : (Object.values(MUSIC_MODEL_CATALOG) as MusicModelEntry[])
        .filter((entry) => !!getNativeProviderApiKeySync('google'))
        .filter((entry) => !wanted || entry.id === wanted)
        .map((entry) => ({
          id: entry.id,
          name: entry.displayName,
          provider: entry.provider,
          best_for: entry.bestFor,
          max_duration_seconds: entry.maxDurationSeconds,
          output_format: entry.outputFormat,
          endpoints: { generate: 'POST /ai/v1/music/generations' },
          parameters: {
            prompt: 'required — style, mood, instruments and structure; you can ask for a length in the prompt',
            lyrics: 'optional custom lyrics with [Verse] / [Chorus] / [Bridge] tags',
            instrumental: 'optional boolean — no vocals; cannot be combined with lyrics',
          },
          price: { unit: 'song', usd: roundUsd(calculateMusicUsageCost(entry.usdPerRequest).billedUsd) },
        }))

  return {
    images,
    videos,
    music,
    currency: 'USD',
    default_image_model: defaultImageModel(),
    default_video_model: defaultVideoModel(),
    default_music_model: DEFAULT_MUSIC_MODEL,
    ...(paidPlan
      ? {}
      : {
          video_note:
            'Video generation needs a paid plan (Basic or higher). Free workspaces can generate images.',
        }),
    note: 'Prices include the Shogo markup and are what the workspace is charged. Higgsfield prices are quoted by its free /estimate for the default parameters; a `null` price means the vendor must be asked at submit time (Genjutsu prices depend on the source clip). Gemini Omni is billed per output second and charged from its usage tokens, so its price is the published rate card and `default_clip_usd` is one default-length clip. Every model lists its documented options: pass model-specific ones as `options` on generate_image / generate_video / generate_music.',
  }
}

/** Run `fn` over `items` with at most `limit` in flight (the vendor rate-limits bursts). */
async function mapWithLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Bill a completed Higgsfield video job exactly once, at the estimate captured
 * when it was submitted. `failed` / `nsfw` / `canceled` never reach here — the
 * provider refunds them.
 */
function recordHiggsfieldVideoUsage(
  tokenPayload: ProxyTokenPayload,
  job: VideoJobRecord,
  chatSessionId?: string | null,
) {
  const estimate = job.estimate
  if (!estimate || estimate.billedUsd === 0) {
    console.warn(`[AI Proxy] ⚠️ Higgsfield job ${job.id} completed without a captured price — not charged`)
    return
  }
  return recordMediaUsage(tokenPayload, {
    kind: 'video',
    model: job.model,
    rawUsd: estimate.rawUsd,
    billedUsd: estimate.billedUsd,
    seconds: job.duration,
    actionType: 'ai_video_generation',
    metadata: {
      jobId: job.id,
      endpoint: job.endpoint,
      provider: 'higgsfield',
      ...(job.requestId ? { requestId: job.requestId } : {}),
      ...(job.resolution ? { resolution: job.resolution } : {}),
      ...(job.sourceVideo ? { sourceVideo: true } : {}),
      imageToVideo: job.imageToVideo,
      priceSource: job.priceSource ?? 'estimate',
    },
  }, chatSessionId)
}

/**
 * Bill a completed Google Omni turn exactly once.
 *
 * The price is the interaction's own usage tokens — Google bills an Omni clip
 * by tokens, and a follow-up turn's input includes the parent clip it re-read.
 * Google occasionally omits the usage block, so the rate card for this
 * resolution × length is the floor: a delivered clip is never billed at zero.
 */
function recordGoogleVideoUsage(
  tokenPayload: ProxyTokenPayload,
  job: VideoJobRecord,
  entry: VideoModelEntry,
  interaction: OmniInteraction,
  chatSessionId?: string | null,
) {
  const usage = readOmniUsage(interaction)
  const fromUsage = usage ? calculateGoogleVideoUsageCost(usage) : null
  const resolution = job.resolution ?? entry.defaultResolution ?? '720p'
  const fallback = calculateGenjutsuUsageCost(entry.usdPerSecondByResolution, resolution, job.duration)
  const cost = fromUsage && fromUsage.rawUsd > 0 ? fromUsage : fallback
  const priceSource = fromUsage && fromUsage.rawUsd > 0 ? 'usage' : 'rate_card'

  if (!cost || cost.billedUsd <= 0) {
    console.warn(`[AI Proxy] ⚠️ Google job ${job.id} completed without a price — not charged`)
    return
  }
  if (priceSource === 'rate_card') {
    console.warn(`[AI Proxy] ⚠️ Google job ${job.id} returned no usage tokens; billed at the rate card`)
  }

  return recordMediaUsage(tokenPayload, {
    kind: 'video',
    model: job.model,
    rawUsd: cost.rawUsd,
    billedUsd: cost.billedUsd,
    seconds: job.duration,
    actionType: 'ai_video_generation',
    metadata: {
      jobId: job.id,
      provider: 'google',
      ...(job.interactionId ? { interactionId: job.interactionId } : {}),
      ...(job.parentJobId ? { parentJobId: job.parentJobId } : {}),
      ...(job.resolution ? { resolution: job.resolution } : {}),
      priceSource,
      ...(usage ? { usage } : {}),
    },
  }, chatSessionId)
}

/**
 * Record billing for a finished Tripo3D task. Charged from the task's own
 * `credits_consumed` (never the estimate), so a model with a different credit
 * cost than the published table still bills correctly.
 */
function record3dUsage(
  tokenPayload: ProxyTokenPayload,
  params: { model: string; op: string; taskId: string; creditsConsumed: number; input: string },
  chatSessionId?: string | null,
) {
  const cost = calculate3dUsageCost(params.creditsConsumed)
  return recordMediaUsage(tokenPayload, {
    kind: '3d',
    model: params.model,
    rawUsd: cost.rawUsd,
    billedUsd: cost.billedUsd,
    actionType: 'ai_3d_generation',
    metadata: {
      model: params.model,
      op: params.op,
      taskId: params.taskId,
      creditsConsumed: params.creditsConsumed,
      input: params.input,
    },
  }, chatSessionId)
}

/**
 * Record billing for a Whisper transcription call. Priced per-second of
 * audio duration (see `calculateTranscriptionUsageCost`), independent of the
 * chat-turn billing session — transcription is usually a standalone tool
 * call (`transcribe_audio`) or attachment-processing step, not part of the
 * per-message LLM cost accumulator used by `recordUsage`/`accumulateImageUsage`.
 */
export async function recordTranscriptionUsage(
  tokenPayload: ProxyTokenPayload,
  model: string,
  durationSeconds: number | undefined,
  /** Anything the caller needs on the usage event to recognise this charge. */
  actionMetadata?: Record<string, unknown>,
) {
  try {
    const { rawUsd, billedUsd } = calculateTranscriptionUsageCost(durationSeconds)
    if (billedUsd === 0) return

    const attribution = resolveUsageAttribution(tokenPayload)
    const billedMemberId = resolveUsageAttributionMemberId(tokenPayload) || 'system'
    const seatMemberId = resolveUsageMemberId(tokenPayload) || 'system'

    const result = await billingService.consumeUsage({
      workspaceId: attribution.workspaceId,
      projectId: attribution.projectId,
      ...(attribution.payerWorkspaceId ? { payerWorkspaceId: attribution.payerWorkspaceId } : {}),
      memberId: billedMemberId,
      ...(seatMemberId !== billedMemberId ? { seatMemberId } : {}),
      actionType: 'ai_audio_transcription',
      rawUsd,
      billedUsd,
      actionMetadata: { model, durationSeconds, rawUsd, ...actionMetadata },
    })

    if (result.success) {
      console.log(`[AI Proxy] 🎙️ Charged $${billedUsd.toFixed(4)} (transcription, model: ${model}, ${durationSeconds?.toFixed(1) ?? '?'}s) — remaining included: $${result.remainingIncludedUsd?.toFixed(4)}`)
    } else {
      console.warn(`[AI Proxy] ⚠️ Could not charge transcription usage: ${result.error}`)
    }
  } catch (err) {
    console.error('[AI Proxy] Failed to charge transcription usage:', err)
  }
}

// =============================================================================
// Routes
// =============================================================================

const isLocalDev = process.env.SHOGO_LOCAL_MODE === 'true'

// =============================================================================
// Media spend authorization
// =============================================================================

/**
 * A hold on a workspace's balance while a media job runs. `billingWorkspaceId`
 * is the workspace that actually pays (the parent for a child workspace), so
 * parallel submits pool into one bucket.
 */
interface MediaSpendHold {
  billingWorkspaceId: string
  holdId: string
}

type MediaSpendAuthorization =
  | { ok: true; hold: MediaSpendHold }
  | { ok: false; response: Response }

/**
 * Holds for a synchronous job only need to survive the provider call; an async
 * job's hold must outlast a queue plus a render, and lapses on its own if the
 * pod that submitted it never sees the terminal status.
 */
const MEDIA_HOLD_TTL_SYNC_SECONDS = 10 * 60
const MEDIA_HOLD_TTL_ASYNC_SECONDS = 30 * 60

/** Thrown from deep inside a generator when `authorizeMediaSpend` says no. */
class MediaSpendDenied extends Error {
  constructor(readonly response: Response) {
    super('media spend authorization denied')
  }
}

/**
 * Decide whether a media job of known price may be submitted, and reserve its
 * price if it may.
 *
 * The price is known before submit on every media route (Higgsfield
 * `/estimate`, the Genjutsu rate card, `calculateImageUsageCost`,
 * `calculateMusicUsageCost`, `estimateTripoCredits`), so the balance is tested
 * against the job's real cost instead of the old `$0.001` probe, and the job is
 * refused **before** the provider is called. It runs in and out of chat turns:
 * a turn is admitted against its token estimate, not against media it will
 * spend later, and `closeSession` could only refuse that spend after the media
 * had already been delivered.
 *
 * `required` is the job's price plus what the open turn has already
 * accumulated but not been charged plus every live hold, so neither a turn's
 * own spend nor a parallel submit can be counted twice against the same room.
 * `checkUsageBalance` already applies the whole rule (window room, or promo
 * credit, or overage when the entitlement behind it is live).
 */
async function authorizeMediaSpend(
  c: any,
  tokenPayload: ProxyTokenPayload,
  billedUsd: number,
  holdId: string,
  ttlSeconds: number,
  label: string,
  internalUsage: { actionType: string } | null = null,
): Promise<MediaSpendAuthorization> {
  const billingWorkspaceId = await billingService.resolveBillingWorkspaceId(tokenPayload.workspaceId)
  const hold: MediaSpendHold = { billingWorkspaceId, holdId }

  // Internal (server-tagged, non-billable) calls and the API server's own
  // `system` sentinel workspace never touch a wallet, and a zero-price job has
  // nothing to reserve. Local mode needs no branch of its own:
  // `checkUsageBalance` and `hasPaidSubscription` both answer "allowed" on a
  // desktop install.
  if (internalUsage || billedUsd <= 0 || tokenPayload.workspaceId === billingService.SYSTEM_WORKSPACE_ID) {
    return { ok: true, hold }
  }

  const price = billedUsd
  const billingProjectId = isNonProjectSentinel(tokenPayload.projectId)
    ? null
    : (tokenPayload.projectId || null)
  const chatSessionId = c.req.header('x-chat-session-id') || null
  const pendingTurnUsd = billingProjectId
    ? await getPendingBilledUsd(billingProjectId, chatSessionId).catch(() => 0)
    : 0

  const decision = await withMediaSpendLock(billingWorkspaceId, async () => {
    const heldUsd = await sumMediaHolds(billingWorkspaceId)
    // The allowance is per seat: price the job against the seat that owns the
    // spend, not the workspace's (now unused on paid plans) wallet counters.
    const balanceCheck = await billingService.checkUsageBalance(
      tokenPayload.workspaceId,
      price + pendingTurnUsd + heldUsd,
      resolveUsageMemberId(tokenPayload),
    )
    if (!balanceCheck.ok) return { ok: false as const, reason: balanceCheck.reason }
    await placeMediaHold(billingWorkspaceId, holdId, price, ttlSeconds)
    return { ok: true as const }
  })
  if (decision.ok) return { ok: true, hold }

  const { code, message, status: usageStatus } = billingService.usageLimitErrorPayload(decision.reason)
  const usageLimit = await buildUsageLimitInfo(tokenPayload.workspaceId, {
    userId: tokenPayload.userId,
    source: 'ai-proxy',
  })
  // Sub-cent prices keep a digit, so "about $0.00" never stands in for a real cost.
  const priceText = price < 0.01 ? price.toFixed(4) : price.toFixed(2)
  return {
    ok: false,
    response: c.json(
      {
        error: {
          message: `${message} This ${label} costs about $${priceText}, and your workspace has less than that left.`,
          type: 'billing_error',
          code,
          ...usageLimit,
        },
      },
      usageStatus,
    ),
  }
}

/** Drop a synchronous job's reservation (idempotent, safe on the error path). */
async function releaseMediaSpendHold(hold: MediaSpendHold | null | undefined): Promise<void> {
  if (!hold) return
  await releaseMediaHold(hold.billingWorkspaceId, hold.holdId).catch(() => {})
}

/**
 * The `video_requires_paid_plan` refusal. Free workspaces get images; video
 * (Genjutsu edits included) needs Basic or higher — promo credit does not
 * unlock it. Checked before any upload, estimate or submit.
 */
async function videoRequiresPaidPlanResponse(
  c: any,
  tokenPayload: ProxyTokenPayload,
): Promise<Response | null> {
  // Local mode resolves to a paid plan (`hasPaidSubscription` is true on a
  // desktop install), and the server's own internal workspace is not a
  // customer, so neither needs a separate branch here.
  if (tokenPayload.workspaceId === billingService.SYSTEM_WORKSPACE_ID) return null
  if (await billingService.hasPaidSubscription(tokenPayload.workspaceId)) return null
  const usageLimit = await buildUsageLimitInfo(tokenPayload.workspaceId, {
    userId: tokenPayload.userId,
    source: 'ai-proxy',
  })
  return c.json(
    {
      error: {
        message: 'Video generation needs a paid plan (Basic or higher). Free workspaces can generate images.',
        type: 'billing_error',
        code: 'video_requires_paid_plan',
        ...usageLimit,
      },
    },
    402,
  )
}

/**
 * `/ai/v1` prefixes whose handlers only ever talk to a *local* provider key:
 * images (OpenAI / Google / Higgsfield), the media catalogue + uploads, video,
 * 3D and audio transcription. On a cloud-authed desktop those keys do not exist
 * locally — they live in Shogo Cloud — so before this forwarder every one of
 * these answered `provider_not_configured` (or an empty catalogue) even though
 * the cloud held the key. That is SHO-74: *"3D provider 'tripo' is not
 * configured"* on a machine whose Tripo key is saved in cloud admin.
 *
 * One forwarder covers all five instead of a branch per handler, because they
 * are a family of routes that were added one at a time and the next one must
 * not be local-only by accident (see the route-parity guard test). It is
 * prefix-wide rather than per-route on purpose: a job created in cloud
 * (`videos/generations`, `3d/files` → `3d/generations`) is polled in cloud
 * (`videos/:id`, `3d/:id`), so handling the poll locally would orphan the job.
 */
export const CLOUD_FORWARDED_AI_PREFIXES = [
  '/ai/v1/images/',
  '/ai/v1/media/',
  '/ai/v1/videos/',
  '/ai/v1/music/',
  '/ai/v1/3d/',
  '/ai/v1/audio/',
] as const

/**
 * Strip the mount base (`/api`) off a request pathname so it can be matched
 * against the prefixes above and appended to `${cloud}/api`. The router is
 * mounted at `/api` in `server.ts`, so `c.req.path` is `/api/ai/v1/…`.
 */
export function aiRelativePath(pathname: string): string {
  const idx = pathname.indexOf('/ai/')
  return idx >= 0 ? pathname.slice(idx) : pathname
}

/** True when a request belongs to a family the local proxy never serves. */
export function isCloudForwardedAiPath(pathname: string): boolean {
  const relative = aiRelativePath(pathname)
  return CLOUD_FORWARDED_AI_PREFIXES.some((prefix) => relative.startsWith(prefix))
}

export function aiProxyRoutes() {
  const router = new Hono()

  /**
   * Resolve a v1 runtime token (`rt_v1_<projectId>_<hmac>`) to a synthetic
   * `ProxyTokenPayload`. Mirrors the runtime-token branch in
   * `../middleware/auth.ts` (project-scoped owner Member, falling back to
   * workspace-scoped owner). Returns `null` if the token is malformed,
   * the HMAC is bad, the project does not exist, or no owner is
   * resolvable. Kept inline (not shared with the middleware) because the
   * middleware sets a Hono context whereas this synthesizes an
   * `ai-proxy` payload — TODO: factor a shared resolver if a third
   * caller appears.
   */
  async function resolveRuntimeToken(token: string): Promise<ProxyTokenPayload | null> {
    const verified = verifyRuntimeToken(token)
    if (!verified.ok) return null
    const project = await prisma.project.findUnique({
      where: { id: verified.projectId },
      select: {
        workspaceId: true,
        members: {
          where: { role: 'owner' },
          orderBy: { createdAt: 'asc' },
          select: { userId: true },
          take: 1,
        },
        workspace: {
          select: {
            members: {
              where: { role: 'owner' },
              orderBy: { createdAt: 'asc' },
              select: { userId: true },
              take: 1,
            },
          },
        },
      },
    })
    const ownerUserId =
      project?.members[0]?.userId ?? project?.workspace.members[0]?.userId
    if (!project || !ownerUserId) return null
    if (await isRuntimeOwnerBanned({ workspaceId: project.workspaceId })) {
      throw new SignupTrustHoldError('account_banned')
    }
    const now = Math.floor(Date.now() / 1000)
    return {
      projectId: verified.projectId,
      workspaceId: project.workspaceId,
      userId: ownerUserId,
      type: 'ai-proxy',
      iat: now,
      exp: now + 3600,
    }
  }

  /**
   * Refresh the agent-runtime idle window for a successful proxy auth.
   *
   * Every successful `/ai/v1/*` or `/ai/anthropic/v1/*` request is the
   * agent inside that project actively making a model call (tool use,
   * streaming completion, embeddings) — that is the strongest possible
   * signal that the runtime is alive and being used. Touching here
   * means a long Opus turn whose only outbound traffic is one big
   * model call still resets the 15-min reaper, even though the user's
   * agent-proxy connection is silent during that span.
   *
   * `'api-key'` payloads come from workspace-scoped Shogo API keys, and
   * `'workspace'` payloads come from a project-less workspace runtime's
   * fallback token (see build-workspace-env.ts) — neither is a real project
   * id, so there's no project-keyed local runtime to touch here. Skip.
   */
  function touchRuntimeFor(payload: ProxyTokenPayload | null): void {
    const keys = runtimeTouchKeys(payload)
    if (keys.length === 0) return
    try {
      const manager = getRuntimeManager()
      for (const key of keys) manager.touch(key)
    } catch {
      // RuntimeManager isn't local, isn't constructed yet, or threw —
      // never block an auth on the touch hook.
    }
  }

  /**
   * Middleware: Validate proxy token on all /ai/v1/* routes.
   * Accepts:
   *   - Shogo API keys (`shogo_sk_*`, workspace-scoped),
   *   - per-project runtime tokens (`rt_v1_*`, pod-native), and
   *   - signed project-scoped proxy JWTs (legacy / browser previews).
   */
  async function validateProxyAuth(c: any): Promise<ProxyTokenPayload | null> {
    const payload = await validateProxyAuthImpl(c)
    if (payload) await stampActingUser(c, payload)
    touchRuntimeFor(payload)
    return payload
  }

  async function validateProxyAuthImpl(c: any): Promise<ProxyTokenPayload | null> {
    const authHeader = c.req.header('Authorization')
    if (!authHeader?.startsWith('Bearer ')) {
      return null
    }
    const token = authHeader.slice(7)

    if (token.startsWith('shogo_sk_')) {
      // Opportunistically refresh the stored device app version from the
      // caller's header so the cloud Devices UI reflects upgrades without a
      // dedicated heartbeat round-trip.
      const deviceAppVersion = c.req.header('X-Shogo-Device-App-Version')
      const resolved = await resolveApiKeyForRequest(
        c,
        token,
        deviceAppVersion ? { deviceAppVersion } : undefined,
      )
      if (!resolved) return null
      // A key minted before the trust gate still stops working while its user
      // is held (SHO-416). Thrown, not `null`: a held key is not a bad
      // credential, and the client needs the code to show a verify CTA.
      const hold = await getSignupTrustHold(resolved.userId)
      if (hold) throw new SignupTrustHoldError(hold)
      const payload: ProxyTokenPayload = {
        projectId: 'api-key',
        workspaceId: resolved.workspaceId,
        userId: resolved.userId,
        type: 'ai-proxy',
        authKind: 'api-key',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
      await stampHostedUsageAttribution(c, payload, resolved)
      return payload
    }

    if (token.startsWith('rt_v1_')) {
      const rt = await resolveRuntimeToken(token)
      return rt ? { ...rt, authKind: 'runtime' } : null
    }

    const jwt = await verifyProxyToken(token)
    return jwt ? { ...jwt, authKind: 'proxy-jwt' } : null
  }

  /**
   * Cloudflare answers a request that had no upstream response headers within
   * 125s with an HTML 524 page, and other edge failures with 520–523. Forwarded
   * verbatim that reaches the runtime as an HTTP body it cannot classify: the
   * turn fails with no retry and the user saw raw HTML. Turn it into the same
   * typed JSON error shape every other proxy error uses, with a status the
   * retry classifier already reads as transient.
   */
  async function cloudEdgeError(response: Response): Promise<Response | null> {
    if (response.ok) return null
    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    const htmlError = contentType.includes('text/html') && response.status >= 500
    const edgeTimeout = response.status === 524
    if (!edgeTimeout && !htmlError) return null

    const raw = await response.text().catch(() => '')
    const detail = upstreamErrorSnippet(raw, 160)
    console.warn(
      `[AI Proxy] Shogo Cloud answered ${response.status} (${contentType || 'no content-type'}) instead of a model response${detail ? `: ${detail}` : ''}`,
    )
    const body = edgeTimeout
      ? {
          error: {
            type: 'api_error',
            code: 'upstream_timeout',
            message:
              'The model provider did not answer within 125 seconds, so the connection was closed before any output. The request can be retried; if it keeps happening, ask for the work in smaller pieces (for example write the file in parts).',
          },
        }
      : {
          error: {
            type: 'api_error',
            code: 'upstream_error',
            message: `Shogo Cloud returned an error page (HTTP ${response.status}) instead of a model response. Please retry.`,
          },
        }
    return new Response(JSON.stringify(body), {
      status: edgeTimeout ? 504 : 502,
      headers: { 'Content-Type': 'application/json', 'X-Proxy-Provider': 'shogo-cloud' },
    })
  }

  /**
   * What a forwarded call tells the cloud about where it belongs (SHO-590).
   *
   * The local token payload already names the workspace and project this call
   * was made for — the sentinels (`'api-key'` / `'workspace'` / `'system'`) are
   * not real projects, so they are dropped — and `actingUserId` is the person
   * the turn was for (a locally verified requester ticket wins). The cloud only
   * trusts this from a device key that provably hosts the workspace, so a bug
   * here cannot mis-bill anything.
   */
  function cloudUsageAttribution(tokenPayload: ProxyTokenPayload): CloudUsageAttribution {
    return {
      workspaceId: tokenPayload.workspaceId,
      projectId: isNonProjectSentinel(tokenPayload.projectId) ? null : tokenPayload.projectId,
      memberId: tokenPayload.actingUserId || tokenPayload.userId || null,
    }
  }

  /**
   * Forward an OpenAI-compatible chat completions request to the Shogo Cloud proxy.
   */
  async function forwardChatCompletionsToCloud(
    c: any,
    request: ChatCompletionRequest,
    signal?: AbortSignal,
    tokenPayload?: ProxyTokenPayload,
  ): Promise<Response> {
    const cloudUrl = getShogoCloudUrl()
    const shogoKey = process.env.SHOGO_API_KEY!

    const response = await fetch(`${cloudUrl}/api/ai/v1/chat/completions`, {
      method: 'POST',
      headers: {
        ...cloudPassthroughHeaders(c, tokenPayload && cloudUsageAttribution(tokenPayload)),
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${shogoKey}`,
        'x-shogo-client': 'desktop',
      },
      body: JSON.stringify(request),
      signal,
    })

    // Self-heal on revoked / superseded device key.
    if (response.status === 401) {
      void wipeCloudKeyIfRejected('AI proxy chat-completions got 401 from Shogo Cloud')
    }

    const edge = await cloudEdgeError(response)
    if (edge) return edge

    if (request.stream) {
      if (!response.body) {
        return c.json({ error: { message: 'Cloud proxy returned no stream body', type: 'server_error' } }, 502)
      }
      return new Response(response.body, {
        status: response.status,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'X-Proxy-Provider': 'shogo-cloud',
        },
      })
    }

    const data = await response.json()
    return c.json(data, response.status as any)
  }

  /**
   * Forward an OpenAI Responses-API request to the Shogo Cloud proxy.
   *
   * GPT-5.x reasoning models route through the Responses API (pi-ai sets
   * `api: 'openai-responses'`), and reasoning summaries only stream over this
   * endpoint. In cloud-proxy mode the local instance has no provider key, so —
   * exactly like chat-completions and anthropic-messages — the request must be
   * forwarded to the cloud, which holds the OpenAI key and resolves the model
   * id. Without this the Responses path 503s (or bypasses the cloud), and GPT
   * reasoning never reaches the client.
   */
  async function forwardResponsesToCloud(
    c: any,
    request: any,
    signal?: AbortSignal,
    tokenPayload?: ProxyTokenPayload,
  ): Promise<Response> {
    const cloudUrl = getShogoCloudUrl()
    const shogoKey = process.env.SHOGO_API_KEY!

    const response = await fetch(`${cloudUrl}/api/ai/v1/responses`, {
      method: 'POST',
      headers: {
        ...cloudPassthroughHeaders(c, tokenPayload && cloudUsageAttribution(tokenPayload)),
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${shogoKey}`,
        'x-shogo-client': 'desktop',
      },
      body: JSON.stringify(request),
      signal,
    })

    // Self-heal on revoked / superseded device key.
    if (response.status === 401) {
      void wipeCloudKeyIfRejected('AI proxy responses got 401 from Shogo Cloud')
    }

    const edge = await cloudEdgeError(response)
    if (edge) return edge

    if (request?.stream) {
      if (!response.body) {
        return c.json({ error: { message: 'Cloud proxy returned no stream body', type: 'server_error' } }, 502)
      }
      return new Response(response.body, {
        status: response.status,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'X-Proxy-Provider': 'shogo-cloud',
        },
      })
    }

    const data = await response.json()
    return c.json(data, response.status as any)
  }

  /**
   * Forward an Anthropic-native request to the Shogo Cloud proxy.
   */
  async function forwardAnthropicToCloud(
    c: any,
    body: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    tokenPayload?: ProxyTokenPayload,
  ): Promise<Response> {
    const cloudUrl = getShogoCloudUrl()
    const shogoKey = process.env.SHOGO_API_KEY!
    const parsed = JSON.parse(body)
    const isStream = !!parsed.stream

    splitSystemBlocksForCaching(parsed)

    const forwardHeaders: Record<string, string> = {
      ...cloudPassthroughHeaders(c, tokenPayload && cloudUsageAttribution(tokenPayload)),
      'Content-Type': 'application/json',
      'x-api-key': shogoKey,
      'x-shogo-client': 'desktop',
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase().startsWith('anthropic-')) {
        forwardHeaders[key] = value
      }
    }

    const response = await fetchAnthropicWithRetry(
      `${cloudUrl}/api/ai/anthropic/v1/messages`,
      {
        method: 'POST',
        headers: forwardHeaders,
        body: JSON.stringify(parsed),
        signal,
      },
      { label: 'shogo-cloud', signal },
    )

    // Self-heal on revoked / superseded device key.
    if (response.status === 401) {
      void wipeCloudKeyIfRejected('AI proxy Anthropic messages got 401 from Shogo Cloud')
    }

    // Hard errors (billing, auth, invalid request, etc.) come back from Shogo
    // Cloud as a single plain-JSON body, NOT an SSE stream — even when the
    // client asked for `stream: true`. Must be handled BEFORE the `isStream`
    // branch below, mirroring the direct-Anthropic path (`forwardAnthropicNative`).
    // Feeding this body into `wrapSseForErrorVisibility` would never observe a
    // `data: ...message_stop|error` terminal line, so the wrapper concludes the
    // stream was truncated mid-flight and injects a *retryable*
    // `upstream_truncated` marker — masking a permanent error (e.g. a 403
    // billing_error) as a transient connectivity blip. The agent loop trusts
    // that marker as authoritative and retries forever, which surfaces to the
    // user as an endless "Back online — resuming…" loop that never completes.
    if (!response.ok) {
      const edge = await cloudEdgeError(response)
      if (edge) return edge
      const errorBody = await response.text()
      logUpstreamError('Shogo Cloud (anthropic)', response.status, parsed.model, errorBody)
      return new Response(errorBody, {
        status: response.status,
        headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json' },
      })
    }

    if (isStream) {
      if (!response.body) {
        return c.json({ type: 'error', error: { type: 'api_error', message: 'Cloud proxy returned no stream body' } }, 502)
      }
      return new Response(
        wrapSseForErrorVisibility(response.body, 'shogo-cloud'),
        {
          status: response.status,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'X-Proxy-Provider': 'shogo-cloud',
          },
        },
      )
    }

    const data = await response.json()
    return c.json(data, response.status as any)
  }

  /**
   * Forward a media / 3D / audio request to the Shogo Cloud AI proxy.
   *
   * `lib/cloud-request-forward.ts` owns the credential, the header set, the
   * body streaming and the 401 self-heal — the same ones chat uses. The only
   * thing this wrapper adds is where the request lands: everything after the
   * `/api` mount, plus the query string.
   */
  async function forwardMediaToCloud(c: any, tokenPayload: ProxyTokenPayload): Promise<Response> {
    const originalUrl = new URL(c.req.url)
    return forwardToShogoCloud(c, {
      pathname: aiRelativePath(originalUrl.pathname),
      search: originalUrl.search,
      attribution: cloudUsageAttribution(tokenPayload),
    })
  }

  /**
   * Route-level cloud forwarding for the media / 3D / audio families, ahead of
   * every handler that would otherwise resolve a local provider key.
   *
   * Precedence matches chat exactly: once the gate is on, the request goes to
   * cloud and a local BYOK key is never consulted (BYOK-only setups run
   * `AI_MODE=api-keys`, which turns the gate off for everything). Returning
   * here is also what keeps a forwarded call from opening a local
   * `BillingSession` — cloud bills it, and a local capture would charge the
   * same generation twice.
   */
  router.use('*', async (c, next) => {
    if (!isCloudForwardedAiPath(new URL(c.req.url).pathname)) return next()
    if (!isShogoCloudForwarding()) return next()

    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        {
          error: {
            message: 'Invalid or missing proxy token. Use Authorization: Bearer <token>',
            type: 'authentication_error',
            code: 'invalid_api_key',
          },
        },
        401,
      )
    }

    // Media, 3D and audio are user-billed surfaces. A server token reaching
    // them would spend for free, and no internal caller does — refuse before
    // anything leaves this instance (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(
      c,
      tokenPayload,
      new URL(c.req.url).pathname.replace(/^\/ai\//, ''),
    )
    if (systemDenied) return systemDenied

    return forwardMediaToCloud(c, tokenPayload)
  })

  // =========================================================================
  // POST /ai/v1/chat/completions - OpenAI-compatible chat completions proxy
  // =========================================================================
  router.post('/ai/v1/chat/completions', async (c) => {
    // Authenticate
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        {
          error: {
            message: 'Invalid or missing proxy token. Use Authorization: Bearer <token>',
            type: 'authentication_error',
            code: 'invalid_api_key',
          },
        },
        401
      )
    }

    // Read the body and resolve the requested model (incl. `auto`) before
    // anything reads `request.model` — including the cloud-forwarding branch
    // below, which must send the cloud a concrete id rather than `auto`.
    const request: ChatCompletionRequest = await c.req.json()
    // The name the caller asked for, before `auto`/`basic`/`advanced` is
    // resolved. Shogo credit is gated on THIS name (SHO-572): read after the
    // rewrite, a call the user made on Hoshi would look like its backing model.
    const requestedModelForCredit: string | null = request?.model ?? null
    if (request?.model) {
      request.model = (await resolveRequestModel(request.model, tokenPayload.workspaceId, resolveUsageMemberId(tokenPayload))).resolvedModel
    }

    // A server token never picks its own model and never streams (SHO-725).
    // Runs before cloud forwarding so a policy-shaped request is the only one
    // that leaves this instance either way.
    const policyDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'chat.completions', request)
    if (policyDenied) return policyDenied
    // Set after the policy: the server's own identifier is not caller input
    // and must not count against a system token's `maxInputChars`.
    request.safety_identifier = openaiSafetyIdentifier(tokenPayload)

    // When Shogo Cloud key is configured, forward everything to the cloud
    if (isShogoCloudForwarding()) {
      try {
        const denied = await enforceModelAccess(c, tokenPayload, request.model)
        if (denied) return denied
        console.log(`[AI Proxy] Forwarding to Shogo Cloud: ${request.model} (stream: ${!!request.stream})`)
        return await forwardChatCompletionsToCloud(c, request, c.req.raw.signal, tokenPayload)
      } catch (error: any) {
        console.error('[AI Proxy] Cloud forwarding error:', error.message)
        return c.json({ error: { message: `Cloud proxy error: ${error.message}`, type: 'server_error', code: 'cloud_proxy_error' } }, 502)
      }
    }

    // Internal, non-billable completions (e.g. server-initiated title
    // generation) must NOT be balance-gated: the preflight allocates a free
    // wallet for the token's workspace, and the server's own proxy token uses a
    // synthetic workspace that has no Workspace row, so `allocateFreeWallet`
    // would throw on the credit-ledger FK. Resolve the tag before the preflight
    // and skip it for internal usage.
    const internalUsage = resolveInternalUsage(c, tokenPayload)

    // Pre-check: reject if workspace has no included USD left (skip in local dev
    // and for internal, non-billable completions). An already-admitted chat turn
    // that is still in flight is never re-gated mid-message (see isTurnInFlight).
    if (!isLocalDev && !internalUsage && !(await isTurnInFlight(c, tokenPayload))) {
      const accessDenied = await enforceSpendAndRate(c, tokenPayload)
      if (accessDenied) return accessDenied
      const balanceCheck = await billingService.checkUsageBalance(
        tokenPayload.workspaceId,
        0.001,
        resolveUsageMemberId(tokenPayload),
        { shogoCredit: 'hoshi', shogoCreditModel: requestedModelForCredit ?? request.model },
      )
      if (!balanceCheck.ok) {
        const { code, message, status } = billingService.usageLimitErrorPayload(balanceCheck.reason, {
          shogoCreditUsd: balanceCheck.shogoCreditUsd,
        })
        const usageLimit = await buildUsageLimitInfo(tokenPayload.workspaceId, {
          userId: tokenPayload.userId,
          source: 'ai-proxy',
        })
        return c.json(
          {
            error: {
              message,
              type: 'billing_error',
              code,
              ...usageLimit,
            },
          },
          status
        )
      }
    }

    let capture: Awaited<ReturnType<typeof beginCapture>> = null
    try {
      // Forwarded by the chat-stream entry points (project-chat / agent-proxy
      // / instance-tunnel) so accumulateUsage can route to the right
      // `(projectId, chatSessionId)` billing-session slot.
      const chatSessionId = c.req.header('x-chat-session-id') || null

      // Validate model
      if (!request.model) {
        return c.json(
          {
            error: {
              message: 'model is required',
              type: 'invalid_request_error',
              code: 'model_required',
            },
          },
          400
        )
      }

      const modelConfig = resolveModel(request.model)
      if (!modelConfig) {
        return c.json(
          {
            error: {
              message: `Model '${request.model}' is not supported. Use GET /ai/v1/models to see available models.`,
              type: 'invalid_request_error',
              code: 'model_not_found',
            },
          },
          400
        )
      }

      const modelEntry = getMergedModelEntrySync(request.model)
      if (isLiveModel(request.model) || modelEntry?.kind === 'live') {
        return c.json(
          {
            error: {
              message: `Model '${request.model}' is a Live Sessions model. Use /ai/v1/live/sessions instead of chat completions.`,
              type: 'invalid_request_error',
              code: 'model_not_supported_on_endpoint',
            },
          },
          400,
        )
      }

      // Reject `input_audio` content blocks up front with a clear, actionable
      // error instead of letting them reach OpenAI/Anthropic and bounce back
      // with a generic "content blocks are expected to be text or image_url"
      // message. Only audio-native models (capabilities.supportsAudioInput —
      // e.g. `gpt-audio`, or a DB-defined custom model like `mimo-v2.5`)
      // accept input_audio blocks; see `resolveModelSupportsAudioInput`.
      if (!resolveModelSupportsAudioInput(request.model)) {
        const hasAudioBlock = request.messages.some(
          (msg) =>
            Array.isArray(msg.content) &&
            msg.content.some((block) => block.type === 'input_audio')
        )
        if (hasAudioBlock) {
          return c.json(
            {
              error: {
                message: `Model '${request.model}' does not accept audio input. Use an audio-native model (e.g. 'gpt-audio' or 'mimo-v2.5') for input_audio content blocks, or transcribe the audio to text first.`,
                type: 'invalid_request_error',
                code: 'audio_input_not_supported',
              },
            },
            400
          )
        }
      }

      // Reject video content up front for models that can't watch it, so the
      // bytes never reach Anthropic/OpenAI (which would 400 the whole request
      // with a generic content-block error). Accepts both the native
      // `video_url` shape and pi-ai's `image_url` + `data:video/*` bridge
      // shape; see `resolveModelSupportsVideoInput`.
      if (!resolveModelSupportsVideoInput(request.model)) {
        const hasVideoBlock = request.messages.some(
          (msg) =>
            Array.isArray(msg.content) &&
            msg.content.some(
              (block) =>
                block.type === 'video_url' ||
                (block.type === 'image_url' && block.image_url?.url?.startsWith('data:video/') === true),
            ),
        )
        if (hasVideoBlock) {
          return c.json(
            {
              error: {
                message: `Model '${request.model}' does not accept video input. Use a video-native model (e.g. 'glm-5-3-flash') for video_url content blocks.`,
                type: 'invalid_request_error',
                code: 'video_input_not_supported',
              },
            },
            400
          )
        }
      }

      // Enforce the acting person's model grant (SHO-417): the workspace
      // ceiling narrowed by their role, groups and own policy. A denied model
      // is blocked here too, so a member can't bypass the picker via a direct
      // API call. `auto` is not exempt — `request.model` is already concrete.
      const modelDenied = await enforceModelAccess(c, tokenPayload, request.model)
      if (modelDenied) return modelDenied

      // Enforce model tier: free/basic users can only use economy-tier models.
      // Local LLMs and BYOK OpenRouter calls are user-paid, so no tier check
      // applies — the user is paying their own provider directly. Internal,
      // non-billable completions (e.g. server-initiated title generation) also
      // bypass tier gating: the admin picks the title model and it is never
      // billed to or restricted by the end user's plan.
      //
      // The `'workspace'` sentinel identifies a project-less workspace
      // runtime — in practice, exclusively the free personal-companion chat
      // (see build-workspace-env.ts). Its model is never end-user-chosen: the
      // client's `agentMode` is force-overridden server-side in
      // workspace-chat.ts to the super-admin-configured personal companion
      // model (default `hoshi-2-0`, an intentionally low-cost model picked
      // *because* personal spaces are free). Gating it on the workspace's
      // own Stripe plan made the free personal companion 403 for every
      // non-economy-tier admin choice — surfaced to users as "The model
      // provider rejected the request" (403 classifies as `auth` in
      // retry-classifier.ts) even though DeepSeek/the provider never saw the
      // call. Bypass tier gating here the same way `internalUsage` does,
      // rather than requiring every free personal space to carry a Pro plan.
      const isPersonalCompanionRuntime = tokenPayload.projectId === 'workspace'
      if (
        modelConfig.provider !== 'local' &&
        modelConfig.provider !== 'openrouter' &&
        !isLocalDev &&
        !internalUsage &&
        !isPersonalCompanionRuntime
      ) {
        const tier = resolveModelTier(request.model)
        if (tier !== 'economy') {
          const hasAdvanced = await billingService.hasAdvancedModelAccess(tokenPayload.workspaceId)
          if (!hasAdvanced) {
            return c.json(
              {
                error: {
                  message: `Model '${request.model}' requires a Business (or higher) subscription. Free and Basic plan users can use economy-tier models (e.g. claude-haiku-4-5, gpt-5.4-nano).`,
                  type: 'billing_error',
                  code: 'model_tier_restricted',
                },
              },
              403
            )
          }
        }
      }

      // Get provider API key (custom providers carry a decrypted key on the
      // resolved config; native providers read their server-side env var).
      const apiKey = resolveModelApiKey(modelConfig)
      if (!apiKey) {
        return c.json(
          {
            error: {
              message: `Provider '${modelConfig.provider}' is not configured on this server.`,
              type: 'server_error',
              code: 'provider_not_configured',
            },
          },
          503
        )
      }

      console.log(
        `[AI Proxy] ${tokenPayload.projectId} → ${modelConfig.provider}/${modelConfig.apiModel} (stream: ${!!request.stream})`
      )

      capture = await beginCapture({
        tokenPayload,
        endpoint: 'chat.completions',
        requestBody: request,
        requestedModel: request.model,
        resolvedModel: modelConfig.apiModel,
        provider: modelConfig.provider,
        stream: Boolean(request.stream),
        chatSessionId,
        internal: Boolean(internalUsage),
        client: c.req.header('x-shogo-client'),
        requestHeaders: c.req.raw.headers,
      })

      // BYOK paths bypass cloud usage tracking — user pays the provider
      // directly (no Shogo Cloud middleman to bill against).
      const isByokOpenRouter = modelConfig.provider === 'openrouter'

      // Route to provider
      if (request.stream) {
        if (modelConfig.provider === 'anthropic') {
          const upstream = await proxyAnthropicStream(request, apiKey, modelConfig, (inTok, outTok, cachedTok, cacheWriteTok, options) => {
            recordUsage(tokenPayload, request.model, inTok, outTok, cachedTok, cacheWriteTok, chatSessionId, internalUsage, 0, options, requestedModelForCredit ?? request.model)
          }, c.req.raw.signal)
          return capture?.wrapStream(upstream, 'openai-chat') || upstream
        } else {
          const upstream = await proxyOpenAIStream(request, apiKey, modelConfig, isByokOpenRouter ? undefined : (inTok, outTok, cachedTok, reasoningTok, cacheWriteTok, options) => {
            recordUsage(tokenPayload, request.model, inTok, outTok, cachedTok, cacheWriteTok, chatSessionId, internalUsage, reasoningTok, options, requestedModelForCredit ?? request.model)
          }, c.req.raw.signal)
          return capture?.wrapStream(upstream, 'openai-chat') || upstream
        }
      } else {
        let result: any
        if (modelConfig.provider === 'anthropic') {
          result = await proxyAnthropicNonStream(request, apiKey, modelConfig, c.req.raw.signal)
        } else {
          result = await proxyOpenAINonStream(request, apiKey, modelConfig, c.req.raw.signal)
        }

        const usage = result.usage || {}
        const promptUsage = splitOpenAIPromptUsage(usage)
        const completionUsage = splitOpenAICompletionUsage(usage)
        if (!isByokOpenRouter) {
          recordUsage(
            tokenPayload,
            request.model,
            promptUsage.inputTokens,
            completionUsage.outputTokens,
            promptUsage.cachedInputTokens,
            promptUsage.cacheWriteTokens,
            chatSessionId,
            internalUsage,
            completionUsage.reasoningTokens,
            undefined,
            requestedModelForCredit ?? request.model,
          )
        }

        capture?.recordResponse({
          status: 200,
          body: result,
          format: 'json',
          usage: {
            inputTokens: usage.prompt_tokens ?? usage.input_tokens,
            outputTokens: result.usage ? completionUsage.outputTokens : undefined,
            cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens,
            reasoningTokens: result.usage ? completionUsage.reasoningTokens : undefined,
          },
        })
        return c.json(result)
      }
    } catch (error: any) {
      capture?.finish({ errorType: 'proxy_error' })

      // Relay a provider 4xx as that 4xx, capped and normalised; 500 only for
      // what really is a server fault. See buildProxyErrorResponse.
      const failure = buildProxyErrorResponse(error)
      return c.json(failure.body, failure.status as any)
    }
  })

  // =========================================================================
  // POST /ai/v1/responses - OpenAI Responses API proxy (pass-through)
  //
  // pi-ai routes reasoning models (gpt-5.4-mini etc.) through the Responses
  // API which supports reasoning_effort + tools. This endpoint resolves the
  // model alias, swaps in the real model name, and forwards the full body
  // to OpenAI's /v1/responses endpoint.
  // =========================================================================
  router.post('/ai/v1/responses', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Read the body and resolve the requested model (incl. `auto`) before the
    // cloud-forwarding branch below (see chat/completions).
    const body = await c.req.json()
    // The name the caller asked for, before it is resolved (SHO-572): Shogo
    // credit reads this, never the id that replaced it.
    const requestedModelForCredit: string | null = body?.model ?? null
    if (body?.model) {
      body.model = (await resolveRequestModel(body.model, tokenPayload.workspaceId, resolveUsageMemberId(tokenPayload))).resolvedModel
    }

    // Server tokens: forced model, no stream, clamped output (SHO-725).
    const policyDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'responses', body)
    if (policyDenied) return policyDenied

    // When a Shogo Cloud key is configured, forward to the cloud — the local
    // instance has no OpenAI key and the cloud resolves the model id. Mirrors
    // the chat-completions / anthropic-messages cloud paths; required for GPT
    // reasoning (Responses API) to work in cloud-proxy mode.
    if (isShogoCloudForwarding()) {
      try {
        const denied = await enforceModelAccess(c, tokenPayload, body?.model)
        if (denied) return denied
        console.log(`[AI Proxy] Forwarding Responses API to Shogo Cloud: ${body?.model} (stream: ${!!body?.stream})`)
        return await forwardResponsesToCloud(c, body, c.req.raw.signal, tokenPayload)
      } catch (error: any) {
        console.error('[AI Proxy] Cloud forwarding error (responses):', error.message)
        return c.json({ error: { message: `Cloud proxy error: ${error.message}`, type: 'server_error', code: 'cloud_proxy_error' } }, 502)
      }
    }

    // Internal, non-billable completions skip the balance preflight (see
    // chat/completions for the credit-ledger FK rationale).
    const internalUsage = resolveInternalUsage(c, tokenPayload)

    if (!isLocalDev && !internalUsage && !(await isTurnInFlight(c, tokenPayload))) {
      const accessDenied = await enforceSpendAndRate(c, tokenPayload)
      if (accessDenied) return accessDenied
      const balanceCheck = await billingService.checkUsageBalance(
        tokenPayload.workspaceId,
        0.001,
        resolveUsageMemberId(tokenPayload),
        { shogoCredit: 'hoshi', shogoCreditModel: requestedModelForCredit ?? body?.model },
      )
      if (!balanceCheck.ok) {
        const { code, message, status } = billingService.usageLimitErrorPayload(balanceCheck.reason, {
          shogoCreditUsd: balanceCheck.shogoCreditUsd,
        })
        const usageLimit = await buildUsageLimitInfo(tokenPayload.workspaceId, {
          userId: tokenPayload.userId,
          source: 'ai-proxy',
        })
        return c.json(
          { error: { message, type: 'billing_error', code, ...usageLimit } },
          status
        )
      }
    }

    let capture: Awaited<ReturnType<typeof beginCapture>> = null
    try {
      const requestedModel = body.model
      if (!requestedModel) {
        return c.json({ error: { message: 'model is required', type: 'invalid_request_error' } }, 400)
      }
      const chatSessionId = c.req.header('x-chat-session-id') || null

      // `auto` / `basic` / `advanced` were resolved above; `requestedModel` is
      // already the concrete id.
      const resolvedModel = requestedModel
      const modelConfig = resolveModel(resolvedModel)
      if (!modelConfig) {
        return c.json({ error: { message: `Model '${requestedModel}' is not supported.`, type: 'invalid_request_error' } }, 400)
      }

      const modelEntry = getMergedModelEntrySync(resolvedModel)
      if (isLiveModel(resolvedModel) || modelEntry?.kind === 'live') {
        return c.json(
          {
            error: {
              message: `Model '${requestedModel}' is a Live Sessions model. Use /ai/v1/live/sessions instead of the Responses API.`,
              type: 'invalid_request_error',
              code: 'model_not_supported_on_endpoint',
            },
          },
          400,
        )
      }

      // This handler only forwards to OpenAI; another provider's model would be
      // sent there with that provider's key.
      if (modelConfig.provider !== 'openai') {
        return c.json(
          {
            error: {
              message: `Model '${requestedModel}' (provider '${modelConfig.provider}') is not supported on the Responses API. Use /ai/v1/chat/completions or /ai/anthropic/v1/messages.`,
              type: 'invalid_request_error',
              code: 'model_not_supported_on_endpoint',
            },
          },
          400,
        )
      }

      const responsesDenied = await enforceModelAccess(c, tokenPayload, resolvedModel)
      if (responsesDenied) return responsesDenied

      const apiKey = getProviderApiKey(modelConfig.provider)
      if (!apiKey) {
        return c.json({ error: { message: `Provider '${modelConfig.provider}' is not configured.`, type: 'server_error' } }, 503)
      }

      const isStream = !!body.stream
      console.log(`[AI Proxy] Responses API: ${tokenPayload.projectId} → ${modelConfig.provider}/${modelConfig.apiModel} (stream: ${isStream})`)

      capture = await beginCapture({
        tokenPayload,
        endpoint: 'responses',
        requestBody: body,
        requestedModel,
        resolvedModel: modelConfig.apiModel,
        provider: modelConfig.provider,
        stream: isStream,
        chatSessionId,
        internal: Boolean(internalUsage),
        client: c.req.header('x-shogo-client'),
        requestHeaders: c.req.raw.headers,
      })

      const forwardBody = { ...body, model: modelConfig.apiModel, safety_identifier: openaiSafetyIdentifier(tokenPayload) }
      delete forwardBody.user

      if (!isStream) {
        const response = await fetch('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
          },
          body: JSON.stringify(forwardBody),
          signal: c.req.raw.signal,
        })

        if (!response.ok) {
          const errorText = await response.text()
          console.error(`[AI Proxy] Responses API error (${response.status}): ${errorText.slice(0, 300)}`)
          return new Response(errorText, { status: relayStatusForProviderError(response.status), headers: { 'Content-Type': 'application/json' } })
        }

        const result = await response.json() as any
        if (result.usage) {
          const usage = result.usage
          const totalInput = usage.input_tokens || 0
          const cachedInput =
            usage.input_tokens_details?.cached_tokens ??
            usage.prompt_cache_hit_tokens ??
            0
          recordUsage(
            tokenPayload,
            requestedModel,
            usage.prompt_cache_miss_tokens ?? Math.max(0, totalInput - cachedInput),
            usage.output_tokens || 0,
            cachedInput,
            0,
            chatSessionId,
            internalUsage,
            usage.output_tokens_details?.reasoning_tokens ||
              usage.completion_tokens_details?.reasoning_tokens ||
              0,
            undefined,
            requestedModelForCredit ?? requestedModel,
          )
        }
        capture?.recordResponse({
          status: 200,
          body: result,
          format: 'json',
          usage: {
            inputTokens: result.usage?.input_tokens,
            outputTokens: result.usage?.output_tokens,
            cachedInputTokens: result.usage?.input_tokens_details?.cached_tokens,
            reasoningTokens: result.usage?.output_tokens_details?.reasoning_tokens ??
              result.usage?.completion_tokens_details?.reasoning_tokens,
          },
        })
        return c.json(result)
      }

      // SSE pass-through with usage extraction
      const decoder = new TextDecoder()
      let inputTokens = 0
      let outputTokens = 0
      let cachedInputTokens = 0
      let sseBuffer = ''

      const meter = createStreamUsageMeter((usage, outcome, usageEstimated) => {
        recordUsage(
          tokenPayload,
          requestedModel,
          usage.inputTokens,
          usage.outputTokens,
          usage.cachedInputTokens,
          usage.cacheWriteTokens,
          chatSessionId,
          internalUsage,
          usage.reasoningTokens,
          streamRecordOptions(outcome, usageEstimated),
          requestedModelForCredit ?? requestedModel,
        )
      }, { estimatedInputTokens: estimateTokensFromChars(JSON.stringify(forwardBody).length) })

      const transformStream = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk)
          sseBuffer += decoder.decode(chunk, { stream: true })
          const lines = sseBuffer.split('\n')
          sseBuffer = lines.pop() || ''
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const data = line.slice(6).trim()
            if (data === '[DONE]') continue
            try {
              const parsed = JSON.parse(data)
              if (typeof parsed.type === 'string' && parsed.type.endsWith('.delta') && typeof parsed.delta === 'string') {
                meter.noteOutputChars(parsed.delta.length)
              }
              if (parsed.type === 'response.completed' && parsed.response?.usage) {
                const usage = parsed.response.usage
                const totalInput = usage.input_tokens || 0
                cachedInputTokens =
                  usage.input_tokens_details?.cached_tokens ??
                  usage.prompt_cache_hit_tokens ??
                  0
                inputTokens =
                  usage.prompt_cache_miss_tokens ??
                  Math.max(0, totalInput - cachedInputTokens)
                outputTokens = usage.output_tokens || 0
                meter.note({ inputTokens, outputTokens, cachedInputTokens })
              }
            } catch {}
          }
        },
        flush() {
          meter.settle('complete')
        },
      })

      const streamedResponse = await proxySseWithEarlyHeaders(
        (upstreamSignal) => fetch('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
          },
          body: JSON.stringify(forwardBody),
          signal: upstreamSignal,
        }),
        {
          providerLabel: 'openai-responses',
          dialect: 'openai',
          // The wire shape of the frames we write is OpenAI's, but the upstream
          // ends on `response.completed` / `response.incomplete` / `response.failed`
          // — not `[DONE]` — so the truncation guard needs the Responses dialect
          // or every finished GPT-5.x turn is flagged truncated (SHO-644).
          terminal: 'openai-responses',
          signal: c.req.raw.signal,
          headers: {
            'X-Proxy-Provider': modelConfig.provider,
            'X-Proxy-Model': modelConfig.apiModel,
          },
          transform: (upstreamBody) => upstreamBody.pipeThrough(transformStream),
          onStreamEnd: (outcome) => meter.settle(outcome),
          onUpstreamError: async (response) => {
            const errorText = await response.text()
            console.error(`[AI Proxy] Responses API error (${response.status}): ${errorText.slice(0, 300)}`)
            return new Response(errorText, { status: relayStatusForProviderError(response.status), headers: { 'Content-Type': 'application/json' } })
          },
        },
      )
      return capture?.wrapStream(streamedResponse, 'openai-responses') || streamedResponse
    } catch (error: any) {
      capture?.finish({ errorType: 'proxy_error' })
      console.error('[AI Proxy] Responses API error:', error.message)
      return c.json({ error: { message: error.message || 'Internal proxy error', type: 'server_error' } }, 500)
    }
  })

  // =========================================================================
  // GET /ai/v1/models - List available models
  // =========================================================================
  // Reflects the same admin-curated, workspace-visible set the chat picker
  // uses (`resolveVisibleModelsForWorkspace`) rather than the full static
  // catalog — a model an admin hasn't enabled (or a workspace has hidden)
  // won't be listed here, even though the static catalog fallback still
  // covers a fresh/unseeded instance. See `services/visible-models.service.ts`.
  router.get('/ai/v1/models', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        {
          error: {
            message: 'Invalid or missing proxy token.',
            type: 'authentication_error',
            code: 'invalid_api_key',
          },
        },
        401
      )
    }

    const created = Math.floor(Date.now() / 1000)
    const visible = await resolveVisibleModelsForWorkspace(tokenPayload.workspaceId, { includeLive: true })

    // A listed model must be one this plan can actually run, not just one whose
    // provider is reachable. Without this a caller (the agent runtime, a tool
    // such as `project_configure`) happily picks a model the chat routes would
    // silently swap for Auto at request time (SHO-145) — better to report it
    // `available:false` here so the tool refuses it up front with
    // `model_unavailable`.
    //
    // One entitlement resolution per request, and only for a model that needs
    // it: `hasAdvancedModelAccess` is workspace-wide, so it is memoised here
    // rather than consulted once per model id.
    //
    // The promise is what gets memoised, not its result. The list below is built
    // with `Promise.all`, so every model starts its accessibility check before
    // the first lookup settles; assigning the resolved value (`??= await …`)
    // therefore left `advancedAccess` undefined for all of them and issued one
    // query per model — 13 per `GET /v1/models`, ~5,900 s/day of DB time.
    let advancedAccess: boolean | undefined
    let advancedAccessLookup: Promise<boolean> | undefined
    const resolveAdvancedAccess = (): Promise<boolean> => {
      if (advancedAccess !== undefined) return Promise.resolve(advancedAccess)
      advancedAccessLookup ??= billingService.hasAdvancedModelAccess(tokenPayload.workspaceId).then(
        (granted) => {
          advancedAccess = granted
          return granted
        },
        (error) => {
          advancedAccessLookup = undefined
          throw error
        },
      )
      return advancedAccessLookup
    }
    const isAccessible = (id: string): Promise<boolean> =>
      isModelAccessibleForWorkspace(tokenPayload.workspaceId, id, {
        advancedAccess,
        resolveAdvancedAccess,
      })

    const models = [
      ...(await Promise.all(visible.catalogModels.map(async (entry) => ({
        id: entry.id,
        object: 'model',
        created,
        owned_by: entry.provider,
        display_name: entry.displayName,
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(typeof entry.usdPerMinute === 'number' ? { usd_per_minute: entry.usdPerMinute } : {}),
        // Indicate if the provider is actually configured
        available: isModelProviderConfigured(entry.provider) && (await isAccessible(entry.id)),
      })))),
      ...(await Promise.all(visible.openrouterModels.map(async (entry) => ({
        id: entry.id,
        object: 'model',
        created,
        owned_by: 'openrouter',
        display_name: entry.displayName,
        available: isModelProviderConfigured('openrouter') && (await isAccessible(entry.id)),
      })))),
    ]

    return c.json({
      object: 'list',
      data: models,
    })
  })

  // =========================================================================
  // POST /ai/proxy/tokens - Generate a proxy token for a project
  // =========================================================================
  // `/api/ai/` is a public prefix (the proxy authenticates its own tokens), so
  // this route checks the session itself: a token bills the project's
  // workspace, so minting one needs a signed-in person who can edit the
  // project, the token carries that person, and it lives at most a day.
  router.post('/ai/proxy/tokens', async (c) => {
    try {
      const authUserId = (c.get('auth') as { userId?: string } | undefined)?.userId
      if (!authUserId) {
        return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
      }

      const body = await c.req.json().catch(() => ({}))
      const { projectId, workspaceId, expiryHours } = body ?? {}

      if (!projectId || !workspaceId || typeof projectId !== 'string' || typeof workspaceId !== 'string') {
        return c.json(
          { error: { code: 'invalid_request', message: 'projectId and workspaceId are required' } },
          400
        )
      }
      if (
        expiryHours !== undefined &&
        (typeof expiryHours !== 'number' || !Number.isFinite(expiryHours) || expiryHours <= 0 || expiryHours > MAX_MINTED_TOKEN_HOURS)
      ) {
        return c.json(
          { error: { code: 'invalid_request', message: `expiryHours must be a number between 0 and ${MAX_MINTED_TOKEN_HOURS}` } },
          400
        )
      }

      const decision = await authorize(c, 'project:update', { projectId })
      if (!decision.ok) return denialResponse(c, decision)

      // Validate project exists and belongs to workspace
      const project = await prisma.project.findFirst({
        where: { id: projectId, workspaceId },
        select: { id: true, name: true },
      })

      if (!project) {
        return c.json(
          { error: { code: 'not_found', message: 'Project not found in workspace' } },
          404
        )
      }

      // Generate token
      const expiryMs = expiryHours
        ? expiryHours * 60 * 60 * 1000
        : undefined // Default: 24 hours

      const token = await generateProxyToken(projectId, workspaceId, authUserId, expiryMs)

      return c.json({
        token,
        projectId,
        workspaceId,
        expiresIn: expiryHours ? `${expiryHours}h` : '24h',
      })
    } catch (error: any) {
      console.error('[AI Proxy] Token generation error:', error)
      return c.json(
        { error: { code: 'token_error', message: error.message || 'Failed to generate token' } },
        500
      )
    }
  })

  // =========================================================================
  // Anthropic-Native Pass-Through Endpoints
  // =========================================================================
  // These endpoints accept requests in Anthropic's native API format and
  // forward them directly to api.anthropic.com. This allows the agent-runtime
  // to use the proxy via ANTHROPIC_BASE_URL without any format conversion.
  //
  // Auth: The proxy token is sent via the `x-api-key` header (same header
  // used for ANTHROPIC_API_KEY).

  /**
   * Validate Anthropic-style auth (x-api-key header contains proxy token).
   * Accepts:
   *   - Shogo API keys (`shogo_sk_*`),
   *   - per-project runtime tokens (`rt_v1_*`), and
   *   - signed project-scoped proxy JWTs.
   */
  async function validateAnthropicAuth(c: any): Promise<ProxyTokenPayload | null> {
    const payload = await validateAnthropicAuthImpl(c)
    if (payload) await stampActingUser(c, payload)
    touchRuntimeFor(payload)
    return payload
  }

  async function validateAnthropicAuthImpl(c: any): Promise<ProxyTokenPayload | null> {
    const apiKey = c.req.header('x-api-key')
    if (!apiKey) {
      return null
    }

    if (apiKey.startsWith('shogo_sk_')) {
      const deviceAppVersion = c.req.header('X-Shogo-Device-App-Version')
      const resolved = await resolveApiKey(
        apiKey,
        deviceAppVersion ? { deviceAppVersion } : undefined,
      )
      if (!resolved) return null
      // Same trust gate as the OpenAI-compatible path (SHO-416).
      const hold = await getSignupTrustHold(resolved.userId)
      if (hold) throw new SignupTrustHoldError(hold)
      const payload: ProxyTokenPayload = {
        projectId: 'api-key',
        workspaceId: resolved.workspaceId,
        userId: resolved.userId,
        type: 'ai-proxy',
        authKind: 'api-key',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }
      await stampHostedUsageAttribution(c, payload, resolved)
      return payload
    }

    if (apiKey.startsWith('rt_v1_')) {
      const rt = await resolveRuntimeToken(apiKey)
      return rt ? { ...rt, authKind: 'runtime' } : null
    }

    const jwt = await verifyProxyToken(apiKey)
    return jwt ? { ...jwt, authKind: 'proxy-jwt' } : null
  }

  /**
   * POST /ai/anthropic/v1/messages - Anthropic Messages API pass-through
   *
   * The agent-runtime sets ANTHROPIC_BASE_URL to our proxy and sends requests
   * here. We validate the proxy token (sent as x-api-key), then forward the
   * request to the real Anthropic API with our server-side API key.
   */
  router.post('/ai/anthropic/v1/messages', async (c) => {
    // Authenticate via x-api-key (proxy token)
    const tokenPayload = await validateAnthropicAuth(c)
    if (!tokenPayload) {
      return c.json(
        { type: 'error', error: { type: 'authentication_error', message: 'Invalid or missing proxy token in x-api-key header.' } },
        401
      )
    }

    // Read the body once, before either branch: the model the caller asked for
    // lives in it, the server-token policy rewrites it, and the preflight needs
    // it to decide whether Shogo credit (Hoshi-only) can pay for the call. Hono
    // caches the body, so every later read is the same bytes.
    let body = await c.req.text()
    let parsed: any = {}
    let parsedOk = false
    try { parsed = JSON.parse(body); parsedOk = true } catch { /* cloud reports malformed bodies */ }

    // Server tokens: forced model, no stream, clamped output (SHO-725). Before
    // the cloud branch, so the forwarded body is the policy's body too.
    const policyDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'anthropic.messages', parsed)
    if (policyDenied) return policyDenied
    if (parsedOk) body = JSON.stringify(parsed)

    const requestModel = parsed.model || 'advanced'

    // When Shogo Cloud key is configured, forward everything to the cloud
    if (isShogoCloudForwarding()) {
      try {
        // Same allowlist check as the local path below, using the same model
        // resolution, before the request leaves this machine.
        const forwardedModel: string | undefined = parsed.model
        const { resolvedModel: forwardedResolved, isLocal: forwardedIsLocal } = await resolveRequestModel(forwardedModel || 'advanced', tokenPayload.workspaceId, resolveUsageMemberId(tokenPayload))
        if (!forwardedIsLocal) {
          const forwardedDenied = await enforceModelAccess(c, tokenPayload, forwardedResolved)
          if (forwardedDenied) return forwardedDenied
        }
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(c.req.header())) {
          if (value) headers[key] = value as string
        }
        // Send the concrete id: a cloud that has not shipped `auto` yet would
        // 400 on it, and `basic`/`advanced` resolve the same way there.
        if (parsed.model && parsed.model !== forwardedResolved) {
          parsed.model = forwardedResolved
          body = JSON.stringify(parsed)
        }
        console.log(`[AI Proxy] Forwarding Anthropic to Shogo Cloud: ${parsed.model || 'unknown'} (stream: ${!!parsed.stream})`)
        return await forwardAnthropicToCloud(c, body, headers, c.req.raw.signal, tokenPayload)
      } catch (error: any) {
        console.error('[AI Proxy] Cloud forwarding error:', error.message)
        return c.json({ type: 'error', error: { type: 'api_error', message: `Cloud proxy error: ${error.message}` } }, 502)
      }
    }

    // Internal, non-billable completions skip the balance preflight (see
    // chat/completions for the credit-ledger FK rationale).
    const internalUsage = resolveInternalUsage(c, tokenPayload)

    // Pre-check usage balance (skip in local dev and for internal usage). An
    // already-admitted chat turn still in flight is never re-gated mid-message.
    if (!isLocalDev && !internalUsage && !(await isTurnInFlight(c, tokenPayload))) {
      const accessDenied = await enforceSpendAndRate(c, tokenPayload)
      if (accessDenied) return accessDenied
      const balanceCheck = await billingService.checkUsageBalance(
        tokenPayload.workspaceId,
        0.001,
        resolveUsageMemberId(tokenPayload),
        { shogoCredit: 'hoshi', shogoCreditModel: requestModel },
      )
      if (!balanceCheck.ok) {
        const { code, message, status } = billingService.usageLimitErrorPayload(balanceCheck.reason, {
          shogoCreditUsd: balanceCheck.shogoCreditUsd,
        })
        const usageLimit = await buildUsageLimitInfo(tokenPayload.workspaceId, {
          userId: tokenPayload.userId,
          source: 'ai-proxy',
        })
        return c.json(
          { type: 'error', error: { type: 'billing_error', code, message, ...usageLimit } },
          status
        )
      }
    }

    let capture: Awaited<ReturnType<typeof beginCapture>> = null
    try {
      const isStream = !!parsed.stream
      const chatSessionId = c.req.header('x-chat-session-id') || null

      const { resolvedModel, isLocal } = await resolveRequestModel(requestModel, tokenPayload.workspaceId, resolveUsageMemberId(tokenPayload))
      console.log(`[AI Proxy] Anthropic pass-through: ${tokenPayload.projectId} → ${resolvedModel} (local: ${isLocal}, stream: ${isStream})`)
      const resolvedModelConfig = resolveModel(resolvedModel)

      // Enforce the acting person's model grant (see chat/completions for rationale).
      if (!isLocal) {
        const anthropicDenied = await enforceModelAccess(c, tokenPayload, resolvedModel)
        if (anthropicDenied) return anthropicDenied
      }

      // Enforce model tier: free/basic users can only use economy-tier models.
      // Internal, non-billable completions and the free personal-companion
      // runtime bypass tier gating (see chat/completions for rationale).
      if (!isLocal && !isLocalDev && !internalUsage && tokenPayload.projectId !== 'workspace') {
        const tier = resolveModelTier(resolvedModel)
        if (tier !== 'economy') {
          const hasAdvanced = await billingService.hasAdvancedModelAccess(tokenPayload.workspaceId)
          if (!hasAdvanced) {
            return c.json(
              { type: 'error', error: { type: 'billing_error', message: `Model '${resolvedModel}' requires a Business (or higher) subscription. Free and Basic plan users can use economy-tier models (e.g. claude-haiku-4-5, gpt-5.4-nano).` } },
              403
            )
          }
        }
      }

      capture = await beginCapture({
        tokenPayload,
        endpoint: 'anthropic.messages',
        requestBody: parsed,
        requestedModel: requestModel,
        resolvedModel: resolvedModelConfig?.apiModel || resolvedModel,
        provider: isLocal ? 'local' : resolvedModelConfig?.provider || 'anthropic',
        stream: isStream,
        chatSessionId,
        internal: Boolean(internalUsage),
        client: c.req.header('x-shogo-client'),
        requestHeaders: c.req.raw.headers,
      })

      // ── Local LLM routing: convert Anthropic → OpenAI format ──
      if (isLocal) {
        const localBase = process.env.LOCAL_LLM_BASE_URL!.replace(/\/$/, '')
        const openaiMessages = convertAnthropicRequestToOpenAIMessages(parsed)
        const openaiBody: any = {
          model: resolvedModel,
          messages: openaiMessages,
          stream: isStream,
        }
        if (parsed.max_tokens) openaiBody.max_tokens = parsed.max_tokens
        if (parsed.temperature !== undefined) openaiBody.temperature = parsed.temperature
        if (parsed.tools) {
          openaiBody.tools = parsed.tools.map((t: any) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.input_schema },
          }))
        }

        const response = await fetch(`${localBase}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(openaiBody),
          signal: c.req.raw.signal,
        })
        if (!response.ok) {
          const errorText = await response.text()
          logUpstreamError('Local LLM', response.status, resolvedModel, errorText)
          capture?.recordResponse({ status: response.status, body: { error: errorText }, format: 'json', errorType: 'upstream_error' })
          return c.json(
            { type: 'error', error: { type: 'api_error', message: `Local LLM error (${response.status}): ${errorText}` } },
            response.status as any
          )
        }

        if (isStream) {
          const anthropicStream = convertOpenAIStreamToAnthropicStream(response.body!, resolvedModel)
          const streamedResponse = new Response(anthropicStream, {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'X-Proxy-Provider': 'local',
              'X-Proxy-Model': resolvedModel,
            },
          })
          return capture?.wrapStream(streamedResponse, 'anthropic') || streamedResponse
        } else {
          const openaiResult = await response.json() as any
          const anthropicResult = convertOpenAIResponseToAnthropic(openaiResult, resolvedModel)
          capture?.recordResponse({
            status: 200,
            body: anthropicResult,
            format: 'json',
            usage: {
              inputTokens: openaiResult.usage?.prompt_tokens,
              outputTokens: openaiResult.usage?.completion_tokens,
              cachedInputTokens: openaiResult.usage?.prompt_tokens_details?.cached_tokens,
              reasoningTokens: openaiResult.usage?.completion_tokens_details?.reasoning_tokens,
            },
          })
          return c.json(anthropicResult)
        }
      }

      // ── Cloud routing: OpenAI models (convert Anthropic → OpenAI format) ──
      if (resolvedModelConfig && resolvedModelConfig.provider === 'openai') {
        const openaiApiKey = getNativeProviderApiKeySync('openai')
        if (!openaiApiKey) {
          capture?.recordResponse({
            status: 503,
            body: { error: 'OpenAI provider is not configured' },
            format: 'json',
            errorType: 'provider_not_configured',
          })
          return c.json(
            { type: 'error', error: { type: 'api_error', message: 'OpenAI provider is not configured on this server.' } },
            503
          )
        }

        const openaiMessages = convertAnthropicRequestToOpenAIMessages(parsed)
        const openaiBody: any = {
          model: resolvedModel,
          messages: openaiMessages,
          stream: isStream,
          safety_identifier: openaiSafetyIdentifier(tokenPayload),
        }
        if (isStream) {
          // Without this OpenAI never reports usage, so the whole call went
          // unrecorded even when it completed (SHO-599).
          openaiBody.stream_options = { include_usage: true }
        }
        if (parsed.max_tokens) openaiBody.max_completion_tokens = parsed.max_tokens
        if (parsed.temperature !== undefined) openaiBody.temperature = parsed.temperature
        if (parsed.tools) {
          openaiBody.tools = parsed.tools.map((t: any) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.input_schema },
          }))
        }

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${openaiApiKey}`,
          },
          body: JSON.stringify(openaiBody),
          signal: c.req.raw.signal,
        })
        if (!response.ok) {
          const errorText = await response.text()
          logUpstreamError('OpenAI', response.status, resolvedModel, errorText)
          capture?.recordResponse({ status: response.status, body: { error: errorText }, format: 'json', errorType: 'upstream_error' })
          if (isProviderCredentialRejection(response.status)) {
            return c.json(providerCredentialRejectionBody('openai', response.status), relayStatusForProviderError(response.status) as any)
          }
          return c.json(
            { type: 'error', error: { type: 'api_error', message: `OpenAI error (${response.status}): ${errorText}` } },
            relayStatusForProviderError(response.status) as any
          )
        }

        if (isStream) {
          const meter = createStreamUsageMeter((usage, outcome, usageEstimated) => {
            recordUsage(
              tokenPayload,
              resolvedModel,
              usage.inputTokens,
              usage.outputTokens,
              usage.cachedInputTokens,
              usage.cacheWriteTokens,
              chatSessionId,
              internalUsage,
              usage.reasoningTokens,
              streamRecordOptions(outcome, usageEstimated),
              requestModel,
            )
          }, { estimatedInputTokens: estimateTokensFromChars(JSON.stringify(openaiBody).length) })
          const anthropicStream = withStreamEnd(
            convertOpenAIStreamToAnthropicStream(
              response.body!,
              resolvedModel,
              (usage) => meter.note(usage),
              (chars) => meter.noteOutputChars(chars),
            ),
            (outcome) => meter.settle(outcome),
          )
          const streamedResponse = new Response(anthropicStream, {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'X-Proxy-Provider': 'openai',
              'X-Proxy-Model': resolvedModel,
            },
          })
          return capture?.wrapStream(streamedResponse, 'anthropic') || streamedResponse
        } else {
          const openaiResult = await response.json() as any
          const oaiPrompt = splitOpenAIPromptUsage(openaiResult.usage)
          const oaiCompletion = splitOpenAICompletionUsage(openaiResult.usage)
          // `resolvedModel` is what ran; `requestModel` is what the user asked
          // for, and only that can look like Hoshi behind a public alias —
          // Shogo credit reads the asked-for name (SHO-572).
          recordUsage(tokenPayload, resolvedModel, oaiPrompt.inputTokens, oaiCompletion.outputTokens, oaiPrompt.cachedInputTokens, oaiPrompt.cacheWriteTokens, chatSessionId, internalUsage, oaiCompletion.reasoningTokens, undefined, requestModel)
          const anthropicResult = convertOpenAIResponseToAnthropic(openaiResult, resolvedModel)
          capture?.recordResponse({
            status: 200,
            body: anthropicResult,
            format: 'json',
            usage: {
              inputTokens: oaiPrompt.inputTokens,
              outputTokens: openaiResult.usage ? oaiCompletion.outputTokens : undefined,
              cachedInputTokens: oaiPrompt.cachedInputTokens,
              reasoningTokens: openaiResult.usage ? oaiCompletion.reasoningTokens : undefined,
            },
          })
          return c.json(anthropicResult)
        }
      }

      // ── Cloud routing: forward to Anthropic API ──
      const anthropicApiKey = process.env.ANTHROPIC_API_KEY
      if (!anthropicApiKey) {
        capture?.recordResponse({
          status: 503,
          body: { error: 'Anthropic provider is not configured' },
          format: 'json',
          errorType: 'provider_not_configured',
        })
        return c.json(
          { type: 'error', error: { type: 'api_error', message: 'Anthropic provider is not configured on this server.' } },
          503
        )
      }

      // Replace the model name with the resolved upstream name before
      // forwarding. DB-defined models are addressed by an opaque id (a UUID),
      // and Anthropic 404s on that id — so prefer the resolved `apiModel`
      // (e.g. `claude-opus-4-8`). Falls back to `resolvedModel` when the id
      // isn't catalog-resolvable, preserving the prior behavior for everything
      // already addressed by a real Anthropic model name.
      parsed.model = resolvedModelConfig?.apiModel ?? resolvedModel

      // Rewrite the thinking config to the adaptive shape when the resolved
      // upstream model requires it. DB models reach pi-ai as an opaque UUID, so
      // it can't detect adaptive thinking and emits the legacy budget-based
      // `thinking.type: "enabled"` block, which Opus 4.6+/Sonnet 4.6 reject.
      normalizeThinkingForModel(parsed, parsed.model)

      // Split system prompt at CACHE_BOUNDARY so Anthropic can cache the stable
      // prefix independently. The agent-runtime embeds <|CACHE_BOUNDARY|> between
      // the stable and dynamic zones of the system prompt.
      splitSystemBlocksForCaching(parsed)

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-api-key': anthropicApiKey,
      }
      for (const [key, value] of Object.entries(c.req.header())) {
        if (key.toLowerCase().startsWith('anthropic-') && value) {
          headers[key] = value as string
        }
      }
      if (!headers['anthropic-version']) {
        headers['anthropic-version'] = '2023-06-01'
      }

      // The runtime changes `system` and `tools` mid-conversation, which makes
      // Claude 5.x reject the thinking blocks it replays. Lose those blocks
      // rather than the turn.
      tolerateThinkingPrefixMismatch(parsed, headers, parsed.model)
      const logDroppedThinking = (message: unknown) => {
        const dropped = countPrefixMismatchDrops(message)
        if (dropped > 0) {
          console.warn(
            `[AI Proxy] Anthropic dropped ${dropped} thinking block(s) after a prefix change (model=${parsed.model}, session=${chatSessionId ?? 'none'})`,
          )
        }
      }

      const forwardBody = JSON.stringify(parsed)

      if (!isStream) {
        const response = await fetchAnthropicWithRetry(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            headers,
            body: forwardBody,
            signal: c.req.raw.signal,
          },
          { label: 'anthropic', signal: c.req.raw.signal },
        )

        if (!response.ok) {
          const errorBody = await response.text()
          logUpstreamError('Anthropic', response.status, parsed.model, errorBody)
          capture?.recordResponse({ status: response.status, body: { error: errorBody }, format: 'json', errorType: 'upstream_error' })
          // A rejected credential is answered in OUR words, never the
          // provider's: `invalid x-api-key` names a key the caller never sent
          // and reaches a signed-in person as "your session has expired"
          // (SHO-742 §C).
          if (isProviderCredentialRejection(response.status)) {
            return new Response(JSON.stringify(providerCredentialRejectionBody('anthropic', response.status)), {
              status: relayStatusForProviderError(response.status),
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return new Response(errorBody, {
            status: relayStatusForProviderError(response.status),
            headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json' },
          })
        }

        const responseBody = await response.json() as any
        logDroppedThinking(responseBody)
        const inTok = responseBody.usage?.input_tokens || 0
        const cacheWriteTok = responseBody.usage?.cache_creation_input_tokens || 0
        const cachedTok = responseBody.usage?.cache_read_input_tokens || 0
        const outTok = responseBody.usage?.output_tokens || 0
        recordUsage(tokenPayload, resolvedModel, inTok, outTok, cachedTok, cacheWriteTok, chatSessionId, internalUsage, 0, undefined, requestModel)
        capture?.recordResponse({
          status: 200,
          body: responseBody,
          format: 'json',
          usage: {
            inputTokens: inTok,
            outputTokens: outTok,
            cachedInputTokens: cachedTok,
            cacheWriteTokens: cacheWriteTok,
          },
        })
        return c.json(responseBody)
      }

      // Streaming: pass through with token tracking
      const responseHeaders: Record<string, string> = {
        'X-Proxy-Provider': 'anthropic',
        'X-Proxy-Project': tokenPayload.projectId,
      }

      let streamInputTokens = 0
      let streamCachedInputTokens = 0
      let streamCacheWriteTokens = 0
      let streamOutputTokens = 0
      const sseDecoder = new TextDecoder()
      let sseBuffer = ''

      const meter = createStreamUsageMeter((usage, outcome, usageEstimated) => {
        recordUsage(
          tokenPayload,
          resolvedModel,
          usage.inputTokens,
          usage.outputTokens,
          usage.cachedInputTokens,
          usage.cacheWriteTokens,
          chatSessionId,
          internalUsage,
          usage.reasoningTokens,
          streamRecordOptions(outcome, usageEstimated),
          requestModel,
        )
      }, { estimatedInputTokens: estimateTokensFromChars(forwardBody.length) })

      const tokenTrackingTransform = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk)
          sseBuffer += sseDecoder.decode(chunk, { stream: true })
          const lines = sseBuffer.split('\n')
          sseBuffer = lines.pop() || ''
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue
            const data = line.slice(6).trim()
            if (data === '[DONE]') continue
            try {
              const event = JSON.parse(data)
              const outputChars = streamedCharsFromAnthropicEvent(event)
              if (outputChars) meter.noteOutputChars(outputChars)
              if (event.type === 'message_start') logDroppedThinking(event.message)
              if (event.type === 'message_start' && event.message?.usage) {
                const usage = event.message.usage
                streamInputTokens = usage.input_tokens || 0
                streamCacheWriteTokens = usage.cache_creation_input_tokens || 0
                streamCachedInputTokens = usage.cache_read_input_tokens || 0
                meter.note({
                  inputTokens: streamInputTokens,
                  cachedInputTokens: streamCachedInputTokens,
                  cacheWriteTokens: streamCacheWriteTokens,
                })
              }
              if (event.type === 'message_delta' && event.usage) {
                streamOutputTokens = event.usage.output_tokens || 0
                meter.note({ outputTokens: streamOutputTokens })
              }
            } catch {}
          }
        },
        flush() {
          meter.settle('complete')
        },
      })

      // Keepalive + mid-stream error visibility come from the shared wrapper,
      // and the headers go out inside the grace window so a slow first byte
      // (a huge context writing a whole file) is not cut off by the edge.
      const streamedResponse = await proxySseWithEarlyHeaders(
        (upstreamSignal) => fetchAnthropicWithRetry(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            headers,
            body: forwardBody,
            signal: upstreamSignal,
          },
          { label: 'anthropic', signal: upstreamSignal },
        ),
        {
          providerLabel: 'anthropic',
          dialect: 'anthropic',
          signal: c.req.raw.signal,
          headers: responseHeaders,
          transform: (upstreamBody) => upstreamBody.pipeThrough(tokenTrackingTransform),
          onStreamEnd: (outcome) => meter.settle(outcome),
          onUpstreamError: async (response) => {
            const errorBody = await response.text()
            logUpstreamError('Anthropic', response.status, parsed.model, errorBody)
            capture?.recordResponse({ status: response.status, body: { error: errorBody }, format: 'json', errorType: 'upstream_error' })
            // Same rule as the non-streaming branch: a refused credential is
            // ours to explain, not the provider's to mislabel (SHO-742 §C).
            if (isProviderCredentialRejection(response.status)) {
              return new Response(JSON.stringify(providerCredentialRejectionBody('anthropic', response.status)), {
                status: relayStatusForProviderError(response.status),
                headers: { 'Content-Type': 'application/json' },
              })
            }
            return new Response(errorBody, {
              status: relayStatusForProviderError(response.status),
              headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json' },
            })
          },
        },
      )
      return capture?.wrapStream(streamedResponse, 'anthropic') || streamedResponse
    } catch (error: any) {
      // Client cancelled — surface 499 silently, don't log as a server error.
      if (error?.name === 'AbortError') {
        return new Response(null, { status: 499 })
      }
      capture?.finish({ errorType: 'proxy_error' })
      console.error('[AI Proxy] Anthropic pass-through error:', error.message)
      return c.json(
        { type: 'error', error: { type: 'api_error', message: error.message || 'Proxy error' } },
        500
      )
    }
  })

  /**
   * POST /ai/anthropic/v1/messages/count_tokens - Token counting pass-through
   */
  router.post('/ai/anthropic/v1/messages/count_tokens', async (c) => {
    const tokenPayload = await validateAnthropicAuth(c)
    if (!tokenPayload) {
      return c.json(
        { type: 'error', error: { type: 'authentication_error', message: 'Invalid proxy token.' } },
        401
      )
    }

    // Forward to Shogo Cloud when configured
    if (isShogoCloudForwarding()) {
      const cloudUrl = getShogoCloudUrl()
      const body = await c.req.text()
      const response = await fetchAnthropicWithRetry(
        `${cloudUrl}/api/ai/anthropic/v1/messages/count_tokens`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.SHOGO_API_KEY!,
            'anthropic-version': c.req.header('anthropic-version') || '2023-06-01',
            'x-shogo-client': 'desktop',
          },
          body,
          signal: c.req.raw.signal,
        },
        { label: 'shogo-cloud', signal: c.req.raw.signal },
      )
      // Self-heal on revoked / superseded device key.
      if (response.status === 401) {
        void wipeCloudKeyIfRejected('AI proxy count_tokens got 401 from Shogo Cloud')
      }
      const responseBody = await response.text()
      return new Response(responseBody, {
        status: response.status,
        headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json' },
      })
    }

    const anthropicApiKey = process.env.ANTHROPIC_API_KEY
    if (!anthropicApiKey) {
      return c.json(
        { type: 'error', error: { type: 'api_error', message: 'Anthropic not configured.' } },
        503
      )
    }

    const body = await c.req.text()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': anthropicApiKey,
      'anthropic-version': c.req.header('anthropic-version') || '2023-06-01',
    }

    const response = await fetchAnthropicWithRetry(
      'https://api.anthropic.com/v1/messages/count_tokens',
      {
        method: 'POST',
        headers,
        body,
        signal: c.req.raw.signal,
      },
      { label: 'anthropic', signal: c.req.raw.signal },
    )

    const responseBody = await response.text()
    return new Response(responseBody, {
      status: relayStatusForProviderError(response.status),
      headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json' },
    })
  })

  /**
   * GET /ai/anthropic/v1/models - Models listing pass-through
   */
  router.get('/ai/anthropic/v1/models', async (c) => {
    const tokenPayload = await validateAnthropicAuth(c)
    if (!tokenPayload) {
      return c.json(
        { type: 'error', error: { type: 'authentication_error', message: 'Invalid proxy token.' } },
        401
      )
    }

    const anthropicApiKey = process.env.ANTHROPIC_API_KEY
    if (!anthropicApiKey) {
      return c.json(
        { type: 'error', error: { type: 'api_error', message: 'Anthropic not configured.' } },
        503
      )
    }

    const response = await fetch('https://api.anthropic.com/v1/models', {
      headers: {
        'x-api-key': anthropicApiKey,
        'anthropic-version': c.req.header('anthropic-version') || '2023-06-01',
      },
      signal: c.req.raw.signal,
    })

    const responseBody = await response.text()
    return new Response(responseBody, {
      status: relayStatusForProviderError(response.status),
      headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json' },
    })
  })

  // =========================================================================
  // Image Generation Endpoints
  // =========================================================================

  /**
   * POST /ai/v1/images/generations - Text-to-image generation proxy
   *
   * Routes to OpenAI DALL-E, Google Imagen, or a local provider based on the
   * requested model. Always returns base64 JSON regardless of provider.
   */
  router.post('/ai/v1/images/generations', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // The price is checked (and reserved) inside the try below, once it is
    // known — see `authorizeMediaSpend`.
    // Media spends are user-billed surfaces; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'images.generations')
    if (systemDenied) return systemDenied

    const internalUsage = resolveInternalUsage(c, tokenPayload)

    let capture: Awaited<ReturnType<typeof beginCapture>> = null
    let hold: MediaSpendHold | null = null
    try {
      const body = await c.req.json() as {
        prompt: string
        model?: string
        size?: string
        quality?: string
        n?: number
        response_format?: string
        /** Model-specific documented fields (see list_media_models). */
        options?: Record<string, unknown>
      }

      if (!body.prompt) {
        return c.json(
          { error: { message: 'prompt is required', type: 'invalid_request_error', code: 'missing_prompt' } },
          400
        )
      }

      // dall-e-3 is retired (OpenAI, 2026-09) — "The model 'dall-e-3' does
      // not exist." Higgsfield's SOUL V2 is the default; without a Higgsfield
      // key the route falls back to gpt-image-2.5-flare.
      const model = body.model || defaultImageModel()
      const imageModel = resolveImageModel(model)
      if (!imageModel) {
        return c.json(
          { error: { message: `Image model '${model}' is not supported.`, type: 'invalid_request_error', code: 'model_not_found' } },
          400
        )
      }

      const apiKey = getImageProviderApiKey(imageModel.provider)
      if (!apiKey) {
        return c.json(
          { error: { message: `Image provider '${imageModel.provider}' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } },
          503
        )
      }

      console.log(`[AI Proxy] 🎨 Image generation: ${tokenPayload.projectId} → ${imageModel.provider}/${imageModel.apiModel}`)

      capture = await beginCapture({
        tokenPayload,
        endpoint: 'images.generations',
        requestBody: body,
        requestedModel: model,
        resolvedModel: imageModel.apiModel,
        provider: imageModel.provider,
        stream: false,
        chatSessionId: c.req.header('x-chat-session-id') || null,
        client: c.req.header('x-shogo-client'),
        requestHeaders: c.req.raw.headers,
      })

      const signal = c.req.raw.signal
      // One hold per request, priced before the first provider call:
      // Higgsfield quotes its own price inside the generator (the `authorize`
      // callback runs between that estimate and the submit), the others are
      // priced from the catalog here.
      const holdId = `img_${randomUUID()}`
      let result: ImageGenerationResponse
      let billed = false
      if (imageModel.provider === 'openai') {
        const estimate = calculateImageUsageCost(imageModel.entry?.id ?? model, body.quality || 'standard', body.size || '1024x1024')
        const auth = await authorizeMediaSpend(
          c, tokenPayload, estimate.billedUsd * (body.n || 1), holdId, MEDIA_HOLD_TTL_SYNC_SECONDS, 'image', internalUsage,
        )
        if (!auth.ok) return auth.response
        hold = auth.hold
        result = await generateImageOpenAI(apiKey, imageModel.apiModel, body, openaiSafetyIdentifier(tokenPayload), signal)
      } else if (imageModel.provider === 'google') {
        const estimate = calculateImageUsageCost(imageModel.entry?.id ?? model, body.quality || 'standard', body.size || '1024x1024')
        const auth = await authorizeMediaSpend(
          c, tokenPayload, estimate.billedUsd * (body.n || 1), holdId, MEDIA_HOLD_TTL_SYNC_SECONDS, 'image', internalUsage,
        )
        if (!auth.ok) return auth.response
        hold = auth.hold
        result = await generateImageGoogle(apiKey, imageModel.apiModel, body, signal)
      } else if (imageModel.provider === 'local') {
        result = await generateImageLocal(imageModel.apiModel, body, signal)
      } else if (imageModel.provider === 'higgsfield' && imageModel.entry) {
        const generated = await generateImageHiggsfield(apiKey, imageModel.entry, body, signal, async (charge) => {
          const auth = await authorizeMediaSpend(
            c, tokenPayload, charge.billedUsd, holdId, MEDIA_HOLD_TTL_SYNC_SECONDS, 'image', internalUsage,
          )
          if (!auth.ok) throw new MediaSpendDenied(auth.response)
          hold = auth.hold
        })
        result = generated.result
        recordHiggsfieldImageUsage(
          tokenPayload,
          imageModel.entry,
          generated.charge,
          body.n || 1,
          c.req.header('x-chat-session-id') || null,
        )
        billed = true
      } else {
        return c.json(
          { error: { message: `Unsupported image provider: ${imageModel.provider}`, type: 'server_error', code: 'unsupported_provider' } },
          500
        )
      }

      if (!billed) {
        recordImageUsage(
          tokenPayload,
          imageModel.entry?.id ?? model,
          body.quality || 'standard',
          body.size || '1024x1024',
          body.n || 1,
          c.req.header('x-chat-session-id') || null,
        )
      }

      capture?.recordResponse({ status: 200, body: result, format: 'json' })
      // `model` is the catalog id that actually ran: a retired id forwarded by a
      // caller is reported as the model that replaced it.
      return c.json({ ...result, model: imageModel.entry?.id ?? model })
    } catch (error: any) {
      capture?.finish({ errorType: 'generation_error' })
      if (error instanceof MediaSpendDenied) return error.response
      console.error('[AI Proxy] Image generation error:', error.message)
      const statusCode = mediaErrorStatus(error) || 500
      return c.json(
        { error: { message: error.message || 'Image generation failed', type: 'server_error', code: mediaErrorCode(error, 'generation_error') } },
        statusCode
      )
    } finally {
      await releaseMediaSpendHold(hold)
    }
  })

  /**
   * POST /ai/v1/images/edits - Image editing proxy (reference images + prompt)
   *
   * Accepts multipart/form-data with one or more `image` files and a prompt.
   * GPT image models go to OpenAI's /v1/images/edits; Higgsfield models upload
   * the references and send them on whichever endpoint documents a reference
   * field. The number of images is checked against the model's catalog
   * `capabilities`.
   */
  router.post('/ai/v1/images/edits', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // The price is checked (and reserved) inside the try below, once it is
    // known — see `authorizeMediaSpend`.
    // Media spends are user-billed surfaces; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'images.edits')
    if (systemDenied) return systemDenied

    const internalUsage = resolveInternalUsage(c, tokenPayload)

    let capture: Awaited<ReturnType<typeof beginCapture>> = null
    let hold: MediaSpendHold | null = null
    try {
      const formData = await c.req.formData()
      const prompt = formData.get('prompt') as string
      const imageFiles = formData.getAll('image').filter((v): v is File => typeof v !== 'string')
      const model = (formData.get('model') as string) || 'gpt-image-2.5-flare'
      const size = (formData.get('size') as string) || '1024x1024'
      const n = parseInt((formData.get('n') as string) || '1', 10)
      const quality = (formData.get('quality') as string) || 'standard'
      const rawOptions = formData.get('options')
      let options: Record<string, unknown> | undefined
      if (typeof rawOptions === 'string' && rawOptions.trim().length > 0) {
        try {
          const parsed = JSON.parse(rawOptions)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
          options = parsed as Record<string, unknown>
        } catch {
          return c.json(
            { error: { message: 'options must be a JSON object of model-specific fields.', type: 'invalid_request_error', code: 'invalid_options' } },
            400
          )
        }
      }

      if (!prompt) {
        return c.json(
          { error: { message: 'prompt is required', type: 'invalid_request_error', code: 'missing_prompt' } },
          400
        )
      }
      if (imageFiles.length === 0) {
        return c.json(
          { error: { message: 'image file is required for edits', type: 'invalid_request_error', code: 'missing_image' } },
          400
        )
      }

      const imageModel = resolveImageModel(model)
      if (!imageModel) {
        return c.json(
          { error: { message: `Image model '${model}' is not supported.`, type: 'invalid_request_error', code: 'model_not_found' } },
          400
        )
      }
      const maxRefs = imageModel.entry?.capabilities.imageToImage ? imageModel.entry.capabilities.maxReferenceImages : 0
      if (maxRefs === 0 || (imageModel.provider !== 'openai' && imageModel.provider !== 'higgsfield')) {
        return c.json(
          { error: { message: `Image model '${model}' does not accept reference images. Call list_media_models to find one that does.`, type: 'invalid_request_error', code: 'reference_images_unsupported' } },
          400
        )
      }
      if (imageFiles.length > maxRefs) {
        return c.json(
          { error: { message: `Image model '${model}' accepts at most ${maxRefs} reference image(s); got ${imageFiles.length}.`, type: 'invalid_request_error', code: 'too_many_reference_images' } },
          400
        )
      }

      const apiKey = getImageProviderApiKey(imageModel.provider)
      if (!apiKey) {
        return c.json(
          { error: { message: `Image provider '${imageModel.provider}' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } },
          503
        )
      }

      console.log(`[AI Proxy] 🎨 Image edit: ${tokenPayload.projectId} → ${imageModel.provider}/${imageModel.apiModel} (${imageFiles.length} reference image(s))`)

      const imageDataUris = await Promise.all(imageFiles.map(async (file) => {
        const bytes = Buffer.from(await file.arrayBuffer())
        return `data:${file.type || 'image/png'};base64,${bytes.toString('base64')}`
      }))
      capture = await beginCapture({
        tokenPayload,
        endpoint: 'images.edits',
        requestBody: { prompt, model, size, n, quality, images: imageDataUris },
        requestedModel: model,
        resolvedModel: imageModel.apiModel,
        provider: imageModel.provider,
        stream: false,
        chatSessionId: c.req.header('x-chat-session-id') || null,
        client: c.req.header('x-shogo-client'),
        requestHeaders: c.req.raw.headers,
      })

      let result: ImageGenerationResponse
      let billed = false
      const holdId = `img_${randomUUID()}`
      if (imageModel.provider === 'higgsfield') {
        const generated = await generateImageHiggsfield(
          apiKey,
          imageModel.entry!,
          { prompt, size, quality, n, referenceImages: imageDataUris, options },
          c.req.raw.signal,
          async (charge) => {
            const auth = await authorizeMediaSpend(
              c, tokenPayload, charge.billedUsd, holdId, MEDIA_HOLD_TTL_SYNC_SECONDS, 'image edit', internalUsage,
            )
            if (!auth.ok) throw new MediaSpendDenied(auth.response)
            hold = auth.hold
          },
        )
        result = generated.result
        recordHiggsfieldImageUsage(
          tokenPayload,
          imageModel.entry!,
          generated.charge,
          n,
          c.req.header('x-chat-session-id') || null,
        )
        billed = true
      } else {
        // gpt-image models reject `response_format` (400 unknown_parameter)
        // and use different size tokens, same as the generations path above.
        const editModel = imageModel.apiModel
        const estimate = calculateImageUsageCost(imageModel.entry?.id ?? model, quality, size)
        const auth = await authorizeMediaSpend(
          c, tokenPayload, estimate.billedUsd * n, holdId, MEDIA_HOLD_TTL_SYNC_SECONDS, 'image edit', internalUsage,
        )
        if (!auth.ok) return auth.response
        hold = auth.hold
        const forwardForm = new FormData()
        if (imageFiles.length === 1) {
          forwardForm.append('image', imageFiles[0])
        } else {
          for (const file of imageFiles) forwardForm.append('image[]', file)
        }
        forwardForm.append('prompt', prompt)
        forwardForm.append('model', editModel)
        forwardForm.append('size', normalizeSizeForModel(editModel, size))
        forwardForm.append('n', String(n))
        const editQuality = normalizeQualityForModel(editModel, quality)
        if (editQuality) forwardForm.append('quality', editQuality)
        if (!editModel.startsWith('gpt-image')) forwardForm.append('response_format', 'b64_json')
        forwardForm.append('safety_identifier', openaiSafetyIdentifier(tokenPayload))

        const response = await fetch('https://api.openai.com/v1/images/edits', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${apiKey}` },
          body: forwardForm,
          signal: c.req.raw.signal,
        })

        if (!response.ok) {
          const errorText = await response.text()
          throw new Error(`OpenAI image edit error (${response.status}): ${errorText}`)
        }

        result = await response.json() as ImageGenerationResponse
      }

      if (!billed) {
        recordImageUsage(tokenPayload, imageModel.entry?.id ?? model, quality, size, n, c.req.header('x-chat-session-id') || null)
      }

      capture?.recordResponse({ status: 200, body: result, format: 'json' })
      return c.json({ ...result, model: imageModel.entry?.id ?? imageModel.apiModel })
    } catch (error: any) {
      capture?.finish({ errorType: 'edit_error' })
      if (error instanceof MediaSpendDenied) return error.response
      console.error('[AI Proxy] Image edit error:', error.message)
      const statusCode = mediaErrorStatus(error) || 500
      return c.json(
        { error: { message: error.message || 'Image edit failed', type: 'server_error', code: mediaErrorCode(error, 'edit_error') } },
        statusCode
      )
    } finally {
      await releaseMediaSpendHold(hold)
    }
  })

  /**
   * GET /ai/v1/media/models - Image and video models this server can run,
   * with their endpoints, every documented option and a Shogo (marked-up)
   * price. Backs the `list_media_models` tool so agents can pick a model and
   * budget a batch before generating. Models whose provider has no key are
   * omitted. `?model=` narrows to one model, `?kind=image|video` to one kind.
   */
  router.get('/ai/v1/media/models', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }
    const kind = c.req.query('kind')
    if (kind !== undefined && kind !== 'image' && kind !== 'video' && kind !== 'music') {
      return c.json(
        { error: { message: "kind must be 'image', 'video' or 'music'.", type: 'invalid_request_error', code: 'invalid_kind' } },
        400
      )
    }
    return c.json(await listMediaModels(c.req.raw.signal, {
      model: c.req.query('model'),
      kind,
      // Free workspaces can generate images but not video: video models stay
      // listed (so the agent can explain the upgrade) marked unavailable.
      paidPlan: await billingService.hasPaidSubscription(tokenPayload.workspaceId),
    }))
  })

  /**
   * GET /ai/v1/media/presets - Genjutsu Restyle style presets (id, name,
   * preview). Restyle requires one of these ids as `preset_id`; they are
   * fetched live because the catalog changes.
   */
  router.get('/ai/v1/media/presets', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }
    const apiKey = getImageProviderApiKey('higgsfield')
    if (!apiKey) {
      return c.json(
        { error: { message: "Media provider 'higgsfield' is not configured on this server.", type: 'server_error', code: 'provider_not_configured' } },
        503
      )
    }
    try {
      return c.json({ presets: await higgsfieldPresets(apiKey, c.req.raw.signal) })
    } catch (error: any) {
      console.error('[AI Proxy] Preset listing error:', error.message)
      return c.json(
        { error: { message: error.message || 'Listing presets failed', type: 'server_error', code: mediaErrorCode(error, 'presets_error') } },
        mediaErrorStatus(error) || 502
      )
    }
  })

  /**
   * POST /ai/v1/media/estimate - What a generation would cost, without
   * generating it. Free (Higgsfield's `/estimate` is free), and never creates a
   * job or a charge. Agents and the live tests use this to budget before
   * spending.
   */
  router.post('/ai/v1/media/estimate', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }
    const invalid = (message: string, code: string) =>
      c.json({ error: { message, type: 'invalid_request_error', code } }, 400)
    try {
      const body = await c.req.json() as {
        model?: string
        kind?: 'image' | 'video'
        duration?: number
        resolution?: string
        aspect_ratio?: string
        size?: string
        quality?: string
        prompt?: string
        audio?: boolean
        /** Reference media, so a reference-to-video call is quoted on its own endpoint. */
        reference_images?: string[]
        reference_audio_urls?: string[]
        source_video_url?: string
        source_duration_seconds?: number
        preset_id?: string
        options?: Record<string, unknown>
      }
      const videoEntry = body.kind !== 'image' && body.model ? getVideoModelEntry(body.model) : undefined
      const imageEntry = body.kind !== 'video' && body.model ? resolveImageModel(body.model)?.entry : undefined
      if (!body.model) return invalid('model is required', 'missing_model')
      if (!videoEntry && !imageEntry) return invalid(`Unknown or retired model '${body.model}'.`, 'model_not_found')

      if (videoEntry) {
        const apiKey = getImageProviderApiKey(videoEntry.provider)
        if (!apiKey) {
          return c.json({ error: { message: `Video provider '${videoEntry.provider}' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } }, 503)
        }
        const duration = body.duration ?? videoEntry.defaultDuration
        if (videoEntry.durations.length > 0 && !videoEntry.durations.includes(duration)) {
          return invalid(
            `${videoEntry.displayName} supports durations ${describeDurationMenu(videoEntry.durations)} seconds; got ${duration}.`,
            'invalid_duration',
          )
        }
        if (videoEntry.sourceVideo) {
          // Genjutsu quotes a prose rate card rather than a `usd` figure, so
          // price it from the vendor's per-second table times the clip length.
          const seconds = body.source_duration_seconds
          if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
            return invalid(
              `${videoEntry.displayName} is billed per source second: pass source_duration_seconds (the clip's length).`,
              'missing_source_duration',
            )
          }
          const resolution = body.resolution ?? videoEntry.defaultResolution ?? '720p'
          const billedSeconds = Math.min(seconds, videoEntry.maxSourceSeconds ?? 30)
          const charge = calculateGenjutsuUsageCost(videoEntry.usdPerSecondByResolution, resolution, billedSeconds)
          if (!charge) {
            return invalid(`Cannot price ${videoEntry.displayName} at ${resolution}.`, 'estimate_unavailable')
          }
          return c.json({
            model: videoEntry.id,
            provider: 'higgsfield',
            unit: 'second',
            duration: billedSeconds,
            resolution,
            raw_usd: roundUsd(charge.rawUsd),
            usd: roundUsd(charge.billedUsd),
            source: 'rate_card',
          })
        }
        // The vendor's schema requires a prompt even to quote a price; its
        // content does not change the number.
        const request = buildHiggsfieldVideoRequest(videoEntry, {
          prompt: body.prompt || 'a product rotating on a table, studio light',
          duration,
          resolution: body.resolution,
          aspectRatio: body.aspect_ratio,
          audio: body.audio,
          referenceUrls: body.reference_images,
          referenceAudioUrls: body.reference_audio_urls,
          options: body.options,
        })
        const estimate = await higgsfieldEstimate(apiKey, request.endpoint, request.input, c.req.raw.signal, { entry: videoEntry })
        const charge = higgsfieldCharge(estimate.rawUsd)
        if (!charge) {
          return c.json({ error: { message: 'Higgsfield returned no price for this request.', type: 'server_error', code: 'estimate_unavailable' } }, 503)
        }
        return c.json({ model: videoEntry.id, provider: 'higgsfield', unit: 'clip', duration, raw_usd: roundUsd(charge.rawUsd), usd: roundUsd(charge.billedUsd), credits: estimate.credits, source: estimate.source ?? 'estimate' })
      }

      const entry = imageEntry!
      const apiKey = getImageProviderApiKey(entry.provider)
      if (!apiKey) {
        return c.json({ error: { message: `Image provider '${entry.provider}' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } }, 503)
      }
      if (entry.provider === 'higgsfield') {
        const request = buildHiggsfieldImageRequest(entry, {
          prompt: 'a product photo',
          size: body.size,
          quality: body.quality,
          options: body.options,
        })
        const estimate = await higgsfieldEstimate(apiKey, request.endpoint, request.input, c.req.raw.signal, { entry })
        const charge = higgsfieldCharge(estimate.rawUsd)
        if (!charge) {
          return c.json({ error: { message: 'Higgsfield returned no price for this image.', type: 'server_error', code: 'estimate_unavailable' } }, 503)
        }
        return c.json({ model: entry.id, provider: 'higgsfield', unit: 'image', raw_usd: roundUsd(charge.rawUsd), usd: roundUsd(charge.billedUsd), credits: estimate.credits, source: estimate.source ?? 'estimate' })
      }
      const charge = calculateImageUsageCost(entry.id, body.quality || 'standard', body.size || '1024x1024')
      return c.json({ model: entry.id, provider: entry.provider, unit: 'image', raw_usd: roundUsd(charge.rawUsd), usd: roundUsd(charge.billedUsd), source: 'catalog' })
    } catch (error: any) {
      console.error('[AI Proxy] Media estimate error:', error.message)
      return c.json(
        { error: { message: error.message || 'Estimate failed', type: 'server_error', code: mediaErrorCode(error, 'estimate_error') } },
        mediaErrorStatus(error) || 502
      )
    }
  })

  /**
   * POST /ai/v1/media/uploads - Put bytes on the media provider's storage and
   * return the public URL the generation endpoints require. Raw body (not
   * multipart) with the real `Content-Type`; cap is the provider's 200 MiB
   * input limit. Used for Genjutsu source clips, which are too large to base64
   * through the JSON routes.
   */
  router.post('/ai/v1/media/uploads', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Storage spends are user-billed only; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'media.uploads')
    if (systemDenied) return systemDenied
    const apiKey = getImageProviderApiKey('higgsfield')
    if (!apiKey) {
      return c.json(
        { error: { message: "Media provider 'higgsfield' is not configured on this server.", type: 'server_error', code: 'provider_not_configured' } },
        503
      )
    }
    const contentType = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!HIGGSFIELD_UPLOAD_CONTENT_TYPES.has(contentType)) {
      return c.json(
        { error: { message: `Unsupported upload type '${contentType || 'unknown'}'. Use one of: ${[...HIGGSFIELD_UPLOAD_CONTENT_TYPES].join(', ')}.`, type: 'invalid_request_error', code: 'unsupported_content_type' } },
        400
      )
    }
    try {
      // The provider caps input media at 200 MiB; refuse before buffering a
      // larger body, and never let an unbounded upload into memory.
      const MAX_UPLOAD_BYTES = 200 * 1024 * 1024
      const declaredLength = Number(c.req.header('content-length') || 0)
      if (declaredLength > MAX_UPLOAD_BYTES) {
        return c.json(
          { error: { message: `Upload is ${(declaredLength / (1024 * 1024)).toFixed(1)} MB; the limit is 200 MB.`, type: 'invalid_request_error', code: 'upload_too_large' } },
          413
        )
      }
      const bytes = new Uint8Array(await c.req.arrayBuffer())
      if (bytes.byteLength === 0) {
        return c.json({ error: { message: 'Upload body is empty.', type: 'invalid_request_error', code: 'empty_body' } }, 400)
      }
      if (bytes.byteLength > MAX_UPLOAD_BYTES) {
        return c.json(
          { error: { message: `Upload is ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB; the limit is 200 MB.`, type: 'invalid_request_error', code: 'upload_too_large' } },
          413
        )
      }
      const { publicUrl } = await higgsfieldUpload(apiKey, bytes, contentType, c.req.raw.signal)
      return c.json({ url: publicUrl, content_type: contentType, bytes: bytes.byteLength })
    } catch (error: any) {
      console.error('[AI Proxy] Media upload error:', error.message)
      return c.json(
        { error: { message: error.message || 'Upload failed', type: 'server_error', code: mediaErrorCode(error, 'upload_error') } },
        mediaErrorStatus(error) || 502
      )
    }
  })

  // =========================================================================
  // Video Generation Endpoints (Higgsfield)
  // =========================================================================

  /**
   * POST /ai/v1/videos/generations - Submit a video job.
   *
   * Body: `{ prompt, model, duration?, aspect_ratio?, resolution?, audio?,
   * start_image?, end_image?, reference_images?, reference_audio_urls?,
   * source_video_url?, preset_id?, options? }` with images as data URIs (or
   * public URLs) and reference audio as public https URLs. `options` carries
   * model-specific fields (`cfg_scale`, `multi_shots`, `multi_prompt`, `seed`, …)
   * — the proxy validates each against the endpoint's documented schema. Returns
   * `{ id }` right away; poll `GET /ai/v1/videos/:id`. Nothing is charged until
   * the job completes, and a failed / NSFW / canceled job is never charged.
   */
  router.post('/ai/v1/videos/generations', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Media spends are user-billed surfaces; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'videos.generations')
    if (systemDenied) return systemDenied

    const internalUsage = resolveInternalUsage(c, tokenPayload)

    // Video is paid-plan only, checked before any upload, estimate or submit —
    // and during chat turns too: promo credit and turn admission do not unlock
    // it, because a video costs more than any turn's token estimate covers.
    if (!internalUsage) {
      const paidPlanRefusal = await videoRequiresPaidPlanResponse(c, tokenPayload)
      if (paidPlanRefusal) return paidPlanRefusal
    }

    const invalid = (message: string, code: string) =>
      c.json({ error: { message, type: 'invalid_request_error', code } }, 400)

    let hold: MediaSpendHold | null = null
    try {
      const body = await c.req.json() as {
        prompt?: string
        model?: string
        duration?: number
        aspect_ratio?: string
        resolution?: string
        audio?: boolean
        start_image?: string
        end_image?: string
        reference_images?: string[]
        /** Public https URLs of recorded voice tracks (reference-to-video lip-sync). */
        reference_audio_urls?: string[]
        source_video_url?: string
        source_duration_seconds?: number
        preset_id?: string
        genjutsu?: string
        /** Model-specific documented fields (see list_media_models). */
        options?: Record<string, unknown>
        /** Google Omni only: continue from an earlier generate_video job. */
        previous_job_id?: string
      }
      if (body.genjutsu && !GENJUTSU_MODEL_BY_WORKFLOW[body.genjutsu]) {
        return invalid(`genjutsu must be one of ${Object.keys(GENJUTSU_MODEL_BY_WORKFLOW).join(', ')}; got '${body.genjutsu}'.`, 'invalid_genjutsu')
      }
      const modelId = body.model || (body.genjutsu ? GENJUTSU_MODEL_BY_WORKFLOW[body.genjutsu] : defaultVideoModel())
      const entry = getVideoModelEntry(modelId)
      if (!entry) return invalid(`Video model '${modelId}' is not supported. Call list_media_models for the list.`, 'model_not_found')
      if (body.genjutsu && entry.genjutsu !== body.genjutsu) {
        return invalid(
          `${entry.displayName} is not the '${body.genjutsu}' workflow${entry.genjutsu ? ` (it is '${entry.genjutsu}')` : ''}.`,
          'genjutsu_model_mismatch',
        )
      }

      const prompt = (body.prompt ?? '').trim()
      // An Omni follow-up turn may carry only `previous_job_id` (an upscale, or
      // an extend driven by `options.task`); everything else needs a prompt.
      if (!prompt && !entry.sourceVideo && !body.previous_job_id) return invalid('prompt is required', 'missing_prompt')

      // A Genjutsu edit's length is the source clip's; everything else has a
      // duration menu the model documents. The list is a range for the newer
      // families (Kling 3.0 documents 3–15 s), so it reads as one number.
      const duration = entry.sourceVideo ? 0 : body.duration ?? entry.defaultDuration
      /** Billed length of a Genjutsu source clip, in seconds. */
      let sourceSeconds: number | undefined
      if (!entry.sourceVideo && !entry.durations.includes(duration)) {
        return invalid(
          `${entry.displayName} supports durations ${describeDurationMenu(entry.durations)} seconds; got ${duration}.`,
          'invalid_duration',
        )
      }
      if (entry.sourceVideo) {
        if (!body.source_video_url) {
          return invalid(`${entry.displayName} edits a clip: pass source_video (a workspace video) or source_video_url.`, 'missing_source_video')
        }
        if (!/^https:\/\//i.test(body.source_video_url)) {
          return invalid('source_video_url must be a public https URL.', 'invalid_source_video')
        }
        if (entry.genjutsu === 'restyle' && !body.preset_id) {
          return invalid('Genjutsu Restyle needs a preset_id from GET /ai/v1/media/presets.', 'missing_preset_id')
        }
        // These workflows are billed per source second, and the vendor quotes
        // no usable number up front, so the length has to come from the caller.
        // Without it we would bill zero — refuse instead.
        const declared = body.source_duration_seconds
        if (typeof declared !== 'number' || !Number.isFinite(declared) || declared <= 0) {
          return invalid(
            `${entry.displayName} is billed per source second: pass source_duration_seconds (the clip's length).`,
            'missing_source_duration',
          )
        }
        const minSeconds = entry.minSourceSeconds ?? 4
        if (declared < minSeconds) {
          return invalid(`The source clip is ${declared.toFixed(1)} s; ${entry.displayName} needs at least ${minSeconds} s.`, 'source_too_short')
        }
        // The provider trims anything longer than its max, so bill the trimmed length.
        sourceSeconds = Math.min(declared, entry.maxSourceSeconds ?? 30)
      }
      if (body.end_image !== undefined) {
        const acceptable = typeof body.end_image === 'string'
          && (body.end_image.startsWith('data:image/') || /^https:\/\//i.test(body.end_image))
        if (!acceptable) return invalid('end_image must be an image data URI or an https URL', 'invalid_end_image')
        if (entry.sourceVideo) {
          return invalid(`${entry.displayName} edits a source clip and takes no end_image.`, 'end_image_unsupported')
        }
        if (body.start_image === undefined) {
          return invalid('end_image needs start_image: the clip animates from the first frame to the last.', 'invalid_end_image')
        }
        if (!supportsLastFrame(entry)) {
          const supported = (Object.values(VIDEO_MODEL_CATALOG) as VideoModelEntry[])
            .filter((candidate) => !candidate.sourceVideo && supportsLastFrame(candidate))
            .map((candidate) => candidate.id)
          return invalid(
            `${entry.displayName} takes no last frame. Models that take end_image: ${supported.join(', ')}.`,
            'end_image_unsupported',
          )
        }
      }
      if (body.start_image !== undefined) {
        const acceptable = typeof body.start_image === 'string'
          && (body.start_image.startsWith('data:image/') || /^https:\/\//i.test(body.start_image))
        if (!acceptable) return invalid('start_image must be an image data URI or an https URL', 'invalid_start_image')
        if (!entry.imageToVideoApiModel && !entry.apiModel) return invalid(`${entry.displayName} does not support image-to-video.`, 'image_to_video_unsupported')
      }
      const refs = body.reference_images ?? []
      if (!Array.isArray(refs) || refs.some((r) => typeof r !== 'string' || !(r.startsWith('data:image/') || /^https:\/\//i.test(r)))) {
        return invalid('reference_images must be image data URIs or https URLs', 'invalid_reference_images')
      }
      if (refs.length > entry.maxReferenceImages) {
        return invalid(
          entry.maxReferenceImages === 0
            ? `${entry.displayName} does not accept reference images.`
            : `${entry.displayName} accepts at most ${entry.maxReferenceImages} reference image(s); got ${refs.length}.`,
          entry.maxReferenceImages === 0 ? 'reference_images_unsupported' : 'too_many_reference_images',
        )
      }
      if (entry.sourceVideo && entry.genjutsu !== 'restyle' && refs.length === 0) {
        return invalid(`${entry.displayName} needs at least 1 reference image (the subject to drive or swap in).`, 'missing_reference_images')
      }
      // Reference audio is uploaded by the caller (the tool), so it arrives as
      // public URLs — never a data URI, which would be a 10 MB JSON body.
      const referenceAudio = body.reference_audio_urls ?? []
      if (!Array.isArray(referenceAudio) || referenceAudio.some((url) => typeof url !== 'string' || !/^https:\/\//i.test(url))) {
        return invalid('reference_audio_urls must be public https URLs (upload the files first)', 'invalid_reference_audio')
      }
      if (referenceAudio.length > 0 && entry.maxReferenceAudio === 0) {
        return invalid(
          `${entry.displayName} takes no reference audio — pick a model whose list_media_models entry has max_reference_audio above 0.`,
          'reference_audio_unsupported',
        )
      }
      if (referenceAudio.length > entry.maxReferenceAudio) {
        return invalid(
          `${entry.displayName} accepts at most ${entry.maxReferenceAudio} reference audio clip(s); got ${referenceAudio.length}.`,
          'too_many_reference_audio',
        )
      }

      // ---- Google Gemini Omni ------------------------------------------------
      // One model id: every turn is one Interactions API call, so a generation,
      // an edit, an extension and an "upscale" all come through here.
      // `previous_job_id` continues an earlier clip — with no prompt that is the
      // upscale (a re-render at a higher resolution, the only upscaling Google
      // offers), with a prompt an edit, or an extend when `options.task` asks.
      if (entry.provider === 'google') {
        if (!entry.apiModel) {
          return c.json(
            { error: { message: `${entry.displayName} has no upstream model id.`, type: 'server_error', code: 'provider_not_configured' } },
            503
          )
        }

        let parent: VideoJobRecord | undefined
        const previousJobId = (body.previous_job_id ?? '').trim()
        if (previousJobId) {
          parent = await getVideoJob(previousJobId)
          // Same answer for another workspace's job as for a missing one: a
          // cross-workspace id must not be distinguishable from a stale one.
          if (!parent || parent.workspaceId !== tokenPayload.workspaceId) {
            return c.json(
              { error: { message: `Video job '${previousJobId}' not found.`, type: 'invalid_request_error', code: 'job_not_found' } },
              404
            )
          }
          if (parent.provider !== 'google') {
            return invalid(
              `previous_job_id continues a ${entry.displayName} clip; '${previousJobId}' was made by ${parent.provider}.`,
              'previous_job_unsupported',
            )
          }
          if (!parent.interactionId) {
            return invalid(
              `Video job '${previousJobId}' has no stored interaction to continue — regenerate the draft.`,
              'previous_job_unsupported',
            )
          }
        }

        const requestedTask = typeof body.options?.task === 'string' ? body.options.task : undefined
        if (requestedTask && !(OMNI_TASKS as readonly string[]).includes(requestedTask)) {
          return invalid(`task must be one of ${OMNI_TASKS.join(', ')}; got '${requestedTask}'.`, 'invalid_option')
        }

        const upscale = !!parent && !prompt
        const resolutions = entry.resolutions ?? []
        if (upscale && !body.resolution) {
          return invalid(
            `Upscaling a ${parent!.resolution ?? 'draft'} clip needs resolution "1080p" or "4k".`,
            'invalid_resolution',
          )
        }
        const resolution = body.resolution ?? parent?.resolution ?? entry.defaultResolution ?? '720p'
        if (!resolutions.includes(resolution)) {
          return invalid(`${entry.displayName} renders at ${resolutions.join(', ')}; got '${resolution}'.`, 'invalid_resolution')
        }
        if (upscale && resolutions.indexOf(resolution) <= resolutions.indexOf(parent!.resolution ?? '')) {
          return invalid(
            `Upscaling a ${parent!.resolution ?? 'draft'} clip needs a higher resolution than the draft; got '${resolution}'.`,
            'invalid_resolution',
          )
        }

        const aspectRatio = body.aspect_ratio ?? parent?.aspectRatio ?? '16:9'
        if (!entry.aspectRatios.includes(aspectRatio)) {
          return invalid(`${entry.displayName} renders at ${entry.aspectRatios.join(' or ')}; got '${aspectRatio}'.`, 'invalid_aspect_ratio')
        }

        if (upscale && body.duration !== undefined && body.duration !== parent!.duration) {
          return invalid(
            `An upscale re-renders the draft, so it keeps its ${parent!.duration} s length; duration cannot change.`,
            'invalid_duration',
          )
        }
        const duration = upscale ? parent!.duration : body.duration ?? entry.defaultDuration
        if (!entry.durations.includes(duration)) {
          return invalid(`${entry.displayName} supports durations ${describeDurationMenu(entry.durations)} seconds; got ${duration}.`, 'invalid_duration')
        }
        if (parent && !upscale && parent.duration + duration > OMNI_MAX_TOTAL_SECONDS) {
          return invalid(
            `Extending ${parent.id} (${parent.duration} s) by ${duration} s would make ${parent.duration + duration} s; ` +
              `${entry.displayName} caps a chain of turns at ${OMNI_MAX_TOTAL_SECONDS} s.`,
            'extension_too_long',
          )
        }

        // Everything the clip is given to look at: the two frames, then refs.
        // Order matters — Google reads the first image as the first frame and
        // the second as the last, and only `end_image` makes this an
        // interpolation (a start image plus a reference is a normal reference
        // request, which is why the cap below keys on `end_image` alone).
        const imageRefs = [
          ...(body.start_image ? [body.start_image] : []),
          ...(body.end_image ? [body.end_image] : []),
          ...refs,
        ]
        if (imageRefs.length > OMNI_MAX_IMAGES) {
          return invalid(
            `${entry.displayName} accepts at most ${OMNI_MAX_IMAGES} images per request; got ${imageRefs.length}.`,
            'too_many_images',
          )
        }
        // Google limits first-and-last-frame interpolation to 3–10 s; above that
        // it answers INVALID_ARGUMENT, so refuse it before any hold.
        if (body.end_image && duration > 10) {
          return invalid(
            `A first-and-last-frame clip (start_image + end_image) is limited to 10 s; got ${duration}.`,
            'invalid_duration',
          )
        }

        // Only now, with the request itself known to be well formed: a bad
        // request is a 400 on every stack, key or no key (SHO-383). Refusing it
        // as `provider_not_configured` teaches an agent to go configure a key
        // for a body that would be rejected anyway.
        const apiKey = getImageProviderApiKey('google')
        if (!apiKey) {
          return c.json(
            { error: { message: `Video provider 'google' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } },
            503
          )
        }

        // Reserved before anything goes upstream: the rate card for this
        // resolution × length, plus the parent clip's input tokens on a
        // follow-up turn (Google charges to read it back in).
        const output = calculateGenjutsuUsageCost(entry.usdPerSecondByResolution, resolution, duration)
        if (!output) {
          return invalid(`Cannot price ${entry.displayName} at ${resolution}.`, 'estimate_unavailable')
        }
        const parentInputUsd = parent ? googleVideoInputAllowanceUsd(parent.resolution, parent.duration) : 0
        const charge = parentInputUsd > 0
          ? calculateMarkedUpUsageCost(output.rawUsd + parentInputUsd)
          : output

        const { task: _requestedTask, ...optionFields } = body.options ?? {}
        const task: OmniTask | undefined = upscale
          ? undefined
          : (requestedTask as OmniTask | undefined) ?? (parent ? 'edit' : undefined)
        const images = await Promise.all(imageRefs.map((ref) => omniImageBlock(ref, c.req.raw.signal)))
        const requestBody = buildOmniRequest(
          {
            apiModel: entry.apiModel,
            prompt: upscale ? OMNI_UPSCALE_INSTRUCTION : prompt,
            resolution,
            aspectRatio,
            duration,
            ...(task ? { task } : {}),
            ...(parent?.interactionId ? { previousInteractionId: parent.interactionId } : {}),
            options: optionFields,
          },
          images,
        )

        const id = `vid_${randomUUID()}`
        const auth = await authorizeMediaSpend(
          c, tokenPayload, charge.billedUsd, id, MEDIA_HOLD_TTL_ASYNC_SECONDS, 'video', internalUsage,
        )
        if (!auth.ok) return auth.response
        hold = auth.hold

        const submission = await submitOmni(apiKey, requestBody, c.req.raw.signal)
        if (!submission.id) throw new OmniError('Google accepted the request but returned no interaction id.', 502, '')

        await putVideoJob({
          id,
          provider: 'google',
          workspaceId: tokenPayload.workspaceId,
          projectId: tokenPayload.projectId,
          userId: tokenPayload.userId,
          chatSessionId: c.req.header('x-chat-session-id') || null,
          model: entry.id,
          endpoint: entry.apiModel,
          interactionId: submission.id,
          ...(parent ? { parentJobId: parent.id } : {}),
          priceSource: 'rate_card',
          ...(hold ? { hold } : {}),
          duration,
          audio: true,
          aspectRatio,
          resolution,
          imageToVideo: !!body.start_image,
          createdAt: Date.now(),
        })
        console.log(
          `[AI Proxy] 🎬 Video job ${id}: ${tokenPayload.projectId} → google ${submission.id} ` +
            `(${duration}s ${resolution}${parent ? `, from ${parent.id}` : ''}, $${charge.billedUsd.toFixed(3)})`,
        )

        return c.json({
          id,
          status: 'queued',
          model: entry.id,
          duration,
          audio: true,
          provider: 'google',
          estimated_usd: roundUsd(charge.billedUsd),
          price_source: 'rate_card',
          ...(parent ? { previous_job_id: parent.id } : {}),
        })
      }

      const apiKey = getImageProviderApiKey(entry.provider)
      if (!apiKey) {
        return c.json(
          { error: { message: `Video provider '${entry.provider}' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } },
          503
        )
      }

      const signal = c.req.raw.signal
      const id = `vid_${randomUUID()}`
      const audio = body.audio === true

      // Higgsfield: input media must be public URLs, so data URIs are uploaded
      // first (the API key stays server-side). The price is settled before we
      // submit: a job we cannot price is refused, never run for free.
      const referenceUrls = await Promise.all(refs.map((ref) => higgsfieldEnsurePublicUrl(apiKey, ref, signal)))
      const startImageUrl = body.start_image
        ? await higgsfieldEnsurePublicUrl(apiKey, body.start_image, signal)
        : undefined
      // A last frame is an input image like the first, so it has to be public
      // before the model can be pointed at it.
      const endImageUrl = body.end_image
        ? await higgsfieldEnsurePublicUrl(apiKey, body.end_image, signal)
        : undefined
      const request = buildHiggsfieldVideoRequest(entry, {
        prompt: prompt || undefined,
        duration: entry.sourceVideo ? undefined : duration,
        aspectRatio: body.aspect_ratio,
        resolution: body.resolution,
        audio: body.audio,
        startImageUrl,
        endImageUrl,
        referenceUrls,
        referenceAudioUrls: referenceAudio,
        sourceVideoUrl: body.source_video_url,
        presetId: body.preset_id,
        options: body.options,
      })
      // What the request actually carries, not what was asked for: a model whose
      // audio field is absent reports false even if `audio` was sent.
      const sentResolution = (request.input.resolution as string | undefined) ?? entry.defaultResolution ?? '720p'

      let charge: { rawUsd: number; billedUsd: number } | null
      let credits: number | undefined
      let priceSource: 'estimate' | 'rate_card' = 'estimate'
      if (entry.genjutsu) {
        // Genjutsu answers `/estimate` with a prose rate card, not a `usd`
        // figure, so price it from the vendor's per-second table instead.
        charge = calculateGenjutsuUsageCost(entry.usdPerSecondByResolution, sentResolution, sourceSeconds!)
        if (!charge) {
          return invalid(
            `Cannot price ${entry.displayName} at ${sentResolution}; supported resolutions are ${(entry.resolutions ?? []).join(', ')}.`,
            'estimate_unavailable',
          )
        }
        priceSource = 'rate_card'
      } else {
        let estimate: HiggsfieldEstimate
        try {
          estimate = await higgsfieldEstimate(apiKey, request.endpoint, request.input, signal, { entry })
        } catch (error) {
          // Surface what Higgsfield actually said. Only a transient failure is
          // worth retrying; a model that is priced per token, or a resolution
          // the rate card does not offer, will fail the same way every time.
          const transient =
            error instanceof HiggsfieldError
              ? error.code === 'provider_busy' ||
                error.code === 'server' ||
                error.code === 'timeout' ||
                (error.code === 'unavailable' && (error.status ?? 0) >= 500)
              : true
          const detail = String(
            (error instanceof HiggsfieldError ? error.message : (error as Error)?.message) ??
              'Higgsfield could not be reached',
          ).replace(/\.$/, '')
          return c.json(
            {
              error: {
                message: transient
                  ? `Could not get a price for this video (${detail}). Nothing was submitted or charged; try again.`
                  : `${detail}. Nothing was submitted or charged.`,
                type: 'server_error',
                code: 'estimate_unavailable',
              },
            },
            mediaErrorStatus(error) === 400 ? 400 : 503,
          )
        }
        charge = higgsfieldCharge(estimate.rawUsd)
        credits = estimate.credits
        priceSource = estimate.source ?? 'estimate'
        if (!charge) {
          return c.json(
            { error: { message: 'Higgsfield did not return a price for this request. Nothing was submitted or charged; try again.', type: 'server_error', code: 'estimate_unavailable' } },
            503,
          )
        }
      }

      // The price is settled, so the workspace is checked against it before a
      // single byte goes to the provider. The hold keeps that price reserved
      // until the job completes (or fails) and is billed.
      const auth = await authorizeMediaSpend(
        c, tokenPayload, charge.billedUsd, id, MEDIA_HOLD_TTL_ASYNC_SECONDS, 'video', internalUsage,
      )
      if (!auth.ok) return auth.response
      hold = auth.hold

      const submission = await higgsfieldSubmit(apiKey, request.endpoint, request.input, { idempotencyKey: id, signal })
      const billedDuration = entry.sourceVideo ? sourceSeconds! : duration

      await putVideoJob({
        id,
        provider: 'higgsfield',
        workspaceId: tokenPayload.workspaceId,
        projectId: tokenPayload.projectId,
        userId: tokenPayload.userId,
        chatSessionId: c.req.header('x-chat-session-id') || null,
        model: entry.id,
        endpoint: request.endpoint,
        statusUrl: submission.statusUrl,
        requestId: submission.requestId,
        estimate: { rawUsd: charge.rawUsd, billedUsd: charge.billedUsd, ...(credits !== undefined ? { credits } : {}) },
        priceSource,
        ...(hold ? { hold } : {}),
        duration: billedDuration,
        audio: audio && !!entry.audio,
        aspectRatio: body.aspect_ratio,
        resolution: sentResolution,
        ...(entry.sourceVideo ? { sourceVideo: true } : {}),
        imageToVideo: !!body.start_image,
        createdAt: Date.now(),
      })
      console.log(`[AI Proxy] 🎬 Video job ${id}: ${tokenPayload.projectId} → ${request.endpoint} (${billedDuration}s${audio && entry.audio ? ', audio' : ''}${entry.sourceVideo ? ', source clip' : ''}, $${charge.billedUsd.toFixed(3)})`)

      return c.json({
        id,
        status: 'queued',
        model: entry.id,
        duration: billedDuration,
        audio: audio && !!entry.audio,
        provider: 'higgsfield',
        estimated_usd: roundUsd(charge.billedUsd),
        price_source: priceSource,
      })
    } catch (error: any) {
      console.error('[AI Proxy] Video submit error:', error.message)
      // Nothing was queued: give the reserved price straight back.
      await releaseMediaSpendHold(hold)
      const statusCode = mediaErrorStatus(error) || (error.message?.includes('422') ? 400 : 502)
      return c.json(
        { error: { message: error.message || 'Video submission failed', type: 'server_error', code: mediaErrorCode(error, 'video_submit_error') } },
        statusCode
      )
    }
  })

  /**
   * POST /ai/v1/music/generations - Lyria music generation.
   *
   * Music is not a chat model and does not live on chat completions: Gemini
   * serves Lyria on the Interactions API (`POST /v1beta/interactions`), which
   * renders the audio inline as base64 blocks instead of returning a job to
   * poll. One call, one song, billed flat per song.
   */
  router.post('/ai/v1/music/generations', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Media spends are user-billed surfaces; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'music.generations')
    if (systemDenied) return systemDenied

    const internalUsage = resolveInternalUsage(c, tokenPayload)

    const invalid = (message: string, code: string) =>
      c.json({ error: { message, type: 'invalid_request_error', code } }, 400)

    const apiKey = getNativeProviderApiKeySync('google')
    if (!apiKey) {
      return c.json(
        {
          error: {
            message: 'Music generation needs a Google API key on the server (GOOGLE_API_KEY).',
            type: 'provider_not_configured',
            code: 'provider_not_configured',
          },
        },
        503
      )
    }

    const body = (await c.req.json().catch(() => null)) as {
      prompt?: string
      model?: string
      /** Custom lyrics; Lyria reads them from the prompt, tagged [Verse] / [Chorus] / [Bridge]. */
      lyrics?: string
      instrumental?: boolean
      /** Documented Lyria request fields (see list_media_models), passed through. */
      options?: Record<string, unknown>
    } | null
    if (!body) return invalid('Body must be JSON.', 'invalid_body')

    const modelId = body.model || DEFAULT_MUSIC_MODEL
    const entry = getMusicModelEntry(modelId)
    if (!entry) {
      return invalid(`Music model '${modelId}' is not supported. Call list_media_models for the list.`, 'model_not_found')
    }
    const prompt = (body.prompt ?? '').trim()
    if (!prompt) return invalid('prompt is required', 'missing_prompt')
    const lyrics = typeof body.lyrics === 'string' ? body.lyrics.trim() : ''
    if (lyrics && body.instrumental === true) {
      return invalid('lyrics and instrumental cannot both be set.', 'invalid_body')
    }
    const chatSessionId = c.req.header('x-chat-session-id') || null
    const startedAt = Date.now()
    const charge = calculateMusicUsageCost(entry.usdPerRequest)
    // Price is flat per song, so check it before the (paid) generation starts.
    const holdId = `music_${randomUUID()}`
    const auth = await authorizeMediaSpend(
      c, tokenPayload, charge.billedUsd, holdId, MEDIA_HOLD_TTL_SYNC_SECONDS, 'song', internalUsage,
    )
    if (!auth.ok) return auth.response
    const hold = auth.hold
    try {
      const { interaction, audio, text } = await generateLyriaMusic({
        apiKey,
        apiModel: entry.apiModel,
        prompt,
        ...(lyrics ? { lyrics } : {}),
        ...(body.instrumental === true ? { instrumental: true } : {}),
        ...(body.options ? { options: body.options } : {}),
      })
      if (!audio) {
        return c.json(
          {
            error: {
              message: 'Google returned no audio for this prompt.',
              type: 'server_error',
              code: 'music_empty_response',
            },
          },
          502
        )
      }

      await recordMediaUsage(tokenPayload, {
        kind: 'music',
        model: entry.id,
        rawUsd: charge.rawUsd,
        billedUsd: charge.billedUsd,
        actionType: 'ai_music_generation',
        metadata: { prompt: prompt.slice(0, 500), ...(text ? { hasLyrics: true } : {}) },
      }, chatSessionId)

      return c.json({
        id: interaction.id || `music_${randomUUID()}`,
        object: 'music.generation',
        created: Math.floor(Date.now() / 1000),
        model: entry.id,
        api_model: entry.apiModel,
        elapsed_ms: Date.now() - startedAt,
        audio: { mime_type: audio.mimeType, b64_json: audio.data },
        ...(text ? { text } : {}),
        usd: { raw: charge.rawUsd, billed: charge.billedUsd },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const timedOut = /abort|timeout|timed out/i.test(message)
      console.error('[AI Proxy] Music generation error:', message)
      return c.json(
        {
          error: {
            message: `Music generation failed: ${message}`,
            type: 'server_error',
            code: timedOut ? 'music_timeout' : 'music_generation_failed',
          },
        },
        timedOut ? 504 : 502
      )
    } finally {
      await releaseMediaSpendHold(hold)
    }
  })

  /**
   * GET /ai/v1/videos/:id - Status of a video job. When it has completed,
   * returns the video URL and charges for it, exactly once per job id no
   * matter how many times (or on how many pods) it is polled.
   */
  router.get('/ai/v1/videos/:id', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    const id = c.req.param('id')
    const job = await getVideoJob(id)
    if (!job || job.workspaceId !== tokenPayload.workspaceId) {
      return c.json({ error: { message: `Video job '${id}' not found.`, type: 'invalid_request_error', code: 'job_not_found' } }, 404)
    }
    const entry = getVideoModelEntry(job.model)
    const apiKey = getImageProviderApiKey(entry?.provider ?? job.provider)
    if (!entry || !apiKey) {
      return c.json(
        { error: { message: `Video provider '${job.provider}' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } },
        503
      )
    }

    const base = { id, model: job.model, duration: job.duration, audio: job.audio, created_at: job.createdAt }

    if (job.provider === 'higgsfield') {
      if (!job.statusUrl) {
        await releaseMediaSpendHold(job.hold)
        return c.json({ ...base, status: 'failed', error: 'This job has no status URL — regenerate the clip.' })
      }
      try {
        const status = await higgsfieldStatus(apiKey, job.statusUrl, c.req.raw.signal)
        if (status.status === 'completed') {
          if (!status.videoUrl) {
            await releaseMediaSpendHold(job.hold)
            return c.json({ ...base, status: 'failed', error: 'The provider finished without returning a video.' })
          }
          if (await claimVideoCharge(id)) {
            await recordHiggsfieldVideoUsage(
              tokenPayload,
              job,
              c.req.header('x-chat-session-id') || job.chatSessionId || null,
            )
            // Charged (or folded into the open turn): the reservation is spent.
            await releaseMediaSpendHold(job.hold)
          }
          return c.json({
            ...base,
            status: 'completed',
            video: { url: status.videoUrl, content_type: 'video/mp4' },
          })
        }
        if (status.status === 'failed' || status.status === 'nsfw' || status.status === 'canceled') {
          // Not charged: the provider refunds these, so billing them would overcharge.
          await releaseMediaSpendHold(job.hold)
          const reason = status.error
            ?? (status.status === 'nsfw' ? 'The provider blocked this clip (content policy).' : `The provider ${status.status} the request.`)
          return c.json({ ...base, status: 'failed', error: reason })
        }
        return c.json({ ...base, status: status.status === 'queued' ? 'queued' : 'in_progress' })
      } catch (error: any) {
        const message: string = error.message || 'Video status check failed'
        if (error instanceof HiggsfieldError && (error.code === 'validation' || error.code === 'timeout')) {
          return c.json({ ...base, status: 'failed', error: message })
        }
        console.error(`[AI Proxy] Video status error for ${id}:`, message)
        return c.json({ error: { message, type: 'server_error', code: mediaErrorCode(error, 'video_status_error') } }, mediaErrorStatus(error) || 502)
      }
    }

    if (job.provider === 'google') {
      if (!job.interactionId) {
        await releaseMediaSpendHold(job.hold)
        return c.json({ ...base, status: 'failed', error: 'This job has no interaction to poll — regenerate the clip.' })
      }
      try {
        const interaction = await getOmniInteraction(apiKey, job.interactionId, c.req.raw.signal)
        const status = mapOmniStatus(interaction.status)
        if (status === 'completed') {
          const video = readOmniVideo(interaction)
          if (!video) {
            await releaseMediaSpendHold(job.hold)
            return c.json({ ...base, status: 'failed', error: 'Google finished without returning a video.' })
          }
          if (await claimVideoCharge(id)) {
            await recordGoogleVideoUsage(
              tokenPayload,
              job,
              entry,
              interaction,
              c.req.header('x-chat-session-id') || job.chatSessionId || null,
            )
            await releaseMediaSpendHold(job.hold)
          }
          // The bytes never leave the proxy through the API key: the agent reads
          // them from `/v1/videos/:id/content`, which re-reads the interaction.
          return c.json({
            ...base,
            status: 'completed',
            video: { url: null, content_path: `/v1/videos/${id}/content`, content_type: video.mimeType || 'video/mp4' },
          })
        }
        if (status === 'failed') {
          // Safety blocks, cancellations and errors are not billed.
          await releaseMediaSpendHold(job.hold)
          const reason =
            interaction.error?.message ||
            readOmniText(interaction) ||
            `Google ${interaction.status ?? 'failed'} the request.`
          return c.json({ ...base, status: 'failed', error: reason })
        }
        return c.json({ ...base, status })
      } catch (error: any) {
        const message: string = error.message || 'Video status check failed'
        if (error instanceof OmniError && error.status === 400) {
          return c.json({ ...base, status: 'failed', error: message })
        }
        console.error(`[AI Proxy] Google video status error for ${id}:`, message)
        return c.json(
          { error: { message, type: 'server_error', code: mediaErrorCode(error, 'video_status_error') } },
          mediaErrorStatus(error) || 502,
        )
      }
    }

    return c.json(
      { error: { message: `Video job '${id}' has no provider.`, type: 'server_error', code: 'provider_not_configured' } },
      503
    )
  })

  /**
   * GET /ai/v1/videos/:id/content - the finished clip's bytes.
   *
   * The proxy holds the Google key, so the video is re-read from the
   * interaction and streamed here rather than handed out as a signed URL or a
   * base64 blob. Nothing is cached: every pod serves the same bytes straight
   * from Google, and the key never leaves the server.
   */
  router.get('/ai/v1/videos/:id/content', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    const id = c.req.param('id')
    const job = await getVideoJob(id)
    if (!job || job.workspaceId !== tokenPayload.workspaceId || job.provider !== 'google' || !job.interactionId) {
      return c.json({ error: { message: `Video job '${id}' not found.`, type: 'invalid_request_error', code: 'job_not_found' } }, 404)
    }

    const apiKey = getImageProviderApiKey('google')
    if (!apiKey) {
      return c.json(
        { error: { message: `Video provider 'google' is not configured on this server.`, type: 'server_error', code: 'provider_not_configured' } },
        503
      )
    }

    try {
      const interaction = await getOmniInteraction(apiKey, job.interactionId, c.req.raw.signal)
      const video = readOmniVideo(interaction)
      if (!video) {
        return c.json(
          { error: { message: `Video job '${id}' has no clip yet.`, type: 'invalid_request_error', code: 'video_not_ready' } },
          404
        )
      }

      let bytes: Uint8Array
      if (video.data) {
        bytes = new Uint8Array(Buffer.from(video.data, 'base64'))
      } else if (video.uri) {
        // A `uri` delivery still needs the key, so it is fetched server-side
        // instead of being passed to the caller.
        const download = await fetch(video.uri, {
          headers: { 'x-goog-api-key': apiKey },
          signal: c.req.raw.signal,
        })
        if (!download.ok) {
          return c.json(
            { error: { message: `Could not download the clip (${download.status}).`, type: 'server_error', code: 'video_content_unavailable' } },
            502
          )
        }
        bytes = new Uint8Array(await download.arrayBuffer())
      } else {
        return c.json(
          { error: { message: `Video job '${id}' has no clip yet.`, type: 'invalid_request_error', code: 'video_not_ready' } },
          404
        )
      }

      return c.body(bytes.buffer as ArrayBuffer, 200, {
        'Content-Type': video.mimeType || 'video/mp4',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, max-age=3600',
      })
    } catch (error: any) {
      const message: string = error.message || 'Video download failed'
      console.error(`[AI Proxy] Google video content error for ${id}:`, message)
      return c.json(
        { error: { message, type: 'server_error', code: mediaErrorCode(error, 'video_content_error') } },
        mediaErrorStatus(error) || 502,
      )
    }
  })

  // =========================================================================
  // 3D Endpoints (Tripo3D V3) — generation, post-processing, rigging
  // =========================================================================

  /** Texture quality levels the texture-bearing ops accept. */
  const TRIPO_TEXTURE_QUALITIES = new Set(['fast', 'standard', 'detailed', 'extreme'])
  /** Generation ops resolve `model` through Shogo's catalog; the rest pass a vendor version through. */
  const TRIPO_GENERATION_OPS = new Set<string>(['text_to_model', 'image_to_model', 'multiview_to_model'])
  /** Body keys that are the route's own, not op parameters. */
  const TRIPO_CORE_FIELDS = new Set(['op', 'prompt', 'image', 'images', 'input', 'model'])
  /** JSON upload cap for `POST /ai/v1/3d/files` (Tripo's own image limit). */
  const TRIPO_FILE_MAX_BYTES = 25 * 1024 * 1024

  const tripoOpList = Object.keys(TRIPO_OPS).join(', ')

  /**
   * `input` for a post-process op: a task id, a file token or an https URL
   * forwards untouched; anything else (a data URI or raw base64) is uploaded
   * and replaced by its `file_token`.
   */
  /** A `gen3d_…` job id from this proxy → the vendor task it wraps. */
  async function resolve3dJobRef(
    value: string,
    workspaceId: string,
  ): Promise<string | undefined> {
    if (!value.startsWith('gen3d_')) return undefined
    const job = await get3dJob(value)
    return job && job.workspaceId === workspaceId ? job.taskId : undefined
  }

  async function resolveTripoModelInput(
    apiKey: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<{ input: string } | { error: string; code: string }> {
    if (isTaskId(value) || isFileToken(value) || isHttpsUrl(value)) return { input: value }
    if (!value.startsWith('data:')) {
      return { error: 'input must be a task id, a file_token, an https URL or a data URI', code: 'invalid_input' }
    }
    const { bytes, contentType } = parseDataUri(value)
    try {
      return { input: await tripoUploadFile(apiKey, bytes, contentType, undefined, signal) }
    } catch (err: any) {
      return { error: err.message || 'Upload failed', code: 'upload_failed' }
    }
  }

  /** Same, for a single image (image-to-model, texture style image). */
  async function resolveTripoImageInput(
    apiKey: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<{ input: string } | { error: string; code: string }> {
    if (isFileToken(value) || isHttpsUrl(value)) return { input: value }
    if (!value.startsWith('data:')) {
      return { error: 'image must be an image data URI, a file_token or an https URL', code: 'invalid_image' }
    }
    const { bytes, contentType } = parseDataUri(value)
    if (!/^image\/(png|jpeg|webp)$/.test(contentType)) {
      return { error: 'image data URI must be PNG, JPEG or WebP', code: 'invalid_image' }
    }
    try {
      return { input: await tripoUploadFile(apiKey, bytes, contentType, undefined, signal) }
    } catch (err: any) {
      return { error: err.message || 'Upload failed', code: 'upload_failed' }
    }
  }

  /**
   * GET /ai/v1/3d/models - 3D models this server can run, with capabilities
   * and Shogo (marked-up) price, plus the operations and their credit
   * estimates so a caller can budget before spending. Empty when no Tripo key
   * is configured.
   */
  router.get('/ai/v1/3d/models', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    const configured = !!getNativeProviderApiKeySync('tripo')
    const models = configured
      ? Object.values(TRIPO_MODELS).map((entry) => {
          const text = estimateTripoTaskCost({ op: 'text_to_model', model: entry.id, textureQuality: 'standard' })
          const bare = estimateTripoTaskCost({ op: 'text_to_model', model: entry.id, texture: false })
          return {
            id: entry.id,
            name: entry.name,
            text_to_model: entry.textToModel,
            image_to_model: entry.imageToModel,
            multiview_to_model: true,
            price: {
              unit: 'model',
              usd: roundUsd(text.billedUsd),
              untextured_usd: roundUsd(bare.billedUsd),
            },
          }
        })
      : []

    const operations = configured
      ? (Object.entries(TRIPO_OPS) as Array<[TripoOp, (typeof TRIPO_OPS)[TripoOp]]>).map(([op, spec]) => ({
          op,
          input: spec.input === 'prompt' ? 'text' : spec.input,
          produces: spec.produces,
          estimated_credits: estimateTripoCredits(op, {}),
        }))
      : []

    return c.json({
      models,
      operations,
      currency: 'USD',
      note: 'Prices include the Shogo markup and are what the workspace is charged. Billing follows the credits each finished task reports; a free task (rig check) costs nothing.',
    })
  })

  /**
   * POST /ai/v1/3d/files - Upload an image or model for a later op.
   *
   * Body `{ filename, contentType, data_base64 }` → `{ file_token }`. JSON
   * base64 keeps this a single-request hop for runtimes; anything over 25 MB
   * gets a 413 with the limit spelled out (Tripo wants its large-file flow).
   */
  router.post('/ai/v1/3d/files', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Storage spends are user-billed only; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, '3d.files')
    if (systemDenied) return systemDenied

    const apiKey = getNativeProviderApiKeySync('tripo')
    if (!apiKey) {
      return c.json(
        { error: { message: "3D provider 'tripo' is not configured on this server.", type: 'server_error', code: 'provider_not_configured' } },
        503
      )
    }

    try {
      const body = await c.req.json() as { filename?: string; contentType?: string; data_base64?: string }
      if (typeof body.data_base64 !== 'string' || !body.data_base64) {
        return c.json(
          { error: { message: 'data_base64 is required', type: 'invalid_request_error', code: 'missing_file' } },
          400
        )
      }
      const bytes = Buffer.from(body.data_base64, 'base64')
      if (bytes.length > TRIPO_FILE_MAX_BYTES) {
        return c.json(
          {
            error: {
              message: `File is ${(bytes.length / 1024 / 1024).toFixed(1)}MB; this route accepts ${TRIPO_FILE_MAX_BYTES / 1024 / 1024}MB.`,
              type: 'invalid_request_error',
              code: 'file_too_large',
            },
          },
          413
        )
      }
      const contentType = body.contentType || 'application/octet-stream'
      const fileToken = await tripoUploadFile(apiKey, bytes, contentType, body.filename, c.req.raw.signal)
      return c.json({ file_token: fileToken, bytes: bytes.length, content_type: contentType })
    } catch (error: any) {
      console.error('[AI Proxy] 3D upload error:', error.message)
      const upstream: number | undefined = error instanceof TripoApiError ? error.status : undefined
      const statusCode = upstream !== undefined && upstream >= 400 && upstream < 500 ? 400 : 502
      return c.json(
        { error: { message: error.message || 'Upload failed', type: 'server_error', code: '3d_upload_error' } },
        statusCode
      )
    }
  })

  /**
   * POST /ai/v1/3d/generations - Submit a Tripo3D task.
   *
   * Body `{ op?, prompt?, image?, images?, input?, model?, ...opParams }`.
   * `op` defaults from the input shape (prompt → text_to_model, image →
   * image_to_model); every other op must be explicit. Each op accepts only
   * the fields in `TRIPO_OPS[op].fields` — anything else is a 400, so a typo
   * never becomes a silent extra charge.
   */
  router.post('/ai/v1/3d/generations', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Media spends are user-billed surfaces; a server token may not reach them (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, '3d.generations')
    if (systemDenied) return systemDenied

    const internalUsage = resolveInternalUsage(c, tokenPayload)

    const invalid = (message: string, code: string) =>
      c.json({ error: { message, type: 'invalid_request_error', code } }, 400)

    let hold: MediaSpendHold | null = null
    try {
      const body = await c.req.json() as Record<string, unknown>
      const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined)
      const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : undefined
      const image = str(body.image)
      const images = Array.isArray(body.images) ? body.images as unknown[] : undefined
      const input = str(body.input)

      if (prompt && image) return invalid('Send either prompt or image, not both.', 'prompt_and_image')

      let op = str(body.op) as TripoOp | undefined
      if (!op) {
        if (prompt && !image && !images && !input) op = 'text_to_model'
        else if (image && !prompt && !images && !input) op = 'image_to_model'
        else return invalid(`op is required here. Supported ops: ${tripoOpList}.`, 'missing_op')
      }
      const spec = TRIPO_OPS[op]
      if (!spec) return invalid(`Unknown op '${op}'. Supported ops: ${tripoOpList}.`, 'unknown_op')

      const unknown = Object.keys(body).filter((key) => !TRIPO_CORE_FIELDS.has(key) && !spec.fields.includes(key))
      if (unknown.length > 0) {
        return invalid(`Unsupported field(s) for ${op}: ${unknown.join(', ')}.`, 'unsupported_field')
      }

      if (body.texture_quality !== undefined && !TRIPO_TEXTURE_QUALITIES.has(String(body.texture_quality))) {
        return invalid(`texture_quality must be one of ${[...TRIPO_TEXTURE_QUALITIES].join(', ')}.`, 'invalid_texture_quality')
      }
      if (body.face_limit !== undefined && (!Number.isInteger(body.face_limit) || (body.face_limit as number) <= 0)) {
        return invalid('face_limit must be a positive integer', 'invalid_face_limit')
      }

      // Per-op required input.
      if (spec.input === 'prompt' && !prompt) return invalid('prompt is required for text_to_model', 'missing_prompt')
      if (spec.input === 'image' && !image) return invalid('image is required for image_to_model', 'missing_image')
      if (spec.input === 'images') {
        if (!images || images.length !== 4) {
          return invalid(
            'multiview_to_model needs exactly 4 images in the order front, left, back, right.',
            'invalid_images',
          )
        }
        if (images.some((img) => typeof img !== 'string' || !img)) return invalid('images must be strings', 'invalid_images')
      }
      if (spec.input === 'model' && !input) return invalid(`input is required for ${op} (task id, file_token, URL or data URI)`, 'missing_input')

      if (op === 'convert') {
        const format = str(body.format)?.toUpperCase()
        if (!format) return invalid('format is required for convert', 'missing_format')
        if (!(TRIPO_CONVERT_FORMATS as readonly string[]).includes(format)) {
          return invalid(`format must be one of ${TRIPO_CONVERT_FORMATS.join(', ')}.`, 'unsupported_format')
        }
        body.format = format
      }
      if (op === 'retarget') {
        const animation = str(body.animation)
        const list = Array.isArray(body.animations) ? body.animations as unknown[] : undefined
        if (animation && list) return invalid('Send either animation or animations, not both.', 'invalid_animation')
        if (!animation && !list) return invalid('animation or animations is required for retarget', 'missing_animation')
        if (list && (list.length === 0 || list.length > TRIPO_MAX_ANIMATIONS || list.some((a) => typeof a !== 'string'))) {
          return invalid(`animations takes 1-${TRIPO_MAX_ANIMATIONS} preset ids.`, 'too_many_animations')
        }
      }

      // Generation ops price and name a model from Shogo's catalog; every
      // other op forwards its own vendor version through `fields`.
      const isGeneration = TRIPO_GENERATION_OPS.has(op)
      let jobModel = ''
      let wireModel: string | undefined
      if (isGeneration) {
        const modelId = str(body.model) || DEFAULT_TRIPO_MODEL
        const entry = getTripoModel(modelId)
        if (!entry) return invalid(`3D model '${modelId}' is not supported.`, 'model_not_found')
        jobModel = entry.id
        wireModel = entry.apiModel
      } else if (body.model !== undefined) {
        jobModel = String(body.model)
      }

      const apiKey = getNativeProviderApiKeySync('tripo')
      if (!apiKey) {
        return c.json(
          { error: { message: "3D provider 'tripo' is not configured on this server.", type: 'server_error', code: 'provider_not_configured' } },
          503
        )
      }

      // Forward only what the caller set: Tripo's own defaults are the right
      // ones when a field is absent.
      const wire: Record<string, unknown> = {}
      for (const field of spec.fields) {
        if (body[field] !== undefined) wire[field] = body[field]
      }
      if (wireModel) wire.model = wireModel
      // The animations endpoints have no usable default rig model: omitting it
      // makes Tripo fall back to a retired version and reject the task.
      if (op === 'rig' && wire.model === undefined) wire.model = DEFAULT_TRIPO_RIG_MODEL

      if (spec.input === 'prompt') {
        wire.prompt = prompt
      } else if (spec.input === 'image') {
        const resolved = await resolveTripoImageInput(apiKey, image!, c.req.raw.signal)
        if ('error' in resolved) return invalid(resolved.error, resolved.code)
        wire.input = resolved.input
      } else if (spec.input === 'images') {
        const resolvedImages: string[] = []
        for (const img of images!) {
          const resolved = await resolveTripoImageInput(apiKey, String(img), c.req.raw.signal)
          if ('error' in resolved) return invalid(resolved.error, resolved.code)
          resolvedImages.push(resolved.input)
        }
        wire.inputs = resolvedImages
      } else {
        // A job id from a previous call is the natural handle for edit ops.
        const priorTask = await resolve3dJobRef(input!, tokenPayload.workspaceId)
        if (input!.startsWith('gen3d_') && !priorTask) {
          return invalid(`3D job '${input}' was not found in this workspace.`, 'input_not_found')
        }
        const resolved = await resolveTripoModelInput(apiKey, priorTask ?? input!, c.req.raw.signal)
        if ('error' in resolved) return invalid(resolved.error, resolved.code)
        wire.input = resolved.input
      }

      // The registry's estimate reads the same body shape the caller sent.
      const estimatedCredits = estimateTripoCredits(op, { ...body, model: jobModel || body.model })
      // Estimated price is known before the task is created, so the workspace is
      // checked against it (and its price held) before Tripo is called at all.
      const holdId = `gen3d_${randomUUID()}`
      const auth = await authorizeMediaSpend(
        c,
        tokenPayload,
        roundUsd(estimatedCredits * TRIPO_USD_PER_CREDIT * 1.2),
        holdId,
        MEDIA_HOLD_TTL_ASYNC_SECONDS,
        '3D model',
        internalUsage,
      )
      if (!auth.ok) return auth.response
      hold = auth.hold

      const taskId = await tripoCreateTask(apiKey, spec.path, wire, c.req.raw.signal)

      const id = `gen3d_${randomUUID()}`
      await put3dJob({
        id,
        workspaceId: tokenPayload.workspaceId,
        projectId: tokenPayload.projectId,
        userId: tokenPayload.userId,
        chatSessionId: c.req.header('x-chat-session-id') || null,
        model: jobModel,
        op,
        taskId,
        input: spec.input === 'prompt' ? 'text' : spec.input,
        texture: body.pbr === true ? true : body.texture !== false,
        textureQuality: str(body.texture_quality),
        estimatedCredits,
        ...(hold ? { hold } : {}),
        createdAt: Date.now(),
      })
      console.log(`[AI Proxy] 🧊 3D ${op} ${id}: ${tokenPayload.projectId} → tripo${spec.path} (task ${taskId}, ~${estimatedCredits} credits)`)

      return c.json({
        id,
        op,
        status: 'queued',
        model: jobModel || undefined,
        estimated_credits: estimatedCredits,
        estimated_usd: roundUsd(estimatedCredits * TRIPO_USD_PER_CREDIT * 1.2),
      })
    } catch (error: any) {
      console.error('[AI Proxy] 3D submit error:', error.message)
      // No task was created: give the reserved price straight back.
      await releaseMediaSpendHold(hold)
      // A rejected request (bad prompt/params) is the caller's, not ours: pass
      // Tripo's 4xx through so the runtime sees 400 rather than 502.
      const upstream: number | undefined = error instanceof TripoApiError ? error.status : undefined
      const statusCode = upstream === 429 ? 429 : upstream !== undefined && upstream >= 400 && upstream < 500 ? 400 : 502
      return c.json(
        { error: { message: error.message || '3D submission failed', type: 'server_error', code: '3d_submit_error' } },
        statusCode
      )
    }
  })

  /**
   * GET /ai/v1/3d/:id - Status of a 3D task.
   *
   * `model_url` on success is a signed Tripo URL that expires after ~5
   * minutes; the caller downloads it immediately. Charged exactly once per
   * job id, on any pod, and only when Tripo reports credits consumed — a free
   * task (`rig_check`) never writes a wallet row.
   */
  router.get('/ai/v1/3d/:id', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    const id = c.req.param('id')
    const job = await get3dJob(id)
    if (!job || job.workspaceId !== tokenPayload.workspaceId) {
      return c.json({ error: { message: `3D job '${id}' not found.`, type: 'invalid_request_error', code: 'job_not_found' } }, 404)
    }

    const apiKey = getNativeProviderApiKeySync('tripo')
    if (!apiKey) {
      return c.json(
        { error: { message: "3D provider 'tripo' is not configured on this server.", type: 'server_error', code: 'provider_not_configured' } },
        503
      )
    }

    const base = { id, op: job.op, model: job.model || undefined, created_at: job.createdAt }

    try {
      const task = await tripoGetTask(apiKey, job.taskId, c.req.raw.signal)

      if (task.status === 'queued' || task.status === 'running') {
        return c.json({
          ...base,
          status: task.status,
          ...(task.progress !== undefined ? { progress: task.progress } : {}),
        })
      }

      if (task.status === 'failed') {
        await releaseMediaSpendHold(job.hold)
        const detail = task.errorMessage || (task.errorCode !== undefined ? `Tripo error ${task.errorCode}` : 'Task failed')
        return c.json({ ...base, status: 'failed', error: detail })
      }

      const modelUrl = task.output?.model_url
      const modelUrls = Array.isArray(task.output?.model_urls) ? task.output!.model_urls : undefined
      // `segment` and `rig_check` answer without a model file.
      const parts = Array.isArray(task.output?.part_names)
        ? task.output!.part_names
        : Array.isArray(task.output?.parts)
          ? (task.output!.parts as string[])
          : undefined

      if (!modelUrl && !modelUrls && !parts && task.riggable === undefined) {
        await releaseMediaSpendHold(job.hold)
        return c.json({ ...base, status: 'failed', error: 'Tripo reported success without an output' })
      }

      const creditsConsumed = task.creditsConsumed ?? 0
      const billedUsd = roundUsd(calculate3dUsageCost(creditsConsumed).billedUsd)

      // A free task (rig check, import) never touches the wallet — and the
      // charge-once claim is skipped so no later poll can bill it either.
      if (creditsConsumed > 0 && await claim3dCharge(id)) {
        await record3dUsage(
          tokenPayload,
          {
            model: job.model || job.op,
            op: job.op,
            taskId: job.taskId,
            creditsConsumed,
            input: job.input,
          },
          c.req.header('x-chat-session-id') || job.chatSessionId || null,
        )
      }
      // Succeeded (charged or folded into the open turn) or a free task:
      // either way this reservation is done.
      await releaseMediaSpendHold(job.hold)

      return c.json({
        ...base,
        status: 'success',
        progress: 100,
        ...(modelUrl ? { model_url: modelUrl } : {}),
        ...(modelUrls ? { model_urls: modelUrls } : {}),
        ...(parts ? { parts } : {}),
        ...(task.riggable !== undefined ? { riggable: task.riggable } : {}),
        ...(task.rigType ? { rig_type: task.rigType } : {}),
        credits_consumed: creditsConsumed,
        billed_usd: billedUsd,
      })
    } catch (error: any) {
      console.error(`[AI Proxy] 3D status error for ${id}:`, error.message)
      return c.json(
        { error: { message: error.message || '3D status check failed', type: 'server_error', code: '3d_status_error' } },
        502
      )
    }
  })

  /**
   * POST /ai/v1/audio/transcriptions - Whisper transcription proxy
   *
   * Accepts multipart/form-data with an audio `file` (+ optional `model`,
   * `language`, `prompt` fields) and forwards it to OpenAI's Whisper API
   * using this server's own OPENAI_API_KEY, so transcription goes through
   * the same auth/billing path as every other `/ai/v1/*` route instead of
   * requiring callers to hold a raw OpenAI key.
   *
   * Internal callers (the `transcribe_audio` agent tool and the meetings
   * transcription service) hit this route rather than OpenAI directly —
   * see `packages/agent-runtime/src/gateway-tools.ts` and
   * `apps/api/src/services/transcription.service.ts`.
   *
   * Always requests `verbose_json` from upstream (regardless of what the
   * caller asked for) so the response includes `duration`, which is
   * required to bill the call — both current callers already expect this
   * shape.
   */
  const WHISPER_MAX_FILE_BYTES = 25 * 1024 * 1024 // OpenAI's documented Whisper upload cap

  router.post('/ai/v1/audio/transcriptions', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json(
        { error: { message: 'Invalid or missing proxy token.', type: 'authentication_error', code: 'invalid_api_key' } },
        401
      )
    }

    // Audio is user-billed only; a server token may not reach it (SHO-725).
    const systemDenied = await enforceSystemTokenPolicy(c, tokenPayload, 'audio.transcriptions')
    if (systemDenied) return systemDenied

    // An already-admitted chat turn still in flight is never re-gated
    // mid-message — e.g. the transcribe_audio tool running inside a turn.
    if (
      !(await isTurnInFlight(c, tokenPayload)) &&
      !await billingService.hasBalance(
        tokenPayload.workspaceId,
        0.001,
        resolveUsageMemberId(tokenPayload),
      )
    ) {
      const usageLimit = await buildUsageLimitInfo(tokenPayload.workspaceId, {
        userId: tokenPayload.userId,
        source: 'ai-proxy',
      })
      return c.json(
        { error: { message: 'Usage limit reached. Enable usage-based pricing or upgrade your plan.', type: 'billing_error', code: 'usage_limit_reached', ...usageLimit } },
        402
      )
    }

    let capture: Awaited<ReturnType<typeof beginCapture>> = null
    try {
      const formData = await c.req.formData()
      const file = formData.get('file') as File | null
      const model = (formData.get('model') as string) || 'whisper-1'
      const language = formData.get('language') as string | null
      const prompt = formData.get('prompt') as string | null

      if (!file) {
        return c.json(
          { error: { message: 'file is required', type: 'invalid_request_error', code: 'missing_file' } },
          400
        )
      }

      if (file.size > WHISPER_MAX_FILE_BYTES) {
        return c.json(
          {
            error: {
              message: `Audio file is ${(file.size / (1024 * 1024)).toFixed(1)}MB, which exceeds the ${WHISPER_MAX_FILE_BYTES / (1024 * 1024)}MB Whisper upload limit.`,
              type: 'invalid_request_error',
              code: 'file_too_large',
            },
          },
          400
        )
      }

      const openaiKey = getNativeProviderApiKeySync('openai')
      if (!openaiKey) {
        return c.json(
          { error: { message: 'OpenAI is not configured on this server (required for audio transcription).', type: 'server_error', code: 'provider_not_configured' } },
          503
        )
      }

      console.log(`[AI Proxy] 🎙️ Transcription: ${tokenPayload.projectId} → openai/${model}`)

      const fileBytes = Buffer.from(await file.arrayBuffer())
      capture = await beginCapture({
        tokenPayload,
        endpoint: 'audio.transcriptions',
        requestBody: {
          model,
          language,
          prompt,
          file: `data:${file.type || 'application/octet-stream'};base64,${fileBytes.toString('base64')}`,
        },
        requestedModel: model,
        resolvedModel: model,
        provider: 'openai',
        stream: false,
        chatSessionId: c.req.header('x-chat-session-id') || null,
        client: c.req.header('x-shogo-client'),
        requestHeaders: c.req.raw.headers,
      })

      const forwardForm = new FormData()
      forwardForm.append('file', file, file.name || 'audio')
      forwardForm.append('model', model)
      forwardForm.append('response_format', 'verbose_json')
      if (language) forwardForm.append('language', language)
      if (prompt) forwardForm.append('prompt', prompt)

      const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${openaiKey}` },
        body: forwardForm,
        signal: c.req.raw.signal,
      })

      if (!response.ok) {
        // The provider's own type/code is the difference between "try again in
        // a minute" and "this key is dead": a 429 billing_not_active used to
        // reach clients as a 429 (retry me) with OpenAI's raw body attached
        // (SHO-664).
        const info = parseProviderErrorBody(await response.text().catch(() => ''))
        console.error(`[AI Proxy] Transcription error: openai ${describeProviderError(response.status, info)}`)
        capture?.finish({ errorType: 'transcription_error' })
        if (!isRetryableProviderError(response.status, info)) {
          return c.json(
            {
              error: {
                message: 'Audio transcription is temporarily unavailable on this server.',
                type: 'server_error',
                code: 'provider_unavailable',
              },
            },
            503
          )
        }
        const status = response.status === 429 ? 429 : response.status >= 500 ? 502 : 500
        return c.json(
          {
            error: {
              message: `Transcription provider error (${response.status})`,
              type: 'server_error',
              code: 'transcription_error',
            },
          },
          status
        )
      }

      const result = await response.json() as {
        text: string
        language?: string
        duration?: number
        segments?: Array<{ start: number; end: number; text: string }>
      }

      recordTranscriptionUsage(tokenPayload, model, result.duration)

      capture?.recordResponse({ status: 200, body: result, format: 'json' })
      return c.json(result)
    } catch (error: any) {
      capture?.finish({ errorType: 'transcription_error' })
      console.error('[AI Proxy] Transcription error:', error.message)
      const statusCode = error.message?.includes('429') ? 429 : error.message?.includes('503') ? 503 : 500
      return c.json(
        { error: { message: error.message || 'Audio transcription failed', type: 'server_error', code: 'transcription_error' } },
        statusCode
      )
    }
  })

  // =========================================================================
  // GET /ai/v1/access - Check model tier access for the authenticated workspace
  // =========================================================================
  router.get('/ai/v1/access', async (c) => {
    const tokenPayload = await validateProxyAuth(c)
    if (!tokenPayload) {
      return c.json({ error: { message: 'Invalid or missing proxy token', code: 'auth_error' } }, 401)
    }

    const hasAdvanced = isLocalDev || await billingService.hasAdvancedModelAccess(tokenPayload.workspaceId)

    return c.json({
      hasAdvancedModelAccess: hasAdvanced,
    })
  })

  // =========================================================================
  // GET /ai/v1/subscription - Debug: check subscription status for the key's workspace
  // =========================================================================
  router.get('/ai/v1/subscription', async (c) => {
    const tokenPayload = await validateProxyAuth(c) || await validateAnthropicAuth(c)
    if (!tokenPayload) {
      return c.json({ error: { message: 'Invalid or missing API key', code: 'auth_error' } }, 401)
    }

    const sub = await billingService.getSubscription(tokenPayload.workspaceId)
    const wallet = await billingService.getUsageWallet(tokenPayload.workspaceId)

    return c.json({
      workspaceId: tokenPayload.workspaceId,
      subscription: sub ? {
        planId: sub.planId,
        status: sub.status,
        billingInterval: sub.billingInterval,
        currentPeriodEnd: sub.currentPeriodEnd,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      } : null,
      usage: wallet ? {
        monthlyIncludedUsd: wallet.monthlyIncludedUsd,
        dailyIncludedUsd: wallet.dailyIncludedUsd,
        overageEnabled: wallet.overageEnabled,
        overageHardLimitUsd: wallet.overageHardLimitUsd,
        overageAccumulatedUsd: wallet.overageAccumulatedUsd,
      } : null,
      hasAdvancedModelAccess: isLocalDev || await billingService.hasAdvancedModelAccess(tokenPayload.workspaceId),
    })
  })

  // =========================================================================
  // PUT /ai/v1/subscription - Debug: provision/update subscription for staging/testing
  //
  // Grants any plan for free, so it must never be reachable in production.
  // Gated on the environment, not on the caller: a user's own `shogo_sk_` key
  // is a valid proxy token, so an auth check alone would let anyone set their
  // workspace to Business for a year without paying (SHO-397).
  // =========================================================================
  router.put('/ai/v1/subscription', async (c) => {
    // Read the env at request time, not from the module-load `isLocalDev`
    // snapshot: this is a security gate, and a stale snapshot is exactly the
    // kind of thing that leaves it open.
    const localMode = process.env.SHOGO_LOCAL_MODE === 'true'
    if (process.env.NODE_ENV === 'production' && !localMode) {
      return c.json({ error: { message: 'Not found', code: 'not_found' } }, 404)
    }

    const tokenPayload = await validateProxyAuth(c) || await validateAnthropicAuth(c)
    if (!tokenPayload) {
      return c.json({ error: { message: 'Invalid or missing API key', code: 'auth_error' } }, 401)
    }

    const body = await c.req.json<{ planId?: string }>()
    const planId = body.planId || 'pro'

    const now = new Date()
    const periodEnd = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)

    // A local dev override deliberately replaces whatever this workspace has,
    // including a live cloud subscription — say so explicitly, because
    // `syncFromStripe` refuses a silent swap of a live subscription (SHO-687).
    const currentSubscription = await prisma.subscription.findUnique({
      where: { workspaceId: tokenPayload.workspaceId },
      select: { stripeSubscriptionId: true },
    })
    await billingService.syncFromStripe({
      stripeSubscriptionId: `debug_${tokenPayload.workspaceId}`,
      stripeCustomerId: `debug_cus_${tokenPayload.workspaceId}`,
      workspaceId: tokenPayload.workspaceId,
      planId: planId as any,
      status: 'active',
      billingInterval: 'monthly',
      currentPeriodStart: now,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
    }, { supersedes: currentSubscription?.stripeSubscriptionId ?? null })

    await billingService.allocateMonthlyIncluded(tokenPayload.workspaceId, planId)

    const hasAdvanced = await billingService.hasAdvancedModelAccess(tokenPayload.workspaceId)
    return c.json({
      ok: true,
      workspaceId: tokenPayload.workspaceId,
      planId,
      hasAdvancedModelAccess: hasAdvanced,
    })
  })

  // =========================================================================
  // GET /ai/proxy/health - Health check for the AI proxy
  // =========================================================================
  router.get('/ai/proxy/health', (c) => {
    // Read through the credential resolver, not raw env: an admin-stored key
    // (cloud) or a desktop BYOK file also counts as configured.
    const providers: Record<string, boolean> = {
      anthropic: !!getNativeProviderApiKeySync('anthropic'),
      openai: !!getNativeProviderApiKeySync('openai'),
      google: !!getNativeProviderApiKeySync('google'),
      higgsfield: !!getNativeProviderApiKeySync('higgsfield'),
      tripo: !!getNativeProviderApiKeySync('tripo'),
    }

    return c.json({
      status: 'ok',
      providers,
      defaultImageModel: defaultImageModel(),
      defaultVideoModel: defaultVideoModel(),
      modelCount: Object.keys(MODEL_REGISTRY).length,
      imageModelCount: Object.keys(IMAGE_MODEL_REGISTRY).length,
      videoModelCount: Object.keys(VIDEO_MODEL_CATALOG).length,
    })
  })

  // ---------------------------------------------------------------------
  // Upstream connectivity probe
  //
  // Used by the agent loop's "park" tier (see `packages/agent/src/
  // connectivity.ts`) to tell "no internet" apart from "provider is having
  // an issue" once the fast pre-stream retries in `fetchAnthropicWithRetry`
  // are exhausted. Any HTTP response — even a 4xx/5xx — means the network
  // path to the target is up (DNS resolved, TCP/TLS connected); we only
  // report `reachable: false` when the request never gets a response at all
  // (DNS failure, connection refused/reset, timeout). Only a coarse `target`
  // label is returned (never the resolved URL) since this route is mounted
  // before the general auth middleware and callable without a proxy token.
  // ---------------------------------------------------------------------
  type UpstreamHealthTarget = 'cloud' | 'direct' | 'local-llm'

  function resolveUpstreamHealthTarget(): { mode: UpstreamHealthTarget; url: string } {
    const localBase = process.env.LOCAL_LLM_BASE_URL
    if (process.env.AI_MODE === 'local-llm' && localBase) {
      return { mode: 'local-llm', url: localBase.replace(/\/$/, '') }
    }
    if (isShogoCloudForwarding()) {
      return { mode: 'cloud', url: `${getShogoCloudUrl()}/api/health` }
    }
    return { mode: 'direct', url: 'https://api.anthropic.com' }
  }

  const UPSTREAM_HEALTH_CACHE_MS = 2_000
  const UPSTREAM_HEALTH_TIMEOUT_MS = 3_000
  let upstreamHealthCache: { mode: UpstreamHealthTarget; reachable: boolean; checkedAt: number } | null = null

  async function probeUpstreamReachable(url: string, timeoutMs: number): Promise<boolean> {
    try {
      await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) })
      return true
    } catch {
      return false
    }
  }

  router.get('/ai/upstream-health', async (c) => {
    const target = resolveUpstreamHealthTarget()
    const now = Date.now()
    if (
      upstreamHealthCache &&
      upstreamHealthCache.mode === target.mode &&
      now - upstreamHealthCache.checkedAt < UPSTREAM_HEALTH_CACHE_MS
    ) {
      return c.json({
        reachable: upstreamHealthCache.reachable,
        target: target.mode,
        checkedAt: upstreamHealthCache.checkedAt,
        cached: true,
      })
    }

    const reachable = await probeUpstreamReachable(target.url, UPSTREAM_HEALTH_TIMEOUT_MS)
    upstreamHealthCache = { mode: target.mode, reachable, checkedAt: now }
    return c.json({ reachable, target: target.mode, checkedAt: now, cached: false })
  })

  return router
}

export default aiProxyRoutes
