// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Model registry service.
 *
 * Merges the static, code-shipped `MODEL_CATALOG` with DB-defined models
 * (the `ModelDefinition` table) so new models — including custom
 * OpenAI-compatible third-party endpoints (the `ModelProvider` table, e.g.
 * MiMo / xiaomimimo) — can be added entirely from super admin without a
 * code release.
 *
 * The static catalog stays the baseline; DB rows augment it and override on
 * id collision. This service is the single server-side source for:
 *
 *   - `getMergedCatalog()` — every model the server knows about, as
 *     `ModelEntry`s (drives `/api/platform/visible-models`).
 *   - `getRoutingConfig(id)` — `{ provider, apiModel, baseUrl?, apiKey?,
 *     authStyle? }` for the AI proxy, decrypting a custom provider's key.
 *   - `getDbModelPricing(id)` — per-token USD list prices for billing.
 *
 * Caching: an in-memory snapshot with a short TTL plus explicit
 * `invalidateModelRegistry()` (called by the admin write routes). The AI
 * proxy reads the snapshot synchronously via the `*Sync` accessors and
 * triggers a non-blocking background refresh when stale, so a hot request
 * never awaits a DB round-trip.
 *
 * Plaintext provider keys exist only inside this module's cache (decrypted
 * on load). They are never logged and never returned by read APIs.
 */

import { prisma } from '../lib/prisma'
import { decryptSecret } from '../lib/secret-crypto'
import { setDbModelBillingModelProvider, setDbModelPricingProvider } from '../lib/db-model-pricing'
import * as modelCatalog from '@shogo/model-catalog'
import type {
  ModelEntry,
  BillingModel,
  ModelTier,
  ModelFamily,
  ModelGeneration,
  ModelKind,
} from '@shogo/model-catalog'

// Namespace import + fallback so a partial test mock of the (large) catalog
// module that omits `MODEL_CATALOG` degrades to an empty catalog (DB-only /
// identity resolution) instead of failing the ESM import link. In production
// the real export is always present.
const MODEL_CATALOG: Record<string, ModelEntry> =
  (modelCatalog as { MODEL_CATALOG?: Record<string, ModelEntry> }).MODEL_CATALOG ?? {}

const CACHE_TTL_MS = 30_000

export interface DbModelPricing {
  inputPerMillion: number
  cachedInputPerMillion: number
  cacheWritePerMillion: number
  outputPerMillion: number
}

/** Routing config consumed by the AI proxy's `resolveModel`. */
export interface ModelRoutingConfig {
  provider: string
  apiModel: string
  displayName: string
  /** Provider-native effort values accepted for this configured model. */
  reasoningEfforts?: string[]
  /** Set for `provider === 'custom'`: the OpenAI-compatible base URL. */
  baseUrl?: string
  /** Set for `provider === 'custom'`: the decrypted upstream API key. */
  apiKey?: string
  /** Set for `provider === 'custom'`: how to attach the key. */
  authStyle?: 'bearer' | 'api-key-header'
  /** Model-configured reasoning effort for upstreams such as DeepSeek. */
  reasoningEffort?: string
  /** Optional provider-specific upstream identity from model capabilities. */
  upstream?: string
  /** Pre-first-byte failover target, resolved from `capabilities.fallback`. */
  fallback?: ModelUpstreamFallback
  /** OpenRouter `provider` routing block from `capabilities.openrouterProvider`. */
  openrouterProvider?: Record<string, unknown>
}

/** A decrypted custom-provider endpoint used when the primary upstream fails. */
export interface ModelUpstreamFallback {
  apiModel: string
  baseUrl: string
  apiKey: string
  authStyle?: 'bearer' | 'api-key-header'
}

interface ProviderRow {
  id: string
  label: string
  baseUrl: string
  protocol: string
  authStyle: string
  encryptedApiKey: string
  enabled: boolean
}

