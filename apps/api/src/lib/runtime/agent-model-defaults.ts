// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Resolve the model defaults injected into agent-runtime processes.
 *
 * Cloud-connected local instances source these values from Shogo Cloud.
 * Cloud-hosted runtimes and offline/local instances resolve them from the
 * server's in-memory admin settings and apply the same entitlement guard.
 */

import {
  getAgentModeOverrides,
  getAutoTierOverrides,
  getSupportedReasoningEfforts,
  inferProviderFromModel,
  resolveAgentModeDefault,
} from '@shogo/model-catalog'
// The seam, not billing.service: this resolver also runs in the desktop's
// local bundle, which must not pull in the Stripe-backed billing service.
import * as billingService from '../../services/billing-runtime'
import { resolvePublicModelSync } from '../../services/public-models.service'
import * as modelRegistryService from '../../services/model-registry.service'
import { getMergedModelEntrySync } from '../../services/model-registry.service'
import { prisma } from '../prisma'
import { fetchCloudAgentModelDefaults } from '../federated-upstream'
import { getSummarizerModelId } from '../summarizer-model'
import { isModelAccessibleForWorkspace } from '../model-access'

export { isModelAccessibleForWorkspace }

export type AgentModelTier = 'economy' | 'standard' | 'premium'

export interface AgentModelEntry {
  id: string
  provider?: string
  upstream?: string
}

export interface AgentModelDefaults {
  basic: string
  advanced: string
  defaultMode: string | null
  autoTiers: Record<AgentModelTier, AgentModelEntry>
  /** Model used for context-compaction summaries (admin `summarizer.model`). */
  summarizer: AgentModelEntry
  hasAdvancedModelAccess: boolean
  deepseekModelIds: string[]
}

export interface AgentModelEnv {
  AGENT_BASIC_MODEL: string
  AGENT_ADVANCED_MODEL: string
  AGENT_AUTO_TIER_MAP: string
  AGENT_DEEPSEEK_MODEL_IDS?: string
  AGENT_SUMMARIZER_MODEL?: string
  AGENT_MODEL_REGISTRY?: string
}

const AUTO_TIERS: AgentModelTier[] = ['economy', 'standard', 'premium']
const SAFE_BASIC_MODEL = 'claude-haiku-4-5-20251001'
/**
 * Fallbacks for an instance with no configured Auto tiers. Premium must not
 * default to a Sonnet-class price: with no admin setting there is nothing
 * that says the complex tier should cost 10x the standard one (SHO-481).
 */
export const AUTO_MODEL_DEFAULTS: Record<AgentModelTier, string> = {
  economy: 'gpt-5.4-nano',
  standard: 'claude-haiku-4-5-20251001',
  premium: 'claude-haiku-4-5-20251001',
}

function resolveModelEntry(raw: string): AgentModelEntry {
  const trimmed = raw.trim()
  const publicModel = resolvePublicModelSync(trimmed)
  const id = publicModel?.backingModelId?.trim() || trimmed
  // DB-defined entries are authoritative for provider routing. In particular,
  // a custom model can be backed by a local or OpenRouter provider even when
  // its id does not have a recognizable static-catalog prefix.
  const mergedEntry = getMergedModelEntrySync(id)
  return {
    id,
    provider: mergedEntry?.provider ?? inferProviderFromModel(id, 'custom'),
    ...(mergedEntry?.capabilities?.upstream
      ? { upstream: mergedEntry.capabilities.upstream }
      : {}),
  }
}

async function readDefaultMode(): Promise<string | null> {
  try {
    const row = await (prisma as any).platformSetting?.findUnique({
      where: { key: 'agent-model.default-mode' },
    })
    return typeof row?.value === 'string' && row.value.trim() ? row.value.trim() : null
  } catch {
    return null
  }
}

async function firstAccessible(
  workspaceId: string,
  candidates: AgentModelEntry[],
): Promise<AgentModelEntry> {
  for (const candidate of candidates) {
    if (await isModelAccessibleForWorkspace(workspaceId, candidate.id)) return candidate
  }
  return candidates[candidates.length - 1] ?? resolveModelEntry(SAFE_BASIC_MODEL)
}

/**
 * Resolve all model defaults and cap inaccessible choices to an accessible
 * fallback. All three Auto tiers are returned so agent-runtime never silently
 * falls back to its package-level hardcoded tier map.
 */
