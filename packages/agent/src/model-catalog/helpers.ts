// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import {
  MODEL_CATALOG,
  IMAGE_MODEL_CATALOG,
  VIDEO_MODEL_CATALOG,
  MUSIC_MODEL_CATALOG,
  HIGGSFIELD_LEGACY_MODEL_ALIASES,
  AUTO_MODEL_ID,
  OPENROUTER_MODEL_PREFIX,
  type ModelEntry,
  type ImageModelEntry,
  type VideoModelEntry,
  type MusicModelEntry,
  type ModelTier,
  type ModelFamily,
  type ModelGeneration,
  type ModelKind,
  type AgentMode,
  type BillingModel,
  type Provider,
  type CapabilityReliability,
  type LivePricing,
} from './models'
import { MODEL_ALIASES, resolveAgentModeDefault } from './aliases'
import { getDynamicModel, isAnthropicBacked } from './dynamic-models'

/** True if `id` is an OpenRouter-routed model (carries the `openrouter:` prefix). */
export function isOpenRouterModel(id: string): boolean {
  return typeof id === 'string' && id.startsWith(OPENROUTER_MODEL_PREFIX)
}

/** Strip the `openrouter:` prefix to get the canonical OpenRouter model id. */
export function stripOpenRouterPrefix(id: string): string {
  return id.startsWith(OPENROUTER_MODEL_PREFIX)
    ? id.slice(OPENROUTER_MODEL_PREFIX.length)
    : id
}

