// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { REASONING_EFFORTS, type ModelEntry, type Provider, type ReasoningEffort } from './models'

const VALID_EFFORTS = new Set<ReasoningEffort>(REASONING_EFFORTS)

/** Provider-documented reasoning controls, keyed by the exact upstream model id. */
const DOCUMENTED_EFFORTS: Partial<Record<Provider, Record<string, readonly ReasoningEffort[]>>> = {
  // OpenAI model pages list these values individually.
  // https://developers.openai.com/api/docs/guides/reasoning
  openai: {
    'gpt-6-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-6-sol': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-6-luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-5.6-terra': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-5.6-sol': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-5.6-luna': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    'gpt-5.5': ['none', 'low', 'medium', 'high', 'xhigh'],
    'gpt-5.4-mini': ['none', 'low', 'medium', 'high', 'xhigh'],
    'gpt-5.4-nano': ['none', 'low', 'medium', 'high', 'xhigh'],
  },
  // Anthropic's effort page enumerates support by model and effort level.
  // https://platform.claude.com/docs/en/build-with-claude/effort
  anthropic: {
    'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-sonnet-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-fable-5-1': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-haiku-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-5': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-4-7': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
    'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
  },
  // Google's thinking guide provides the supported levels for each model.
  // https://ai.google.dev/gemini-api/docs/thinking
  google: {
    'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-4-argon': ['low', 'medium', 'high'],
    'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'gemini-3.1-pro-preview': ['low', 'medium', 'high'],
    'gemini-3.8-flash': ['low', 'medium', 'high'],
    'gemini-3.5-flash-lite': ['minimal', 'low', 'medium', 'high'],
  },
}

const PI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]
export type PiThinkingLevelMap = Record<'off' | PiThinkingLevel, string | null>

export function getGoogleThinkingEfforts(apiModel: string): readonly ReasoningEffort[] {
  return DOCUMENTED_EFFORTS.google?.[apiModel] ?? []
}

function sanitizeEfforts(raw: unknown): ReasoningEffort[] | null {
  if (!Array.isArray(raw)) return null
  const efforts = raw.filter(
    (effort): effort is ReasoningEffort =>
      typeof effort === 'string' && VALID_EFFORTS.has(effort as ReasoningEffort),
  )
  return [...new Set(efforts)]
}

/**
 * Return the provider-documented variants the picker may offer for a model.
 * Explicit metadata (including an empty list) wins for admin-configured models.
 */
export function getSupportedReasoningEfforts(
  model: Pick<ModelEntry, 'provider' | 'apiModel' | 'reasoningEffort' | 'reasoningEfforts' | 'thinkingApi' | 'capabilities'>,
): ReasoningEffort[] {
  const configured = sanitizeEfforts(model.reasoningEfforts) ?? sanitizeEfforts(model.capabilities?.reasoningEfforts)
  if (configured) return configured

  return [...(DOCUMENTED_EFFORTS[model.provider]?.[model.apiModel] ?? [])]
}

/**
 * Map Pi's five level slots onto the provider's exact values. Missing levels
 * are disabled; extra documented values (currently `max`) use an unused slot.
 */
export function getPiThinkingLevelMap(efforts: readonly ReasoningEffort[]): PiThinkingLevelMap {
  const configured = sanitizeEfforts(efforts) ?? []
  const map: PiThinkingLevelMap = {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
  }
  const offValue = configured.includes('none') ? 'none' : configured.includes('off') ? 'off' : null
  map.off = offValue

  const unassigned = new Set(configured.filter((effort) => effort !== 'none' && effort !== 'off'))
  for (const level of PI_THINKING_LEVELS) {
    if (unassigned.has(level)) {
      map[level] = level
      unassigned.delete(level)
    }
  }
  for (const level of PI_THINKING_LEVELS) {
    const effort = unassigned.values().next().value
    if (!effort) break
    map[level] = effort
    unassigned.delete(effort)
  }
  return map
}

/** Resolve one validated provider effort to a Pi slot for this model. */
export function getPiThinkingLevelForEffort(
  effort: ReasoningEffort,
  supportedEfforts: readonly ReasoningEffort[],
): 'off' | PiThinkingLevel | undefined {
  if (!supportedEfforts.includes(effort)) return undefined
  if (effort === 'none' || effort === 'off') return 'off'
  const map = getPiThinkingLevelMap(supportedEfforts)
  return PI_THINKING_LEVELS.find((level) => map[level] === effort)
}

/** Runtime validation shared by API routes and the chat proxy boundary. */
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && VALID_EFFORTS.has(value as ReasoningEffort)
}