export async function resolveEffectiveAgentModelDefaults(
  workspaceId: string,
): Promise<AgentModelDefaults> {
  const modeOverrides = getAgentModeOverrides()
  const autoOverrides = getAutoTierOverrides()
  const configuredTiers: Record<AgentModelTier, string> = {
    ...AUTO_MODEL_DEFAULTS,
    ...(autoOverrides.economy ? { economy: autoOverrides.economy } : {}),
    ...(autoOverrides.standard ? { standard: autoOverrides.standard } : {}),
    ...(autoOverrides.premium ? { premium: autoOverrides.premium } : {}),
  }
  const configuredAuto: Record<AgentModelTier, AgentModelEntry> = {
    economy: resolveModelEntry(configuredTiers.economy),
    standard: resolveModelEntry(configuredTiers.standard),
    premium: resolveModelEntry(configuredTiers.premium),
  }
  const configuredBasic = resolveModelEntry(
    modeOverrides.basic || resolveAgentModeDefault('basic'),
  )
  const configuredAdvanced = resolveModelEntry(
    modeOverrides.advanced || resolveAgentModeDefault('advanced'),
  )
  const safeBasic = resolveModelEntry(SAFE_BASIC_MODEL)

  // The fallback order is deliberate: prefer the configured economy tier,
  // then the configured basic model, then the known economy-safe model.
  const fallback = await firstAccessible(workspaceId, [
    configuredAuto.economy,
    configuredBasic,
    safeBasic,
  ])

  const autoTiers = {} as Record<AgentModelTier, AgentModelEntry>
  for (const tier of AUTO_TIERS) {
    autoTiers[tier] = (await isModelAccessibleForWorkspace(workspaceId, configuredAuto[tier].id))
      ? configuredAuto[tier]
      : fallback
  }

  const basic = (await isModelAccessibleForWorkspace(workspaceId, configuredBasic.id))
    ? configuredBasic
    : fallback
  const advanced = (await isModelAccessibleForWorkspace(workspaceId, configuredAdvanced.id))
    ? configuredAdvanced
    : fallback
  const configuredSummarizer = resolveModelEntry(await getSummarizerModelId())
  const summarizer = (await isModelAccessibleForWorkspace(workspaceId, configuredSummarizer.id))
    ? configuredSummarizer
    : fallback

  return {
    basic: basic.id,
    advanced: advanced.id,
    defaultMode: await readDefaultMode(),
    autoTiers,
    summarizer,
    hasAdvancedModelAccess: await billingService.hasAdvancedModelAccess(workspaceId),
    deepseekModelIds: [
      basic,
      advanced,
      ...Object.values(autoTiers),
      summarizer,
    ]
      .filter((entry) => entry.upstream === 'deepseek')
      .map((entry) => entry.id),
  }
}

export type InstanceAgentModelDefaults = Omit<AgentModelDefaults, 'summarizer'> & {
  /** Absent when the connected cloud predates the summarizer setting. */
  summarizer?: AgentModelEntry
  /** Where these values came from: the connected cloud, or this instance. */
  source: 'cloud' | 'local'
}

/**
 * This instance's effective model defaults — the single cloud-first rule.
 *
 * A cloud-connected local instance (desktop) must resolve every model from the
 * connected cloud: its own admin overrides are empty, so local defaults are
 * only ever the offline fallback. Cloud-hosted servers see `null` from
 * `fetchCloudAgentModelDefaults()` and keep their own admin settings.
 *
 * Anything that needs "the defaults this instance should use" goes through
 * here; only the cloud route the desktop fetches from
 * (`agent-model-defaults-route.ts`) resolves local defaults directly.
 */
export async function resolveInstanceAgentModelDefaults(
  workspaceId: string,
): Promise<InstanceAgentModelDefaults> {
  const cloud = await fetchCloudAgentModelDefaults()
  if (cloud) {
    return {
      basic: cloud.basic,
      advanced: cloud.advanced,
      defaultMode: cloud.defaultMode,
      autoTiers: cloud.autoTiers,
      hasAdvancedModelAccess: cloud.hasAdvancedModelAccess,
      deepseekModelIds: cloud.deepseekModelIds ?? [],
      ...(cloud.summarizer ? { summarizer: cloud.summarizer } : {}),
      source: 'cloud',
    }
  }
  return { ...(await resolveEffectiveAgentModelDefaults(workspaceId)), source: 'local' }
}

/**
 * Resolve one Auto tier to a concrete model for server-initiated surfaces.
 *
 * Uses the same Auto tier map agent runtimes get: the connected cloud's when
 * this is a cloud-forwarding local instance (its ids may be opaque cloud DB
 * ids, which the in-process proxy forwards unchanged), otherwise this
 * server's entitlement-capped defaults.
 */
export async function resolveAutoTierModel(
  workspaceId: string,
  tier: AgentModelTier = 'standard',
): Promise<AgentModelEntry> {
  return (await resolveInstanceAgentModelDefaults(workspaceId)).autoTiers[tier]
}

/**
 * Narrow an Auto tier map to the models one person may use (SHO-417). Every
 * tier maps to an allowed model, so `resolveAutoDowngrade` can only ever walk
 * inside the person's effective set — the 2026-11-18 case (auto → haiku →
 * gpt-5.4-nano with a one-model allow-list) cannot leave it.
 */
export function narrowAutoTiersForUser(
  defaults: AgentModelDefaults,
  allowedTierIds: Record<string, string> | null,
): AgentModelDefaults {
  if (!allowedTierIds) return defaults
  const autoTiers = { ...defaults.autoTiers }
  for (const tier of AUTO_TIERS) {
    const id = allowedTierIds[tier]
    if (id && id !== autoTiers[tier]?.id) autoTiers[tier] = resolveModelEntry(id)
  }
  return { ...defaults, autoTiers }
}

