// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Single source of truth for LLM model IDs, display names, providers,
 * tiers, and aliases.
 *
 * Lifted into the SDK from `@shogo/model-catalog` (was AGPL) under MIT.
 * The original `@shogo/model-catalog` package is now a thin shim that
 * re-exports `@shogo-ai/sdk/model-catalog`, so existing consumers
 * continue to work without code changes.
 */

import { HIGGSFIELD_IMAGE_MODELS, HIGGSFIELD_VIDEO_MODELS } from './media-catalog.generated'

export { HIGGSFIELD_LEGACY_MODEL_ALIASES } from './media-overlay'

/** Special model ID that enables the intelligent model router. */
export const AUTO_MODEL_ID = 'auto' as const

export type Provider = 'anthropic' | 'openai' | 'google' | 'local' | 'openrouter' | 'custom'

/** Prefix used for OpenRouter model IDs in our catalog/allowlist. The ID
 * after the prefix is the canonical OpenRouter model id (e.g.
 * `openrouter:meta-llama/llama-3.1-405b-instruct`). The prefix lets
 * `inferProviderFromModel` route requests without colliding with native
 * Anthropic/OpenAI model names. */
export const OPENROUTER_MODEL_PREFIX = 'openrouter:' as const
export type ImageProvider = 'openai' | 'google' | 'local' | 'higgsfield'
export type VideoProvider = 'higgsfield' | 'google'
export type ModelTier = 'economy' | 'standard' | 'premium'
/**
 * Every model family, as a runtime array so consumers that *validate* against
 * it (the super-admin catalog API, the admin form's segmented control) share
 * one list with the {@link ModelFamily} type instead of hand-copying it. A
 * hand-copied copy silently loses a member — `gemini` went missing that way
 * and every Gemini edit was rejected with a 400 (SHO-558).
 */
export const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'gpt', 'gemini', 'other'] as const
export type ModelFamily = (typeof MODEL_FAMILIES)[number]
export type ModelGeneration = 'current' | 'legacy'
export type ModelKind = 'chat' | 'live'
export type BillingModel =
  | 'gpt-5.4-nano' | 'haiku' | 'gpt-5.4-mini' | 'sonnet' | 'opus' | 'claude-fable-5-1'
  | 'gpt-6-astra' | 'gpt-6-sol' | 'gpt-6-luna' | 'gpt-5.6-sol' | 'gpt-5.6-terra' | 'gpt-5.6-luna'
  | 'gpt-live-1' | 'gpt-live-1.1'
  | 'claude-opus-5-5' | 'claude-haiku-5-5'
  | 'gemini-3-1-pro' | 'gemini-3-8-flash' | 'gemini-3-5-flash-lite' | 'gemini-4-argon'
  | 'gemini-4-carbon' | 'gemini-4-neon' | 'gemini-4-hydrogen'
  | 'gemini-4-live'
export type AgentMode = 'basic' | 'advanced'

/**
 * Empirical reliability of a model on a specific agent capability.
 *
 * - `reliable`: passes the relevant smoke eval consistently in CI.
 * - `flaky`: passes sometimes; admins should verify with their own
 *   workload before relying on it for the capability.
 * - `unsupported`: known to not work for this capability (e.g. tool
 *   calling absent, subagent tools never invoked).
 *
 * Models without a `capabilities` entry are simply unrated — the admin
 * UI treats unrated as "unknown, verify before relying on it".
 */
export type CapabilityReliability = 'reliable' | 'flaky' | 'unsupported'

export interface ModelCapabilities {
  /** Optional upstream protocol identity used for provider-specific routing. */
  upstream?: string
  /** Explicit reasoning effort variants supported by a custom provider. */
  reasoningEfforts?: ReasoningEffort[]
  /**
   * How reliably the model orchestrates subagents (`agent_spawn`,
   * `agent_create`, `agent_result`). Multi-agent flows like canvas
   * builds rely on the supervisor model spawning specialized children
   * and awaiting their results; small / older models often emit
   * `agent_spawn` calls without ever waiting on `agent_result`, leaving
   * the pipeline stuck. See the MiMo eval bucket-D analysis for the
   * specific failure mode.
   */
  subagentOrchestration?: CapabilityReliability
  /**
   * Whether this model accepts `input_audio` content blocks natively over
   * the OpenAI-compatible chat/completions wire format (as opposed to
   * requiring audio to be transcribed to text before it reaches the model).
   * Absent/`undefined` means "no native audio input" — callers should fall
   * back to Whisper transcription (see `transcribeAudioParts`).
   */
  supportsAudioInput?: boolean
  /**
   * Whether this model accepts video input natively. Absent/`undefined` means
   * "no native video input" — callers must not send video bytes to it.
   *
   * Two wire shapes satisfy this flag: OpenRouter's `video_url` block, and
   * Google's OpenAI-compatible endpoint, which decodes video from the same
   * `image_url` + `data:video/*` block pi-ai already emits (probed 2026-11-21,
   * SHO-495). The proxy picks the shape from the model's provider; callers
   * only decide whether video may leave the process.
   */
  supportsVideoInput?: boolean
  /**
   * What one sampled video frame costs this model, in prompt tokens.
   *
   * Each provider converts the frames it receives into image tokens, and the
   * rate differs enough to matter: Gemini 4 charges about 73 tokens per frame
   * while OpenRouter-hosted video models charge about 300 (both measured in
   * #2268). `read_file` divides its frame budget by this number, so an
   * unknown rate makes the budget wrong rather than merely imprecise. Absent
   * means `DEFAULT_VIDEO_TOKENS_PER_FRAME`.
   */
  videoTokensPerFrame?: number
}

