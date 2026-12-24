// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Title-generation model resolution + execution.
 *
 * Chat/project titles are produced by `POST /api/generate-project-name`. The
 * model that route uses is super-admin selectable via the PlatformSetting
 * `title-generation.model` (managed from the admin AI page). When unset it
 * defaults to the shared in-app assistant model (`DEFAULT_ASSISTANT_MODEL`).
 *
 * Provider handling is delegated to the shared `resolveLanguageModel` helper
 * (`lib/resolve-language-model.ts`), so title generation supports the same set
 * of providers as the chat / voice surfaces — Anthropic and custom
 * OpenAI-compatible models (e.g. Hoshi / MiMo) — all routed through the proxy,
 * which meters usage. The configured model falls back to the default when it
 * can't be resolved, and the caller falls back to a heuristic name when no
 * model can produce a result.
 */
import { generateText } from 'ai'
import { capText } from './cap-text'
import {
  resolveLanguageModel,
  DEFAULT_ASSISTANT_MODEL,
} from './resolve-language-model'

/** Default model id used when no admin override is configured. */
export const DEFAULT_TITLE_MODEL_ID = DEFAULT_ASSISTANT_MODEL

/** PlatformSetting key holding the admin-selected title-generation model id. */
export const TITLE_MODEL_SETTING_KEY = 'title-generation.model'

let configuredTitleModelId: string | null = null

/** Update the in-memory configured model id (called at boot + after admin PUT). */
export function setTitleGenerationModelId(id: string | null | undefined): void {
  const trimmed = (id ?? '').trim()
  configuredTitleModelId = trimmed.length > 0 ? trimmed : null
}

/** The configured model id, or the default when unset. */
export function getTitleGenerationModelId(): string {
  return configuredTitleModelId ?? DEFAULT_TITLE_MODEL_ID
}

export interface TitleCompletionResult {
  text: string
  inputTokens: number
  outputTokens: number
  finishReason?: string
  /** Model id to bill against (drives DB per-token pricing in calculateUsageCost). */
  billingModelId: string
}

export interface TitleCompletionOptions {
  system: string
  prompt: string
  maxTokens?: number
  /**
   * Tried after the title model and the default when those can't be resolved,
   * e.g. a deployment with only provider API keys has no transport for the
   * default (custom, proxy-served) model.
   */
  fallbackModelIds?: string[]
}

/**
 * Default completion budget. Callers pass their own `maxTokens`; the smallest
 * (60 for routing, 80 for an activity summary) keeps the answer short.
 */
export const DEFAULT_TITLE_OUTPUT_TOKENS = 300

/**
 * Largest completion any title-tagged caller may ask for — the question
 * designer asks for 900. This is also the `title_generation` cap the proxy
 * enforces on the server token (`INTERNAL_USAGE_POLICIES`), so the two can't
 * drift: `runModel` clamps every call to it.
 */
export const MAX_TITLE_OUTPUT_TOKENS = 900

/**
 * Run a single-shot completion for one model id via the shared multi-provider
 * resolver. Throws when the model can't be resolved (no transport configured)
 * or on upstream errors so the caller can fall back.
 */
async function runModel(
  modelId: string,
  opts: TitleCompletionOptions,
): Promise<TitleCompletionResult> {
  // Tag the proxy request as internal title-generation usage: the proxy records
  // the real cost for ADMIN cost-tracking but does NOT bill the user or surface
  // it in the user-facing usage log. See `routes/ai-proxy.ts` `resolveInternalUsage`.
  const resolved = resolveLanguageModel(modelId, {
    headers: { 'x-shogo-usage-tag': 'title_generation' },
  })
  if (!resolved) {
    throw new Error(
      `title model "${modelId}" could not be resolved (no provider transport configured)`,
    )
  }

  const result = await generateText({
    model: resolved.model,
    maxOutputTokens: Math.min(
      opts.maxTokens ?? DEFAULT_TITLE_OUTPUT_TOKENS,
      MAX_TITLE_OUTPUT_TOKENS,
    ),
    system: opts.system,
    prompt: opts.prompt,
    // MiMo enables deep thinking by default. Title generation is a short
    // labeling task, and its reasoning tokens count against the completion
    // limit, which previously left us with truncated JSON or no visible text.
    ...(resolved.provider === 'custom'
      ? { providerOptions: { shogo: { thinking: { type: 'disabled' } } } }
      : {}),
  })
  const usage = result.usage as any
  return {
    text: result.text,
    inputTokens: usage?.inputTokens || usage?.promptTokens || 0,
    outputTokens: usage?.outputTokens || usage?.completionTokens || 0,
    finishReason: result.finishReason,
    billingModelId: resolved.billingModelId,
  }
}

/**
 * Longest prompt any title-model call sends. These calls are internal and
 * unbilled, and their callers pass user text (a first message, a thread, an
 * agent's reply), so without a cap one pasted file becomes a 240k-token call
 * on Shogo's account.
 */
export const MAX_TITLE_PROMPT_CHARS = 10_000

/**
 * Longest total input a title-tagged call may send: the capped prompt plus the
 * largest system prompt any caller pairs with it, plus headroom. The proxy
 * enforces this same number on the server token, so a request that would
 * exceed it is refused rather than quietly paid for.
 */
export const MAX_TITLE_INPUT_CHARS = MAX_TITLE_PROMPT_CHARS + 4_000

/** Keep the head and tail of an over-long prompt, with a marker between them. */
export function capTitlePrompt(prompt: string, max: number = MAX_TITLE_PROMPT_CHARS): string {
  return capText(prompt, max)
}

/**
 * Generate a title completion using the admin-configured model, falling back
 * to the default model when the configured one fails or is unsupported.
 * Throws only when no model can produce a result (caller uses a heuristic).
 */
export async function generateTitleCompletion(
  input: TitleCompletionOptions,
): Promise<TitleCompletionResult> {
  const opts = { ...input, prompt: capTitlePrompt(input.prompt) }
  const configured = getTitleGenerationModelId()
  const candidates = [
    ...new Set([configured, DEFAULT_TITLE_MODEL_ID, ...(opts.fallbackModelIds ?? [])]),
  ]

  let lastErr: unknown
  for (const id of candidates) {
    try {
      return await runModel(id, opts)
    } catch (err) {
      lastErr = err
      console.warn(
        `[title-model] generation failed for "${id}":`,
        (err as any)?.message ?? err,
      )
    }
  }
  throw lastErr ?? new Error('no title model available')
}
