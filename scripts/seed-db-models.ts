// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Seed the DB-defined model catalog (ModelDefinition / ModelProvider) with
 * models we ship (or backfill) without waiting on a full code release:
 *
 *   - Opus 4.8 (`claude-opus-4-8`) — native Anthropic, premium / opus /
 *     current, 128k output, opus-equivalent per-token pricing, alias `opus`.
 *   - Opus 5.5 (`claude-opus-5-5`) — native Anthropic, premium / opus /
 *     current, 128k output, launched 2026-09-22. Takes over the shared
 *     `opus`/`claude-opus` aliases from Opus 5 (20% cheaper input/output,
 *     60% cheaper cache reads — see MODEL_DOLLAR_COSTS['claude-opus-5-5']).
 *     Opus 5 flips to an explicit `legacy` row in the same run (mirrors the
 *     Opus 4.8 → Opus 5 handoff above) so it stays admin-manageable/routable
 *     without claiming the flagship aliases or showing in the default picker.
 *   - Opus 5 (`claude-opus-5`) / Sonnet 5 (`claude-sonnet-5`) — native
 *     Anthropic, 128k output, opus/sonnet-equivalent per-token pricing.
 *     Sonnet 5 is `premium` tier (it now sits alongside Opus, not the
 *     older "standard" Sonnet bracket). These also landed in the static
 *     `MODEL_CATALOG` (see packages/agent/src/model-catalog/models.ts);
 *     the DB rows here let a deployment pick them up immediately, before
 *     the next image rollout.
 *   - Fable 5.1 (`claude-fable-5-1`) — native Anthropic, premium / fable /
 *     current, 128k output, real published per-token pricing ($10 in / $50
 *     out, $0.25 cached-input — Fable 5.1's special 0.025x cache-read rate).
 *   - GPT-6 Astra (`gpt-6-astra`) — native OpenAI, premium / gpt / current,
 *     128k output. Already existed in the static `MODEL_CATALOG` but was
 *     never DB-seeded, so it never actually appeared in the picker on any
 *     deployment with DB-defined models (the picker only falls back to the
 *     static catalog when the DB has zero rows — see
 *     `resolveVisibleCatalogModels` in
 *     apps/api/src/services/visible-models.service.ts).
 *   - GPT-6 Sol (`gpt-6-sol`) / GPT-6 Luna (`gpt-6-luna`) — native OpenAI,
 *     announced 2026-09-22, 50% cheaper than their GPT-5.6 namesakes'
 *     promotional pricing (see `MODEL_DOLLAR_COSTS['gpt-6-sol' | 'gpt-6-luna']`).
 *     Take over the `sol`/`luna` aliases from GPT-5.6 Sol/Luna, which flip
 *     to explicit `legacy` rows in the same run (mirrors the Opus 4.8 → 5 →
 *     5.5 handoff pattern above) so they stay admin-manageable/routable
 *     without claiming the aliases or showing in the default picker.
 *   - GPT-5.6 Terra (`gpt-5.6-terra`) — native OpenAI, `current` in the
 *     static catalog, same never-DB-seeded situation as Astra above.
 *     `standard` tier, 128k output, pricing from
 *     `MODEL_DOLLAR_COSTS['gpt-5.6-terra']` (post-2026-07-30 price cut,
 *     20% off launch price). Has no GPT-6 successor yet, so it stays current.
 *   - Sonnet 4.6 (`claude-sonnet-4-6`) — explicit `legacy` row, mirroring
 *     the Opus 4.8 row below, so it's visible/manageable in the DB-backed
 *     admin model list rather than only existing implicitly via the
 *     static catalog fallback.
 *   - MiMo v2.5 (`mimo-v2.5`) — a custom OpenAI-compatible provider
 *     (xiaomimimo). Only seeded when the staging key is provided via the
 *     `MIMO_API_KEY` env var AND `SECRETS_ENCRYPTION_KEY` is configured, so the
 *     key is never committed to source. Otherwise add it from the super-admin
 *     "Custom Providers" form instead. Marked `capabilities.supportsAudioInput`
 *     since MiMo v2.5 accepts `input_audio` content blocks natively — this is
 *     the model backing the public `hoshi-1.0` alias, so re-running this
 *     script also flips on audio support for Hoshi (see
 *     `resolveModelSupportsAudioInput` in apps/api/src/routes/ai-proxy.ts).
 *   - Hoshi 2.0 (`hoshi-2-0`) — DeepSeek-V4.1-Flash with high-effort thinking.
 *     When `OPENROUTER_API_KEY` is set, a new row is created on OpenRouter
 *     (`OPENROUTER_DEEPSEEK_MODEL`, default `deepseek/deepseek-v4.1-flash`)
 *     and an existing row is repointed there, with DeepSeek direct kept as
 *     `capabilities.fallback`. Provider order is not pinned unless
 *     `OPENROUTER_DEEPSEEK_PROVIDER_ORDER` is set. Without the OpenRouter
 *     key, the row stays on
 *     `api.deepseek.com`. Requires `SECRETS_ENCRYPTION_KEY`. DeepSeek direct
 *     still needs `DEEPSEEK_API_KEY` (the fallback, or the only upstream).
 *   - GLM 5.3 Flash (`z-ai/glm-5.3-flash`) — Z.ai's fast multimodal model on
 *     the same `OpenRouter` bearer provider. `capabilities.supportsVideoInput`
 *     is what lets an agent `read_file` an mp4 and comment on it; no provider
 *     pin, so OpenRouter's video filter picks the cheapest endpoint that
 *     accepts video. Only seeded when `OPENROUTER_API_KEY` is set.
 *
 * Idempotent — safe to re-run (upserts by `(provider, apiModel)` / by
 * provider label). Re-running refreshes code-owned config (display names,
 * pricing, family/tier, aliases, capabilities) but never touches
 * admin-owned state on an existing row: `enabled`, `sortOrder`, and a custom
 * provider's `encryptedApiKey` are only set when a row is first created, so
 * re-running this script can't silently undo an admin disabling a model,
 * reordering the picker, or rotating a provider key from the UI. Hoshi 2.0
 * is the exception when `OPENROUTER_API_KEY` is set: that re-run repoints
 * `providerId` and `apiModel` at OpenRouter and records DeepSeek direct as
 * `capabilities.fallback`. `enabled` and `sortOrder` stay untouched.
 *
 * Usage (local mode / sqlite):
 *   SHOGO_LOCAL_MODE=true SECRETS_ENCRYPTION_KEY=$(openssl rand -base64 32) \
 *     bun scripts/seed-db-models.ts
 *
 * Hosted / Postgres:
 *   DATABASE_URL=postgres://... SECRETS_ENCRYPTION_KEY=... MIMO_API_KEY=sk-... \
 *     DEEPSEEK_API_KEY=sk-... OPENROUTER_API_KEY=sk-or-... \
 *     bun scripts/seed-db-models.ts
 *
 * Seed a subset (comma-separated keys from `SEEDERS`), e.g. to roll out one
 * model without refreshing every other row:
 *   bun scripts/seed-db-models.ts --only=haiku-5-5
 *
 * Note: the MiMo staging key shared during development MUST be rotated and set
 * via env / admin UI; do not hardcode it here.
 */

import { randomUUID } from 'node:crypto'
import { prisma } from '../apps/api/src/lib/prisma'
import { encryptSecret, isSecretCryptoConfigured } from '../apps/api/src/lib/secret-crypto'
import { getModelEntry, getModelDollarCosts } from '../packages/agent/src/model-catalog'

const SEED_USER = 'seed:db-models'

/** Shallow-omit a set of keys — used to keep admin-owned fields (`enabled`,
 *  `encryptedApiKey`) out of the `update` payload below, so re-running this
 *  script can't silently undo an admin toggling a model off or rotating a
 *  provider key from the UI. Those fields are only ever set on first
 *  `create`. */
function omit<T extends Record<string, unknown>, K extends keyof T>(obj: T, keys: K[]): Omit<T, K> {
  const copy = { ...obj }
  for (const key of keys) delete copy[key]
  return copy
}

/**
 * Upsert a model definition keyed on `(provider, apiModel)` rather than a
 * fixed primary key: the canonical `id` is an opaque UUID now, so re-runs must
 * match on the upstream slug to stay idempotent. The provider slug (`apiModel`)
 * is always kept in `aliases` so the model stays addressable by name.
 */
async function upsertModel(
  match: { provider: string; apiModel: string },
  create: Record<string, unknown>,
  update: Record<string, unknown>,
): Promise<void> {
  const existing = await (prisma as any).modelDefinition.findFirst({ where: match })
  if (existing) {
    await (prisma as any).modelDefinition.update({ where: { id: existing.id }, data: update })
  } else {
    await (prisma as any).modelDefinition.create({
      data: { id: randomUUID(), provider: match.provider, apiModel: match.apiModel, ...create },
    })
  }
}

async function seedOpus48(): Promise<void> {
  const common = {
    displayName: 'Claude Opus 4.8',
    shortDisplayName: 'Opus 4.8',
    tier: 'premium',
    family: 'opus',
    // Superseded by Opus 5 as the current-gen flagship — kept addressable by
    // its own id but no longer claims the shared `opus`/`claude-opus`
    // aliases (see seedOpus5 below), since aliasToId is a last-write-wins
    // map and those short aliases should point at the new flagship.
    generation: 'legacy',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['claude-opus-4-8'],
    capabilities: { subagentOrchestration: 'reliable' },
    // opus-equivalent per-1M-token list prices (see MODEL_DOLLAR_COSTS.opus).
    inputPerMillion: 5.0,
    cachedInputPerMillion: 0.5,
    cacheWritePerMillion: 6.25,
    outputPerMillion: 25.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-opus-4-8' },
    { providerId: null, sortOrder: 0, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Opus 4.8 (apiModel=claude-opus-4-8)')
}

async function seedOpus55(): Promise<void> {
  const common = {
    displayName: 'Claude Opus 5.5',
    shortDisplayName: 'Opus 5.5',
    tier: 'premium',
    family: 'opus',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    // Takes over the shared `opus`/`claude-opus` aliases from Opus 5 (see
    // seedOpus5 below) — same last-write-wins handoff as every prior Opus
    // release.
    aliases: ['claude-opus-5-5', 'opus', 'claude-opus'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // Anthropic-published rates (anthropic.com/claude-opus-5-5), launched
    // 2026-09-22 — 20% cheaper than Opus 5 on input/output, 60% cheaper on
    // cache reads (see MODEL_DOLLAR_COSTS['claude-opus-5-5']).
    inputPerMillion: 4.0,
    cachedInputPerMillion: 0.2,
    cacheWritePerMillion: 5.0,
    outputPerMillion: 20.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-opus-5-5' },
    { providerId: null, sortOrder: 0, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Opus 5.5 (apiModel=claude-opus-5-5)')
}

async function seedOpus5(): Promise<void> {
  const common = {
    displayName: 'Claude Opus 5',
    shortDisplayName: 'Opus 5',
    tier: 'premium',
    family: 'opus',
    // Superseded by Opus 5.5 as the current-gen flagship (2026-09-22) — kept
    // addressable by its own id but no longer claims the shared
    // `opus`/`claude-opus` aliases (see seedOpus55 above), same handoff as
    // every prior Opus release.
    generation: 'legacy',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['claude-opus-5'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // opus-equivalent per-1M-token list prices (see MODEL_DOLLAR_COSTS.opus).
    inputPerMillion: 5.0,
    cachedInputPerMillion: 0.5,
    cacheWritePerMillion: 6.25,
    outputPerMillion: 25.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-opus-5' },
    { providerId: null, sortOrder: 0, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Opus 5 (apiModel=claude-opus-5)')
}

async function seedSonnet5(): Promise<void> {
  const common = {
    displayName: 'Claude Sonnet 5',
    shortDisplayName: 'Sonnet 5',
    // Premium, not "standard" — Sonnet 5 sits alongside Opus 5 rather than
    // the older cheaper Sonnet bracket.
    tier: 'premium',
    family: 'sonnet',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['claude-sonnet-5', 'sonnet', 'claude-sonnet'],
    capabilities: null,
    // sonnet-equivalent per-1M-token list prices (see MODEL_DOLLAR_COSTS.sonnet).
    inputPerMillion: 3.0,
    cachedInputPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
    outputPerMillion: 15.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-sonnet-5' },
    { providerId: null, sortOrder: 1, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Sonnet 5 (apiModel=claude-sonnet-5)')
}

async function seedSonnet46(): Promise<void> {
  const common = {
    displayName: 'Claude Sonnet 4.6',
    shortDisplayName: 'Sonnet 4.6',
    tier: 'standard',
    family: 'sonnet',
    generation: 'legacy',
    maxOutputTokens: 64_000,
    enabled: true,
    aliases: ['claude-sonnet-4-6'],
    capabilities: { subagentOrchestration: 'reliable' },
    inputPerMillion: 3.0,
    cachedInputPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
    outputPerMillion: 15.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-sonnet-4-6' },
    { providerId: null, sortOrder: 2, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Sonnet 4.6 (apiModel=claude-sonnet-4-6)')
}

async function seedHaiku55(): Promise<void> {
  const common = {
    displayName: 'Claude Haiku 5.5',
    shortDisplayName: 'Haiku 5.5',
    tier: 'economy',
    family: 'haiku',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    // Takes over the shared `haiku`/`claude-haiku` aliases from Haiku 4.5
    // (see aliases.ts) — same last-write-wins handoff as every prior Haiku release.
    aliases: ['claude-haiku-5-5', 'claude-haiku', 'haiku'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // Anthropic-published rates (platform.claude.com/docs/en/models/haiku-5-5/overview,
    // launched 2026-10-07). Values are for prompts ≤100k tokens; above 100k
    // all buckets step up 5x (see MODEL_DOLLAR_COSTS['claude-haiku-5-5']).
    // cacheWritePerMillion is the 5-minute cache-write rate.
    inputPerMillion: 0.10,
    cachedInputPerMillion: 0.01,
    cacheWritePerMillion: 0.125,
    outputPerMillion: 0.50,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-haiku-5-5' },
    { providerId: null, sortOrder: 0, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Haiku 5.5 (apiModel=claude-haiku-5-5)')
}

async function seedFable51(): Promise<void> {
  const common = {
    displayName: 'Claude Fable 5.1',
    shortDisplayName: 'Fable 5.1',
    tier: 'premium',
    family: 'fable',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['claude-fable-5-1', 'fable', 'claude-fable'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // Anthropic-published rates (see MODEL_DOLLAR_COSTS['claude-fable-5-1']).
    // cachedInputPerMillion uses Fable 5.1's special 0.025x-of-input cache-read
    // rate rather than the standard 0.1x multiplier.
    inputPerMillion: 10.0,
    cachedInputPerMillion: 0.25,
    cacheWritePerMillion: 12.5,
    outputPerMillion: 50.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'anthropic', apiModel: 'claude-fable-5-1' },
    { providerId: null, sortOrder: 0, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Fable 5.1 (apiModel=claude-fable-5-1)')
}

async function seedGptAstra(): Promise<void> {
  const common = {
    displayName: 'GPT-6 Astra',
    shortDisplayName: 'Astra',
    tier: 'premium',
    family: 'gpt',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['gpt-6-astra', 'astra'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // OpenAI-published rates (see MODEL_DOLLAR_COSTS['gpt-6-astra']).
    inputPerMillion: 10.0,
    cachedInputPerMillion: 1.0,
    cacheWritePerMillion: 12.5,
    outputPerMillion: 50.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-6-astra' },
    { providerId: null, sortOrder: 3, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-6 Astra (apiModel=gpt-6-astra)')
}

async function seedGptTerra(): Promise<void> {
  const common = {
    displayName: 'GPT-5.6 Terra',
    shortDisplayName: 'Terra',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['gpt-5.6-terra', 'terra'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // OpenAI-published rates as of the 2026-07-30 price cut (20% off input/
    // output — see MODEL_DOLLAR_COSTS['gpt-5.6-terra']).
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.2,
    cacheWritePerMillion: 2.5,
    outputPerMillion: 12.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-5.6-terra' },
    { providerId: null, sortOrder: 4, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-5.6 Terra (apiModel=gpt-5.6-terra)')
}

async function seedGptSol6(): Promise<void> {
  const common = {
    displayName: 'GPT-6 Sol',
    shortDisplayName: 'Sol',
    tier: 'premium',
    family: 'gpt',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    // Takes over the shared `sol` alias from GPT-5.6 Sol (see seedGptSol56
    // below) — same last-write-wins handoff as the Opus releases above.
    aliases: ['gpt-6-sol', 'sol'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // OpenAI-published rates, 50% off GPT-5.6 Sol's promotional pricing
    // (announced 2026-09-22 — see MODEL_DOLLAR_COSTS['gpt-6-sol']).
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.2,
    cacheWritePerMillion: 2.5,
    outputPerMillion: 10.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-6-sol' },
    { providerId: null, sortOrder: 5, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-6 Sol (apiModel=gpt-6-sol)')
}

async function seedGptLuna6(): Promise<void> {
  const common = {
    displayName: 'GPT-6 Luna',
    shortDisplayName: 'Luna',
    tier: 'economy',
    family: 'gpt',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    // Takes over the shared `luna` alias from GPT-5.6 Luna (see
    // seedGptLuna56 below) — same last-write-wins handoff as above.
    aliases: ['gpt-6-luna', 'luna'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // OpenAI-published rates, 50% off GPT-5.6 Luna's promotional pricing
    // (announced 2026-09-22 — see MODEL_DOLLAR_COSTS['gpt-6-luna']).
    inputPerMillion: 0.1,
    cachedInputPerMillion: 0.01,
    cacheWritePerMillion: 0.125,
    outputPerMillion: 0.5,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-6-luna' },
    { providerId: null, sortOrder: 6, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-6 Luna (apiModel=gpt-6-luna)')
}

async function seedGptSol56(): Promise<void> {
  const common = {
    displayName: 'GPT-5.6 Sol',
    shortDisplayName: 'Sol',
    tier: 'premium',
    family: 'gpt',
    // Superseded by GPT-6 Sol as the current-gen pick (2026-09-22) — kept
    // addressable by its own id but no longer claims the shared `sol` alias
    // (see seedGptSol6 above).
    generation: 'legacy',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['gpt-5.6-sol'],
    capabilities: null,
    // OpenAI-published list price (see MODEL_DOLLAR_COSTS['gpt-5.6-sol']).
    inputPerMillion: 5.0,
    cachedInputPerMillion: 0.5,
    cacheWritePerMillion: 6.25,
    outputPerMillion: 30.0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-5.6-sol' },
    { providerId: null, sortOrder: 5, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-5.6 Sol (apiModel=gpt-5.6-sol, legacy)')
}

async function seedGptLuna56(): Promise<void> {
  const common = {
    displayName: 'GPT-5.6 Luna',
    shortDisplayName: 'Luna',
    tier: 'economy',
    family: 'gpt',
    // Superseded by GPT-6 Luna as the current-gen pick (2026-09-22) — kept
    // addressable by its own id but no longer claims the shared `luna`
    // alias (see seedGptLuna6 above).
    generation: 'legacy',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['gpt-5.6-luna'],
    // Not yet run through the subagent-smoke eval — leave capabilities unset
    // (unrated) until verified, per the ModelCapabilities doc comment.
    capabilities: null,
    // OpenAI-published rates as of the 2026-07-30 price cut (80% off launch
    // price — see MODEL_DOLLAR_COSTS['gpt-5.6-luna']).
    inputPerMillion: 0.2,
    cachedInputPerMillion: 0.02,
    cacheWritePerMillion: 0.25,
    outputPerMillion: 1.2,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-5.6-luna' },
    { providerId: null, sortOrder: 5, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-5.6 Luna (apiModel=gpt-5.6-luna, legacy)')
}

async function seedMimo(): Promise<void> {
  const apiKey = process.env.MIMO_API_KEY
  if (!apiKey) {
    console.log(
      '[seed-db-models] MIMO_API_KEY not set — skipping MiMo. Add the provider + key from the super-admin "Custom Providers" form instead.',
    )
    return
  }
  if (!isSecretCryptoConfigured()) {
    console.log('[seed-db-models] SECRETS_ENCRYPTION_KEY not configured — cannot encrypt MiMo key; skipping MiMo.')
    return
  }

  // Provider (upsert by label so re-runs don't duplicate).
  const label = 'MiMo'
  const existing = await (prisma as any).modelProvider.findFirst({ where: { label } })
  const providerData = {
    label,
    baseUrl: 'https://api.xiaomimimo.com/v1',
    protocol: 'openai',
    authStyle: 'bearer',
    encryptedApiKey: encryptSecret(apiKey),
    enabled: true,
    updatedBy: SEED_USER,
  }
  const provider = existing
    ? await (prisma as any).modelProvider.update({
        where: { id: existing.id },
        // Never clobber an admin-rotated key or an admin-toggled disable
        // from the "Custom Providers" UI on re-run — those are admin-owned
        // once the provider exists; only `create` sets them.
        data: omit(providerData, ['encryptedApiKey', 'enabled']),
      })
    : await (prisma as any).modelProvider.create({ data: providerData })
  console.log(`[seed-db-models] Upserted MiMo provider (${provider.id})`)

  const modelCommon = {
    providerId: provider.id,
    displayName: 'MiMo v2.5',
    shortDisplayName: 'MiMo 2.5',
    tier: 'standard',
    family: 'other',
    generation: 'current',
    maxOutputTokens: 128_000,
    enabled: true,
    aliases: ['mimo-v2.5', 'mimo', 'mimo-2.5'],
    // MiMo v2.5 accepts `input_audio` content blocks natively over the
    // OpenAI-compatible chat/completions wire format — see
    // `resolveModelSupportsAudioInput` (apps/api/src/routes/ai-proxy.ts),
    // which checks this DB-defined capability (the static MODEL_CATALOG
    // only knows about `gpt-audio`).
    capabilities: { supportsAudioInput: true },
    // Placeholder pricing — update from the MiMo pricing page via admin UI.
    inputPerMillion: 0,
    cachedInputPerMillion: 0,
    cacheWritePerMillion: 0,
    outputPerMillion: 0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'custom', apiModel: 'mimo-v2.5' },
    { sortOrder: 1, ...modelCommon },
    omit(modelCommon, ['enabled']),
  )
  console.log('[seed-db-models] Upserted MiMo v2.5 (apiModel=mimo-v2.5)')
}

const DEFAULT_OPENROUTER_DEEPSEEK_MODEL = 'deepseek/deepseek-v4.1-flash'

function stringAliases(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((alias): alias is string => typeof alias === 'string')
}

/** Upsert a bearer custom provider by label. Never rotates an existing key or re-enables a disabled row. */
async function upsertBearerProvider(label: string, baseUrl: string, apiKey: string) {
  const existing = await (prisma as any).modelProvider.findFirst({ where: { label } })
  const providerData = {
    label,
    baseUrl,
    protocol: 'openai',
    authStyle: 'bearer',
    encryptedApiKey: encryptSecret(apiKey),
    enabled: true,
    updatedBy: SEED_USER,
  }
  const provider = existing
    ? await (prisma as any).modelProvider.update({
        where: { id: existing.id },
        data: omit(providerData, ['encryptedApiKey', 'enabled']),
      })
    : await (prisma as any).modelProvider.create({ data: providerData })
  console.log(`[seed-db-models] Upserted ${label} provider (${provider.id})`)
  return provider
}

async function seedDeepSeek(): Promise<void> {
  const deepseekKey = process.env.DEEPSEEK_API_KEY
  const openrouterKey = process.env.OPENROUTER_API_KEY
  if (!deepseekKey && !openrouterKey) {
    console.log(
      '[seed-db-models] DEEPSEEK_API_KEY and OPENROUTER_API_KEY are unset — skipping Hoshi 2.0. Add the provider + key from the super-admin "Custom Providers" form instead.',
    )
    return
  }
  if (!isSecretCryptoConfigured()) {
    console.log('[seed-db-models] SECRETS_ENCRYPTION_KEY not configured — cannot encrypt provider keys; skipping Hoshi 2.0.')
    return
  }

  const deepseekProvider = deepseekKey
    ? await upsertBearerProvider('DeepSeek', 'https://api.deepseek.com/v1', deepseekKey)
    : null
  const openrouterProvider = openrouterKey
    ? await upsertBearerProvider('OpenRouter', 'https://openrouter.ai/api/v1', openrouterKey)
    : null

  const openrouterModel = process.env.OPENROUTER_DEEPSEEK_MODEL?.trim() || DEFAULT_OPENROUTER_DEEPSEEK_MODEL
  // No pin by default. Pinning `order: [DeepSeek]` with `allow_fallbacks: false`
  // 404s on the current OpenRouter account: guardrails remove the official
  // DeepSeek host ("Paid model training violation"), and disabling fallbacks
  // then removes every cheaper host. Set OPENROUTER_DEEPSEEK_PROVIDER_ORDER
  // only after checking /models/deepseek/deepseek-v4.1-flash/endpoints.
  const providerOrder = (process.env.OPENROUTER_DEEPSEEK_PROVIDER_ORDER || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  const providerRouting = providerOrder.length
    ? {
        order: providerOrder,
        allow_fallbacks: process.env.OPENROUTER_DEEPSEEK_ALLOW_FALLBACKS === 'false' ? false : true,
        ...(process.env.OPENROUTER_DEEPSEEK_DATA_COLLECTION
          ? { data_collection: process.env.OPENROUTER_DEEPSEEK_DATA_COLLECTION }
          : {}),
      }
    : undefined

  const customRows = await (prisma as any).modelDefinition.findMany({ where: { provider: 'custom' } })
  const existing = customRows.find((row: { aliases?: unknown; apiModel?: string }) =>
    stringAliases(row.aliases).includes('hoshi-2-0') ||
    row.apiModel === 'deepseek-flash' ||
    row.apiModel === openrouterModel,
  )

  const useOpenRouter = Boolean(openrouterProvider)
  const previousCapabilities =
    existing?.capabilities && typeof existing.capabilities === 'object'
      ? { ...(existing.capabilities as Record<string, unknown>) }
      : {}
  if (!providerRouting) delete previousCapabilities.openrouterProvider
  const capabilities: Record<string, unknown> = {
    ...previousCapabilities,
    upstream: 'deepseek',
    supportsAudioInput: false,
    ...(useOpenRouter
      ? {
          ...(providerRouting ? { openrouterProvider: providerRouting } : {}),
          ...(deepseekProvider
            ? { fallback: { providerId: deepseekProvider.id, apiModel: 'deepseek-flash' } }
            : {}),
        }
      : {}),
  }

  const modelFields = {
    displayName: 'Hoshi 2.0',
    shortDisplayName: 'Hoshi 2.0',
    tier: 'standard',
    family: 'other',
    generation: 'current',
    maxOutputTokens: 128_000,
    contextWindow: 1_000_000,
    reasoningEffort: 'high',
    aliases: ['hoshi-2-0'],
    capabilities,
    // Keep the user-facing Hoshi rate unchanged; provider cost is tracked
    // separately using the upstream's rates in release analytics.
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.001,
    cacheWritePerMillion: 0.15,
    outputPerMillion: 0.30,
    updatedBy: SEED_USER,
  }

  if (existing) {
    const routing = openrouterProvider
      ? { providerId: openrouterProvider.id, apiModel: openrouterModel }
      : {}
    await (prisma as any).modelDefinition.update({
      where: { id: existing.id },
      data: { ...modelFields, ...routing },
    })
    const apiModel = useOpenRouter ? openrouterModel : existing.apiModel
    console.log(`[seed-db-models] Updated Hoshi 2.0 (${existing.id}, apiModel=${apiModel})`)
    return
  }

  const target = openrouterProvider ?? deepseekProvider
  if (!target) return
  const apiModel = useOpenRouter ? openrouterModel : 'deepseek-flash'
  await (prisma as any).modelDefinition.create({
    data: {
      id: randomUUID(),
      provider: 'custom',
      providerId: target.id,
      apiModel,
      sortOrder: 1,
      enabled: true,
      ...modelFields,
    },
  })
  console.log(`[seed-db-models] Created Hoshi 2.0 (apiModel=${apiModel})`)
}

const GLM_FLASH_OPENROUTER_MODEL = 'z-ai/glm-5.3-flash'

/**
 * GLM 5.3 Flash — Z.ai's fast multimodal model on OpenRouter. It is the first
 * model in the catalog that accepts **video** input (`video_url` blocks), which
 * is what lets an agent watch a clip and comment on it. Pinned to Friendli then
 * NextBit (see `capabilities.openrouterProvider` below): OpenRouter's own
 * routing will happily pick an endpoint that accepts `video_url` and then drops
 * it, so the two endpoints that pass the 2-clip video test are named explicitly
 * and fallbacks are off (2026-11-05).
 */
async function seedGlmFlash(): Promise<void> {
  const openrouterKey = process.env.OPENROUTER_API_KEY
  if (!openrouterKey) {
    console.log(
      '[seed-db-models] OPENROUTER_API_KEY is unset — skipping GLM 5.3 Flash. Add the provider + key from the super-admin "Custom Providers" form instead.',
    )
    return
  }
  if (!isSecretCryptoConfigured()) {
    console.log('[seed-db-models] SECRETS_ENCRYPTION_KEY not configured — cannot encrypt provider keys; skipping GLM 5.3 Flash.')
    return
  }

  const openrouterProvider = await upsertBearerProvider(
    'OpenRouter',
    'https://openrouter.ai/api/v1',
    openrouterKey,
  )

  const common = {
    displayName: 'GLM 5.3 Flash',
    shortDisplayName: 'GLM 5.3 Flash',
    tier: 'economy',
    family: 'other',
    generation: 'current',
    maxOutputTokens: 128_000,
    contextWindow: 1_048_576,
    enabled: true,
    aliases: ['glm-5-3-flash'],
    description: 'Fast multimodal model that can watch video and describe what happens in it.',
    capabilities: {
      supportsVideoInput: true,
      // Friendli then NextBit: both passed the 2-clip video test 5/5. Venice drops
      // video, and Morph/Together/DeepInfra accept only one video per prompt (2026-11-05).
      openrouterProvider: { order: ['Friendli', 'NextBit'], allow_fallbacks: false },
    },
    // Friendli's OpenRouter list prices (per 1M tokens); the old figures were
    // Relace's, which cannot take video input at all.
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.03,
    cacheWritePerMillion: 0.15,
    outputPerMillion: 0.5,
    updatedBy: SEED_USER,
  }

  await upsertModel(
    { provider: 'custom', apiModel: GLM_FLASH_OPENROUTER_MODEL },
    { providerId: openrouterProvider.id, sortOrder: 20, ...common },
    omit(common, ['enabled']),
  )
  console.log(`[seed-db-models] Upserted GLM 5.3 Flash (apiModel=${GLM_FLASH_OPENROUTER_MODEL})`)
}

async function seedGptLive1(): Promise<void> {
  const common = {
    displayName: 'GPT-Live 1',
    shortDisplayName: 'GPT-Live 1',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    kind: 'live',
    maxOutputTokens: 0,
    enabled: true,
    aliases: ['gpt-live-1'],
    description: 'Full-duplex voice conversations with interruption handling and backend delegation.',
    usdPerMinute: 0.05,
    // Live sessions are billed by duration rather than tokens.
    inputPerMillion: 0,
    cachedInputPerMillion: 0,
    cacheWritePerMillion: 0,
    outputPerMillion: 0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-live-1' },
    { providerId: null, sortOrder: 100, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-Live 1')
}

/**
 * GPT-Live 1.1 — the EZ Mode / relay default (SHO-681). Same rates as
 * GPT-Live 1, and no standby column: the registry reads `usdPerMinuteStandby`
 * back from the catalog through `apiModel`.
 */
async function seedGptLive11(): Promise<void> {
  const common = {
    displayName: 'GPT-Live 1.1',
    shortDisplayName: 'GPT-Live 1.1',
    tier: 'standard',
    family: 'gpt',
    generation: 'current',
    kind: 'live',
    maxOutputTokens: 0,
    enabled: true,
    aliases: ['gpt-live-1.1'],
    description: 'Full-duplex voice conversations with interruption handling and backend delegation.',
    usdPerMinute: 0.05,
    // Live sessions are billed by duration rather than tokens.
    inputPerMillion: 0,
    cachedInputPerMillion: 0,
    cacheWritePerMillion: 0,
    outputPerMillion: 0,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'openai', apiModel: 'gpt-live-1.1' },
    { providerId: null, sortOrder: 100, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted GPT-Live 1.1')
}

/**
 * Gemini Live. Its token prices live on the catalog entry (`livePricing`),
 * which the registry reads back through `apiModel`, so the row carries no
 * `usdPerMinute` — the meter must never fall back to a flat per-minute rate
 * for a model billed from `usageMetadata`.
 */
async function seedGemini4Live(): Promise<void> {
  const entry = getModelEntry('gemini-4-live')
  if (!entry) {
    console.error('[seed-db-models] WARNING: no catalog entry for gemini-4-live — skipping')
    return
  }
  const costs = getModelDollarCosts(entry.billingModel)
  const common = {
    displayName: entry.displayName,
    shortDisplayName: entry.shortDisplayName,
    tier: entry.tier,
    family: entry.family,
    generation: 'current',
    kind: 'live',
    maxOutputTokens: 0,
    contextWindow: entry.contextWindow ?? null,
    enabled: true,
    aliases: ['gemini-4-live'],
    description: entry.description ?? null,
    // Null, not 0: a 0 would read as "free per minute" instead of "not billed
    // per minute", and the meter distinguishes the two paths by `livePricing`.
    usdPerMinute: null,
    inputPerMillion: costs.inputPerMillion,
    cachedInputPerMillion: costs.cachedInputPerMillion,
    cacheWritePerMillion: costs.cacheWritePerMillion,
    outputPerMillion: costs.outputPerMillion,
    updatedBy: SEED_USER,
  }
  await upsertModel(
    { provider: 'google', apiModel: 'gemini-4-live' },
    { providerId: null, sortOrder: 101, ...common },
    omit(common, ['enabled']),
  )
  console.log('[seed-db-models] Upserted Gemini 4 Live')
}

/**
 * Seed all Google Gemini models. Rates are sourced from `getModelDollarCosts`
 * (which honours the Dec-1 and Jan-1 price steps), so re-running on or after
 * 2026-12-01 automatically updates Carbon and Argon to their post-step prices.
 *
 * | id                     | enabled | notes                              |
 * |------------------------|---------|------------------------------------|
 * | gemini-4-carbon        | true    | new flagship reasoner              |
 * | gemini-4-neon          | true    | fast frontier                      |
 * | gemini-4-argon         | true    | original flagship, still current   |
 * | gemini-4-hydrogen      | true    | everyday / subagent tier           |
 * | gemini-3.8-flash       | true    | default `gemini` alias             |
 * | gemini-3.5-flash-lite  | true    | cheapest Gemini                    |
 * | gemini-3.1-pro-preview | false   | legacy; kept routable but not in picker |
 */
async function seedGemini(): Promise<void> {
  type GeminiRow = {
    id: string
    enabled: boolean
    sortOrder: number
    generation?: string
    description?: string
  }

  const models: GeminiRow[] = [
    { id: 'gemini-4-carbon',       enabled: true,  sortOrder: 10 },
    { id: 'gemini-4-neon',         enabled: true,  sortOrder: 20 },
    { id: 'gemini-4-argon',        enabled: true,  sortOrder: 30 },
    { id: 'gemini-4-hydrogen',     enabled: true,  sortOrder: 40 },
    { id: 'gemini-3.8-flash',      enabled: true,  sortOrder: 50 },
    { id: 'gemini-3.5-flash-lite', enabled: true,  sortOrder: 60 },
    // Legacy: Carbon/Argon supersede 3.1 Pro. Stays routable (admin can
    // enable it) but is not shown in the default picker.
    { id: 'gemini-3.1-pro-preview', enabled: false, sortOrder: 0, generation: 'legacy' },
  ]

  for (const { id, enabled, sortOrder, generation } of models) {
    const entry = getModelEntry(id)
    if (!entry) {
      console.error(`[seed-db-models] WARNING: no catalog entry for ${id} — skipping`)
      continue
    }
    const costs = getModelDollarCosts(entry.billingModel)
    const common = {
      displayName:         entry.displayName,
      shortDisplayName:    entry.shortDisplayName,
      tier:                entry.tier,
      family:              entry.family,
      generation:          generation ?? entry.generation,
      maxOutputTokens:     entry.maxOutputTokens,
      contextWindow:       entry.contextWindow ?? null,
      reasoningEffort:     entry.reasoningEffort ?? null,
      description:         entry.description ?? null,
      aliases:             [id],
      // The catalog is the source of truth for what a model accepts, but the
      // proxy guard and AGENT_MODEL_REGISTRY read the *row*, keyed by its UUID
      // rather than the catalog slug. Copy the whole capabilities object so a
      // modality the catalog declares (video input on Carbon/Argon/Neon/
      // Hydrogen/3.8 Flash) survives into the seeded row (SHO-495).
      ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
      inputPerMillion:     costs.inputPerMillion,
      cachedInputPerMillion: costs.cachedInputPerMillion,
      cacheWritePerMillion: costs.cacheWritePerMillion,
      outputPerMillion:    costs.outputPerMillion,
      updatedBy:           SEED_USER,
    }
    await upsertModel(
      { provider: 'google', apiModel: id },
      { providerId: null, sortOrder, enabled, ...common },
      omit(common, ['enabled']),
    )
    console.log(`[seed-db-models] Upserted ${entry.displayName} (apiModel=${id})`)
  }
}

export const SEEDERS: Array<[string, () => Promise<void>]> = [
  ['opus-4-8', seedOpus48],
  ['opus-5-5', seedOpus55],
  ['opus-5', seedOpus5],
  ['sonnet-5', seedSonnet5],
  ['fable-5-1', seedFable51],
  ['sonnet-4-6', seedSonnet46],
  ['haiku-5-5', seedHaiku55],
  ['mimo', seedMimo],
  ['hoshi-2-0', seedDeepSeek],
  ['glm-5-3-flash', seedGlmFlash],
  ['gpt-live-1', seedGptLive1],
  ['gpt-live-1.1', seedGptLive11],
  ['gemini-4-live', seedGemini4Live],
  ['gpt-6-astra', seedGptAstra],
  ['gpt-6-sol', seedGptSol6],
  ['gpt-6-luna', seedGptLuna6],
  ['gpt-5.6-sol', seedGptSol56],
  ['gpt-5.6-luna', seedGptLuna56],
  ['gpt-5.6-terra', seedGptTerra],
  ['gemini', seedGemini],
]

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const onlyArg = argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
  const only = onlyArg !== undefined
    ? new Set(onlyArg.split(',').map((name) => name.trim()).filter(Boolean))
    : null
  if (only) {
    const unknown = [...only].filter((name) => !SEEDERS.some(([key]) => key === name))
    if (unknown.length || only.size === 0) {
      throw new Error(
        `Unknown seeder(s): ${unknown.join(', ') || '(none given)'}. Valid: ${SEEDERS.map(([key]) => key).join(', ')}`,
      )
    }
  }
  for (const [name, seed] of SEEDERS) {
    if (!only || only.has(name)) await seed()
  }
  console.log('[seed-db-models] Done.')
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[seed-db-models] Failed:', err)
      process.exit(1)
    })
}