/**
 * Provider effort accepted by a model. `none` and `max` are distinct from
 * Shogo's legacy `off` and `xhigh` values; model catalogs list only the
 * provider's documented choices. `Default` is represented by no value.
 */
export const REASONING_EFFORTS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

/**
 * Per-token list prices for a Live session model, in USD per 1M tokens (raw
 * provider cost; the usage markup is applied at billing time). Live sessions on
 * these models are billed from the provider's own `usageMetadata`, so the
 * audio and text buckets are priced separately — audio tokens cost an order of
 * magnitude more than text, and thinking tokens bill as text output.
 */
export interface LivePricing {
  audioInPerMillion: number
  audioOutPerMillion: number
  textInPerMillion: number
  textOutPerMillion: number
}

export interface ModelEntry {
  id: string
  provider: Provider
  apiModel: string
  displayName: string
  shortDisplayName: string
  tier: ModelTier
  family: ModelFamily
  generation: ModelGeneration
  /** `chat` models use the OpenAI-compatible LLM gateway; `live` models use a session transport. */
  kind?: ModelKind
  billingModel: BillingModel
  maxOutputTokens: number
  /** Provider charge in USD per minute for session-based models. */
  usdPerMinute?: number
  /**
   * Provider charge in USD per minute while the session is parked somewhere
   * cheaper — GPT-Live's standby rate. Absent when the provider has no such
   * mode, in which case every second bills at `usdPerMinute`.
   */
  usdPerMinuteStandby?: number
  /**
   * Per-token list prices for a session model billed from the provider's own
   * usage report instead of a flat per-minute rate. Takes precedence over
   * `usdPerMinute` when both are present.
   */
  livePricing?: LivePricing
  /**
   * Optional capability ratings — see `ModelCapabilities`. Absent for
   * unrated catalog entries and for dynamically-added OpenRouter
   * models (those don't go through this static catalog at all).
   */
  capabilities?: ModelCapabilities
  /** Admin-controlled position in the user-facing model picker. */
  sortOrder?: number
  /** Short blurb shown in the model picker info panel. */
  description?: string
  /** Total context window in tokens (distinct from `maxOutputTokens`). */
  contextWindow?: number
  /** Reasoning effort applied when this model runs (drives `thinkingLevel`). */
  reasoningEffort?: ReasoningEffort
  /** Optional explicit effort variants; provider defaults are resolved centrally. */
  reasoningEfforts?: ReasoningEffort[]
  /**
   * Anthropic thinking API shape. `adaptive` models reject the legacy
   * budget-based `thinking.type: "enabled"` block with a 400. Required on
   * every Anthropic entry (enforced by thinking.test.ts) so a new model
   * can't ship without someone deciding it.
   */
  thinkingApi?: 'adaptive' | 'budget'
}

export interface ImageModelCapabilities {
  textToImage: boolean
  /** Accepts reference images (edits, character/style references). */
  imageToImage: boolean
  /** Most reference images one request accepts. 0 when `imageToImage` is false. */
  maxReferenceImages: number
}

/**
 * One request field a media endpoint documents, with the constraints the
 * vendor's schema states. Generated from `docs/vendors/higgsfield/catalog.json`,
 * never hand-written, so `generate_image` / `generate_video` can advertise and
 * validate every knob a model has instead of a hardcoded subset.
 */
export interface ModelOptionField {
  name: string
  /** `string`, `integer`, `number`, `boolean`, `array`, `object` or `any`. */
  type: string
  /** Required by at least one endpoint that declares it. */
  required?: boolean
  /** Allowed values, when the vendor restricts them. */
  enum?: readonly string[]
  minimum?: number
  maximum?: number
  multipleOf?: number
  default?: string | number | boolean
  title?: string
  /** Array item type, for `type: "array"`. */
  items?: string
  /** Item schema, for arrays of objects (`multi_prompt[]`). */
  itemFields?: Readonly<Record<string, ModelOptionField>>
  minItems?: number
  maxItems?: number
  maxLength?: number
  /** Endpoints that declare this field — a grouped model has several. */
  endpoints?: readonly string[]
}

export interface ImageModelEntry {
  id: string
  provider: ImageProvider
  apiModel: string
  displayName: string
  /** Endpoint for requests with reference images, when it differs from `apiModel`. */
  editApiModel?: string
  capabilities: ImageModelCapabilities
  /** One line telling an agent when to pick this model. */
  bestFor?: string
  /** Retired upstream: kept so old ids still resolve and bill, hidden from model lists. */
  retired?: boolean
  /**
   * Still routable but superseded: dropped from the tool descriptions agents
   * read, still listed (flagged) by `list_media_models`. `replacement` names
   * the model to use instead.
   */
  deprecated?: boolean
  replacement?: string
  /**
   * Upstream list price for one generation, in USD, for providers that price
   * per request (Higgsfield). The exact amount billed is the `/estimate`
   * captured at submit time; this is the display fallback.
   */
  usdPerRequest?: number
  /** Every endpoint this model can submit to (`apiModel`, plus `editApiModel`). */
  endpoints?: readonly string[]
  /** The documented field that carries reference images, when the model takes them. */
  referenceField?: { name: string; multiple: boolean }
  /**
   * The model's quality vocabulary when it is not the generic tier order —
   * e.g. Ideogram's `rendering_speed` DEFAULT/QUALITY.
   */
  quality?: { field: string; standard: string; hd: string }
  /** Documented request fields, keyed by endpoint id. */
  optionsByEndpoint?: Readonly<Record<string, readonly ModelOptionField[]>>
}