/** Check if a model ID is the special "auto" routing value. */
export function isAutoModel(id: string): boolean {
  return id === AUTO_MODEL_ID
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a model string (alias, agent mode, or canonical ID) to a canonical
 * model ID. Returns the input unchanged if it's already canonical or unknown.
 */
export function resolveModelId(id: string): string {
  if (id in MODEL_CATALOG) return id
  if (id in MODEL_ALIASES) return MODEL_ALIASES[id]
  if (id === 'basic' || id === 'advanced') return resolveAgentModeDefault(id as AgentMode)
  return id
}

/**
 * Look up the full catalog entry for a model. Resolves aliases automatically.
 * Returns undefined for unknown models.
 */
export function getModelEntry(id: string): ModelEntry | undefined {
  const resolved = resolveModelId(id)
  return (MODEL_CATALOG as Record<string, ModelEntry>)[resolved]
}

/**
 * Map an id from the retired fal media catalog onto the Higgsfield model that
 * replaces it, so a saved prompt or a pinned id keeps working. Unknown ids pass
 * through untouched.
 */
export function resolveMediaModelId(id: string): string {
  return HIGGSFIELD_LEGACY_MODEL_ALIASES[id] ?? id
}

/**
 * Look up the full catalog entry for an image model.
 * Falls back to prefix matching. Returns undefined for unknown models.
 */
export function getImageModelEntry(id: string): ImageModelEntry | undefined {
  const resolved = resolveMediaModelId(id)
  if (resolved in IMAGE_MODEL_CATALOG) {
    return (IMAGE_MODEL_CATALOG as Record<string, ImageModelEntry>)[resolved]
  }
  for (const [key, entry] of Object.entries(IMAGE_MODEL_CATALOG)) {
    if (key.startsWith(id) || entry.apiModel.startsWith(id)) return entry
  }
  return undefined
}

/** Look up a video model by catalog id. Returns undefined for unknown models. */
export function getVideoModelEntry(id: string): VideoModelEntry | undefined {
  const resolved = resolveMediaModelId(id)
  return (VIDEO_MODEL_CATALOG as Record<string, VideoModelEntry>)[resolved]
}

/** Look up a music model by catalog id. Returns undefined for unknown models. */
export function getMusicModelEntry(id: string): MusicModelEntry | undefined {
  if (id in MUSIC_MODEL_CATALOG) {
    return (MUSIC_MODEL_CATALOG as Record<string, MusicModelEntry>)[id]
  }
  // Accept the upstream id too (`lyria-3-clip-preview`), so a caller holding
  // Google's own name still resolves to the catalog entry and its price.
  for (const entry of Object.values(MUSIC_MODEL_CATALOG) as MusicModelEntry[]) {
    if (entry.apiModel === id) return entry
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Display names
// ---------------------------------------------------------------------------

/** Full display name, e.g. "Claude Sonnet 4.6". Falls back to the raw ID. */
export function getModelDisplayName(id: string): string {
  if (!id) return 'Unknown'
  if (id === AUTO_MODEL_ID) return 'Auto'
  const entry = getModelEntry(id)
  if (entry) return entry.displayName
  return id.length > 20 ? id.slice(0, 20) + '...' : id
}

/** Short display name for compact UIs, e.g. "Sonnet 4.6". Falls back to the raw ID. */
export function getModelShortDisplayName(id: string): string {
  if (!id) return 'Unknown'
  if (id === AUTO_MODEL_ID) return 'Auto'
  const entry = getModelEntry(id)
  if (entry) return entry.shortDisplayName
  return id.length > 20 ? id.slice(0, 20) + '...' : id
}

// ---------------------------------------------------------------------------
// Provider inference
// ---------------------------------------------------------------------------

/**
 * Infer the LLM provider from a model ID. Uses the catalog first, then
 * falls back to prefix heuristics for unknown model strings.
 */
export function inferProviderFromModel(modelId: string, fallback: string = 'anthropic'): string {
  if (!modelId) return fallback
  if (modelId === 'basic') return 'anthropic'
  if (modelId === 'advanced') return 'anthropic'

  if (isOpenRouterModel(modelId)) return 'openrouter'

  const entry = getModelEntry(modelId)
  if (entry) return entry.provider

  if (modelId.startsWith('gpt')) return 'openai'
  if (modelId.startsWith('claude')) return 'anthropic'
  if (modelId.startsWith('gemini')) return 'google'

  // DB-defined models are addressed by opaque ids (UUIDs). When the API has
  // told us one is Anthropic-backed, route it natively: the 'custom'
  // chat-completions path below loses Anthropic prompt caching, which bills
  // every step of a long agent turn at the full uncached input price.
  // Other DB providers keep the 'custom' route, which the proxy resolves.
  if (isAnthropicBacked(getDynamicModel(modelId))) return 'anthropic'

  // Unknown model id: not in the static catalog and not a recognized native
  // prefix. These are DB-defined OpenAI-compatible models (e.g. MiMo) that
  // only the AI proxy knows how to route. Returning the (historically
  // Anthropic) `fallback` here mis-routed them to the Anthropic Messages
  // endpoint, which 404s on the unknown model name ("404 model: <id>").
  // Treat them as 'custom' so the runtime sends them through the proxy's
  // OpenAI chat-completions endpoint, which resolves the id to its real
  // upstream provider. Genuinely-unknown ids get a clean proxy 400 instead.
  return 'custom'
}

// ---------------------------------------------------------------------------
// Tier & billing
// ---------------------------------------------------------------------------

/**
 * Get the billing tier for a model. Uses the catalog first, then falls back
 * to keyword heuristics for unknown models. Unknown models default to
 * 'standard' (fail-safe: blocks free users).
 */
export function getModelTier(id: string): ModelTier {
  if (id === AUTO_MODEL_ID) return 'economy'
  const entry = getModelEntry(id)
  if (entry) return entry.tier

  const lower = id.toLowerCase()
  if (lower.includes('opus')) return 'premium'
  if (lower.includes('haiku') || lower.includes('nano') || lower.includes('mini')) return 'economy'
  return 'standard'
}

/**
 * Get the billing model bucket for a model (maps to dollar cost tables).
 * Falls back to 'sonnet' for unknown models.
 */
export function getModelBillingModel(id: string): BillingModel {
  const entry = getModelEntry(id)
  if (entry) return entry.billingModel
  return 'sonnet'
}

// ---------------------------------------------------------------------------
// Max output tokens
// ---------------------------------------------------------------------------

const DEFAULT_MAX_OUTPUT_TOKENS = 64_000

/**
 * Get the max output tokens for a model per official provider specs.
 * Falls back to 64k for unknown models.
 */
export function getMaxOutputTokens(id: string): number {
  const entry = getModelEntry(id)
  if (entry) return entry.maxOutputTokens
  return getDynamicModel(id)?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
}

/**
 * Whether a model accepts `input_audio` content blocks natively (see
 * `ModelCapabilities.supportsAudioInput`). Unknown/unrated models (incl.
 * DB-defined and OpenRouter models not in the static catalog) return
 * `false` — they go through the Whisper-transcription fallback instead.
 */
export function modelSupportsAudioInput(id: string): boolean {
  const entry = getModelEntry(id)
  return entry?.capabilities?.supportsAudioInput === true
}

/**
 * Whether a model accepts video input natively (see
 * `ModelCapabilities.supportsVideoInput`). Unknown/unrated models (incl.
 * DB-defined and OpenRouter models not in the static catalog) return
 * `false` — callers must not send video bytes to them.
 */
export function modelSupportsVideoInput(id: string): boolean {
  const entry = getModelEntry(id)
  if (entry?.capabilities?.supportsVideoInput === true) return true
  return getDynamicModel(id)?.supportsVideoInput === true
}

/**
 * What one sampled video frame costs this model in prompt tokens.
 *
 * Measured rates live on the catalog entry (`capabilities.videoTokensPerFrame`);
 * everything else — including DB-defined rows and OpenRouter models — costs
 * about 300, the rate measured for the OpenRouter video path in #2268. A
 * default this far off the measured value would make `read_file`'s frame
 * budget meaningless, so unknown means "assume the expensive one".
 */
export const DEFAULT_VIDEO_TOKENS_PER_FRAME = 300

export function getVideoTokensPerFrame(id: string): number {
  const fromCatalog = getModelEntry(id)?.capabilities?.videoTokensPerFrame
  if (typeof fromCatalog === 'number' && fromCatalog > 0) return fromCatalog
  return DEFAULT_VIDEO_TOKENS_PER_FRAME
}

/**
 * The provider a model is routed to, when we know it: the static catalog
 * first, then the dynamic (DB-defined) registry the API hands the runtime.
 * Returns undefined for a model neither knows, rather than guessing from the
 * id — an opaque UUID says nothing about where its bytes go.
 */
export function getProviderForModel(id: string): string | undefined {
  const entry = getModelEntry(id)
  if (entry) return entry.provider
  return getDynamicModel(id)?.provider
}

/**
 * The model's real context window in tokens, when the catalog knows it.
 *
 * Used to derive the summarize threshold (window − output/buffer reserve,
 * capped at `AGENT_AUTOCOMPACT_TOKENS`). `undefined` means "unknown": callers
 * fall back to the flat 200k cap rather than inventing a window.
 */
export function getContextWindowTokens(id: string): number | undefined {
  const entry = getModelEntry(id)
  const fromCatalog = entry?.contextWindow
  if (typeof fromCatalog === 'number' && fromCatalog > 0) return fromCatalog
  const fromDynamic = getDynamicModel(id)?.contextWindow
  return typeof fromDynamic === 'number' && fromDynamic > 0 ? fromDynamic : undefined
}

/** Return the transport kind for a model. Unannotated catalog entries are chat models. */
export function getModelKind(id: string): ModelKind {
  return getModelEntry(id)?.kind ?? 'chat'
}

/** Whether a model uses the persistent Live Sessions transport. */
export function isLiveModel(id: string): boolean {
  return getModelKind(id) === 'live'
}

/**
 * Calculate the provider charge for a Live session, billed per second. Seconds
 * spent in standby (GPT-Live only) bill at the standby rate, the rest at the
 * active rate, so `standbySeconds` is clamped to the session's total.
 */
export function calculateLiveSessionCost(
  id: string,
  seconds: number,
  standbySeconds = 0,
): number {
  const entry = getModelEntry(id)
  const perMinute = entry?.usdPerMinute ?? 0
  if (!Number.isFinite(seconds) || seconds <= 0 || perMinute <= 0) return 0
  const standbyPerMinute = entry?.usdPerMinuteStandby ?? perMinute
  const standby = Number.isFinite(standbySeconds)
    ? Math.min(Math.max(standbySeconds, 0), seconds)
    : 0
  return ((seconds - standby) / 60) * perMinute + (standby / 60) * standbyPerMinute
}

/** Live-session tokens as the provider reported them, split by modality. */
export interface LiveTokenUsage {
  audioInTokens?: number
  audioOutTokens?: number
  textInTokens?: number
  /** Output text tokens, thinking tokens included (they bill at this rate). */
  textOutTokens?: number
}

/**
 * Per-token list prices for a Live session model, or `undefined` when the
 * model is billed by the minute instead. Accepts a catalog slug (`apiModel`)
 * or a catalog id — DB-defined rows pass the slug.
 */
export function getLivePricing(id: string): LivePricing | undefined {
  return getModelEntry(id)?.livePricing
}

/**
 * Provider charge for one Live session's reported token usage, from the
 * model's `livePricing`. Returns 0 for models without per-token pricing —
 * `calculateLiveSessionCost` is the per-minute path for those.
 */
export function calculateLiveTokenCost(id: string, usage: LiveTokenUsage): number {
  const pricing = getLivePricing(id)
  if (!pricing) return 0
  const tokens = (value: number | undefined) => (Number.isFinite(value) && (value ?? 0) > 0 ? value! : 0)
  const rawUsd =
    (tokens(usage.audioInTokens) / 1_000_000) * pricing.audioInPerMillion +
    (tokens(usage.audioOutTokens) / 1_000_000) * pricing.audioOutPerMillion +
    (tokens(usage.textInTokens) / 1_000_000) * pricing.textInPerMillion +
    (tokens(usage.textOutTokens) / 1_000_000) * pricing.textOutPerMillion
  return rawUsd > 0 ? rawUsd : 0
}

// ---------------------------------------------------------------------------
// Family (for UI color coding)
// ---------------------------------------------------------------------------

export function getModelFamily(id: string): ModelFamily {
  const entry = getModelEntry(id)
  if (entry) return entry.family

  const lower = id.toLowerCase()
  if (lower.includes('opus')) return 'opus'
  if (lower.includes('sonnet')) return 'sonnet'
  if (lower.includes('haiku')) return 'haiku'
  if (lower.includes('fable')) return 'fable'
  if (lower.startsWith('gpt')) return 'gpt'
  if (lower.startsWith('gemini')) return 'gemini'
  return 'other'
}

// ---------------------------------------------------------------------------
// Dollar cost calculation (per 1M tokens by billing-model bucket)
// ---------------------------------------------------------------------------

export const MODEL_DOLLAR_COSTS: Record<BillingModel, {
  inputPerMillion: number
  cacheWritePerMillion: number
  cachedInputPerMillion: number
  outputPerMillion: number
}> = {
  'gpt-5.4-nano': { inputPerMillion: 0.20, cacheWritePerMillion: 0.25, cachedInputPerMillion: 0.02, outputPerMillion: 1.25 },
  haiku:          { inputPerMillion: 1.00, cacheWritePerMillion: 1.25, cachedInputPerMillion: 0.10, outputPerMillion: 5.00 },
  'gpt-5.4-mini': { inputPerMillion: 0.75, cacheWritePerMillion: 0.9375, cachedInputPerMillion: 0.075, outputPerMillion: 4.40 },
  sonnet:         { inputPerMillion: 3.00, cacheWritePerMillion: 3.75, cachedInputPerMillion: 0.30, outputPerMillion: 15.00 },
  opus:           { inputPerMillion: 5.00, cacheWritePerMillion: 6.25, cachedInputPerMillion: 0.50, outputPerMillion: 25.00 },
  // Anthropic-published rates (platform.claude.com/docs/en/models/haiku-5-5/overview,
  // launched 2026-10-07). ALL four buckets are tiered: the values below are for
  // prompts ≤100k tokens; above 100k the step-up is 5x across all buckets
  // ($0.50 in / $2.50 out / $0.625 cache-write / $0.05 cache-read per MTok).
  // `cacheWritePerMillion` is the 5-minute cache-write rate ($0.20/MTok for
  // 1-hour writes — not represented in this flat cost shape).
  'claude-haiku-5-5': { inputPerMillion: 0.10, cacheWritePerMillion: 0.125, cachedInputPerMillion: 0.01, outputPerMillion: 0.50 },
  // Anthropic-published rates (anthropic.com/claude-opus-5-5, launched
  // 2026-09-22) — 20% cheaper than Opus 5 on input/output, 60% cheaper on
  // cache reads. `cacheWritePerMillion` is the 5-minute cache-write rate
  // ($8/MTok for 1-hour writes isn't represented in this cost shape, same
  // caveat as the `opus` bucket above).
  'claude-opus-5-5': { inputPerMillion: 4.00, cacheWritePerMillion: 5.00, cachedInputPerMillion: 0.20, outputPerMillion: 20.00 },
  // Anthropic-published rates (platform.claude.com/docs/en/about-claude/pricing).
  // `cacheWritePerMillion` is the 5-minute cache-write rate (1-hour writes are
  // $20/MTok and aren't represented in this cost shape). `cachedInputPerMillion`
  // uses Fable 5.1's special 0.025x-of-input cache-read multiplier — 4x cheaper
  // than the standard 0.1x multiplier every other Claude model uses here.
  'claude-fable-5-1': { inputPerMillion: 10.00, cacheWritePerMillion: 12.50, cachedInputPerMillion: 0.25, outputPerMillion: 50.00 },
  // OpenAI-published rates. Terra and Luna got a price cut on 2026-07-30
  // (developers.openai.com/api/docs/pricing) — Luna dropped 80% (from
  // $1.00/$6.00 in/out) and Terra dropped 20% (from $2.50/$15.00) — these
  // are the current post-cut rates. Sol's pricing was explicitly called out
  // as unchanged in the same announcement. Cache write/read rates follow
  // OpenAI's standard ratio (cache write = 1.25x input, cached input = 0.1x
  // input) for all three, matching the published pricing table exactly.
  'gpt-5.6-luna':  { inputPerMillion: 0.20,  cacheWritePerMillion: 0.25,  cachedInputPerMillion: 0.02, outputPerMillion: 1.20 },
  'gpt-5.6-terra': { inputPerMillion: 2.00,  cacheWritePerMillion: 2.50,  cachedInputPerMillion: 0.20, outputPerMillion: 12.00 },
  'gpt-5.6-sol':   { inputPerMillion: 5.00,  cacheWritePerMillion: 6.25,  cachedInputPerMillion: 0.50, outputPerMillion: 30.00 },
  'gpt-6-astra':   { inputPerMillion: 10.00, cacheWritePerMillion: 12.50, cachedInputPerMillion: 1.00, outputPerMillion: 50.00 },
  // GPT-6 Sol/Luna (announced 2026-09-22, openai.com/index/introducing-gpt-6-sol-and-luna)
  // are 50% cheaper than their GPT-5.6 predecessors' promotional pricing:
  // Sol $4→$2 in / $20→$10 out, Luna $0.20→$0.10 in / $1.20→$0.50 out.
  // Matches developers.openai.com/api/docs/pricing exactly.
  'gpt-6-sol':     { inputPerMillion: 2.00,  cacheWritePerMillion: 2.50,  cachedInputPerMillion: 0.20, outputPerMillion: 10.00 },
  'gpt-6-luna':    { inputPerMillion: 0.10,  cacheWritePerMillion: 0.125, cachedInputPerMillion: 0.01, outputPerMillion: 0.50 },
  'gpt-live-1':    { inputPerMillion: 0, cacheWritePerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 },
  'gpt-live-1.1':  { inputPerMillion: 0, cacheWritePerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 },
  // Gemini Live is billed from `usageMetadata` at per-modality token rates
  // (`ModelEntry.livePricing`), never through this chat bucket table. These
  // text rates only keep the catalog shape complete and give the seeded row
  // sane numbers to display — they mirror the live card's text buckets so the
  // seeded row never disagrees with what the meter actually charges.
  'gemini-4-live': { inputPerMillion: 0.75, cacheWritePerMillion: 0.9375, cachedInputPerMillion: 0.075, outputPerMillion: 4.50 },
  // Google-published rates (ai.google.dev/gemini-api/docs/pricing, Nov 2026).
  // Gemini caches implicitly and has no cache-write charge, so the write rate
  // is the 1.25x-of-input convention the OpenAI buckets use. `gemini-3-1-pro`
  // is the ≤200k-input tier; above 200k Google charges $4/$18, which this flat
  // shape cannot express — the catalog entry caps its `contextWindow` at 200k
  // so that tier is never served.
  'gemini-3-1-pro':        { inputPerMillion: 2.00,  cacheWritePerMillion: 2.50,   cachedInputPerMillion: 0.20,  outputPerMillion: 12.00 },
  // Carbon and Argon are $2/$10/$0.10 until 2026-11-30 (2026-12-01T08:00Z),
  // then $4/$20/$0.20. The step is in MODEL_PRICE_STEPS; `getModelDollarCosts`
  // picks the right rate for the current time. These base entries bill the
  // pre-step rate for any call that cannot supply an `at` date.
  'gemini-4-argon':        { inputPerMillion: 2.00,  cacheWritePerMillion: 2.50,   cachedInputPerMillion: 0.10,  outputPerMillion: 10.00 },
  // Carbon is $2/$10/$0.10 until 2026-11-30, then $4/$20/$0.20 (same step).
  'gemini-4-carbon':       { inputPerMillion: 2.00,  cacheWritePerMillion: 2.50,   cachedInputPerMillion: 0.10,  outputPerMillion: 10.00 },
  // Neon: $3/$15/$0.15, no price step.
  'gemini-4-neon':         { inputPerMillion: 3.00,  cacheWritePerMillion: 3.75,   cachedInputPerMillion: 0.15,  outputPerMillion: 15.00 },
  // Hydrogen: $1.50/$7.50/$0.075, no price step.
  'gemini-4-hydrogen':     { inputPerMillion: 1.50,  cacheWritePerMillion: 1.875,  cachedInputPerMillion: 0.075, outputPerMillion: 7.50  },
  // Flash: promotional rates through 2026-12-31; on 2027-01-01 they step to
  // $1.50/$7.50/$0.15. The step is in MODEL_PRICE_STEPS.
  'gemini-3-8-flash':      { inputPerMillion: 0.75,  cacheWritePerMillion: 0.9375, cachedInputPerMillion: 0.075, outputPerMillion: 3.75  },
  'gemini-3-5-flash-lite': { inputPerMillion: 0.30,  cacheWritePerMillion: 0.375,  cachedInputPerMillion: 0.03,  outputPerMillion: 2.50  },
}

/** Rates shape used by `MODEL_PRICE_STEPS` and `getModelDollarCosts`. */
export type ModelPriceRates = {
  inputPerMillion: number
  cacheWritePerMillion: number
  cachedInputPerMillion: number
  outputPerMillion: number
}

/**
 * Dated price steps for models whose published list price changes on a known
 * date. Each entry is an array of `{ from: ISO-8601, rates }` objects, sorted
 * ascending. `getModelDollarCosts` applies the latest step whose `from` is on
 * or before the requested `at` time, falling back to `MODEL_DOLLAR_COSTS`.
 *
 * All UTC timestamps: Google price changes take effect at 2026-12-01T08:00Z
 * (midnight PT = 00:00 PT = 08:00 UTC).
 */
export const MODEL_PRICE_STEPS: Partial<Record<BillingModel, Array<{ from: string; rates: ModelPriceRates }>>> = {
  // Carbon & Argon: $2/$10/$0.10 until 2026-11-30, then $4/$20/$0.20.
  'gemini-4-carbon': [
    { from: '2026-12-01T08:00:00Z', rates: { inputPerMillion: 4.00, cacheWritePerMillion: 5.00, cachedInputPerMillion: 0.20, outputPerMillion: 20.00 } },
  ],
  'gemini-4-argon': [
    { from: '2026-12-01T08:00:00Z', rates: { inputPerMillion: 4.00, cacheWritePerMillion: 5.00, cachedInputPerMillion: 0.20, outputPerMillion: 20.00 } },
  ],
  // Flash: promotional rates through 2026-12-31, then $1.50/$7.50/$0.15.
  'gemini-3-8-flash': [
    { from: '2027-01-01T08:00:00Z', rates: { inputPerMillion: 1.50, cacheWritePerMillion: 1.875, cachedInputPerMillion: 0.15, outputPerMillion: 7.50 } },
  ],
}

/**
 * Return the per-token cost rates for `billing` as of `at` (default: now).
 *
 * Checks `MODEL_PRICE_STEPS` first: if a step's `from` time is on or before
 * `at`, the latest such step's rates are used; otherwise (or when no step
 * exists) the flat `MODEL_DOLLAR_COSTS` entry is returned.
 *
 * **This is the single gateway to model pricing.** Every caller that used to
 * read `MODEL_DOLLAR_COSTS[billing]` directly must go through here so dated
 * price changes are automatically applied everywhere.
 */
export function getModelDollarCosts(billing: string, at: Date = new Date()): ModelPriceRates {
  const steps = MODEL_PRICE_STEPS[billing as BillingModel]
  if (steps && steps.length > 0) {
    const atMs = at.getTime()
    // Walk from most-recent to oldest; return first step whose `from` <= at.
    for (let i = steps.length - 1; i >= 0; i--) {
      if (Date.parse(steps[i]!.from) <= atMs) return steps[i]!.rates
    }
  }
  return MODEL_DOLLAR_COSTS[billing as BillingModel] ?? MODEL_DOLLAR_COSTS.sonnet
}

/**
 * Calculate raw dollar cost from token counts and a model identifier.
 * Resolves the model to its billing bucket first.
 *
 * `inputTokens` = non-cached input. Pass cached/write counts separately.
 * Pass `at` to price at a specific point in time (default: now), which lets
 * callers or tests override the Dec-1 / Jan-1 price steps deterministically.
 */
export function calculateDollarCost(
  modelOrAgentMode: string | undefined,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number = 0,
  cacheWriteTokens: number = 0,
  at: Date = new Date(),
): number {
  const billing = modelOrAgentMode ? getModelBillingModel(modelOrAgentMode) : 'sonnet'
  const costs = getModelDollarCosts(billing, at)
  return (
    (inputTokens * costs.inputPerMillion / 1_000_000) +
    (cacheWriteTokens * costs.cacheWritePerMillion / 1_000_000) +
    (cachedInputTokens * costs.cachedInputPerMillion / 1_000_000) +
    (outputTokens * costs.outputPerMillion / 1_000_000)
  )
}

// ---------------------------------------------------------------------------
// Capability reliability
// ---------------------------------------------------------------------------

/** Result of a capability lookup, with `unknown` for unrated entries. */
export type CapabilityRating = CapabilityReliability | 'unknown'

/**
 * Reliability rating for a model on the subagent-orchestration
 * capability (`agent_spawn` / `agent_create` / `agent_result`).
 *
 * - Static catalog hit with a `capabilities.subagentOrchestration` value
 *   returns that value verbatim.
 * - Catalog hit without an explicit value returns `'unknown'`.
 * - OpenRouter (dynamic) and unknown model IDs always return `'unknown'`
 *   — we have no internal eval data to vouch for them.
 *
 * Admin UI uses this to inline a "verify before relying on multi-agent
 * flows" warning beside flagged or unknown models.
 */
export function getSubagentOrchestrationReliability(id: string): CapabilityRating {
  if (!id || id === AUTO_MODEL_ID) return 'unknown'
  if (isOpenRouterModel(id)) return 'unknown'
  const entry = getModelEntry(id)
  return entry?.capabilities?.subagentOrchestration ?? 'unknown'
}

// ---------------------------------------------------------------------------
// Filtered model lists (for UI pickers)
// ---------------------------------------------------------------------------

export interface AvailableModelFilter {
  generation?: ModelGeneration
  kind?: ModelKind
  provider?: Provider
  tier?: ModelTier
}

/**
 * Get a filtered list of models from the catalog. Defaults to current-generation
 * models suitable for UI pickers.
 */
export function getAvailableModels(filter: AvailableModelFilter = { generation: 'current' }): ModelEntry[] {
  return Object.values(MODEL_CATALOG).filter(entry => {
    if (filter.generation && entry.generation !== filter.generation) return false
    if ((filter.kind ?? 'chat') !== ((entry as ModelEntry).kind ?? 'chat')) return false
    if (filter.provider && entry.provider !== filter.provider) return false
    if (filter.tier && entry.tier !== filter.tier) return false
    return true
  })
}

/**
 * Human-readable group label for a provider. Used both by `getModelsByProvider`
 * and by client pickers that group cloud-resolved models (which carry only a
 * raw `provider` string) so the labelling stays consistent in one place.
 */
export function getProviderLabel(provider: string): string {
  if (provider === 'anthropic') return 'Anthropic'
  if (provider === 'openai') return 'OpenAI'
  if (provider === 'google') return 'Google'
  if (provider === 'openrouter') return 'OpenRouter'
  return provider
}

/**
 * Get current-generation models grouped by provider, suitable for UI display.
 */
export function getModelsByProvider(): Array<{ label: string; models: ModelEntry[] }> {
  const current = getAvailableModels({ generation: 'current' })
  const groups: Record<string, ModelEntry[]> = {}
  for (const entry of current) {
    const label = getProviderLabel(entry.provider)
    if (!groups[label]) groups[label] = []
    groups[label].push(entry)
  }
  return Object.entries(groups).map(([label, models]) => ({ label, models }))
}