interface ModelRow {
  id: string
  provider: string
  providerId: string | null
  apiModel: string
  displayName: string
  shortDisplayName: string
  tier: string
  family: string
  generation: string
  kind?: string
  maxOutputTokens: number
  enabled: boolean
  sortOrder: number | null
  aliases: unknown
  capabilities: unknown
  description: string | null
  contextWindow: number | null
  reasoningEffort: string | null
  inputPerMillion: number
  cachedInputPerMillion: number
  cacheWritePerMillion: number
  outputPerMillion: number
  usdPerMinute?: number | null
}

interface RegistrySnapshot {
  /** All models, static-overlaid-by-DB, keyed by id. */
  merged: Map<string, ModelEntry>
  /** Ids of models that came from the DB (`ModelDefinition`), as opposed to
   *  the static `MODEL_CATALOG`. Lets the visible-models picker reflect only
   *  the admin-managed set while the static catalog stays a routing fallback. */
  dbIds: Set<string>
  /** Ids mirrored from the connected cloud catalog (cloud-proxy mode only).
   *  The cloud is authoritative for the catalog when local mode forwards AI
   *  traffic upstream, so these are merged in for resolution (provider/tier)
   *  even though this build never seeded them locally. Kept distinct from
   *  `dbIds` so the local picker / DB-only accessors don't treat them as
   *  admin-managed local rows. */
  cloudIds: Set<string>
  /** Routing config keyed by id (DB models only; static handled by proxy). */
  routing: Map<string, ModelRoutingConfig>
  /** Per-token pricing keyed by id (DB models only). */
  pricing: Map<string, DbModelPricing>
  /** alias id -> canonical id (DB models only). */
  aliasToId: Map<string, string>
  loadedAt: number
}

let snapshot: RegistrySnapshot = emptySnapshot()
let inflight: Promise<void> | null = null

function emptySnapshot(): RegistrySnapshot {
  // Seed the merged map with the static catalog so the snapshot is always
  // useful even before the first DB load completes.
  const merged = new Map<string, ModelEntry>()
  for (const entry of Object.values(MODEL_CATALOG)) {
    merged.set(entry.id, entry as ModelEntry)
  }
  return {
    merged,
    dbIds: new Set(),
    cloudIds: new Set(),
    routing: new Map(),
    pricing: new Map(),
    aliasToId: new Map(),
    loadedAt: 0,
  }
}

function deriveBillingModel(family: string, tier: string): BillingModel {
  if (family === 'opus') return 'opus'
  if (family === 'sonnet') return 'sonnet'
  if (family === 'haiku') return 'haiku'
  // gpt / other: fall back by tier so the static-catalog type stays valid.
  if (tier === 'premium') return 'opus'
  if (tier === 'economy') return 'haiku'
  return 'sonnet'
}

function rowToModelEntry(row: ModelRow): ModelEntry {
  // A row is keyed by a UUID with the provider slug in `apiModel`, so the
  // catalog's declaration for that slug is the only modality truth available
  // when the row is silent — the Gemini rows were, until SHO-495, and a
  // reseed is a manual ops step, so without this an existing instance keeps
  // refusing video on a model the catalog knows takes it. A row that does
  // declare capabilities always wins (admin override).
  const catalogEntry = modelCatalog.getModelEntry(row.apiModel)
  const capabilities =
    row.capabilities && typeof row.capabilities === 'object'
      ? (row.capabilities as ModelEntry['capabilities'])
      : catalogEntry?.capabilities
  // Live rows bill by a catalog-declared bucket: `gpt-live-1` by the minute,
  // `gemini-4-live` from its token usage. `deriveBillingModel` would answer
  // 'sonnet' for either, and the meter prices off what it finds here.
  const liveCatalog = row.kind === 'live' ? catalogEntry : undefined
  return {
    id: row.id,
    provider: row.provider as ModelEntry['provider'],
    apiModel: row.apiModel,
    displayName: row.displayName,
    shortDisplayName: row.shortDisplayName,
    tier: row.tier as ModelTier,
    family: row.family as ModelFamily,
    generation: row.generation as ModelGeneration,
    ...(row.kind === 'live' ? { kind: 'live' as ModelKind } : {}),
    billingModel: liveCatalog?.billingModel ?? deriveBillingModel(row.family, row.tier),
    maxOutputTokens: row.maxOutputTokens,
    ...(typeof row.usdPerMinute === 'number'
      ? { usdPerMinute: row.usdPerMinute }
      : liveCatalog?.usdPerMinute !== undefined
        ? { usdPerMinute: liveCatalog.usdPerMinute }
        : {}),
    ...(liveCatalog?.usdPerMinuteStandby !== undefined
      ? { usdPerMinuteStandby: liveCatalog.usdPerMinuteStandby }
      : {}),
    ...(liveCatalog?.livePricing ? { livePricing: liveCatalog.livePricing } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(typeof row.sortOrder === 'number' ? { sortOrder: row.sortOrder } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.contextWindow ? { contextWindow: row.contextWindow } : {}),
    ...(row.reasoningEffort ? { reasoningEffort: row.reasoningEffort as ModelEntry['reasoningEffort'] } : {}),
    ...(catalogEntry?.thinkingApi ? { thinkingApi: catalogEntry.thinkingApi } : {}),
  }
}

function aliasList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string')
  return []
}