export interface VideoModelEntry {
  id: string
  provider: VideoProvider
  displayName: string
  /** Text-to-video endpoint. Absent on image-to-video-only families. */
  textToVideoApiModel?: string
  /**
   * One upstream model id that serves every mode, for providers whose API has
   * a single generation entry point (Google Omni). Providers with one endpoint
   * per mode use `textToVideoApiModel` / `imageToVideoApiModel` instead.
   */
  apiModel?: string
  /**
   * Modes a single-`apiModel` provider serves (`Google Omni`): everything it
   * can do is one `interactions` call with a different prompt or `task`.
   * Absent for endpoint-per-mode providers, where the endpoints say it.
   */
  modes?: readonly ('text_to_video' | 'image_to_video' | 'reference_to_video' | 'edit' | 'extend')[]
  /** Image-to-video endpoint (animates `start_image`). */
  imageToVideoApiModel?: string
  /** Durations in seconds the model accepts. Empty when the clip follows a source video. */
  durations: readonly number[]
  defaultDuration: number
  /** Aspect ratios the model takes as a parameter. Empty: output framing is fixed or follows the start image. */
  aspectRatios: readonly string[]
  /** Upstream list price per generated second, in USD (per-second priced providers). */
  usdPerSecond?: number
  /** Price per second when native audio is on. Absent when the model has no audio. */
  usdPerSecondWithAudio?: number
  /** Upstream list price for one clip, in USD (per-request priced providers: Higgsfield). */
  usdPerRequest?: number
  /**
   * Price per generated second by resolution tier, for models whose vendor
   * publishes a rate card instead of quoting a price up front. Genjutsu
   * workflows answer `/estimate` with prose, so the proxy bills
   * `rate(resolution) × source seconds`; Google Omni is billed from the
   * interaction's own usage tokens on completion, and this table is the
   * submit-time hold and the listing's advertised price.
   */
  usdPerSecondByResolution?: Record<string, number>
  /** Most reference images (character/object elements) one request accepts. */
  maxReferenceImages: number
  /** Most reference audio clips (recorded voice tracks) one request accepts. 0 when the model takes none. */
  maxReferenceAudio: number
  /**
   * Endpoint that takes reference images and audio together, so a clip can
   * lip-sync to a recorded voice. Absent when the model has no such endpoint.
   */
  referenceToVideoApiModel?: string
  bestFor?: string
  /** Still routable but superseded — see `ImageModelEntry.deprecated`. */
  deprecated?: boolean
  replacement?: string
  /** Resolution tiers the model accepts (`480p` / `720p` / `1080p`). Empty when fixed. */
  resolutions?: readonly string[]
  defaultResolution?: string
  /** Takes a source video and edits it (Genjutsu workflows) instead of generating from scratch. */
  sourceVideo?: boolean
  /**
   * Genjutsu workflow this entry runs. `restyle` additionally requires a
   * `preset_id` from the restyle preset catalog.
   */
  genjutsu?: 'motion_transfer' | 'object_swap' | 'restyle'
  /** Minimum source-video duration in seconds (Genjutsu). */
  minSourceSeconds?: number
  /** Maximum source-video duration in seconds before the provider trims it (Genjutsu). */
  maxSourceSeconds?: number
  /** Minimum source pixels per frame (width × height), when the workflow requires it. */
  minSourcePixels?: number
  /** Maximum source-video size in bytes (Genjutsu restyle caps this at 200 MiB). */
  maxSourceBytes?: number
  /** Every endpoint this model can submit to (`textToVideoApiModel`, plus `imageToVideoApiModel`). */
  endpoints?: readonly string[]
  /** Documented request fields, keyed by endpoint id. */
  optionsByEndpoint?: Readonly<Record<string, readonly ModelOptionField[]>>
  /** Native audio: the endpoint declares `sound` or `generate_audio`. */
  audio?: boolean
  /**
   * The model interpolates between two stills, on a provider whose request has
   * no documented last-frame field to read it from (Google Omni: a second
   * `image` block in `input`).
   */
  lastFrame?: boolean
}

export type MusicProvider = 'google'

/**
 * One music-generation model (Google Lyria). Unlike image/video these are
 * priced per generated track, not per second or per resolution tier, and they
 * are called through Google's Interactions API rather than `:predict`.
 */
export interface MusicModelEntry {
  id: string
  provider: MusicProvider
  apiModel: string
  displayName: string
  /** One line telling an agent when to pick this model. */
  bestFor?: string
  /** Fixed track length in seconds; absent when the prompt controls it. */
  durationSeconds?: number
  /** Longest track the model will produce, in seconds. */
  maxDurationSeconds: number
  /** Upstream list price for one track, in USD. */
  usdPerRequest: number
  /** Container the model returns. */
  outputFormat: 'mp3'
}


// ---------------------------------------------------------------------------
// Chat Model Catalog — single source of truth
// ---------------------------------------------------------------------------