export function serializeAutoTierMapEnv(
  autoTiers: Partial<Record<AgentModelTier, AgentModelEntry>>,
): string | undefined {
  const out: Partial<Record<AgentModelTier, AgentModelEntry>> = {}
  for (const tier of AUTO_TIERS) {
    const entry = autoTiers[tier]
    if (!entry?.id?.trim()) continue
    out[tier] = {
      id: entry.id.trim(),
      ...(entry.provider ? { provider: entry.provider } : {}),
      ...(entry.upstream ? { upstream: entry.upstream } : {}),
    }
  }
  return Object.keys(out).length > 0 ? JSON.stringify(out) : undefined
}

export function serializeModelEntryEnv(entry: AgentModelEntry | undefined): string | undefined {
  if (!entry?.id?.trim()) return undefined
  return JSON.stringify({
    id: entry.id.trim(),
    ...(entry.provider ? { provider: entry.provider } : {}),
    ...(entry.upstream ? { upstream: entry.upstream } : {}),
  })
}

/**
 * Serialize the admin-managed chat models (this instance's DB rows plus, in
 * cloud-proxy mode, the mirrored cloud catalog) for `AGENT_MODEL_REGISTRY`.
 * The runtime can't classify these opaque ids on its own; without this it
 * routes Anthropic-backed ones through the uncached chat-completions path.
 */
export function serializeModelRegistryEnv(): string | undefined {
  const seen = new Set<string>()
  const out: Array<{ id: string; provider: string; apiModel?: string; reasoningEfforts: string[]; contextWindow?: number; maxOutputTokens?: number; supportsVideoInput?: boolean }> = []
  const entries = [
    ...(modelRegistryService.getDbModelEntriesSync?.() ?? []),
    ...(modelRegistryService.getCloudModelEntriesSync?.() ?? []),
  ]
  for (const entry of entries) {
    if (!entry?.id || !entry.provider || seen.has(entry.id) || entry.kind === 'live') continue
    seen.add(entry.id)
    out.push({
      id: entry.id,
      provider: entry.provider,
      ...(entry.apiModel ? { apiModel: entry.apiModel } : {}),
      // The API's registry is authoritative for a DB/cloud model. Preserve an
      // empty list too so the runtime doesn't infer support the picker hid.
      reasoningEfforts: getSupportedReasoningEfforts(entry),
      ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.maxOutputTokens ? { maxOutputTokens: entry.maxOutputTokens } : {}),
      ...(entry.capabilities?.supportsVideoInput === true ? { supportsVideoInput: true } : {}),
    })
  }
  return out.length > 0 ? JSON.stringify(out) : undefined
}

/**
 * Resolve the env for a newly spawned runtime.
 *
 * In local cloud-forwarding mode, the connected cloud is authoritative. If
 * it cannot be reached, retain the local settings as a safe availability
 * fallback so a transient outage does not prevent runtime startup.
 */
export async function resolveAgentModelEnv(workspaceId = 'local-dev'): Promise<AgentModelEnv> {
  // A local LLM is the source of truth for local development. Do not let
  // cloud/admin Auto-tier defaults leak into the spawned runtime: those model
  // ids (for example Claude ids) are not present in Ollama and make local
  // agent turns fail before the task can receive a response.
  const localModel = process.env.LOCAL_LLM_BASIC_MODEL?.trim()
  if (process.env.LOCAL_LLM_BASE_URL && localModel) {
    const advancedModel = process.env.LOCAL_LLM_ADVANCED_MODEL?.trim() || localModel
    const autoTiers = serializeAutoTierMapEnv({
      economy: { id: localModel, provider: 'local' },
      standard: { id: advancedModel, provider: 'local' },
      premium: { id: advancedModel, provider: 'local' },
    })
    return {
      AGENT_BASIC_MODEL: localModel,
      AGENT_ADVANCED_MODEL: advancedModel,
      AGENT_AUTO_TIER_MAP: autoTiers as string,
      AGENT_SUMMARIZER_MODEL: serializeModelEntryEnv({ id: localModel, provider: 'local' }),
    }
  }

  await modelRegistryService.ensureModelRegistryLoaded?.()
  const modelRegistry = serializeModelRegistryEnv()
  const registryEnv = modelRegistry ? { AGENT_MODEL_REGISTRY: modelRegistry } : {}

  const defaults = await resolveInstanceAgentModelDefaults(workspaceId)
  const autoTierMap = serializeAutoTierMapEnv(defaults.autoTiers)
  const summarizer = defaults.summarizer ? serializeModelEntryEnv(defaults.summarizer) : undefined
  return {
    ...registryEnv,
    AGENT_BASIC_MODEL: defaults.basic,
    AGENT_ADVANCED_MODEL: defaults.advanced,
    AGENT_AUTO_TIER_MAP: autoTierMap as string,
    ...(defaults.deepseekModelIds.length
      ? { AGENT_DEEPSEEK_MODEL_IDS: defaults.deepseekModelIds.join(',') }
      : {}),
    ...(summarizer ? { AGENT_SUMMARIZER_MODEL: summarizer } : {}),
  }
}