/**
 * Resolve `capabilities.fallback = { providerId, apiModel }` into a decrypted
 * upstream. A missing, disabled, or undecryptable provider is skipped so a
 * bad fallback never replaces the primary route.
 */
function resolveCapabilityFallback(
  capabilities: Record<string, unknown> | null,
  providersById: Map<string, ProviderRow>,
): ModelUpstreamFallback | undefined {
  const raw = capabilities?.fallback
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const fallback = raw as Record<string, unknown>
  const providerId = typeof fallback.providerId === 'string' ? fallback.providerId : ''
  const apiModel = typeof fallback.apiModel === 'string' ? fallback.apiModel.trim() : ''
  if (!providerId || !apiModel) return undefined
  const provider = providersById.get(providerId)
  if (!provider || !provider.enabled) {
    console.error(`[model-registry] fallback provider ${providerId} is unavailable for apiModel ${apiModel}`)
    return undefined
  }
  try {
    return {
      apiModel,
      baseUrl: provider.baseUrl,
      authStyle: provider.authStyle === 'api-key-header' ? 'api-key-header' : 'bearer',
      apiKey: decryptSecret(provider.encryptedApiKey),
    }
  } catch (err) {
    console.error(`[model-registry] failed to decrypt fallback key for provider ${provider.id}:`, (err as Error).message)
    return undefined
  }
}

/**
 * Per-token rates carried on a cloud catalog entry, or undefined if the entry
 * has none or any rate is missing or not a finite number.
 */
function cloudCatalogModelPricing(raw: unknown): DbModelPricing | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const p = (raw as Record<string, unknown>).pricing
  if (!p || typeof p !== 'object') return undefined
  const r = p as Record<string, unknown>
  const rates = [r.inputPerMillion, r.cachedInputPerMillion, r.cacheWritePerMillion, r.outputPerMillion]
  if (!rates.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return undefined
  return {
    inputPerMillion: r.inputPerMillion as number,
    cachedInputPerMillion: r.cachedInputPerMillion as number,
    cacheWritePerMillion: r.cacheWritePerMillion as number,
    outputPerMillion: r.outputPerMillion as number,
  }
}

/**
 * Map a cloud `visible-models` catalog entry (the `toVisible` shape served by
 * the upstream's `/api/platform/visible-models`) to a local `ModelEntry`.
 *
 * The cloud payload omits `apiModel` and `aliases` (it's a picker projection),
 * but in cloud-proxy mode the local API forwards the model id upstream and the
 * cloud re-resolves it to the real provider slug — so `apiModel` defaulting to
 * the id is correct for local routing (the cloud does the final rewrite). All
 * cloud catalog entries are `generation: 'current'` (the upstream filters to
 * current before returning). Returns null for malformed rows.
 */