export const MODEL_CATALOG = {
  // Anthropic — current generation
  'claude-opus-5-5': {
    id: 'claude-opus-5-5',
    provider: 'anthropic',
    apiModel: 'claude-opus-5-5',
    thinkingApi: 'adaptive',
    displayName: 'Claude Opus 5.5',
    shortDisplayName: 'Opus 5.5',
    tier: 'premium',
    family: 'opus',
    generation: 'current',
    // Dedicated bucket — 20% cheaper than Opus 5 on input/output and 60%
    // cheaper on cache reads (see MODEL_DOLLAR_COSTS['claude-opus-5-5']),
    // so it can't reuse the shared 'opus' bucket.
    billingModel: 'claude-opus-5-5',
    // Same 1M-token window as the rest of the current generation. Without this
    // the threshold fell back to the 200k *window* (≈168k after reserve) while
    // the provider happily accepted 400k — one opus-5-5 turn grew that large
    // with nothing summarized (SHO-96).
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    // Released 2026-09-22. Not yet run through the subagent-smoke eval —
    // unrated until verified (see `ModelCapabilities` doc comment above).
  },
  'claude-sonnet-5': {
    id: 'claude-sonnet-5',
    provider: 'anthropic',
    apiModel: 'claude-sonnet-5',
    thinkingApi: 'adaptive',
    displayName: 'Claude Sonnet 5',
    shortDisplayName: 'Sonnet 5',
    tier: 'premium',
    family: 'sonnet',
    generation: 'current',
    billingModel: 'sonnet',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  'claude-fable-5-1': {
    id: 'claude-fable-5-1',
    provider: 'anthropic',
    apiModel: 'claude-fable-5-1',
    thinkingApi: 'adaptive',
    displayName: 'Claude Fable 5.1',
    shortDisplayName: 'Fable 5.1',
    tier: 'premium',
    family: 'fable',
    generation: 'current',
    billingModel: 'claude-fable-5-1',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  'claude-haiku-5-5': {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    apiModel: 'claude-haiku-5-5',
    thinkingApi: 'adaptive',
    displayName: 'Claude Haiku 5.5',
    shortDisplayName: 'Haiku 5.5',
    tier: 'economy',
    family: 'haiku',
    generation: 'current',
    // Dedicated bucket — 10x cheaper than the shared `haiku` bucket (Haiku 4.5
    // rates) and tiered above 100k input tokens, so it cannot reuse it.
    billingModel: 'claude-haiku-5-5',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    // Released 2026-10-07. Not yet run through the subagent-smoke eval —
    // unrated until verified (see `ModelCapabilities` doc comment above).
  },
  'claude-haiku-4-5-20251001': {
    id: 'claude-haiku-4-5-20251001',
    provider: 'anthropic',
    apiModel: 'claude-haiku-4-5-20251001',
    thinkingApi: 'budget',
    displayName: 'Claude Haiku 4.5',
    shortDisplayName: 'Haiku 4.5',
    tier: 'economy',
    family: 'haiku',
    // Superseded by Haiku 5.5 as the current-gen economy model on 2026-10-13 —
    // kept addressable by its own id but no longer claims the shared
    // `haiku`/`claude-haiku` aliases (see aliases.ts), same handoff pattern
    // used for every prior Haiku release.
    generation: 'legacy',
    billingModel: 'haiku',
    maxOutputTokens: 64_000,
    capabilities: { subagentOrchestration: 'reliable' },
  },

  // Anthropic — legacy
  'claude-opus-5': {
    id: 'claude-opus-5',
    provider: 'anthropic',
    apiModel: 'claude-opus-5',
    thinkingApi: 'adaptive',
    displayName: 'Claude Opus 5',
    shortDisplayName: 'Opus 5',
    tier: 'premium',
    family: 'opus',
    // Superseded by Opus 5.5 as the current-gen flagship on 2026-09-22 —
    // kept addressable by its own id but no longer claims the shared
    // `opus`/`claude-opus` aliases (see aliases.ts), same handoff pattern
    // used for every prior Opus release.
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  'claude-opus-4-7': {
    id: 'claude-opus-4-7',
    provider: 'anthropic',
    apiModel: 'claude-opus-4-7',
    thinkingApi: 'adaptive',
    displayName: 'Claude Opus 4.7',
    shortDisplayName: 'Opus 4.7',
    tier: 'premium',
    family: 'opus',
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 128_000,
    capabilities: { subagentOrchestration: 'reliable' },
  },
  'claude-sonnet-4-6': {
    id: 'claude-sonnet-4-6',
    provider: 'anthropic',
    apiModel: 'claude-sonnet-4-6',
    thinkingApi: 'adaptive',
    displayName: 'Claude Sonnet 4.6',
    shortDisplayName: 'Sonnet 4.6',
    tier: 'standard',
    family: 'sonnet',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 64_000,
    capabilities: { subagentOrchestration: 'reliable' },
  },
  'claude-opus-4-6': {
    id: 'claude-opus-4-6',
    provider: 'anthropic',
    apiModel: 'claude-opus-4-6',
    thinkingApi: 'adaptive',
    displayName: 'Claude Opus 4.6',
    shortDisplayName: 'Opus 4.6',
    tier: 'premium',
    family: 'opus',
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 128_000,
  },
  'claude-sonnet-4-5-20250929': {
    id: 'claude-sonnet-4-5-20250929',
    provider: 'anthropic',
    apiModel: 'claude-sonnet-4-5-20250929',
    thinkingApi: 'budget',
    displayName: 'Claude Sonnet 4.5',
    shortDisplayName: 'Sonnet 4.5',
    tier: 'standard',
    family: 'sonnet',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 64_000,
  },
  'claude-opus-4-5-20251101': {
    id: 'claude-opus-4-5-20251101',
    provider: 'anthropic',
    apiModel: 'claude-opus-4-5-20251101',
    thinkingApi: 'budget',
    displayName: 'Claude Opus 4.5',
    shortDisplayName: 'Opus 4.5',
    tier: 'premium',
    family: 'opus',
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 64_000,
  },
  'claude-opus-4-1-20250805': {
    id: 'claude-opus-4-1-20250805',
    provider: 'anthropic',
    apiModel: 'claude-opus-4-1-20250805',
    thinkingApi: 'budget',
    displayName: 'Claude Opus 4.1',
    shortDisplayName: 'Opus 4.1',
    tier: 'premium',
    family: 'opus',
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 32_000,
  },
  'claude-sonnet-4-20250514': {
    id: 'claude-sonnet-4-20250514',
    provider: 'anthropic',
    apiModel: 'claude-sonnet-4-20250514',
    thinkingApi: 'budget',
    displayName: 'Claude Sonnet 4',
    shortDisplayName: 'Sonnet 4',
    tier: 'standard',
    family: 'sonnet',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 64_000,
  },
  'claude-3-7-sonnet-20250219': {
    id: 'claude-3-7-sonnet-20250219',
    provider: 'anthropic',
    apiModel: 'claude-3-7-sonnet-20250219',
    thinkingApi: 'budget',
    displayName: 'Claude 3.7 Sonnet',
    shortDisplayName: 'Sonnet 3.7',
    tier: 'standard',
    family: 'sonnet',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 128_000,
  },
  'claude-opus-4-20250514': {
    id: 'claude-opus-4-20250514',
    provider: 'anthropic',
    apiModel: 'claude-opus-4-20250514',
    thinkingApi: 'budget',
    displayName: 'Claude Opus 4',
    shortDisplayName: 'Opus 4',
    tier: 'premium',
    family: 'opus',
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 32_000,
  },
  'claude-3-haiku-20240307': {
    id: 'claude-3-haiku-20240307',
    provider: 'anthropic',
    apiModel: 'claude-3-haiku-20240307',
    thinkingApi: 'budget',
    displayName: 'Claude 3 Haiku',
    shortDisplayName: 'Haiku 3',
    tier: 'economy',
    family: 'haiku',
    generation: 'legacy',
    billingModel: 'haiku',
    maxOutputTokens: 4_096,
  },

  // OpenAI — current generation
  'gpt-6-astra': {
    id: 'gpt-6-astra',
    provider: 'openai',
    apiModel: 'gpt-6-astra',
    displayName: 'GPT-6 Astra',
    shortDisplayName: 'Astra',
    tier: 'premium',
    family: 'gpt',
    generation: 'current',
    billingModel: 'gpt-6-astra',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  // GPT-6 Sol/Luna (announced 2026-09-22) take over the `sol`/`luna` slots
  // from their GPT-5.6 namesakes at half the price — see MODEL_DOLLAR_COSTS
  // and the GPT-5.6 Sol/Luna entries below, which flip to `legacy`/stay
  // `legacy` in this same change.
  'gpt-6-sol': {
    id: 'gpt-6-sol',
    provider: 'openai',
    apiModel: 'gpt-6-sol',
    displayName: 'GPT-6 Sol',
    shortDisplayName: 'Sol',
    tier: 'premium',
    family: 'gpt',
    generation: 'current',
    billingModel: 'gpt-6-sol',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  'gpt-6-luna': {
    id: 'gpt-6-luna',
    provider: 'openai',
    apiModel: 'gpt-6-luna',
    displayName: 'GPT-6 Luna',
    shortDisplayName: 'Luna',
    tier: 'economy',
    family: 'gpt',
    generation: 'current',
    billingModel: 'gpt-6-luna',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  // GPT-5.6 Terra has no GPT-6 successor yet — stays current.
  'gpt-5.6-terra': {
    id: 'gpt-5.6-terra',
    provider: 'openai',
    apiModel: 'gpt-5.6-terra',
    displayName: 'GPT-5.6 Terra',
    shortDisplayName: 'Terra',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    billingModel: 'gpt-5.6-terra',
    maxOutputTokens: 128_000,
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  'gpt-live-1': {
    id: 'gpt-live-1',
    provider: 'openai',
    apiModel: 'gpt-live-1',
    displayName: 'GPT-Live 1',
    shortDisplayName: 'GPT-Live 1',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    kind: 'live',
    billingModel: 'gpt-live-1',
    maxOutputTokens: 0,
    usdPerMinute: 0.05,
    // A session minted with `wake_policy: { type: 'speech' }` and an
    // `idle_timeout_s` drops into standby after that many seconds of silence and
    // bills at this rate until speech wakes it ($0.02/min instead of $0.05/min).
    usdPerMinuteStandby: 0.02,
    description: 'Full-duplex voice conversations with interruption handling and backend delegation.',
  },
  // GPT-Live 1.1 is the successor and the EZ Mode / relay default (SHO-681).
  // Same published rates as GPT-Live 1, so standby metering carries over. The
  // 1.0 entry stays: SDK callers still pass `gpt-live-1` by name.
  'gpt-live-1.1': {
    id: 'gpt-live-1.1',
    provider: 'openai',
    apiModel: 'gpt-live-1.1',
    displayName: 'GPT-Live 1.1',
    shortDisplayName: 'GPT-Live 1.1',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    kind: 'live',
    billingModel: 'gpt-live-1.1',
    maxOutputTokens: 0,
    usdPerMinute: 0.05,
    usdPerMinuteStandby: 0.02,
    description: 'Full-duplex voice conversations with interruption handling and backend delegation.',
  },

  // OpenAI — audio-native (accepts `input_audio` content blocks directly;
  // see packages/agent-runtime/src/file-attachment-utils.ts for the
  // Whisper-transcription fallback used by every other model).
  'gpt-audio': {
    id: 'gpt-audio',
    provider: 'openai',
    apiModel: 'gpt-audio',
    displayName: 'GPT Audio',
    shortDisplayName: 'GPT Audio',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    // NOTE: OpenAI bills audio input/output tokens at a much higher
    // per-token rate than text (no bucket in MODEL_DOLLAR_COSTS
    // differentiates audio tokens from text tokens today). Using the
    // most expensive existing bucket ('opus') as a conservative
    // placeholder so audio usage isn't underbilled; replace with a
    // dedicated audio billing bucket before shipping this broadly.
    billingModel: 'opus',
    maxOutputTokens: 4_096,
    description: 'Accepts spoken audio directly as input (input_audio content blocks) and can respond in text or generated speech.',
    capabilities: { supportsAudioInput: true },
  },

  // Google — current generation. Reached through the AI proxy's
  // OpenAI-compatible Gemini endpoint (`/v1beta/openai/chat/completions`), so
  // every surface (pod, desktop, cloud) needs only a Google key on the API
  // server, never in the runtime.
  //
  // `contextWindow` is 200k on 3.1 Pro even though Google serves 1M: its price
  // steps up above 200k input tokens ($4/$18 per 1M vs $2/$12) and
  // `MODEL_DOLLAR_COSTS` is a flat per-bucket table, so serving the long
  // context would be billed at the short-context rate. Cap it instead.
  'gemini-4-carbon': {
    id: 'gemini-4-carbon',
    provider: 'google',
    apiModel: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    shortDisplayName: 'Carbon',
    tier: 'premium',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-4-carbon',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    reasoningEffort: 'medium',
    description: "Google's strongest reasoner: deep maths, complex software engineering and long-horizon agentic tasks.",
    capabilities: { supportsVideoInput: true, videoTokensPerFrame: 73 },
  },
  'gemini-4-argon': {
    id: 'gemini-4-argon',
    provider: 'google',
    apiModel: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    shortDisplayName: 'Argon',
    tier: 'premium',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-4-argon',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    reasoningEffort: 'high',
    description: "Google's flagship reasoner: complex software engineering, deep maths and multimodal analysis.",
    capabilities: { supportsVideoInput: true, videoTokensPerFrame: 73 },
  },
  'gemini-4-neon': {
    id: 'gemini-4-neon',
    provider: 'google',
    apiModel: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    shortDisplayName: 'Neon',
    tier: 'premium',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-4-neon',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    reasoningEffort: 'medium',
    description: 'Fast frontier model: low-latency reasoning for time-sensitive agent turns.',
    capabilities: { supportsVideoInput: true, videoTokensPerFrame: 73 },
  },
  'gemini-4-hydrogen': {
    id: 'gemini-4-hydrogen',
    provider: 'google',
    apiModel: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    shortDisplayName: 'Hydrogen',
    tier: 'standard',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-4-hydrogen',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    reasoningEffort: 'low',
    description: 'Everyday workhorse: fast, affordable, and capable enough for most agent sub-tasks.',
    capabilities: { supportsVideoInput: true, videoTokensPerFrame: 73 },
  },
  // Gemini Live is WebSocket-only (`BidiGenerateContent`) — no WebRTC, no
  // server-run backend — so it reaches us through the Live relay's Gemini leg
  // rather than the OpenAI-compatible endpoint the chat models above use.
  //
  // Billed from Gemini's own `usageMetadata`, not by the minute: Google
  // charges audio in/out and text in/out separately, and thinking tokens bill
  // as text output. Audio tokens run at 25/sec, so these rates work out to
  // ~$0.0045/min audio in and $0.018/min audio out. Text output — including
  // `thoughtsTokenCount` — is $4.50/1M on Google's published card
  // (ai.google.dev/gemini-api/docs/pricing), the single most expensive bucket
  // a voice session can reach, so it must never be priced below that.
  'gemini-4-live': {
    id: 'gemini-4-live',
    provider: 'google',
    apiModel: 'gemini-4-live',
    displayName: 'Gemini 4 Live',
    shortDisplayName: 'Gemini Live',
    tier: 'standard',
    family: 'gemini',
    generation: 'current',
    kind: 'live',
    billingModel: 'gemini-4-live',
    maxOutputTokens: 0,
    contextWindow: 131_072,
    livePricing: {
      audioInPerMillion: 3.00,
      audioOutPerMillion: 12.00,
      textInPerMillion: 0.75,
      textOutPerMillion: 4.50,
    },
    description: 'Full-duplex Gemini voice with interruption handling, function calls and Google Search.',
  },
  'gemini-3.1-pro-preview': {
    id: 'gemini-3.1-pro-preview',
    provider: 'google',
    apiModel: 'gemini-3.1-pro-preview',
    displayName: 'Gemini 3.1 Pro',
    shortDisplayName: 'Gemini 3.1 Pro',
    tier: 'premium',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-3-1-pro',
    contextWindow: 200_000,
    maxOutputTokens: 65_536,
    reasoningEffort: 'high',
    description: 'Google\'s flagship reasoning model: long-horizon agentic work, large-codebase analysis and multimodal input.',
    // Not yet run through the subagent-smoke eval — unrated until verified
    // (see `ModelCapabilities` doc comment above).
  },
  'gemini-3.8-flash': {
    id: 'gemini-3.8-flash',
    provider: 'google',
    apiModel: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    shortDisplayName: 'Gemini 3.8 Flash',
    tier: 'standard',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-3-8-flash',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    reasoningEffort: 'medium',
    description: 'The current Gemini Flash: fast and cheap enough for everyday agent turns, with a 1M-token window.',
    capabilities: { supportsVideoInput: true },
  },
  'gemini-3.5-flash-lite': {
    id: 'gemini-3.5-flash-lite',
    provider: 'google',
    apiModel: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    shortDisplayName: 'Flash-Lite 3.5',
    tier: 'economy',
    family: 'gemini',
    generation: 'current',
    billingModel: 'gemini-3-5-flash-lite',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    reasoningEffort: 'minimal',
    description: 'The cheapest Gemini: high-volume translation, extraction and simple data processing.',
  },

  // OpenAI — legacy
  'gpt-5.6-sol': {
    id: 'gpt-5.6-sol',
    provider: 'openai',
    apiModel: 'gpt-5.6-sol',
    displayName: 'GPT-5.6 Sol',
    shortDisplayName: 'Sol',
    tier: 'premium',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'gpt-5.6-sol',
    maxOutputTokens: 128_000,
  },
  // Superseded by GPT-6 Luna (2026-09-22, 50% cheaper) — see the current-gen
  // 'gpt-6-luna' entry above.
  'gpt-5.6-luna': {
    id: 'gpt-5.6-luna',
    provider: 'openai',
    apiModel: 'gpt-5.6-luna',
    displayName: 'GPT-5.6 Luna',
    shortDisplayName: 'Luna',
    tier: 'economy',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'gpt-5.6-luna',
    maxOutputTokens: 128_000,
  },
  'gpt-5.5': {
    id: 'gpt-5.5',
    provider: 'openai',
    apiModel: 'gpt-5.5',
    displayName: 'GPT-5.5',
    shortDisplayName: 'GPT-5.5',
    tier: 'premium',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'opus',
    maxOutputTokens: 128_000,
    capabilities: { subagentOrchestration: 'reliable' },
  },
  'gpt-5-mini': {
    id: 'gpt-5-mini',
    provider: 'openai',
    apiModel: 'gpt-5-mini',
    displayName: 'GPT-5 Mini',
    shortDisplayName: 'GPT-5 Mini',
    tier: 'standard',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 128_000,
    capabilities: { subagentOrchestration: 'reliable' },
  },
  'gpt-5.4-mini': {
    id: 'gpt-5.4-mini',
    provider: 'openai',
    apiModel: 'gpt-5.4-mini',
    displayName: 'GPT-5.4 Mini',
    shortDisplayName: 'GPT-5.4 Mini',
    tier: 'economy',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'gpt-5.4-mini',
    maxOutputTokens: 128_000,
    capabilities: { subagentOrchestration: 'reliable' },
  },
  'gpt-5.4-nano': {
    id: 'gpt-5.4-nano',
    provider: 'openai',
    apiModel: 'gpt-5.4-nano',
    displayName: 'GPT-5.4 Nano',
    shortDisplayName: 'GPT-5.4 Nano',
    tier: 'economy',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'gpt-5.4-nano',
    maxOutputTokens: 128_000,
    // Nano routinely fails the subagent-smoke eval (skips agent_result).
    // Flag as flaky so admins see a warning before allowlisting it for
    // workflows that fan out to children.
    capabilities: { subagentOrchestration: 'flaky' },
  },
  'gpt-4.1': {
    id: 'gpt-4.1',
    provider: 'openai',
    apiModel: 'gpt-4.1',
    displayName: 'GPT-4.1',
    shortDisplayName: 'GPT-4.1',
    tier: 'standard',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 32_768,
  },
  'gpt-4o': {
    id: 'gpt-4o',
    provider: 'openai',
    apiModel: 'gpt-4o',
    displayName: 'GPT-4o',
    shortDisplayName: 'GPT-4o',
    tier: 'standard',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 16_384,
  },
  'gpt-4o-mini': {
    id: 'gpt-4o-mini',
    provider: 'openai',
    apiModel: 'gpt-4o-mini',
    displayName: 'GPT-4o Mini',
    shortDisplayName: 'GPT-4o Mini',
    tier: 'economy',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'haiku',
    maxOutputTokens: 16_384,
  },
  'gpt-4-turbo': {
    id: 'gpt-4-turbo',
    provider: 'openai',
    apiModel: 'gpt-4-turbo',
    displayName: 'GPT-4 Turbo',
    shortDisplayName: 'GPT-4 Turbo',
    tier: 'standard',
    family: 'gpt',
    generation: 'legacy',
    billingModel: 'sonnet',
    maxOutputTokens: 4_096,
  },
} as const satisfies Record<string, ModelEntry>

export type ModelId = keyof typeof MODEL_CATALOG

// ---------------------------------------------------------------------------
// Image Model Catalog
// ---------------------------------------------------------------------------

const TEXT_ONLY = { textToImage: true, imageToImage: false, maxReferenceImages: 0 } as const
const GPT_IMAGE = { textToImage: true, imageToImage: true, maxReferenceImages: 16 } as const


/**
 * Higgsfield is the only image/video provider: its models are generated from the
 * vendor snapshot (`media-catalog.generated.ts`, built by
 * `scripts/generate-media-catalog.ts`), so a model the vendor documents cannot
 * be missing and one it dropped cannot linger. Ids from the retired fal catalog
 * still resolve through `HIGGSFIELD_LEGACY_MODEL_ALIASES`.
 */
export const IMAGE_MODEL_CATALOG = {
  ...HIGGSFIELD_IMAGE_MODELS,
  'dall-e-3':       { id: 'dall-e-3',       provider: 'openai',  apiModel: 'dall-e-3',                          displayName: 'DALL-E 3', capabilities: TEXT_ONLY, retired: true },
  'dall-e-2':       { id: 'dall-e-2',       provider: 'openai',  apiModel: 'dall-e-2',                          displayName: 'DALL-E 2', capabilities: { textToImage: true, imageToImage: true, maxReferenceImages: 1 }, retired: true },
  'gpt-image-1':    { id: 'gpt-image-1',    provider: 'openai',  apiModel: 'gpt-image-1',                      displayName: 'GPT Image 1', capabilities: GPT_IMAGE },
  'gpt-image-1.5':  { id: 'gpt-image-1.5',  provider: 'openai',  apiModel: 'gpt-image-1.5',                    displayName: 'GPT Image 1.5', capabilities: GPT_IMAGE },
  'gpt-image-2':    { id: 'gpt-image-2',    provider: 'openai',  apiModel: 'gpt-image-2',                      displayName: 'GPT Image 2', capabilities: GPT_IMAGE, bestFor: 'Detailed prompt following and clean game or UI art' },
  'gpt-image-2.5-flare': { id: 'gpt-image-2.5-flare', provider: 'openai', apiModel: 'gpt-image-2.5-flare',      displayName: 'GPT Image 2.5 Flare', capabilities: GPT_IMAGE, bestFor: 'General-purpose default; strong prompt following and edits' },
  'imagen-4':       { id: 'imagen-4',       provider: 'google',  apiModel: 'imagen-4.0-generate-001',          displayName: 'Imagen 4', capabilities: TEXT_ONLY },
  'imagen-4-ultra': { id: 'imagen-4-ultra', provider: 'google',  apiModel: 'imagen-4.0-ultra-generate-001',    displayName: 'Imagen 4 Ultra', capabilities: TEXT_ONLY },
  'imagen-4-fast':  { id: 'imagen-4-fast',  provider: 'google',  apiModel: 'imagen-4.0-fast-generate-001',     displayName: 'Imagen 4 Fast', capabilities: TEXT_ONLY },
} as const satisfies Record<string, ImageModelEntry>

export type ImageModelId = keyof typeof IMAGE_MODEL_CATALOG

// ---------------------------------------------------------------------------
// Video Model Catalog
// ---------------------------------------------------------------------------

/**
 * Google Gemini Omni, through the Interactions API (the same
 * `POST /v1beta/interactions` Lyria uses). One model id serves every mode —
 * text-to-video, image-to-video, reference-to-video, edit and extend — as a
 * follow-up turn on `previous_interaction_id`.
 *
 * Google documents 1080p and 4K only as a *generation-time* option ("generated
 * using upscaling"): there is no standalone upscale endpoint, so re-rendering an
 * existing clip at a higher resolution is the follow-up turn the proxy sends.
 *
 * Prices are Google's published token rates converted at its per-resolution
 * output rate (ai.google.dev/gemini-api/docs/pricing, Nov 2026): 1,931 / 5,792
 * / 8,688 / 17,376 video tokens per second at 360p / 720p / 1080p / 4K, at
 * $12 per million output tokens — $0.023 / $0.07 / $0.104 / $0.209 per second.
 * Billing itself uses the interaction's own usage tokens, not this table.
 */
export const GOOGLE_VIDEO_MODELS = {
  'google-omni-1.2-flash': {
    id: 'google-omni-1.2-flash',
    provider: 'google',
    apiModel: 'gemini-omni-1.2-flash',
    displayName: 'Gemini Omni 1.2 Flash',
    modes: ['text_to_video', 'image_to_video', 'reference_to_video', 'edit', 'extend'],
    durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    defaultDuration: 10,
    aspectRatios: ['16:9', '9:16'],
    resolutions: ['360p', '720p', '1080p', '4k'],
    defaultResolution: '720p',
    usdPerSecondByResolution: { '360p': 0.023, '720p': 0.07, '1080p': 0.104, '4k': 0.209 },
    maxReferenceImages: 6,
    maxReferenceAudio: 0,
    audio: true,
    lastFrame: true,
    endpoints: ['gemini-omni-1.2-flash'],
    optionsByEndpoint: {
      'gemini-omni-1.2-flash': [
        {
          name: 'task',
          type: 'string',
          enum: ['text_to_video', 'image_to_video', 'reference_to_video', 'edit', 'extend'],
          title: 'Video task',
          endpoints: ['gemini-omni-1.2-flash'],
        },
      ],
    },
    bestFor:
      'Fast drafts at 360p, then upscale/edit/extend the same clip; first-and-last-frame interpolation (3–10 s); native audio; up to 6 references',
  },
} as const satisfies Record<string, VideoModelEntry>

export const VIDEO_MODEL_CATALOG = {
  ...HIGGSFIELD_VIDEO_MODELS,
  ...GOOGLE_VIDEO_MODELS,
} as const satisfies Record<string, VideoModelEntry>

export type VideoModelId = keyof typeof VIDEO_MODEL_CATALOG

// ---------------------------------------------------------------------------
// Music Model Catalog
// ---------------------------------------------------------------------------

/**
 * Google Lyria, through the Interactions API. Prices are Google's published
 * per-track rates (ai.google.dev/gemini-api/docs/pricing, Oct 2026): the Clip
 * model is a fixed 30-second draft, Lyria 3.5 writes a full song whose length
 * the prompt controls.
 */
export const MUSIC_MODEL_CATALOG = {
  'lyria-3-clip': {
    id: 'lyria-3-clip',
    provider: 'google',
    apiModel: 'lyria-3-clip-preview',
    displayName: 'Lyria 3 Clip',
    bestFor: 'A 30-second draft, loop or sting — cheapest way to audition an idea',
    durationSeconds: 30,
    maxDurationSeconds: 30,
    usdPerRequest: 0.04,
    outputFormat: 'mp3',
  },
  'lyria-3.5': {
    id: 'lyria-3.5',
    provider: 'google',
    apiModel: 'lyria-3.5',
    displayName: 'Lyria 3.5',
    bestFor: 'A full song with verses, choruses and vocals, up to about 3 minutes',
    maxDurationSeconds: 180,
    usdPerRequest: 0.08,
    outputFormat: 'mp3',
  },
} as const satisfies Record<string, MusicModelEntry>

export type MusicModelId = keyof typeof MUSIC_MODEL_CATALOG