function cloudCatalogModelToEntry(raw: unknown): ModelEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (typeof m.id !== 'string' || typeof m.provider !== 'string') return null
  const tier = (typeof m.tier === 'string' ? m.tier : 'standard') as ModelTier
  const family = (typeof m.family === 'string' ? m.family : 'other') as ModelFamily
  const aliases = aliasList(m.aliases)
  // Older cloud catalogs only project picker fields and don't yet carry the
  // reasoningEfforts array. Resolve known built-in model aliases locally so a
  // cloud-connected desktop can still expose the effort choices it knows how
  // to translate. Unknown/custom models remain opt-in and are never guessed.
  const knownCatalogEntry = [
    ...(typeof m.apiModel === 'string' ? [m.apiModel] : []),
    ...aliases,
    m.id,
  ]
    .map((id) => modelCatalog.getModelEntry(id))
    .find((entry) => entry?.provider === m.provider)
  const apiModel = typeof m.apiModel === 'string'
    ? m.apiModel
    : knownCatalogEntry?.apiModel ?? m.id
  const capabilities =
    m.capabilities && typeof m.capabilities === 'object' && !Array.isArray(m.capabilities)
      ? m.capabilities as ModelEntry['capabilities']
      : knownCatalogEntry?.capabilities
  const reasoningEfforts = modelCatalog.getSupportedReasoningEfforts({
    provider: m.provider as ModelEntry['provider'],
    apiModel,
    ...(typeof m.reasoningEffort === 'string'
      ? { reasoningEffort: m.reasoningEffort as ModelEntry['reasoningEffort'] }
      : {}),
    ...(Array.isArray(m.reasoningEfforts)
      ? { reasoningEfforts: m.reasoningEfforts as ModelEntry['reasoningEfforts'] }
      : {}),
    ...(knownCatalogEntry?.thinkingApi ? { thinkingApi: knownCatalogEntry.thinkingApi } : {}),
    ...(capabilities ? { capabilities } : {}),
  })
  return {
    id: m.id,
    provider: m.provider as ModelEntry['provider'],
    apiModel,
    displayName: typeof m.displayName === 'string' ? m.displayName : m.id,
    shortDisplayName: typeof m.shortDisplayName === 'string' ? m.shortDisplayName : (typeof m.displayName === 'string' ? m.displayName : m.id),
    tier,
    family,
    generation: 'current' as ModelGeneration,
    ...(m.kind === 'live' ? { kind: 'live' as ModelKind } : {}),
    billingModel: deriveBillingModel(family, tier),
    maxOutputTokens: typeof m.maxOutputTokens === 'number' ? m.maxOutputTokens : 8192,
    ...(typeof m.usdPerMinute === 'number' ? { usdPerMinute: m.usdPerMinute } : {}),
    ...(typeof m.sortOrder === 'number' ? { sortOrder: m.sortOrder } : {}),
    ...(typeof m.description === 'string' ? { description: m.description } : {}),
    ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
    ...(typeof m.reasoningEffort === 'string' ? { reasoningEffort: m.reasoningEffort as ModelEntry['reasoningEffort'] } : {}),
    ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...(knownCatalogEntry?.thinkingApi ? { thinkingApi: knownCatalogEntry.thinkingApi } : {}),
    // The cloud picker payload carries only the modality flags the runtime
    // needs to classify an opaque cloud id; without this a cloud-connected
    // desktop 400s a video on Carbon before it ever forwards (SHO-495).
    ...(m.supportsVideoInput === true ? { capabilities: { supportsVideoInput: true } } : {}),
  }
}

/**
 * Add locally-known reasoning choices to an older cloud picker projection.
 * Kept on the same conversion path used by proxy routing so the UI and the
 * API boundary agree about which efforts are valid for a cloud model.
 */
export function enrichCloudVisibleCatalogModels(models: unknown[]): unknown[] {
  return models.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const entry = cloudCatalogModelToEntry(raw)
    if (!entry?.reasoningEfforts?.length) return raw
    return { ...(raw as Record<string, unknown>), reasoningEfforts: entry.reasoningEfforts }
  })
}

/**
 * In cloud-proxy mode, mirror the connected cloud's catalog into the snapshot
 * so the local API can resolve cloud-only model ids (provider for routing,
 * tier for gating, label for analytics) instead of falling through to the
 * `custom` provider inference. Best-effort: a cloud miss/outage leaves the
 * local snapshot untouched. Cloud entries never override a local DB row on id
 * collision (local admin config wins); they're tracked in `cloudIds`.
 */
async function mergeCloudCatalog(next: RegistrySnapshot): Promise<void> {
  // Lazy import so this low-level service carries no static dependency on the
  // higher-level federation lib (avoids import cycles) and the cloud catalog
  // module only loads when cloud-proxy mode actually triggers a merge.
  let cloud: { catalogModels?: unknown[] } | null = null
  try {
    const { fetchCloudVisibleModels } = await import('../lib/federated-upstream')
    cloud = await fetchCloudVisibleModels()
  } catch {
    cloud = null
  }
  if (!cloud?.catalogModels?.length) return

  let merged = 0
  for (const raw of cloud.catalogModels) {
    const entry = cloudCatalogModelToEntry(raw)
    if (!entry) continue
    // Local DB rows are explicitly configured here — don't let a cloud entry
    // clobber one on id collision (rare: cloud ids are UUIDs).
    if (next.dbIds.has(entry.id)) continue
    next.merged.set(entry.id, entry)
    next.cloudIds.add(entry.id)
    // Cloud-only models have no local DB row, so their per-token rates come
    // with the catalog entry. Without them, usage is billed at the static
    // `sonnet` fallback.
    const pricing = cloudCatalogModelPricing(raw)
    if (pricing) next.pricing.set(entry.id, pricing)
    merged++
  }
  if (merged > 0) {
    console.log(`[model-registry] mirrored ${merged} model(s) from cloud catalog (cloud-proxy mode)`)
  }
}

/**
 * Load the DB rows and rebuild the snapshot. Resilient: any DB or decryption
 * failure falls back to the static-only snapshot rather than throwing, so a
 * broken DB never takes down model routing for the built-in catalog.
 */
async function refresh(): Promise<void> {
  try {
    const [models, providers] = await Promise.all([
      (prisma as any).modelDefinition.findMany({ where: { enabled: true } }) as Promise<ModelRow[]>,
      (prisma as any).modelProvider.findMany() as Promise<ProviderRow[]>,
    ])

    const providersById = new Map<string, ProviderRow>()
    for (const p of providers) providersById.set(p.id, p)

    const next = emptySnapshot()

    for (const row of models) {
      const entry = rowToModelEntry(row)
      next.merged.set(entry.id, entry) // DB overrides static on id collision
      next.dbIds.add(entry.id)

      next.pricing.set(row.id, {
        inputPerMillion: row.inputPerMillion,
        cachedInputPerMillion: row.cachedInputPerMillion,
        cacheWritePerMillion: row.cacheWritePerMillion,
        outputPerMillion: row.outputPerMillion,
      })

      const routing: ModelRoutingConfig = {
        provider: row.provider,
        apiModel: row.apiModel,
        displayName: row.displayName,
        reasoningEffort: row.reasoningEffort ?? undefined,
        reasoningEfforts: typeof modelCatalog.getSupportedReasoningEfforts === 'function'
          ? modelCatalog.getSupportedReasoningEfforts(entry)
          : [],
      }
      const capabilities =
        row.capabilities && typeof row.capabilities === 'object'
          ? (row.capabilities as Record<string, unknown>)
          : null
      if (typeof capabilities?.upstream === 'string' && capabilities.upstream.trim()) {
        routing.upstream = capabilities.upstream.trim()
      }
      const openrouterProvider = capabilities?.openrouterProvider
      if (openrouterProvider && typeof openrouterProvider === 'object' && !Array.isArray(openrouterProvider)) {
        routing.openrouterProvider = openrouterProvider as Record<string, unknown>
      }
      const fallback = resolveCapabilityFallback(capabilities, providersById)
      if (fallback) routing.fallback = fallback
      if (row.provider === 'custom' && row.providerId) {
        const provider = providersById.get(row.providerId)
        if (provider && provider.enabled) {
          routing.baseUrl = provider.baseUrl
          routing.authStyle = provider.authStyle === 'api-key-header' ? 'api-key-header' : 'bearer'
          try {
            routing.apiKey = decryptSecret(provider.encryptedApiKey)
          } catch (err) {
            // Misconfigured master key or corrupt blob — skip routing for
            // this model rather than leaking or crashing. It still appears
            // in the catalog/picker, but requests will 4xx upstream-side.
            console.error(`[model-registry] failed to decrypt key for provider ${provider.id}:`, (err as Error).message)
          }
        }
      }
      next.routing.set(row.id, routing)

      for (const alias of aliasList(row.aliases)) {
        next.aliasToId.set(alias, row.id)
      }
    }

    // Cloud-proxy mode: augment the local snapshot with the connected cloud's
    // catalog so cloud-only model ids resolve locally (provider/tier/label).
    // Best-effort — never discards the DB load on a cloud miss.
    await mergeCloudCatalog(next)

    next.loadedAt = Date.now()
    snapshot = next
    if (process.env.SHOGO_LOCAL_MODE === 'true') {
      void import('../lib/local-usage-repricing')
        .then((m) => m.repriceLocalUsage(next.pricing, next.cloudIds))
        .catch(() => {})
    }
  } catch (err) {
    // Keep whatever snapshot we had; just stamp it so we don't hot-loop.
    snapshot = { ...snapshot, loadedAt: Date.now() }
    console.error('[model-registry] refresh failed, using static catalog only:', (err as Error).message)
  }
}

function isStale(): boolean {
  return Date.now() - snapshot.loadedAt > CACHE_TTL_MS
}

/** Kick a background refresh if the snapshot is stale. Non-blocking. */
function refreshIfStaleInBackground(): void {
  if (!isStale() || inflight) return
  inflight = refresh().finally(() => {
    inflight = null
  })
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Await a fresh load. Call once at server startup to prime the cache. */
export async function primeModelRegistry(): Promise<void> {
  await refresh()
}

/**
 * Await the first load when nothing has been loaded yet. The local/desktop
 * entry point never calls `primeModelRegistry`, so the sync accessors return
 * an empty snapshot until the lazy background refresh lands.
 */
export async function ensureModelRegistryLoaded(): Promise<void> {
  if (snapshot.loadedAt > 0) return
  if (!inflight) {
    inflight = refresh().finally(() => {
      inflight = null
    })
  }
  await inflight
}

/** Drop the cache and reload. Call from admin write routes. */
export async function invalidateModelRegistry(): Promise<void> {
  await refresh()
}

/**
 * Synchronous accessor for the merged catalog (static overlaid by DB).
 * Triggers a background refresh if stale.
 */
export function getMergedCatalogSync(): ModelEntry[] {
  refreshIfStaleInBackground()
  return Array.from(snapshot.merged.values())
}

/**
 * Synchronous accessor for only the DB-defined (`ModelDefinition`) models —
 * i.e. the admin-managed set, excluding the static `MODEL_CATALOG` baseline.
 * Used by the visible-models picker so the admin can fully curate (and
 * remove) what users see. Returns enabled rows only, since `refresh()` loads
 * `enabled: true` definitions. Empty when nothing has been added/seeded yet,
 * in which case callers fall back to the static catalog.
 */
export function getDbModelEntriesSync(): ModelEntry[] {
  refreshIfStaleInBackground()
  const out: ModelEntry[] = []
  for (const id of snapshot.dbIds) {
    const entry = snapshot.merged.get(id)
    if (entry) out.push(entry)
  }
  return out
}

/**
 * Synchronous accessor for only the cloud-mirrored models (cloud-proxy mode)
 * — i.e. the connected cloud's own admin-managed set, excluding the static
 * `MODEL_CATALOG` baseline. Empty outside cloud-proxy mode or when the cloud
 * has no models. See `getDbModelEntriesSync` — kept as a separate accessor
 * (rather than folded into it) so callers can tell "this instance's own DB
 * rows" apart from "mirrored from the connected cloud", matching how
 * `dbIds`/`cloudIds` are tracked separately in the snapshot.
 */
export function getCloudModelEntriesSync(): ModelEntry[] {
  refreshIfStaleInBackground()
  const out: ModelEntry[] = []
  for (const id of snapshot.cloudIds) {
    const entry = snapshot.merged.get(id)
    if (entry) out.push(entry)
  }
  return out
}

/** Synchronous merged-entry lookup, resolving DB aliases. */
export function getMergedModelEntrySync(id: string): ModelEntry | undefined {
  refreshIfStaleInBackground()
  const canonical = snapshot.aliasToId.get(id) ?? id
  return snapshot.merged.get(canonical)
}

/**
 * Every DB alias slug that resolves to `id` (the reverse of
 * {@link getMergedModelEntrySync}'s lookup). A picker ships these so a client
 * can recognise a selection saved as an old slug and re-point it at the model's
 * id instead of resetting it (SHO-497).
 */
export function getModelAliasesSync(id: string): string[] {
  refreshIfStaleInBackground()
  const out: string[] = []
  for (const [alias, canonical] of snapshot.aliasToId) {
    if (canonical === id) out.push(alias)
  }
  return out
}

/**
 * Whether `id` — or the canonical id its DB alias resolves to — is a
 * `ModelDefinition` row this instance defines, as opposed to a static-catalog
 * or cloud-mirrored model. The distinction matters where a public alias
 * forwards to a plain catalog model (SHO-706): the alias is Shogo-branded, the
 * model behind it is not.
 */
export function isDbDefinedModelSync(id: string): boolean {
  refreshIfStaleInBackground()
  const canonical = snapshot.aliasToId.get(id) ?? id
  return snapshot.dbIds.has(canonical)
}

/**
 * Diagnostic snapshot summary for debugging model-resolution misses. Returns a
 * compact, log-friendly view of what the in-memory registry currently holds for
 * a given id (without forcing a synchronous reload).
 */
export function debugRegistrySnapshotForId(id: string): {
  loadedAtAgeMs: number
  stale: boolean
  mergedCount: number
  dbCount: number
  cloudCount: number
  aliasHit: string | null
  hasMergedForId: boolean
  hasMergedForCanonical: boolean
  isCloudMirrored: boolean
  sampleDbIds: string[]
  sampleCloudIds: string[]
} {
  const canonical = snapshot.aliasToId.get(id) ?? id
  return {
    loadedAtAgeMs: Date.now() - snapshot.loadedAt,
    stale: isStale(),
    mergedCount: snapshot.merged.size,
    dbCount: snapshot.dbIds.size,
    cloudCount: snapshot.cloudIds.size,
    aliasHit: snapshot.aliasToId.get(id) ?? null,
    hasMergedForId: snapshot.merged.has(id),
    hasMergedForCanonical: snapshot.merged.has(canonical),
    isCloudMirrored: snapshot.cloudIds.has(canonical),
    sampleDbIds: Array.from(snapshot.dbIds).slice(0, 10),
    sampleCloudIds: Array.from(snapshot.cloudIds).slice(0, 10),
  }
}

const LABEL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Pick a human label off a merged/DB entry: short name → full name → api slug. */
function entryLabel(
  e: { shortDisplayName?: string | null; displayName?: string | null; apiModel?: string | null } | undefined,
): string | undefined {
  return e?.shortDisplayName || e?.displayName || e?.apiModel || undefined
}

/**
 * Synchronous best-effort label for a model id (canonical UUID, alias slug, or
 * static-catalog id): `shortDisplayName` → `displayName` → `apiModel` → raw id.
 * Reads the in-memory snapshot (background-refreshes when stale). For batch use
 * on freshness-critical surfaces (analytics) prefer the async `resolveModelLabels`.
 */
export function resolveModelLabelSync(id: string): string {
  if (!id) return id
  return entryLabel(getMergedModelEntrySync(id)) ?? id
}

/**
 * Batch-resolve model ids to human display labels. Awaits a registry refresh
 * when the snapshot is stale (so models added since the last load resolve),
 * then does one targeted `model_definitions` lookup for any UUID-shaped ids
 * still unresolved — e.g. admin-disabled rows excluded from the enabled-only
 * snapshot. Unknown ids map to themselves so callers can blindly use the map.
 */
export async function resolveModelLabels(ids: Iterable<string>): Promise<Map<string, string>> {
  const unique = [...new Set(
    [...ids].filter((id): id is string => typeof id === 'string' && id.length > 0),
  )]
  const out = new Map<string, string>()
  if (unique.length === 0) return out

  if (isStale()) await refresh()

  const stillUnresolved: string[] = []
  for (const id of unique) {
    const label = entryLabel(getMergedModelEntrySync(id))
    if (label) out.set(id, label)
    else if (LABEL_UUID_RE.test(id)) stillUnresolved.push(id)
    else out.set(id, id)
  }

  if (stillUnresolved.length > 0) {
    try {
      const rows = (await (prisma as any).modelDefinition.findMany({
        where: { id: { in: stillUnresolved } },
        select: { id: true, shortDisplayName: true, displayName: true, apiModel: true },
      })) as Array<{ id: string; shortDisplayName: string | null; displayName: string | null; apiModel: string | null }>
      for (const r of rows) out.set(r.id, entryLabel(r) ?? r.id)
    } catch {
      // Table absent on a schema variant / transient DB error — fall through to
      // the raw-id fallback below rather than failing the whole analytics call.
    }
  }

  for (const id of unique) {
    if (!out.has(id)) out.set(id, id)
  }
  return out
}

/** Convenience single-id async label resolver (awaits freshness). */
export async function resolveModelLabel(id: string): Promise<string> {
  if (!id) return id
  return (await resolveModelLabels([id])).get(id) ?? id
}

/**
 * Synchronous routing lookup for a DB-defined model (including custom
 * providers, with the key decrypted). Returns undefined for ids not defined
 * in the DB — the proxy falls back to its static registry for those.
 */
export function getDbRoutingConfigSync(id: string): ModelRoutingConfig | undefined {
  refreshIfStaleInBackground()
  const canonical = snapshot.aliasToId.get(id) ?? id
  return snapshot.routing.get(canonical)
}

/** Synchronous per-token pricing lookup for a DB-defined model. */
export function getDbModelPricingSync(id: string): DbModelPricing | undefined {
  refreshIfStaleInBackground()
  const canonical = snapshot.aliasToId.get(id) ?? id
  return snapshot.pricing.get(canonical)
}

/**
 * Billing bucket for a merged (DB or cloud) model. Prefers the static catalog
 * entry for the backing `apiModel` (e.g. a UUID row for `claude-opus-5-5` maps
 * to the `claude-opus-5-5` bucket rather than the family-derived `opus`).
 */
export function getDbModelBillingModelSync(id: string): string | undefined {
  const entry = getMergedModelEntrySync(id)
  if (!entry) return undefined
  return modelCatalog.getModelEntry(entry.apiModel)?.billingModel ?? entry.billingModel
}

// Register with the billing-side pricing hook so usage-cost / cost-analytics
// can read DB pricing without importing this module (and the full catalog)
// directly. See apps/api/src/lib/db-model-pricing.ts.
setDbModelPricingProvider(getDbModelPricingSync)
setDbModelBillingModelProvider(getDbModelBillingModelSync)

/** Async merged catalog (awaits a refresh when stale). For non-hot paths. */
export async function getMergedCatalog(): Promise<ModelEntry[]> {
  if (isStale()) await refresh()
  return Array.from(snapshot.merged.values())
}
