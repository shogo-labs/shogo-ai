// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Analytics Service - Scope-based analytics for platform, workspace, and project levels
 *
 * Every function accepts an optional AnalyticsScope so the same logic serves:
 * - Platform-wide analytics (no scope, super admin only)
 * - Workspace-level analytics (scope = { workspaceId })
 * - Project-level analytics (scope = { workspaceId, projectId })
 */

import { createHash } from 'crypto'
import {
  heartbeatSessionProjectId,
  isHeartbeatChatSessionId,
} from '@shogo/shared-runtime/heartbeat-session'
import { prisma, Prisma } from '../lib/prisma'
import { dayCacheKey, withClosedDayCache } from '../lib/analytics-day-cache'
import {
  INTERNAL_EMAIL_PATTERNS,
  INTERNAL_ROLE,
  internalEmailClauses,
} from '../lib/internal-accounts'
// Namespace import: analytics is read by suites that double this module with
// only the label resolver, and a missing catalog lookup must never break an
// analytics read (see the optional calls below).
import * as modelRegistry from './model-registry.service'
import {
  BILLED_USAGE_ACTION_TYPE_LIST,
  BILLED_USAGE_ACTION_TYPES,
  REFUSED_ZERO_COST_ACTION_TYPES,
  USAGE_CATEGORY_LABELS,
  USAGE_CATEGORY_ORDER,
  isRefusedZeroCostUsage,
  usageActionLabel,
  isUnknownModel,
  usageCategoryFor,
  usageCategoryLabel,
  type UsageCategory,
} from '../config/usage-action-types'
import { SHOGO_FEE_PERCENT, splitUsageCost } from '../lib/usage-cost'
import { countLineChanges } from '../lib/tool-line-stats'
import {
  ANALYTICS_CACHE_DEFAULT_TTL_MS,
  analyticsCacheKey,
  withAnalyticsCache,
} from '../lib/analytics-cache'
import {
  compareSemver,
  deviceOsLabel,
  isSameRelease,
  parseChannel,
  parseClient,
  parseDevicePlatform,
  type DeviceArch,
  type DeviceClient,
  type DeviceOs,
  type ReleaseChannel,
} from '../lib/device-platform'
import { deployedAppVersion } from '../lib/app-version'
import {
  newestVersionPerDevice,
  type DeviceVersionObservation,
} from '../lib/device-version-events'
import { findManyInSessionIdChunks } from './session-id-chunks'

/**
 * SQL predicate for a refused row that cost us nothing: a hosting or storage
 * charge whose debit was turned down. `rawUsd` on such a row is our own list
 * price, not a provider's bill — for published hosting it is the whole
 * cumulative backlog — so it contributes 0 to cost, model cost and fee (SHO-670).
 * Refused AI rows keep counting their provider cost (SHO-599). One definition
 * for the three cost statements, so they cannot drift.
 *
 * `alias` is the table alias of the statement the fragment goes into (`t` in
 * the per-event queries, empty in the grouped one); the dot is added here so a
 * caller cannot produce `t"source"`.
 */
function refusedZeroCostSql(alias = 't'): string {
  const prefix = alias ? `${alias}.` : ''
  const types = REFUSED_ZERO_COST_ACTION_TYPES.map((type) => `'${type}'`).join(', ')
  return `(${prefix}"source" = 'refused' AND ${prefix}"actionType" IN (${types}))`
}


/** Parse actionMetadata that may have been double-JSON-stringified. */
function parseMeta(raw: unknown): Record<string, any> {
  if (!raw) return {}
  if (typeof raw === 'object') return raw as Record<string, any>
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return {} }
  }
  return {}
}

function voiceLabel(actionType: string): string {
  switch (actionType) {
    case 'voice_minutes_inbound':
      return 'Voice · inbound'
    case 'voice_minutes_outbound':
      return 'Voice · outbound'
    case 'voice_number_setup':
      return 'Voice · number setup'
    case 'voice_number_monthly':
      return 'Voice · number monthly'
    default:
      return 'Voice'
  }
}

/**
 * A billed row's display label: what it was, which model produced it, and which
 * provider charged for it.
 *
 * Every Usage reader (`getUsageLog`, `getMemberInsights`, the dashboard's group
 * scan) calls this one function, so a row can never be labelled `unknown` /
 * `anthropic` just because its category is not chat (SHO-355).
 */
export interface UsageLabel {
  /** Billed category; `null` only for a type outside the registry. */
  category: UsageCategory | null
  model: string
  provider: string
}

/** Provider implied by a model id's vendor prefix. */
function providerFromModelId(model: string): string | null {
  const id = model.toLowerCase()
  if (id.startsWith('gpt-image') || id.startsWith('dall-e') || id.startsWith('whisper') || id.startsWith('gpt-')) return 'openai'
  if (id.startsWith('imagen') || id.startsWith('lyria') || id.startsWith('veo') || id.startsWith('gemini')) return 'google'
  if (id.startsWith('hf-') || id.startsWith('higgsfield')) return 'higgsfield'
  if (id.startsWith('tripo')) return 'tripo'
  if (id.startsWith('genjutsu')) return 'genjutsu'
  if (id.startsWith('eleven')) return 'elevenlabs'
  if (id.startsWith('claude')) return 'anthropic'
  return null
}

function categoryDefaultProvider(category: UsageCategory | null): string {
  switch (category) {
    case 'voice':
      return 'elevenlabs'
    case 'hosting':
      return 'shogo'
    case 'social':
      return 'meta.platform'
    case 'native':
      // EAS builds and test runs are Expo's; the meter charges on their behalf.
      return 'expo'
    case 'chat':
      return 'anthropic'
    default:
      return 'shogo'
  }
}

/**
 * Resolve one event's label.
 *
 * Model: the recorded id (resolved to its catalog display name when
 * `modelLabels` has it), else the voice label for a `voice_*` row
 * ("Voice · inbound", or plain "Voice" for a type we have not met yet), else the
 * type's own name from the registry ("Published hosting", "Social: DM", …).
 *
 * A *chat* row with no model stays `unknown`: that is a completion whose model
 * we failed to record, and guessing "Chat" would hide the bug. Hosting and
 * social rows have no model to record at all, so their type name is the honest
 * label (SHO-355 AC3).
 * Provider: recorded provider, else the catalog entry's provider, else the
 * vendor prefix, else the category default. `anthropic` is only ever the chat
 * default.
 */
export function usageLabelFor(
  actionType: string,
  meta: Record<string, any>,
  modelLabels?: Map<string, string>,
): UsageLabel {
  const category = usageCategoryFor(actionType)
  // The voice prefix, not registry membership, decides the label: a `voice_*`
  // type we have not registered yet still bills minutes and must never render
  // as its raw tag.
  const isVoice = category === 'voice' || actionType.startsWith('voice_')
  // `unknown` is the scans' "no model recorded" sentinel, not a model name, so
  // it must read as absent here — otherwise every reader that forgets to strip
  // it (the summary table, the model-grouped chart) ships `unknown` while the
  // log beside it says "Published hosting" (SHO-355 QA round 2).
  const recordedRaw = isUnknownModel(meta.model) ? meta.modelUsed : meta.model
  const recordedModel = !isUnknownModel(recordedRaw) ? String(recordedRaw) : null
  const model = recordedModel
    ? (modelLabels?.get(recordedModel) ?? recordedModel)
    : isVoice
      ? voiceLabel(actionType)
      : category === 'chat' || category === null
        ? 'unknown'
        : usageActionLabel(actionType)

  const recordedProvider = typeof meta.provider === 'string' && meta.provider ? meta.provider : null
  // Optional-call: some suites mock `model-registry.service` with only the label
  // resolver, and a missing catalog lookup must never break an analytics read.
  const catalogProvider = recordedModel
    ? (modelRegistry.getMergedModelEntrySync?.(recordedModel)?.provider ?? null)
    : null
  const provider = recordedProvider
    ?? catalogProvider
    ?? (recordedModel ? providerFromModelId(recordedModel) : null)
    ?? categoryDefaultProvider(isVoice ? 'voice' : category)

  return { category, model, provider }
}

/** One billable line derived from a stored `usage_events` row. */
export interface UsageBillingLine {
  actionType: string
  /** Metadata for the line; a media line carries its own model/provider. */
  meta: Record<string, any>
  billedUsd: number
  rawUsd: number
  /** Generations / events this line represents (≥ 1). */
  requests: number
}

/**
 * Media kinds folded into an open billing session's `chat_message` row, with the
 * metadata keys `proxy-billing-session.ts` writes for each.
 */
export const USAGE_MEDIA_META_KEYS: Record<UsageMediaKind, {
  billed: string
  raw: string
  count: string
  models: string
  model: string
}> = {
  image: { billed: 'imageBilledUsd', raw: 'imageRawUsd', count: 'imageGenerationCount', models: 'imageModels', model: 'imageModel' },
  video: { billed: 'videoBilledUsd', raw: 'videoRawUsd', count: 'videoGenerationCount', models: 'videoModels', model: 'videoModel' },
  '3d': { billed: 'threeDBilledUsd', raw: 'threeDRawUsd', count: 'threeDGenerationCount', models: 'threeDModels', model: 'threeDModel' },
  music: { billed: 'musicBilledUsd', raw: 'musicRawUsd', count: 'musicGenerationCount', models: 'musicModels', model: 'musicModel' },
}

function metaNumber(meta: Record<string, any>, key: string): number {
  const value = meta[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function metaModel(meta: Record<string, any>, modelsKey: string, modelKey: string): string | null {
  const single = meta[modelKey]
  if (typeof single === 'string' && single) return single
  const list = meta[modelsKey]
  if (Array.isArray(list)) {
    const first = list.find((m) => typeof m === 'string' && m)
    if (typeof first === 'string') return first
  }
  return null
}

/**
 * Expand one stored usage row into the lines the dashboard shows.
 *
 * A turn that generated images/video/3D/music is charged as **one**
 * `chat_message` row whose `actionMetadata` itemises the media
 * (`imageBilledUsd`, `videoBilledUsd`, …). Showing that row as "Claude Opus
 * $0.42" hides every media cost behind the chat model, so the media part is
 * re-attributed to its own line. The split only moves dollars between lines —
 * their sum is always the original row's `billedUsd`/`rawUsd` — and rows
 * recorded before the itemisation existed (`tokenBilledUsd` absent, no media
 * keys) come back as the single line they were stored as.
 */
export function expandUsageEvent(event: {
  actionType: string
  billedUsd: number
  rawUsd?: number | null
  actionMetadata?: unknown
}): UsageBillingLine[] {
  const meta = parseMeta(event.actionMetadata)
  const billedUsd = Number(event.billedUsd || 0)
  const rawUsd = Number(event.rawUsd ?? meta.rawUsd ?? meta.dollarCost ?? 0)
  const base: UsageBillingLine = {
    actionType: String(event.actionType),
    meta,
    billedUsd,
    rawUsd,
    requests: 1,
  }
  if (event.actionType !== 'chat_message') return [base]

  const media = USAGE_MEDIA_KINDS.map((kind) => ({
    kind,
    actionType: MEDIA_ACTION_TYPES[kind],
    billedUsd: metaNumber(meta, USAGE_MEDIA_META_KEYS[kind].billed),
    rawUsd: metaNumber(meta, USAGE_MEDIA_META_KEYS[kind].raw),
    requests: metaNumber(meta, USAGE_MEDIA_META_KEYS[kind].count),
    model: metaModel(meta, USAGE_MEDIA_META_KEYS[kind].models, USAGE_MEDIA_META_KEYS[kind].model),
  })).filter((m) => m.billedUsd > 0 || m.rawUsd > 0)
  if (media.length === 0) return [base]

  const mediaBilled = media.reduce((sum, m) => sum + m.billedUsd, 0)
  const mediaRaw = media.reduce((sum, m) => sum + m.rawUsd, 0)
  const lines: UsageBillingLine[] = [{
    ...base,
    billedUsd: Math.max(0, billedUsd - mediaBilled),
    rawUsd: Math.max(0, rawUsd - mediaRaw),
  }]
  for (const m of media) {
    lines.push({
      actionType: m.actionType,
      meta: {
        model: m.model ?? undefined,
        // Never inherit the chat row's provider: `gpt-image-1` on a Claude turn
        // is OpenAI's bill. Leaving it unset lets the label resolver read the
        // media model's own vendor (registry → prefix → category default).
        foldedIntoChatTurn: true,
        ...(meta.chatSessionId ? { chatSessionId: meta.chatSessionId } : {}),
      },
      billedUsd: m.billedUsd,
      rawUsd: m.rawUsd,
      requests: Math.max(1, Math.trunc(m.requests || 1)),
    })
  }
  return lines
}

// ============================================================================
// Types
// ============================================================================

export interface AnalyticsScope {
  workspaceId?: string
  projectId?: string
  userId?: string
}

export type AnalyticsPeriod = '1d' | '7d' | '30d' | '90d' | '1y' | 'mtd' | 'last_month'

/**
 * Resolve a period (or explicit `from`/`to` ISO dates) into an inclusive
 * `[from, to]` window. Used by the new dashboard date-range pills which
 * support `1d`, `mtd`, `last_month`, and custom ranges in addition to the
 * legacy `7d / 30d / 90d / 1y` rolling windows.
 */
export function periodToWindow(
  period?: AnalyticsPeriod,
  fromIso?: string,
  toIso?: string,
  clock?: Date,
): { from: Date; to: Date } {
  const now = clock ?? new Date()
  if (fromIso && toIso) {
    const from = new Date(fromIso)
    const to = new Date(toIso)
    if (!isNaN(from.getTime()) && !isNaN(to.getTime())) return { from, to }
  }
  switch (period) {
    case '1d':
      return { from: new Date(now.getTime() - 24 * 60 * 60 * 1000), to: now }
    case 'mtd':
      return { from: new Date(now.getFullYear(), now.getMonth(), 1), to: now }
    case 'last_month': {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1)
      const end = new Date(now.getFullYear(), now.getMonth(), 1)
      return { from: start, to: end }
    }
    case '90d':
      return { from: new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000), to: now }
    case '1y':
      return { from: new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000), to: now }
    case '7d':
      return { from: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), to: now }
    case '30d':
    default:
      return { from: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), to: now }
  }
}

interface TimeSeriesPoint {
  date: string
  count: number
}

// ============================================================================
// Helpers
// ============================================================================

function periodToDate(period: AnalyticsPeriod, clock?: Date): Date {
  return periodToWindow(period, undefined, undefined, clock).from
}

/**
 * Start of a rolling `period` window that ends at `asOf` instead of now.
 *
 * The clock is read once: resolving the window from `asOf` and then subtracting
 * the gap to "now" would read the wall clock twice, and the two reads drift by
 * however long the caller takes — a window that shifts under a pinned clock is
 * how SHO-505 turned a passing suite into a main-red time bomb.
 */
function periodStartAsOf(period: AnalyticsPeriod, asOf?: Date): Date {
  return periodToDate(period, asOf ?? new Date())
}

/** Every period a route may accept, in one place so validation cannot drift. */
export const ANALYTICS_PERIODS: readonly AnalyticsPeriod[] = [
  '1d', '7d', '30d', '90d', '1y', 'mtd', 'last_month',
]

/**
 * Guard for a `?period=` query value. Routes return 400 `invalid_period`
 * rather than casting an unknown string onto {@link AnalyticsPeriod}, which
 * would silently fall through to the 30d default.
 */
export function isAnalyticsPeriod(value: unknown): value is AnalyticsPeriod {
  return typeof value === 'string' && (ANALYTICS_PERIODS as readonly string[]).includes(value)
}

/**
 * Build Prisma where clause fragments from scope.
 * Returns an object that can be spread into a where clause.
 */
function scopeWhere(scope: AnalyticsScope) {
  return {
    ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
    ...(scope.projectId ? { projectId: scope.projectId } : {}),
    ...(scope.userId ? { memberId: scope.userId } : {}),
  }
}

// ============================================================================
// SQL rollups (SHO-311)
// ============================================================================
//
// Every analytics page used to `findMany` the whole window and count in Node.
// On production that is 610k tool calls (~754 MB with `result` selected), 926k
// usage events with their `actionMetadata`, and every chat message of the
// period — per request, per panel, per admin who opens the page. The rollups
// below are the answer: one grouped statement per shape, so only the counts
// travel.
//
// Postgres and SQLite disagree about placeholders, date bucketing and JSON
// access, but not about the arithmetic. Each query is therefore written once
// against this dialect, so desktop and cloud run the *same* statement shape on
// the same columns (the golden fixture asserts identical numbers on either
// engine — `CHANNELS_TEST_PG_URL`), instead of a cloud-only read path that no
// desktop test can reach.

interface SqlDialect {
  /** Values bound so far, in placeholder order, for `$queryRawUnsafe`. */
  readonly params: unknown[]
  /** Bind `value`, returning its placeholder for this engine. */
  bind(value: unknown): string
  /** `column` truncated to its UTC day, as the text `YYYY-MM-DD`. */
  day(column: string): string
  /**
   * Seconds from `from` to `to` (negative when `to` precedes `from`).
   *
   * Signed difference rather than a Date arithmetic literal so the same
   * statement shape works on both engines: SQLite stores DateTimes as text
   * (`julianday`) and Postgres subtracts timestamps (`EXTRACT(EPOCH …)`).
   */
  secondsBetween(to: string, from: string): string
  /** Whole days (truncated) from `from` to `to`; 0 for same-day values. */
  floorDays(to: string, from: string): string
  /**
   * `SUM` of a float (money/token) expression, `0` over no rows.
   *
   * Not `COALESCE(SUM(x), 0)` on SQLite: `SUM` returns an INTEGER when every
   * row of the group hits an integer zero, and the driver types the whole
   * result column from the first row it sees — so one zero-spend group at the
   * top turns every later fractional spend into `0n`. `TOTAL` always returns a
   * float (and `0.0` over no rows), so the column stays real (SHO-336).
   */
  sumReal(expr: string): string
  /** JSON number at `column.key`; NULL when absent or not a number. */
  jsonNumber(column: string, key: string): string
  /** JSON text at `column.key`; NULL when absent. */
  jsonText(column: string, key: string): string
  /** 1 when `column.key` is the boolean `true`, else 0. */
  jsonTrue(column: string, key: string): string
  /** 1 when `column.key` is the boolean `false`, else 0. */
  jsonFalse(column: string, key: string): string
  /** 1 when `column.key` is present and is not `false` (`error != null && != false`). */
  jsonPresentNotFalse(column: string, key: string): string
  /** 1 when `column.key` is the string `"error"` (case-insensitive). */
  jsonTextIsError(column: string, key: string): string
  /** 1 when `column` holds a JSON string starting with the word "error". */
  jsonStringStartsWithError(column: string): string
  /** 1 when `column.key` is a JSON string starting with the word "error". */
  jsonTextStartsWithError(column: string, key: string): string
}

/**
 * A leading "error" word, for a text expression.
 *
 * `toolCallFailed` matches `/^\s*error\b/i` on a tool result. Postgres has
 * regexes; SQLite does not, so the same rule is spelled out as a prefix test
 * plus a word boundary — `errors` and `error_count` do not count, `error`,
 * `error: boom` and `error at line 3` do.
 */
function startsWithErrorWord(text: string): string {
  // Postgres ARE has no `\b`: `\b` there is a backspace and `\y` is the word
  // boundary. The source needs one backslash each (`\\s`/`\\y` in a template
  // literal) because the SQL receives exactly what is written.
  if (!isSqlite) return `(${text} ~* '^\\s*error\\y')`
  const trimmed = `trim(lower(${text}), char(32) || char(9) || char(10) || char(13))`
  return `(substr(${trimmed}, 1, 5) = 'error' AND (length(${trimmed}) = 5`
    + ` OR substr(${trimmed}, 6, 1) NOT GLOB '[a-z0-9_]'))`
}

function sqlDialect(): SqlDialect {
  const params: unknown[] = []
  const sqlite = isSqlite
  const bind = (value: unknown) => {
    params.push(value)
    return sqlite ? '?' : `$${params.length}`
  }

  if (sqlite) {
    const path = (key: string) => `'$.${key}'`
    // The desktop schema stores these columns as TEXT (`result`, `args` and
    // `actionMetadata` are `String?` there, `Json?` in the cloud), so a row
    // written by anything other than the JSON writers would make `json_type`
    // raise and take the whole page down. `json_valid` is the guard; a CASE
    // evaluates its THEN only when the condition holds.
    const guarded = (column: string, expression: string, fallback = 'NULL') =>
      `(CASE WHEN json_valid(${column}) THEN ${expression} ELSE ${fallback} END)`
    return {
      params,
      bind,
      day: (column) => `strftime('%Y-%m-%d', ${column})`,
      secondsBetween: (to, from) => `((julianday(${to}) - julianday(${from})) * 86400.0)`,
      floorDays: (to, from) =>
        `CAST(((julianday(${to}) - julianday(${from})) * 86400.0) / 86400.0 AS INTEGER)`,
      sumReal: (expr) => `TOTAL(${expr})`,
      jsonNumber: (column, key) =>
        guarded(
          column,
          `(CASE WHEN json_type(${column}, ${path(key)}) IN ('integer', 'real')`
          + ` THEN json_extract(${column}, ${path(key)}) ELSE NULL END)`,
        ),
      jsonText: (column, key) => guarded(column, `json_extract(${column}, ${path(key)})`),
      jsonTrue: (column, key) =>
        guarded(column, `(CASE WHEN json_type(${column}, ${path(key)}) = 'true' THEN 1 ELSE 0 END)`, '0'),
      jsonFalse: (column, key) =>
        guarded(column, `(CASE WHEN json_type(${column}, ${path(key)}) = 'false' THEN 1 ELSE 0 END)`, '0'),
      jsonPresentNotFalse: (column, key) =>
        guarded(
          column,
          `(CASE WHEN json_type(${column}, ${path(key)}) IS NOT NULL`
          + ` AND json_type(${column}, ${path(key)}) <> 'false' THEN 1 ELSE 0 END)`,
          '0',
        ),
      jsonTextIsError: (column, key) =>
        guarded(
          column,
          `(CASE WHEN lower(json_extract(${column}, ${path(key)})) = 'error' THEN 1 ELSE 0 END)`,
          '0',
        ),
      jsonStringStartsWithError: (column) =>
        guarded(
          column,
          `(CASE WHEN json_type(${column}) = 'text'`
          + ` AND COALESCE(${startsWithErrorWord(`json_extract(${column}, '$')`)}, 0) THEN 1 ELSE 0 END)`,
          '0',
        ),
      jsonTextStartsWithError: (column, key) =>
        guarded(
          column,
          `(CASE WHEN COALESCE(${startsWithErrorWord(`json_extract(${column}, ${path(key)})`)}, 0) THEN 1 ELSE 0 END)`,
          '0',
        ),
    }
  }

  return {
    params,
    bind,
    day: (column) => `TO_CHAR(${column}, 'YYYY-MM-DD')`,
    secondsBetween: (to, from) => `EXTRACT(EPOCH FROM (${to} - ${from}))`,
    floorDays: (to, from) => `FLOOR(EXTRACT(EPOCH FROM (${to} - ${from})) / 86400.0)`,
    sumReal: (expr) => `COALESCE(SUM(${expr}), 0)`,
    jsonNumber: (column, key) =>
      `(CASE WHEN jsonb_typeof(${column}->'${key}') = 'number'`
      + ` THEN (${column}->>'${key}')::numeric ELSE NULL END)`,
    jsonText: (column, key) => `(${column}->>'${key}')`,
    jsonTrue: (column, key) =>
      `(CASE WHEN jsonb_typeof(${column}->'${key}') = 'boolean'`
      + ` AND (${column}->>'${key}')::boolean THEN 1 ELSE 0 END)`,
    jsonFalse: (column, key) =>
      `(CASE WHEN jsonb_typeof(${column}->'${key}') = 'boolean'`
      + ` AND NOT (${column}->>'${key}')::boolean THEN 1 ELSE 0 END)`,
    jsonPresentNotFalse: (column, key) =>
      `(CASE WHEN (${column}->'${key}') IS NOT NULL AND (${column}->'${key}') <> 'false'::jsonb`
      + ` THEN 1 ELSE 0 END)`,
    jsonTextIsError: (column, key) =>
      `(CASE WHEN lower(${column}->>'${key}') = 'error' THEN 1 ELSE 0 END)`,
    jsonStringStartsWithError: (column) =>
      `(CASE WHEN jsonb_typeof(${column}) = 'string'`
      + ` AND COALESCE(${startsWithErrorWord(`(${column} #>> '{}')`)}, false) THEN 1 ELSE 0 END)`,
    jsonTextStartsWithError: (column, key) =>
      `(CASE WHEN COALESCE(${startsWithErrorWord(`(${column}->>'${key}')`)}, false) THEN 1 ELSE 0 END)`,
  }
}

/**
 * A `day` column as the driver returned it, as `YYYY-MM-DD`.
 * `TO_CHAR`/`strftime` both yield text; a driver that hands back a Date (or a
 * test double standing in for one) must not lose the bucket.
 */
function asDay(value: unknown): string {
  return value instanceof Date ? isoDay(value) : String(value).slice(0, 10)
}

/**
 * `{ day → COUNT(*) }` for one filtered source, aggregated in the database.
 *
 * `source` is a `FROM` body (table alias + joins), `conditions` are already
 * built with `dialect.bind`, so the window, the scope and the joins all share
 * one parameter list.
 */
async function countByDay(
  dialect: SqlDialect,
  source: string,
  conditions: string[],
  column = 't."createdAt"',
): Promise<Map<string, number>> {
  const sql = `SELECT ${dialect.day(column)} AS "day", COUNT(*) AS "count"`
    + ` FROM ${source} WHERE ${conditions.join(' AND ')} GROUP BY 1`
  const rows = await prisma.$queryRawUnsafe<any[]>(sql, ...dialect.params)
  const byDay = new Map<string, number>()
  for (const row of rows) byDay.set(asDay(row.day), toNum(row.count))
  return byDay
}

/**
 * The action types the Usage tab meters. Single source of truth is
 * `config/usage-action-types.ts` (SHO-355): every type `consumeUsage` charges is
 * there, plus its category. Internal, non-billable events (`ai_proxy_internal`,
 * `title_generation`, `signup_credit_*`, …) are deliberately outside it: the
 * log, the summary, the spend chart and the dashboard's group scan must agree
 * on exactly one set.
 */
export const USAGE_METERED_ACTION_TYPES: readonly string[] = BILLED_USAGE_ACTION_TYPE_LIST

interface UsageModelAggregate {
  userId: string
  model: string
  provider: string
  requestCount: number
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  totalBilledUsd: number
  totalRawUsd: number
  /** Provider price (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed rows with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  totalDurationMs: number
  /** Prompt tokens served from the provider's cache (per model, per user). */
  totalCachedInputTokens: number
  /** Prompt tokens written to the cache — Anthropic only; 0 elsewhere. */
  totalCacheWriteTokens: number
  /** Desktop events recorded without rates for their model (cost 0, not a guess). */
  unpricedRequests: number
}

interface UsageAggregateEvent {
  memberId: string
  billedUsd: number
  rawUsd?: number | null
  actionMetadata: unknown
  actionType?: string
  /** Set on refused rows; a refused hosting/storage charge cost us nothing. */
  source?: string | null
}

/**
 * Prompt-cache hit ratio: cached / (uncached + cached + cache-write).
 *
 * One definition for every surface that reports it — the org-wide daily series,
 * the per-model usage row, and the `cache-efficiency` eval report all use this
 * shape, so a drop means the same thing everywhere. 0 when there was no prompt
 * at all (a run with no model call has no ratio to report).
 */
export function promptCacheHitRatio(cached: number, uncached: number, cacheWrite: number): number {
  const total = cached + uncached + cacheWrite
  return total > 0 ? cached / total : 0
}

function aggregateUsageByModel(
  events: UsageAggregateEvent[],
  options: {
    excludeMemberIds?: Set<string> | null
    modelForEvent?: (event: UsageAggregateEvent, meta: Record<string, any>) => string
    providerForEvent?: (event: UsageAggregateEvent, meta: Record<string, any>) => string
    /** Defaults to 1; a split media line counts its generations. */
    requestCountForEvent?: (event: UsageAggregateEvent, meta: Record<string, any>) => number
  } = {},
): { aggregateMap: Map<string, UsageModelAggregate>; countedEvents: number } {
  const aggregateMap = new Map<string, UsageModelAggregate>()
  let countedEvents = 0

  for (const event of events) {
    if (options.excludeMemberIds?.has(event.memberId)) continue
    const meta = parseMeta(event.actionMetadata)
    const requests = Math.max(1, Math.trunc(options.requestCountForEvent?.(event, meta) ?? 1))
    countedEvents += requests
    const model = String(
      options.modelForEvent?.(event, meta) ??
      meta.model ??
      meta.modelUsed ??
      'unknown',
    )
    const key = `${event.memberId}::${model}`
    const inputTokens = Number(meta.inputTokens || 0)
    const outputTokens = Number(meta.outputTokens || 0)
    const cachedInputTokens = Number(meta.cachedInputTokens || 0)
    const cacheWriteTokens = Number(meta.cacheWriteTokens || 0)
    const totalTokens = Number(
      meta.totalTokens ||
        inputTokens + outputTokens + Number(meta.cachedInputTokens || 0) + Number(meta.cacheWriteTokens || 0),
    )
    // A refused hosting/storage charge cost us nothing: `rawUsd` on it is our
    // own list price, not a provider's bill (SHO-670).
    const refusedZero = isRefusedZeroCostUsage(event.actionType, event.source)
    const rawForEvent = refusedZero ? 0 : event.rawUsd ?? Number(meta.rawUsd ?? meta.dollarCost ?? 0)
    const split = splitUsageCost({
      billedUsd: event.billedUsd,
      rawUsd: refusedZero ? 0 : event.rawUsd,
      actionMetadata: meta,
      actionType: event.actionType,
      source: event.source,
    })
    const unpriced = meta.pricingUnknown === true ? 1 : 0
    const existing = aggregateMap.get(key)

    if (existing) {
      existing.requestCount += requests
      existing.totalInputTokens += inputTokens
      existing.totalOutputTokens += outputTokens
      existing.totalTokens += totalTokens
      existing.totalBilledUsd += Number(event.billedUsd || 0)
      existing.totalRawUsd += Number(rawForEvent || 0)
      existing.modelCostUsd += split.modelCostUsd
      existing.shogoFeeUsd += split.shogoFeeUsd
      existing.unitemizedUsd += split.unitemizedUsd
      existing.totalDurationMs += Number(meta.durationMs || 0)
      existing.totalCachedInputTokens += cachedInputTokens
      existing.totalCacheWriteTokens += cacheWriteTokens
      existing.unpricedRequests += unpriced
    } else {
      aggregateMap.set(key, {
        userId: event.memberId,
        model,
        // Every caller supplies `providerForEvent`; the fallbacks exist so a
        // future caller cannot silently stamp chat's vendor on a media row.
        provider: String(
          options.providerForEvent?.(event, meta) ??
          meta.provider ??
          providerFromModelId(model) ??
          'unknown',
        ),
        requestCount: requests,
        totalInputTokens: inputTokens,
        totalOutputTokens: outputTokens,
        totalTokens,
        totalBilledUsd: Number(event.billedUsd || 0),
        totalRawUsd: Number(rawForEvent || 0),
        modelCostUsd: split.modelCostUsd,
        shogoFeeUsd: split.shogoFeeUsd,
        unitemizedUsd: split.unitemizedUsd,
        totalDurationMs: Number(meta.durationMs || 0),
        totalCachedInputTokens: cachedInputTokens,
        totalCacheWriteTokens: cacheWriteTokens,
        unpricedRequests: unpriced,
      })
    }
  }

  return { aggregateMap, countedEvents }
}

/**
 * Group raw rows by truncated date string for time series.
 */
function groupByDate(rows: { createdAt: Date }[]): TimeSeriesPoint[] {
  const map = new Map<string, number>()
  for (const row of rows) {
    const date = row.createdAt.toISOString().split('T')[0]
    map.set(date, (map.get(date) || 0) + 1)
  }
  return Array.from(map.entries())
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Merge multiple named time series into a single array of objects keyed by date.
 * E.g. { users: [{date, count}], projects: [{date, count}] }
 *   → [{ date, users: 3, projects: 1 }, ...]
 */
function mergeTimeSeries(
  series: Record<string, TimeSeriesPoint[]>
): Record<string, unknown>[] {
  const keys = Object.keys(series)
  const dateMap = new Map<string, Record<string, unknown>>()

  for (const key of keys) {
    for (const point of series[key]) {
      if (!dateMap.has(point.date)) {
        const entry: Record<string, unknown> = { date: point.date }
        for (const k of keys) entry[k] = 0
        dateMap.set(point.date, entry)
      }
      dateMap.get(point.date)![key] = point.count
    }
  }

  return Array.from(dateMap.values()).sort((a, b) =>
    (a.date as string).localeCompare(b.date as string)
  )
}

// ============================================================================
// Overview Stats
// ============================================================================

/**
 * Get overview statistics. Counts depend on scope:
 * - No scope: total users, workspaces, projects, chat sessions
 * - Workspace scope: members, projects, chat sessions in that workspace
 * - Project scope: chat sessions, usage events for that project
 * - User scope: usage events, messages, sessions for that user across all workspaces
 */
export async function getOverviewStats(scope: AnalyticsScope = {}) {
  if (scope.userId && !scope.workspaceId && !scope.projectId) {
    const [usageEvents, totalBilledUsdResult, chatSessions] = await Promise.all([
      prisma.usageEvent.count({
        where: { memberId: scope.userId },
      }),
      prisma.usageEvent.aggregate({
        where: { memberId: scope.userId },
        _sum: { billedUsd: true },
      }),
      prisma.chatSession.count({
        where: {
          project: {
            workspace: {
              members: { some: { userId: scope.userId, projectId: null } },
            },
          },
        },
      }),
    ])
    return {
      usageEvents,
      totalSpendUsd: totalBilledUsdResult._sum.billedUsd ?? 0,
      chatSessions,
    }
  }

  if (scope.projectId) {
    // Project-level overview
    const [chatSessions, usageEvents, messages] = await Promise.all([
      prisma.chatSession.count({
        where: { contextId: scope.projectId },
      }),
      prisma.usageEvent.count({
        where: { projectId: scope.projectId },
      }),
      prisma.chatMessage.count({
        where: {
          role: 'user',
          agent: 'technical',
          session: { contextId: scope.projectId },
        },
      }),
    ])
    return { chatSessions, usageEvents, messages }
  }

  if (scope.workspaceId) {
    // Workspace-level overview
    const [members, projects, chatSessions, usageEvents] = await Promise.all([
      prisma.member.count({
        where: { workspaceId: scope.workspaceId, projectId: null },
      }),
      prisma.project.count({
        where: { workspaceId: scope.workspaceId },
      }),
      prisma.chatSession.count({
        where: {
          project: { workspaceId: scope.workspaceId },
        },
      }),
      prisma.usageEvent.count({
        where: { workspaceId: scope.workspaceId },
      }),
    ])
    return { members, projects, chatSessions, usageEvents }
  }

  // Platform-wide overview. Every user number here goes through the shared
  // internal-account filter (SHO-258 §7) — the Total Users tile is the headline
  // number the card was opened about, and counting our own 47 Odin/Shogo
  // accounts in it defeats the point.
  const [totalUsers, totalWorkspaces, totalProjects, totalChatSessions, activeSubscriptions] =
    await Promise.all([
      prisma.user.count({ where: realUserWhere() }),
      prisma.workspace.count(),
      prisma.project.count(),
      prisma.chatSession.count(),
      prisma.subscription.count({
        where: { status: 'active' },
      }),
    ])

  return {
    totalUsers,
    totalWorkspaces,
    totalProjects,
    totalChatSessions,
    activeSubscriptions,
  }
}

// ============================================================================
// Growth Time Series
// ============================================================================

/**
 * Get growth time series data (new entities created per day).
 */
export async function getGrowthTimeSeries(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d'
) {
  const since = periodToDate(period)

  if (scope.workspaceId) {
    // Workspace: new projects and members over time
    const [projects, members] = await Promise.all([
      prisma.project.findMany({
        where: { workspaceId: scope.workspaceId, createdAt: { gte: since } },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.member.findMany({
        where: { workspaceId: scope.workspaceId, projectId: null, createdAt: { gte: since } },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
    ])

    return mergeTimeSeries({
      projects: groupByDate(projects),
      members: groupByDate(members),
    })
  }

  // Platform-wide: new users, workspaces, projects, and chat sessions per day.
  //
  // On Postgres (production) we bucket by day in SQL so the query returns at
  // most one row per day instead of streaming every entity's createdAt back to
  // the app — this keeps the long (90d / 1y) windows cheap as the tables grow.
  // The WHERE "createdAt" >= … filter is backed by the @@index([createdAt]) on
  // each table. SQLite (local / tests) keeps the simple findMany+JS path: data
  // volumes are tiny and Prisma's SQLite DateTime storage doesn't play nicely
  // with strftime, so there's no win and real risk in raw-bucketing it there.
  if (isSqlite) {
    const [users, workspaces, projects, sessions] = await Promise.all([
      // Internal accounts must not appear in the platform growth curve either
      // (SHO-258 §7): the same shared filter as the Total Users tile.
      prisma.user.findMany({ where: { createdAt: { gte: since }, ...realUserWhere() }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } }),
      prisma.workspace.findMany({ where: { createdAt: { gte: since } }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } }),
      prisma.project.findMany({ where: { createdAt: { gte: since } }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } }),
      prisma.chatSession.findMany({ where: { createdAt: { gte: since } }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } }),
    ])
    return mergeTimeSeries({
      users: groupByDate(users),
      workspaces: groupByDate(workspaces),
      projects: groupByDate(projects),
      sessions: groupByDate(sessions),
    })
  }

  // Postgres: one grouped COUNT per table. createdAt is a UTC `timestamp(3)`,
  // so date_trunc('day', …) yields the same UTC day buckets as the JS path.
  const bucketByDay = (table: string) =>
    prisma.$queryRawUnsafe<{ date: string; count: number | bigint }[]>(
      `SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS "date", COUNT(*) AS "count"
       FROM "${table}"
       WHERE "createdAt" >= $1
       GROUP BY 1
       ORDER BY 1`,
      since,
    )
  // Same bucket, but the `users` table is aliased so the shared internal-account
  // predicate applies (SHO-258 §7) — our own accounts must not add a spike to
  // the platform growth curve.
  const bucketUsersByDay = () =>
    prisma.$queryRawUnsafe<{ date: string; count: number | bigint }[]>(
      `SELECT to_char(date_trunc('day', u."createdAt"), 'YYYY-MM-DD') AS "date", COUNT(*) AS "count"
       FROM "users" u
       WHERE u."createdAt" >= $1 AND ${realUserEmailNotLike('u')}
       GROUP BY 1
       ORDER BY 1`,
      since,
    )
  const toPoints = (rows: { date: string; count: number | bigint }[]): TimeSeriesPoint[] =>
    rows.map((r) => ({ date: r.date, count: toNum(r.count) }))

  const [users, workspaces, projects, sessions] = await Promise.all([
    bucketUsersByDay(),
    bucketByDay('workspaces'),
    bucketByDay('projects'),
    bucketByDay('chat_sessions'),
  ])

  return mergeTimeSeries({
    users: toPoints(users),
    workspaces: toPoints(workspaces),
    projects: toPoints(projects),
    sessions: toPoints(sessions),
  })
}

// ============================================================================
// Activity Timeseries (combined daily metrics)
// ============================================================================

export interface ActivityTimeseriesPoint {
  date: string
  newUsers: number
  newWorkspaces: number
  newProjects: number
  messages: number
  sessions: number
  toolCalls: number
  activePayingSubscribers: number
}

/**
 * Combined daily activity series: new users (members in workspace scope),
 * new workspaces, new projects, user messages, chat sessions, and tool calls.
 * Zero-fills every day in the window so charts never jump over a gap.
 * Scope-aware: `{}` = platform-wide, `{ workspaceId }` = one workspace.
 */
export async function getActivityTimeseries(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
): Promise<ActivityTimeseriesPoint[]> {
  const { from, to } = periodToWindow(period)

  // Each series is one `GROUP BY day` in the database (SHO-311): counting the
  // period's chat messages and tool calls in Node shipped one row per message
  // and per tool call for a number the chart renders as a single integer.
  const window = (d: SqlDialect) => [
    `t."createdAt" >= ${d.bind(from)}`,
    `t."createdAt" < ${d.bind(to)}`,
  ]
  // Weekly sessions reach the workspace through their project only — the same
  // relation the Prisma filter used (`session: { project: { workspaceId } }`).
  const sessionJoin = (d: SqlDialect, on: string) =>
    scope.projectId
      ? { join: ` JOIN "chat_sessions" s ON s."id" = ${on}`, condition: `s."contextId" = ${d.bind(scope.projectId)}` }
      : scope.workspaceId
        ? {
            join: ` JOIN "chat_sessions" s ON s."id" = ${on} JOIN "projects" p ON p."id" = s."contextId"`,
            condition: `p."workspaceId" = ${d.bind(scope.workspaceId)}`,
          }
        : null

  const [uM, wM, pM, mM, sM, tM, subscriptions] = await Promise.all([
    // newUsers → platform: signups; workspace: new members
    scope.workspaceId
      ? (() => {
          const d = sqlDialect()
          return countByDay(d, '"members" t', [...window(d), `t."workspaceId" = ${d.bind(scope.workspaceId)}`, 't."projectId" IS NULL'])
        })()
      : (() => {
          const d = sqlDialect()
          return countByDay(d, '"users" t', window(d))
        })(),
    scope.workspaceId
      ? Promise.resolve(new Map<string, number>())
      : (() => {
          const d = sqlDialect()
          return countByDay(d, '"workspaces" t', window(d))
        })(),
    (() => {
      const d = sqlDialect()
      const conditions = window(d)
      if (scope.workspaceId) conditions.push(`t."workspaceId" = ${d.bind(scope.workspaceId)}`)
      return countByDay(d, '"projects" t', conditions)
    })(),
    (() => {
      const d = sqlDialect()
      const conditions = [...window(d), `t."role" = 'user'`, `t."agent" = 'technical'`]
      const scoped = sessionJoin(d, 't."sessionId"')
      return countByDay(
        d,
        `"chat_messages" t${scoped?.join ?? ''}`,
        scoped ? [...conditions, scoped.condition] : conditions,
      )
    })(),
    (() => {
      const d = sqlDialect()
      const conditions = window(d)
      if (scope.projectId) conditions.push(`t."contextId" = ${d.bind(scope.projectId)}`)
      if (scope.workspaceId) {
        return countByDay(
          d,
          '"chat_sessions" t JOIN "projects" p ON p."id" = t."contextId"',
          [...conditions, `p."workspaceId" = ${d.bind(scope.workspaceId)}`],
        )
      }
      return countByDay(d, '"chat_sessions" t', conditions)
    })(),
    (() => {
      const d = sqlDialect()
      const conditions = window(d)
      const scoped = sessionJoin(d, 't."chatSessionId"')
      return countByDay(
        d,
        `"tool_call_logs" t${scoped?.join ?? ''}`,
        scoped ? [...conditions, scoped.condition] : conditions,
      )
    })(),
    // Currently active/trialing subscriptions (paying subscribers), placed on the
    // timeline by createdAt to approximate the cumulative active count per day.
    prisma.subscription.findMany({
      where: {
        status: { in: ['active', 'trialing'] },
        ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
      },
      select: { createdAt: true },
    }),
  ])

  // Cumulative active subscribers: baseline = subs created before the window,
  // then add subs created on each day to a running total.
  let subsRunning = 0
  const subM = new Map<string, number>()
  for (const s of subscriptions) {
    if (s.createdAt < from) subsRunning += 1
    else subM.set(isoDay(s.createdAt), (subM.get(isoDay(s.createdAt)) ?? 0) + 1)
  }

  const days: ActivityTimeseriesPoint[] = []
  const cursor = new Date(from)
  cursor.setUTCHours(0, 0, 0, 0)
  const last = new Date(to)
  last.setUTCHours(0, 0, 0, 0)
  while (cursor <= last) {
    const key = isoDay(cursor)
    subsRunning += subM.get(key) ?? 0
    days.push({
      date: key,
      newUsers: uM.get(key) ?? 0,
      newWorkspaces: wM.get(key) ?? 0,
      newProjects: pM.get(key) ?? 0,
      messages: mM.get(key) ?? 0,
      sessions: sM.get(key) ?? 0,
      toolCalls: tM.get(key) ?? 0,
      activePayingSubscribers: subsRunning,
    })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

// ============================================================================
// Member Usage Stats (People table)
// ============================================================================

/**
 * Per-member USD usage for the people/settings table.
 *
 * Returns spend for `period` (default: current calendar month) split across the three buckets that show
 * in the Members UI (Image 3 of the billing UX refresh):
 * - `included`  → seat-bound monthly allocation (UsageEvent.source = 'monthly')
 * - `free`      → daily allowance (UsageEvent.source = 'daily')
 * - `onDemand`  → overage / trust-block charges (UsageEvent.source = 'overage')
 *
 * `monthly` and `total` are kept for backwards-compatibility with older
 * callers that just want a single $ figure. `monthly` is the sum across all
 * three buckets for the current month; `total` is all-time spend.
 */
export async function getMemberUsageStats(
  workspaceId: string,
  options: { userId?: string; period?: AnalyticsPeriod } = {},
): Promise<{
  monthly: Record<string, number>
  total: Record<string, number>
  included: Record<string, number>
  free: Record<string, number>
  onDemand: Record<string, number>
}> {
  const now = new Date()
  const createdAt = options.period
    ? (() => {
        const { from, to } = periodToWindow(options.period)
        return { gte: from, lte: to }
      })()
    : { gte: new Date(now.getFullYear(), now.getMonth(), 1) }

  const [bucketRows, totalRows] = await Promise.all([
    prisma.usageEvent.groupBy({
      by: ['memberId', 'source'],
      where: {
        workspaceId,
        createdAt,
        ...(options.userId ? { memberId: options.userId } : {}),
      },
      _sum: { billedUsd: true },
    }),
    prisma.usageEvent.groupBy({
      by: ['memberId'],
      where: {
        workspaceId,
        ...(options.userId ? { memberId: options.userId } : {}),
      },
      _sum: { billedUsd: true },
    }),
  ])

  const included: Record<string, number> = {}
  const free: Record<string, number> = {}
  const onDemand: Record<string, number> = {}
  const monthly: Record<string, number> = {}

  for (const row of bucketRows) {
    const sum = row._sum.billedUsd ?? 0
    monthly[row.memberId] = (monthly[row.memberId] ?? 0) + sum
    switch (row.source) {
      case 'monthly':
        included[row.memberId] = (included[row.memberId] ?? 0) + sum
        break
      case 'daily':
        free[row.memberId] = (free[row.memberId] ?? 0) + sum
        break
      case 'overage':
        onDemand[row.memberId] = (onDemand[row.memberId] ?? 0) + sum
        break
      default:
        // Unknown source — count toward included so spend isn't lost in the UI.
        included[row.memberId] = (included[row.memberId] ?? 0) + sum
    }
  }

  const total: Record<string, number> = {}
  for (const row of totalRows) {
    total[row.memberId] = row._sum.billedUsd ?? 0
  }

  return { monthly, total, included, free, onDemand }
}

export interface MemberModelInsight {
  model: string
  provider: string
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  spendUsd: number
  /** Provider price (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed rows with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
}

export interface MemberDailyInsight {
  date: string
  requests: number
  totalTokens: number
  spendUsd: number
  linesAdded: number
  linesRemoved: number
}

export interface MemberInsight {
  userId: string
  userName: string | null
  userEmail: string
  userImage: string | null
  plansCreated: number
  filesEdited: number
  linesAdded: number
  linesRemoved: number
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  spendUsd: number
  /** Provider price across the member's usage (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed rows with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  lastActiveAt: string | null
  models: MemberModelInsight[]
  daily: MemberDailyInsight[]
}

/**
 * Aggregate the member-facing usage view. Billing events already contain
 * token/model attribution; completed tool-call logs add plan and code-change
 * attribution. The latter is intentionally kept separate from billing so
 * failed or free tool calls remain visible without changing spend.
 */
export async function getMemberInsights(
  workspaceId: string,
  period: AnalyticsPeriod = '30d',
  options: { userId?: string } = {},
): Promise<{ rows: MemberInsight[]; total: number }> {
  const since = periodToDate(period)
  const usageWhere: any = {
    workspaceId,
    createdAt: { gte: since },
    actionType: {
      in: [...USAGE_METERED_ACTION_TYPES],
    },
    ...(options.userId ? { memberId: options.userId } : {}),
  }

  const [usageEvents, sessionIds, workspaceMembers] = await Promise.all([
    prisma.usageEvent.findMany({
      where: usageWhere,
      select: {
        memberId: true,
        billedUsd: true,
        rawUsd: true,
        actionType: true,
        source: true,
        actionMetadata: true,
        createdAt: true,
      },
    }),
    workspaceSessionIds([workspaceId]),
    prisma.member.findMany({
      where: {
        workspaceId,
        projectId: null,
        ...(options.userId ? { userId: options.userId } : {}),
      },
      select: { userId: true },
    }),
  ])

  // Paged by session id, not one `in` list: a workspace can hold thousands of
  // chats and Prisma caps a statement at 999 bound parameters (SHO-671).
  const toolCalls = await findManyInSessionIdChunks(sessionIds, (chunk) =>
    prisma.toolCallLog.findMany({
      where: {
        chatSessionId: { in: chunk },
        createdAt: { gte: since },
        ...(options.userId ? { userId: options.userId } : {}),
      },
      select: {
        userId: true,
        toolName: true,
        status: true,
        args: true,
        result: true,
        linesAdded: true,
        linesRemoved: true,
        createdAt: true,
      },
    }))

  type MutableModel = MemberModelInsight & { rawModel: string }
  type MutableMember = Omit<MemberInsight, 'models' | 'daily'> & {
    models: Map<string, MutableModel>
    daily: Map<string, MemberDailyInsight>
  }
  const memberMap = new Map<string, MutableMember>()

  const getMember = (userId: string): MutableMember => {
    let member = memberMap.get(userId)
    if (!member) {
      member = {
        userId,
        userName: null,
        userEmail: userId,
        userImage: null,
        plansCreated: 0,
        filesEdited: 0,
        linesAdded: 0,
        linesRemoved: 0,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        spendUsd: 0,
        modelCostUsd: 0,
        shogoFeeUsd: 0,
        unitemizedUsd: 0,
        lastActiveAt: null,
        models: new Map(),
        daily: new Map(),
      }
      memberMap.set(userId, member)
    }
    return member
  }

  // Seed current workspace members so admins see zero-activity members too.
  // Usage/tool-call rows can still add historical or not-yet-synced users.
  for (const workspaceMember of workspaceMembers) {
    getMember(workspaceMember.userId)
  }

  const touchDaily = (member: MutableMember, date: string): MemberDailyInsight => {
    let daily = member.daily.get(date)
    if (!daily) {
      daily = {
        date,
        requests: 0,
        totalTokens: 0,
        spendUsd: 0,
        linesAdded: 0,
        linesRemoved: 0,
      }
      member.daily.set(date, daily)
    }
    return daily
  }

  // A turn that folded image/video/3D/music spend into its `chat_message` row is
  // re-split into one line per media kind, so a member's per-model rows show
  // where the money went instead of charging it all to the chat model (SHO-355).
  const usageLines = usageEvents.flatMap((event) => {
    // A refused hosting/storage charge cost us nothing: `rawUsd` on it is our
    // own list price, not a provider's bill (SHO-670).
    const refusedZero = isRefusedZeroCostUsage(event.actionType, event.source)
    return expandUsageEvent(event).map((line) => ({
      memberId: event.memberId,
      actionType: line.actionType,
      source: event.source,
      billedUsd: line.billedUsd,
      rawUsd: refusedZero ? 0 : line.rawUsd,
      actionMetadata: line.meta,
      createdAt: event.createdAt,
      requests: line.requests,
    }))
  })

  const { aggregateMap: usageByModel } = aggregateUsageByModel(usageLines, {
    modelForEvent: (event, meta) => usageLabelFor(String(event.actionType ?? ''), meta).model,
    providerForEvent: (event, meta) => usageLabelFor(String(event.actionType ?? ''), meta).provider,
    requestCountForEvent: (event: any) => Number(event.requests ?? 1),
  })

  for (const line of usageLines) {
    const member = getMember(line.memberId)
    const meta = line.actionMetadata as Record<string, any>
    const inputTokens = Number(meta.inputTokens || 0)
    const outputTokens = Number(meta.outputTokens || 0)
    const totalTokens = Number(meta.totalTokens || inputTokens + outputTokens)
    const spendUsd = Number(line.billedUsd || 0)
    const split = splitUsageCost({
      billedUsd: line.billedUsd,
      rawUsd: line.rawUsd,
      actionMetadata: meta,
      actionType: line.actionType,
      source: line.source,
    })

    member.requests += line.requests
    member.inputTokens += inputTokens
    member.outputTokens += outputTokens
    member.totalTokens += totalTokens
    member.spendUsd += spendUsd
    member.modelCostUsd += split.modelCostUsd
    member.shogoFeeUsd += split.shogoFeeUsd
    member.unitemizedUsd += split.unitemizedUsd
    const date = isoDay(line.createdAt)
    const daily = touchDaily(member, date)
    daily.requests += line.requests
    daily.totalTokens += totalTokens
    daily.spendUsd += spendUsd
    if (!member.lastActiveAt || line.createdAt > new Date(member.lastActiveAt)) {
      member.lastActiveAt = line.createdAt.toISOString()
    }
  }

  for (const aggregate of usageByModel.values()) {
    const member = getMember(aggregate.userId)
    member.models.set(aggregate.model, {
      rawModel: aggregate.model,
      model: aggregate.model,
      provider: aggregate.provider,
      requests: aggregate.requestCount,
      inputTokens: aggregate.totalInputTokens,
      outputTokens: aggregate.totalOutputTokens,
      totalTokens: aggregate.totalTokens,
      spendUsd: aggregate.totalBilledUsd,
      modelCostUsd: aggregate.modelCostUsd,
      shogoFeeUsd: aggregate.shogoFeeUsd,
      unitemizedUsd: aggregate.unitemizedUsd,
    })
  }

  for (const call of toolCalls) {
    if (!call.userId || call.status !== 'complete') continue
    const member = getMember(call.userId)
    if (call.toolName === 'create_plan') member.plansCreated += 1
    if (call.toolName === 'write_file' || call.toolName === 'edit_file' || call.toolName === 'delete_file') {
      member.filesEdited += 1
    }

    const storedAdded = Number(call.linesAdded || 0)
    const storedRemoved = Number(call.linesRemoved || 0)
    const calculated = storedAdded === 0 && storedRemoved === 0
      ? countLineChanges(call.toolName, call.args, call.result)
      : { linesAdded: storedAdded, linesRemoved: storedRemoved }
    member.linesAdded += calculated.linesAdded
    member.linesRemoved += calculated.linesRemoved
    const date = isoDay(call.createdAt)
    const daily = touchDaily(member, date)
    daily.linesAdded += calculated.linesAdded
    daily.linesRemoved += calculated.linesRemoved
    if (!member.lastActiveAt || call.createdAt > new Date(member.lastActiveAt)) {
      member.lastActiveAt = call.createdAt.toISOString()
    }
  }

  const userIds = [...memberMap.keys()]
  const users = userIds.length === 0
    ? []
    : await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true, image: true },
    })
  const userMap = new Map(users.map((user) => [user.id, user]))
  const rawModels = [...memberMap.values()].flatMap((member) => [...member.models.keys()])
  const modelLabels = await modelRegistry.resolveModelLabels(rawModels)

  const rows = [...memberMap.values()].map((member): MemberInsight => {
    const user = userMap.get(member.userId)
    return {
      userId: member.userId,
      userName: user?.name ?? null,
      userEmail: user?.email ?? member.userId,
      userImage: user?.image ?? null,
      plansCreated: member.plansCreated,
      filesEdited: member.filesEdited,
      linesAdded: member.linesAdded,
      linesRemoved: member.linesRemoved,
      requests: member.requests,
      inputTokens: member.inputTokens,
      outputTokens: member.outputTokens,
      totalTokens: member.totalTokens,
      spendUsd: member.spendUsd,
      modelCostUsd: member.modelCostUsd,
      shogoFeeUsd: member.shogoFeeUsd,
      unitemizedUsd: member.unitemizedUsd,
      lastActiveAt: member.lastActiveAt,
      models: [...member.models.values()]
        .map(({ rawModel, ...model }) => ({
          ...model,
          model: modelLabels.get(rawModel) ?? rawModel,
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens),
      daily: [...member.daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    }
  }).sort((a, b) => b.totalTokens - a.totalTokens || b.spendUsd - a.spendUsd)

  return { rows, total: rows.length }
}

// ============================================================================
// Usage Analytics
// ============================================================================

/**
 * Get usage analytics - USD consumption by action type, top consumers.
 */
export async function getUsageAnalytics(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d'
) {
  const since = periodToDate(period)
  const where = {
    ...scopeWhere(scope),
    createdAt: { gte: since },
  }

  const events = await prisma.usageEvent.findMany({
    where,
    select: {
      actionType: true,
      billedUsd: true,
      source: true,
      memberId: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  })

  // Aggregate by action type
  const byActionType = new Map<string, { count: number; totalSpendUsd: number }>()
  for (const event of events) {
    const existing = byActionType.get(event.actionType) || { count: 0, totalSpendUsd: 0 }
    existing.count += 1
    existing.totalSpendUsd += event.billedUsd
    byActionType.set(event.actionType, existing)
  }

  // Aggregate by usage source (daily/monthly/overage)
  const bySource = new Map<string, number>()
  for (const event of events) {
    bySource.set(
      event.source,
      (bySource.get(event.source) || 0) + event.billedUsd
    )
  }

  // Top consumers by member
  const byMember = new Map<string, number>()
  for (const event of events) {
    byMember.set(event.memberId, (byMember.get(event.memberId) || 0) + event.billedUsd)
  }
  const topConsumers = Array.from(byMember.entries())
    .map(([memberId, totalSpendUsd]) => ({ memberId, totalSpendUsd }))
    .sort((a, b) => b.totalSpendUsd - a.totalSpendUsd)
    .slice(0, 10)

  // Daily usage time series
  const dailyUsage = groupByDate(events)

  // Total USD spent
  const totalSpendUsd = events.reduce((sum, e) => sum + e.billedUsd, 0)

  return {
    totalEvents: events.length,
    totalSpendUsd,
    byActionType: Object.fromEntries(byActionType),
    bySource: Object.fromEntries(bySource),
    topConsumers,
    dailyUsage,
  }
}

// ============================================================================
// Spend Timeseries (Stacked Area Chart)
// ============================================================================

/** Daily $ spend grouped by model — used by the Team Usage stacked-area chart. */
export interface SpendTimeseriesPoint {
  date: string
  byModel: Record<string, number>
  total: number
}

export interface SpendTimeseriesData {
  days: SpendTimeseriesPoint[]
  totals: {
    totalSpendUsd: number
    totalIncludedUsd: number
    totalOnDemandUsd: number
    /** Provider price across the window (the "Model cost" line). */
    modelCostUsd?: number
    /** What we add on top of the provider price (the "Shogo fee" line). */
    shogoFeeUsd?: number
    /** Billed rows with no recorded provider cost (pre-2026-04-24). */
    unitemizedUsd?: number
    /** The fee as a percentage of model cost, derived from MARKUP_MULTIPLIER. */
    shogoFeePercent?: number
    uniqueModels: number
  }
  models: string[]
  groupBy: 'model' | 'workspace' | 'user' | 'source' | 'category'
  metric: 'spend' | 'tokens' | 'requests'
}

/** ISO yyyy-mm-dd string in UTC. */
function isoDay(d: Date): string {
  return d.toISOString().split('T')[0]
}

/**
 * Daily spend (or token / request count) over the period, grouped by model
 * (or user / source). Zero-fills missing days so the rendered chart never
 * jumps over a gap.
 */
export async function getSpendTimeseries(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
  options: {
    fromIso?: string
    toIso?: string
    groupBy?: 'model' | 'workspace' | 'user' | 'source' | 'category'
    metric?: 'spend' | 'tokens' | 'requests'
    topN?: number
  } = {}
): Promise<SpendTimeseriesData> {
  const { from, to } = periodToWindow(period, options.fromIso, options.toIso)
  const groupBy = options.groupBy ?? 'model'
  const metric = options.metric ?? 'spend'
  const topN = options.topN ?? 8

  // One grouped statement returns every (day × series) cell the chart renders —
  // spend, tokens and request count at once — instead of reading every event of
  // the window and summing three metrics in Node (SHO-311).
  const measure = (d: SqlDialect, windowFrom: Date = from, windowTo: Date = to) => {
    const numOrNull = (key: string) => d.jsonNumber('t."actionMetadata"', key)
    const metaRaw = `COALESCE(${numOrNull('rawUsd')}, ${numOrNull('dollarCost')}, 0)`
    const rawKnown = `COALESCE(t."rawUsd", ${numOrNull('rawUsd')}, ${numOrNull('dollarCost')})`
    const refusedZero = refusedZeroCostSql('t')
    // Same per-event split as `splitUsageCost`, so the three lines add up to the
    // cost the chart draws and the clamp stays per row.
    const modelCost = `CASE WHEN ${refusedZero} THEN 0`
      + ` WHEN t."billedUsd" > 0 THEN (CASE WHEN COALESCE(${rawKnown}, 0) < t."billedUsd"`
      + ` THEN COALESCE(${rawKnown}, 0) ELSE t."billedUsd" END)`
      + ` WHEN COALESCE(t."rawUsd", 0) > 0 THEN t."rawUsd" ELSE ${metaRaw} END`
    const shogoFee = `CASE WHEN ${refusedZero} THEN 0`
      + ` WHEN t."billedUsd" > 0 AND ${rawKnown} IS NOT NULL`
      + ` THEN t."billedUsd" - (CASE WHEN ${rawKnown} < t."billedUsd" THEN ${rawKnown} ELSE t."billedUsd" END)`
      + ` ELSE 0 END`
    const unitemized = `CASE WHEN t."billedUsd" > 0 AND ${rawKnown} IS NULL THEN t."billedUsd" ELSE 0 END`
    // For "spend" we want the *actual cost incurred* — `billedUsd` is 0 for
    // events covered by included plan quota or running in local mode, so fall
    // back to `rawUsd` (the provider cost on the event, else inside
    // `actionMetadata`), or the chart would show nothing spent. A refused
    // hosting/storage row is the exception: it cost us nothing, so it is 0.
    const cost = `CASE WHEN ${refusedZero} THEN 0`
      + ` WHEN t."billedUsd" > 0 THEN t."billedUsd"`
      + ` WHEN t."rawUsd" IS NOT NULL AND t."rawUsd" > 0 THEN t."rawUsd"`
      + ` ELSE COALESCE(${numOrNull('rawUsd')}, ${numOrNull('dollarCost')}, 0) END`

    const conditions = [
      `t."createdAt" >= ${d.bind(windowFrom)}`,
      `t."createdAt" < ${d.bind(windowTo)}`,
      `t."actionType" IN (${USAGE_METERED_ACTION_TYPES.map((type) => `'${type}'`).join(', ')})`,
    ]
    if (scope.workspaceId) conditions.push(`t."workspaceId" = ${d.bind(scope.workspaceId)}`)
    if (scope.projectId) conditions.push(`t."projectId" = ${d.bind(scope.projectId)}`)
    if (scope.userId) conditions.push(`t."memberId" = ${d.bind(scope.userId)}`)

    return {
      conditions,
      cost,
      modelCost,
      shogoFee,
      unitemized,
      rawModel: `COALESCE(${d.jsonText('t."actionMetadata"', 'model')}, ${d.jsonText('t."actionMetadata"', 'modelUsed')}, 'unknown')`,
      tokens: `COALESCE(${d.jsonNumber('t."actionMetadata"', 'totalTokens')}, 0)`,
    }
  }

  // The series expressions only depend on the dialect, not the window, so they
  // are built once from a throwaway dialect; each read below binds its own.
  const exprDialect = sqlDialect()
  const exprMeasure = measure(exprDialect)
  // Category is a property of the action type, not of the row's JSON, so it is
  // still one grouped statement (SHO-355).
  const categoryExpr = `CASE t."actionType" ${Object.entries(BILLED_USAGE_ACTION_TYPES)
    .map(([actionType, category]) => `WHEN '${actionType}' THEN '${USAGE_CATEGORY_LABELS[category]}'`)
    .join(' ')} ELSE 'Other' END`
  const seriesExpr =
    groupBy === 'user'
      ? 't."memberId"'
      : groupBy === 'workspace'
        ? 't."workspaceId"'
        : groupBy === 'source'
          ? 't."source"'
          : groupBy === 'category'
            ? categoryExpr
            : exprMeasure.rawModel

  // Folded media (SHO-355): a `chat_message` row can carry an image/video/3D/
  // music charge in its metadata. When the series *is* the model or the category
  // that spend belongs to its own series, so a folded image is not drawn as
  // Claude tokens — the same split `expandUsageGroups` does for every other
  // reader. Still one grouped statement: the media sums ride along per cell.
  const mediaColumns = USAGE_MEDIA_KINDS.map((kind) => {
    const key = kind === '3d' ? 'threeD' : kind
    const keys = USAGE_MEDIA_META_KEYS[kind]
    const num = (field: string) => exprDialect.jsonNumber('t."actionMetadata"', field)
    return `      COALESCE(SUM(${num(keys.billed)}), 0) AS "${key}Billed",
        COALESCE(SUM(${num(keys.raw)}), 0) AS "${key}Raw",
        COALESCE(SUM(${num(keys.count)}), 0) AS "${key}Requests",
        MIN(${exprDialect.jsonText('t."actionMetadata"', keys.model)}) AS "${key}Model"`
  }).join(',\n')

  // Grouped by day, so settled days come from the day cache (the series and
  // metric choice are part of the key; the open edges are scanned live).
  const grouped = await withClosedDayCache(
    dayCacheKey('spend-cells:v1', { ...scope, groupBy }),
    { from, to },
    (windowFrom, windowTo) => {
      const groupDialect = sqlDialect()
      const measureGroup = measure(groupDialect, windowFrom, windowTo)
      return prisma.$queryRawUnsafe<any[]>(
        `SELECT ${groupDialect.day('t."createdAt"')} AS "day",
        ${seriesExpr} AS "series",
        t."actionType" AS "actionType",
        ${groupDialect.sumReal(measureGroup.cost)} AS "spend",
        ${groupDialect.sumReal(measureGroup.tokens)} AS "tokens",
        COUNT(*) AS "requests",
${mediaColumns}
      FROM "usage_events" t
      WHERE ${measureGroup.conditions.join(' AND ')}
      GROUP BY 1, 2, 3`,
        ...groupDialect.params,
      )
    },
    (row) => asDay(row.day),
  )

  // Resolve user emails up front for groupBy:user
  let userMap = new Map<string, string>()
  if (groupBy === 'user') {
    const ids = [...new Set(grouped.map((r) => String(r.series)).filter((id) => id !== 'system' && id !== 'null'))]
    const users = await prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, email: true, name: true },
    })
    userMap = new Map(users.map((u) => [u.id, u.email || u.name || u.id]))
  }

  // Resolve workspace names up front for groupBy:workspace
  let workspaceMap = new Map<string, string>()
  if (groupBy === 'workspace') {
    const ids = [...new Set(grouped.map((r) => String(r.series)).filter(Boolean))]
    const workspaces = await prisma.workspace.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    })
    workspaceMap = new Map(workspaces.map((w) => [w.id, w.name || w.id]))
  }

  // Resolve model ids → display names when grouping by model (post catalog-uuid
  // migration the stored ids are UUIDs).
  let modelLabels = new Map<string, string>()
  const splitFolded = groupBy === 'model' || groupBy === 'category'
  if (groupBy === 'model') {
    const ids = new Set(grouped.map((r) => String(r.series)))
    for (const row of grouped) {
      for (const kind of USAGE_MEDIA_KINDS) {
        const model = row[`${kind === '3d' ? 'threeD' : kind}Model`]
        if (model) ids.add(String(model))
      }
    }
    modelLabels = await modelRegistry.resolveModelLabels([...ids])
  }

  /**
   * The media lines a folded chat cell stands for, in the chart's own series.
   * Without this a folded image was counted under the chat model on the
   * super-admin chart (SHO-355, QA round 1).
   */
  const mediaOf = (row: any): Array<{ series: string; spend: number; requests: number }> => {
    if (!splitFolded || row.actionType !== 'chat_message') return []
    const out: Array<{ series: string; spend: number; requests: number }> = []
    for (const kind of USAGE_MEDIA_KINDS) {
      const key = kind === '3d' ? 'threeD' : kind
      const billed = toNum(row[`${key}Billed`])
      const raw = toNum(row[`${key}Raw`])
      const requests = toNum(row[`${key}Requests`])
      if (billed === 0 && raw === 0 && requests === 0) continue
      const mediaModel = row[`${key}Model`] ? String(row[`${key}Model`]) : null
      out.push({
        series: groupBy === 'category'
          ? USAGE_CATEGORY_LABELS[kind]
          : (modelLabels.get(mediaModel ?? '') ?? mediaModel ?? USAGE_CATEGORY_LABELS[kind]),
        // The same rule the chat line uses: billed when charged, else the cost.
        spend: billed > 0 ? billed : raw,
        requests,
      })
    }
    return out
  }

  // Aggregate {date → {seriesKey → metric value}} and totals
  const byDay = new Map<string, Map<string, number>>()
  const seriesTotals = new Map<string, number>()

  for (const row of grouped) {
    const day = asDay(row.day)
    const rawSeries = String(row.series ?? '')
    const series =
      groupBy === 'user'
        ? userMap.get(rawSeries) ?? rawSeries
        : groupBy === 'workspace'
          ? (workspaceMap.get(rawSeries) ?? rawSeries)
          : groupBy === 'source'
            ? rawSeries
            // Through the resolver, so a model-less row reads the same here as
            // it does in the log and the table: the type's name for a media
            // row, and `unknown` for a chat row whose model went missing.
            : isUnknownModel(rawSeries)
              ? usageLabelFor(String(row.actionType ?? ''), { model: rawSeries }).model
              : (modelLabels.get(rawSeries) ?? rawSeries)

    const media = mediaOf(row)
    // The dollars move off the chat cell onto their own; nothing is added or
    // dropped, so the day total and the window total are unchanged.
    const mediaSpend = media.reduce((sum, m) => sum + m.spend, 0)
    const value =
      metric === 'tokens'
        ? toNum(row.tokens)
        : metric === 'requests'
          ? toNum(row.requests)
          : toNum(row.spend) - mediaSpend

    if (!byDay.has(day)) byDay.set(day, new Map())
    const dayMap = byDay.get(day)!
    if (value !== 0) {
      dayMap.set(series, (dayMap.get(series) ?? 0) + value)
      seriesTotals.set(series, (seriesTotals.get(series) ?? 0) + value)
    }
    if (metric === 'tokens') continue
    for (const part of media) {
      const mediaValue = metric === 'requests' ? part.requests : part.spend
      if (mediaValue === 0) continue
      dayMap.set(part.series, (dayMap.get(part.series) ?? 0) + mediaValue)
      seriesTotals.set(part.series, (seriesTotals.get(part.series) ?? 0) + mediaValue)
    }
  }

  // Per-day totals summed here, so settled days come from the day cache too.
  const totalsByDay = await withClosedDayCache(
    dayCacheKey('spend-totals:v1', { ...scope }),
    { from, to },
    (windowFrom, windowTo) => {
      const totalDialect = sqlDialect()
      const measureTotals = measure(totalDialect, windowFrom, windowTo)
      const overageCost = `CASE WHEN t."source" = 'overage' THEN ${measureTotals.cost} ELSE 0 END`
      return prisma.$queryRawUnsafe<any[]>(
        `SELECT ${totalDialect.day('t."createdAt"')} AS "day",
        ${totalDialect.sumReal(measureTotals.cost)} AS "spend",
        ${totalDialect.sumReal(overageCost)} AS "onDemand",
        ${totalDialect.sumReal(measureTotals.modelCost)} AS "modelCost",
        ${totalDialect.sumReal(measureTotals.shogoFee)} AS "shogoFee",
        ${totalDialect.sumReal(measureTotals.unitemized)} AS "unitemized"
      FROM "usage_events" t
      WHERE ${measureTotals.conditions.join(' AND ')}
      GROUP BY 1`,
        ...totalDialect.params,
      )
    },
    (row) => asDay(row.day),
  )
  const sumOf = (field: string) => totalsByDay.reduce((sum, row) => sum + toNum(row[field]), 0)

  const totalSpendUsd = sumOf('spend')
  const totalOnDemandUsd = sumOf('onDemand')
  const totalIncludedUsd = totalSpendUsd - totalOnDemandUsd
  const modelCostUsd = sumOf('modelCost')
  const shogoFeeUsd = sumOf('shogoFee')
  const unitemizedUsd = sumOf('unitemized')

  // Pick top-N series by total; collapse the rest into "Other"
  const ranked = [...seriesTotals.entries()].sort((a, b) => b[1] - a[1])
  const top = new Set(ranked.slice(0, topN).map(([k]) => k))
  const collapsed = new Set(ranked.slice(topN).map(([k]) => k))
  const includeOther = collapsed.size > 0
  const models = ranked.slice(0, topN).map(([k]) => k)
  if (includeOther) models.push('Other')

  // Zero-fill day buckets
  const days: SpendTimeseriesPoint[] = []
  const cursor = new Date(from)
  cursor.setUTCHours(0, 0, 0, 0)
  const last = new Date(to)
  last.setUTCHours(0, 0, 0, 0)
  while (cursor <= last) {
    const key = isoDay(cursor)
    const sourceMap = byDay.get(key) ?? new Map()
    const byModel: Record<string, number> = {}
    for (const m of models) byModel[m] = 0
    let dayTotal = 0
    for (const [series, value] of sourceMap.entries()) {
      const targetKey = top.has(series) ? series : (collapsed.has(series) ? 'Other' : series)
      byModel[targetKey] = (byModel[targetKey] ?? 0) + value
      dayTotal += value
    }
    days.push({ date: key, byModel, total: dayTotal })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }

  return {
    days,
    totals: {
      totalSpendUsd,
      totalIncludedUsd,
      totalOnDemandUsd,
      modelCostUsd,
      shogoFeeUsd,
      unitemizedUsd,
      shogoFeePercent: SHOGO_FEE_PERCENT,
      uniqueModels: seriesTotals.size,
    },
    models,
    groupBy,
    metric,
  }
}

// ============================================================================
// Active Users
// ============================================================================

/**
 * Get active user metrics based on auth sessions and chat activity.
 *
 * Uses multiple signals to determine user activity:
 * 1. Auth session activity (Session.updatedAt) — most reliable, updated on every request
 * 2. Chat session creation (ChatSession.createdAt) — captures AI usage
 *
 * For scoped queries (workspace/project), falls back to usage events since
 * auth sessions are not workspace-scoped.
 */
export async function getActiveUsers(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d'
) {
  const now = new Date()
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
  const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)

  // For workspace/project scope, use membership + usage events
  if (scope.workspaceId || scope.projectId) {
    const baseWhere = scopeWhere(scope)

    const [dauEvents, wauEvents, mauEvents] = await Promise.all([
      prisma.usageEvent.findMany({
        where: { ...baseWhere, createdAt: { gte: dayAgo } },
        select: { memberId: true },
        distinct: ['memberId'],
      }),
      prisma.usageEvent.findMany({
        where: { ...baseWhere, createdAt: { gte: weekAgo } },
        select: { memberId: true },
        distinct: ['memberId'],
      }),
      prisma.usageEvent.findMany({
        where: { ...baseWhere, createdAt: { gte: monthAgo } },
        select: { memberId: true },
        distinct: ['memberId'],
      }),
    ])

    return {
      dau: dauEvents.length,
      wau: wauEvents.length,
      mau: mauEvents.length,
    }
  }

  // Platform-wide: use auth session activity (updatedAt tracks last request)
  const [dauSessions, wauSessions, mauSessions] = await Promise.all([
    prisma.session.findMany({
      where: { updatedAt: { gte: dayAgo } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    prisma.session.findMany({
      where: { updatedAt: { gte: weekAgo } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    prisma.session.findMany({
      where: { updatedAt: { gte: monthAgo } },
      select: { userId: true },
      distinct: ['userId'],
    }),
  ])

  return {
    dau: dauSessions.length,
    wau: wauSessions.length,
    mau: mauSessions.length,
  }
}

// ============================================================================
// App Installs
// ============================================================================

/** How many devices of a segment sit on one OS, split out so the admin card
 * can show "macOS / Windows / Linux" columns instead of 8 raw spellings. */
export interface InstallOsCounts {
  macos: number
  windows: number
  linux: number
  unknown: number
}

export interface InstallVersionRow {
  version: string
  channel: ReleaseChannel
  devices: number
  activeD7: number
  /** Earliest key creation seen for a device on this version. */
  firstSeenAt: string | null
  lastSeenAt: string | null
  os: InstallOsCounts
}

export interface InstallOsRow {
  os: DeviceOs
  arch: DeviceArch
  devices: number
  active1d: number
  active7d: number
  active30d: number
}

export interface InstallOnLatest {
  version: string
  devices: number
  /** Rounded percentage of the segment's devices on `version`. */
  pct: number
  /** `deployed` = the tag this API is running; `inferred` = newest stable seen. */
  source: 'deployed' | 'inferred'
}

export interface InstallSegment {
  totalDevices: number
  active: {
    d1: number
    d7: number
    d30: number
  }
  newLast30d: number
  /** Legacy shape: one entry per version string, unsplit by channel. */
  byVersion: Array<{
    version: string
    count: number
    activeD7: number
  }>
  /** Legacy shape: raw `devicePlatform` spellings, kept for existing callers. */
  byPlatform: Array<{
    platform: string
    count: number
  }>
  distinctUsers: number
  /** Normalised OS buckets (`darwin-arm64` and `darwin` land together). */
  byOs: InstallOsRow[]
  /** Full (version, channel) matrix — never truncated. */
  versions: InstallVersionRow[]
  onLatest: InstallOnLatest | null
}

/** Backwards-compatible name for callers of the desktop-only endpoint. */
export type DesktopInstallsData = InstallSegment

export interface AppInstallsData {
  desktop: InstallSegment
  /** Worker/CLI device keys, kept out of every desktop total and OS count. */
  cli: InstallSegment
  ios: InstallSegment
  android: InstallSegment
  totals: {
    totalDevices: number
    active: {
      d1: number
      d7: number
      d30: number
    }
    newLast30d: number
    distinctUsers: number
  }
}

type InstallAggregateRow = {
  deviceId: string | null
  platform: string | null
  version: string | null
  lastSeenAt: Date | null
  createdAt: Date
  userId: string | null
}

interface DeviceSnapshot {
  deviceId: string
  /** Newest row: drives activity, platform and creation date. */
  row: InstallAggregateRow
  /**
   * Drives the version bucket: the device's newest version *event* when it has
   * one, otherwise the newest row in `api_keys` that carries a version.
   */
  versionRow: InstallAggregateRow | null
  version: string
  channel: ReleaseChannel
  client: DeviceClient
  os: DeviceOs
  arch: DeviceArch
}

/** The version each device last reported, from `device_version_events`. */
type CurrentDeviceVersions = Map<string, DeviceVersionObservation>

/**
 * Load the version each device is on now.
 *
 * One query over the whole table: it holds one row per (device, version) written
 * only by callers that carried a version, so it is bounded by installs × shipped
 * versions — cheap next to the `api_keys` scan these endpoints already do, and
 * it cannot mislabel a device the way a version-less `lastSeenAt` touch can.
 */
async function loadCurrentDeviceVersions(): Promise<CurrentDeviceVersions> {
  const events = await prisma.deviceVersionEvent.findMany({
    select: { deviceId: true, version: true, firstSeenAt: true, lastSeenAt: true },
  })
  return newestVersionPerDevice(events)
}

function hasVersion(row: InstallAggregateRow): boolean {
  return typeof row.version === 'string' && row.version.trim() !== ''
}

function isNewer(a: Date | null, b: Date | null): boolean {
  if (!a) return false
  if (!b) return true
  return a > b
}

/**
 * Pick the row that decides a device's version when the device has no version
 * history (`device_version_events` wins whenever it has a row — see
 * {@link buildDeviceSnapshots}).
 *
 * This is the pre-migration / no-version-event path, so it keeps the rule that
 * was right for `api_keys` alone: highest version wins, not the newest
 * timestamp. `lastSeenAt` is bumped by callers that send no version at all (the
 * ai-proxy `lastUsedAt` touch, a bare heartbeat), so the newest-timestamp row
 * can be an older version the device already moved off — that mislabelled 6
 * devices in production. Timestamps only break ties (e.g. two betas of the same
 * base version compare equal in the numeric parts).
 *
 * It cannot see a downgrade; a device that reports one does have a history row,
 * so it takes the branch above.
 */
function preferredVersionRow(
  candidate: InstallAggregateRow,
  current: InstallAggregateRow,
): boolean {
  const byVersion = compareSemver(candidate.version, current.version)
  if (byVersion !== 0) return byVersion > 0
  const a = candidate.lastSeenAt?.getTime() ?? 0
  const b = current.lastSeenAt?.getTime() ?? 0
  return a > b
}

/**
 * One entry per physical device. Device API keys are minted per workspace, so
 * a stable deviceId is what keeps one machine from being counted 34 times.
 *
 * Version comes from `currentVersions` (the newest row in
 * `device_version_events`) because that table is the record of what the device
 * actually reported, and it alone can express a move *down*; `api_keys` is the
 * fallback for a device with no history row.
 */
function buildDeviceSnapshots(
  rows: InstallAggregateRow[],
  currentVersions: CurrentDeviceVersions = new Map(),
): DeviceSnapshot[] {
  const byDevice = new Map<string, { row: InstallAggregateRow; versionRow: InstallAggregateRow | null }>()
  for (const row of rows) {
    if (!row.deviceId) continue
    let entry = byDevice.get(row.deviceId)
    if (!entry) {
      entry = { row, versionRow: null }
      byDevice.set(row.deviceId, entry)
    } else if (isNewer(row.lastSeenAt, entry.row.lastSeenAt)) {
      entry.row = row
    }
    if (hasVersion(row)) {
      if (!entry.versionRow || preferredVersionRow(row, entry.versionRow)) {
        entry.versionRow = row
      }
    }
  }

  return [...byDevice.entries()].map(([deviceId, entry]) => {
    const observed = currentVersions.get(deviceId)
    const versionRow: InstallAggregateRow | null = observed
      ? {
          deviceId,
          platform: entry.row.platform,
          version: observed.version,
          lastSeenAt: observed.lastSeenAt,
          createdAt: observed.firstSeenAt,
          userId: entry.row.userId,
        }
      : entry.versionRow
    const version = versionRow?.version?.trim() || 'unknown'
    const { os, arch } = parseDevicePlatform(entry.row.platform)
    return {
      deviceId,
      row: entry.row,
      versionRow,
      version,
      channel: parseChannel(versionRow?.version),
      client: parseClient(versionRow?.version, entry.row.platform),
      os,
      arch,
    }
  })
}

function emptyOsCounts(): InstallOsCounts {
  return { macos: 0, windows: 0, linux: 0, unknown: 0 }
}

function newestStableVersion(snapshots: DeviceSnapshot[]): string | null {
  let newest: string | null = null
  for (const snapshot of snapshots) {
    if (snapshot.version === 'unknown') continue
    if (snapshot.channel !== 'stable') continue
    if (newest === null || compareSemver(snapshot.version, newest) > 0) newest = snapshot.version
  }
  return newest
}

type LatestMode = 'deploy' | 'infer' | 'none'

interface AggregateOptions {
  /**
   * `deploy` (default) uses the release this API runs, `infer` the newest
   * stable version any device reports, `none` leaves `onLatest` null.
   */
  latestMode?: LatestMode
  /** Override for tests / callers that already resolved the tag. */
  deployedVersion?: string | null
  /** Newest version event per device — the versions the devices are actually on. */
  currentVersions?: CurrentDeviceVersions
}

/**
 * Aggregate install and activity metrics for a set of physical devices.
 *
 * Every dimension is picked from the row that actually carries it, so the
 * version shown for a device is always the newest version it reported and the
 * OS counts never split one operating system across several spellings.
 */
function aggregateInstalls(
  rows: InstallAggregateRow[],
  options: AggregateOptions = {},
): InstallSegment {
  const now = new Date()
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
  const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)

  const snapshots = buildDeviceSnapshots(rows, options.currentVersions)
  const activeSince = (snapshot: DeviceSnapshot, since: Date) =>
    snapshot.row.lastSeenAt !== null && snapshot.row.lastSeenAt >= since

  const versionCounts = new Map<string, { count: number; activeD7: number }>()
  const platformCounts = new Map<string, number>()
  const versionRows = new Map<string, {
    version: string
    channel: ReleaseChannel
    devices: number
    activeD7: number
    firstSeenAt: Date | null
    lastSeenAt: Date | null
    os: InstallOsCounts
  }>()
  const osRows = new Map<string, InstallOsRow>()

  for (const snapshot of snapshots) {
    const versionCount = versionCounts.get(snapshot.version) ?? { count: 0, activeD7: 0 }
    versionCount.count += 1
    if (activeSince(snapshot, weekAgo)) versionCount.activeD7 += 1
    versionCounts.set(snapshot.version, versionCount)

    const platform = snapshot.row.platform || 'unknown'
    platformCounts.set(platform, (platformCounts.get(platform) ?? 0) + 1)

    const versionKey = `${snapshot.version}\u0000${snapshot.channel}`
    let versionRow = versionRows.get(versionKey)
    if (!versionRow) {
      versionRow = {
        version: snapshot.version,
        channel: snapshot.channel,
        devices: 0,
        activeD7: 0,
        firstSeenAt: null,
        lastSeenAt: null,
        os: emptyOsCounts(),
      }
      versionRows.set(versionKey, versionRow)
    }
    versionRow.devices += 1
    if (activeSince(snapshot, weekAgo)) versionRow.activeD7 += 1
    versionRow.os[snapshot.os] += 1
    const firstSeen = snapshot.versionRow?.createdAt ?? null
    if (firstSeen && (!versionRow.firstSeenAt || firstSeen < versionRow.firstSeenAt)) {
      versionRow.firstSeenAt = firstSeen
    }
    const lastSeen = snapshot.versionRow?.lastSeenAt ?? null
    if (lastSeen && (!versionRow.lastSeenAt || lastSeen > versionRow.lastSeenAt)) {
      versionRow.lastSeenAt = lastSeen
    }

    const osKey = `${snapshot.os}\u0000${snapshot.arch ?? ''}`
    let osRow = osRows.get(osKey)
    if (!osRow) {
      osRow = {
        os: snapshot.os,
        arch: snapshot.arch,
        devices: 0,
        active1d: 0,
        active7d: 0,
        active30d: 0,
      }
      osRows.set(osKey, osRow)
    }
    osRow.devices += 1
    if (activeSince(snapshot, dayAgo)) osRow.active1d += 1
    if (activeSince(snapshot, weekAgo)) osRow.active7d += 1
    if (activeSince(snapshot, monthAgo)) osRow.active30d += 1
  }

  const versions: InstallVersionRow[] = [...versionRows.values()]
    .map((entry) => ({
      version: entry.version,
      channel: entry.channel,
      devices: entry.devices,
      activeD7: entry.activeD7,
      firstSeenAt: entry.firstSeenAt ? entry.firstSeenAt.toISOString() : null,
      lastSeenAt: entry.lastSeenAt ? entry.lastSeenAt.toISOString() : null,
      os: entry.os,
    }))
    .sort((a, b) => b.devices - a.devices || compareSemver(b.version, a.version))

  const byOs = [...osRows.values()].sort(
    (a, b) =>
      b.devices - a.devices ||
      a.os.localeCompare(b.os) ||
      (a.arch ?? '').localeCompare(b.arch ?? ''),
  )

  const latestMode: LatestMode = options.latestMode ?? 'deploy'
  let onLatest: InstallOnLatest | null = null
  if (latestMode !== 'none' && snapshots.length > 0) {
    const deployed = latestMode === 'deploy'
      ? options.deployedVersion ?? deployedAppVersion()
      : null
    const target = deployed ?? newestStableVersion(snapshots)
    if (target) {
      const devices = snapshots.filter((snapshot) => isSameRelease(snapshot.version, target)).length
      onLatest = {
        version: target,
        devices,
        pct: Math.round((devices / snapshots.length) * 100),
        source: deployed ? 'deployed' : 'inferred',
      }
    }
  }

  return {
    totalDevices: snapshots.length,
    active: {
      d1: snapshots.filter((snapshot) => activeSince(snapshot, dayAgo)).length,
      d7: snapshots.filter((snapshot) => activeSince(snapshot, weekAgo)).length,
      d30: snapshots.filter((snapshot) => activeSince(snapshot, monthAgo)).length,
    },
    newLast30d: snapshots.filter((snapshot) => snapshot.row.createdAt >= monthAgo).length,
    byVersion: [...versionCounts.entries()]
      .map(([version, counts]) => ({ version, ...counts }))
      .sort((a, b) => b.count - a.count || a.version.localeCompare(b.version)),
    byPlatform: [...platformCounts.entries()]
      .map(([platform, count]) => ({ platform, count }))
      .sort((a, b) => b.count - a.count || a.platform.localeCompare(b.platform)),
    distinctUsers: new Set(rows.map((row) => row.userId).filter(Boolean)).size,
    byOs,
    versions,
    onLatest,
  }
}

/**
 * Split raw key rows by the client that reported them, using the same
 * device-level decision the aggregation makes (one row can be the CLI's while
 * another row of the same device is stale).
 */
function partitionRowsByClient(
  rows: InstallAggregateRow[],
  currentVersions: CurrentDeviceVersions = new Map(),
): {
  desktop: InstallAggregateRow[]
  cli: InstallAggregateRow[]
} {
  const clientByDevice = new Map<string, DeviceClient>()
  for (const snapshot of buildDeviceSnapshots(rows, currentVersions)) {
    clientByDevice.set(snapshot.deviceId, snapshot.client)
  }

  const desktop: InstallAggregateRow[] = []
  const cli: InstallAggregateRow[] = []
  for (const row of rows) {
    const client = row.deviceId ? clientByDevice.get(row.deviceId) : undefined
    if (client === 'cli') cli.push(row)
    else desktop.push(row)
  }
  return { desktop, cli }
}

function toInstallRows(
  keys: Array<{
    deviceId: string | null
    devicePlatform: string | null
    deviceAppVersion: string | null
    lastSeenAt: Date | null
    createdAt: Date
    userId: string | null
  }>,
): InstallAggregateRow[] {
  return keys.map((key) => ({
    deviceId: key.deviceId,
    platform: key.devicePlatform,
    version: key.deviceAppVersion,
    lastSeenAt: key.lastSeenAt,
    createdAt: key.createdAt,
    userId: key.userId,
  }))
}

const DEVICE_KEY_SELECT = {
  deviceId: true,
  devicePlatform: true,
  deviceAppVersion: true,
  lastSeenAt: true,
  createdAt: true,
  userId: true,
} as const

/**
 * Get install and activity metrics for desktops that have signed in to Cloud.
 * Worker/CLI device keys are excluded — they are not desktop installs.
 */
export async function getDesktopInstalls(): Promise<DesktopInstallsData> {
  const [keys, currentVersions] = await Promise.all([
    prisma.apiKey.findMany({
      where: {
        kind: 'device',
        revokedAt: null,
        deviceId: { not: null },
      },
      select: DEVICE_KEY_SELECT,
    }),
    loadCurrentDeviceVersions(),
  ])

  const { desktop } = partitionRowsByClient(toInstallRows(keys), currentVersions)
  return aggregateInstalls(desktop, { currentVersions })
}

/**
 * Get combined signed-in install metrics for desktop, CLI, iOS, and Android.
 *
 * Additive: every field that existed before is still here, plus the OS×version
 * matrix (`byOs`, `versions`, `onLatest`) and a `cli` segment.
 */
export async function getAppInstalls(): Promise<AppInstallsData> {
  const [keys, appInstalls, currentVersions] = await Promise.all([
    prisma.apiKey.findMany({
      where: {
        kind: 'device',
        revokedAt: null,
        deviceId: { not: null },
      },
      select: DEVICE_KEY_SELECT,
    }),
    prisma.appInstall.findMany({
      where: { platform: { in: ['ios', 'android'] } },
      select: {
        deviceId: true,
        platform: true,
        appVersion: true,
        osVersion: true,
        firstSeenAt: true,
        lastSeenAt: true,
        userId: true,
      },
    }),
    loadCurrentDeviceVersions(),
  ])

  const desktopRows = toInstallRows(keys)
  const mobileRows: InstallAggregateRow[] = appInstalls.map((install) => ({
    deviceId: install.deviceId,
    platform: install.osVersion,
    version: install.appVersion,
    lastSeenAt: install.lastSeenAt,
    createdAt: install.firstSeenAt,
    userId: install.userId,
  }))

  const partitioned = partitionRowsByClient(desktopRows, currentVersions)
  const desktop = aggregateInstalls(partitioned.desktop, { latestMode: 'deploy', currentVersions })
  const cli = aggregateInstalls(partitioned.cli, { latestMode: 'none', currentVersions })
  const ios = aggregateInstalls(
    mobileRows.filter((row, index) => appInstalls[index]?.platform === 'ios'),
    { latestMode: 'infer' },
  )
  const android = aggregateInstalls(
    mobileRows.filter((row, index) => appInstalls[index]?.platform === 'android'),
    { latestMode: 'infer' },
  )
  const allDevices = [...desktopRows, ...mobileRows]

  return {
    desktop,
    cli,
    ios,
    android,
    totals: {
      totalDevices: desktop.totalDevices + ios.totalDevices + android.totalDevices,
      active: {
        d1: desktop.active.d1 + ios.active.d1 + android.active.d1,
        d7: desktop.active.d7 + ios.active.d7 + android.active.d7,
        d30: desktop.active.d30 + ios.active.d30 + android.active.d30,
      },
      newLast30d: desktop.newLast30d + ios.newLast30d + android.newLast30d,
      distinctUsers: new Set(allDevices.map((row) => row.userId).filter(Boolean)).size,
    },
  }
}

// ============================================================================
// App version adoption
// ============================================================================

export interface AppVersionAdoptionPoint {
  /** UTC day, `YYYY-MM-DD`. */
  date: string
  version: string
  channel: ReleaseChannel
  client: DeviceClient
  os: DeviceOs
  devices: number
}

export interface AppVersionsData {
  generatedAt: string
  /** The release this API runs, or null when the deployment does not pin one. */
  deployedVersion: string | null
  windowDays: number
  desktop: InstallSegment
  cli: InstallSegment
  /**
   * Devices on each version per UTC day, from `device_version_events` — the
   * history `api_keys` cannot provide because it only keeps the current row.
   */
  adoption: AppVersionAdoptionPoint[]
}

/**
 * The OS×version matrix plus the daily adoption series.
 *
 * This is the reference data behind "N of M on <tag>": it is computed from the
 * same normalisation the admin card renders, so a direct SQL check on
 * `api_keys` (grouped by OS, not by platform spelling) matches it.
 */
export async function getAppVersions(options: { days?: number } = {}): Promise<AppVersionsData> {
  const days = Math.min(Math.max(Math.trunc(options.days ?? 30) || 30, 1), 365)
  const now = new Date()
  const windowStart = new Date(now.getTime() - (days - 1) * 24 * 60 * 60 * 1000)
  windowStart.setUTCHours(0, 0, 0, 0)

  const [keys, events] = await Promise.all([
    prisma.apiKey.findMany({
      where: {
        kind: 'device',
        revokedAt: null,
        deviceId: { not: null },
      },
      select: DEVICE_KEY_SELECT,
    }),
    prisma.deviceVersionEvent.findMany({
      select: {
        deviceId: true,
        version: true,
        channel: true,
        client: true,
        os: true,
        firstSeenAt: true,
        lastSeenAt: true,
      },
    }),
  ])

  // One read serves both halves: the adoption series below (window-bounded by
  // the loop) and the current version per device (SHO-126).
  const currentVersions = newestVersionPerDevice(events)
  const partitioned = partitionRowsByClient(toInstallRows(keys), currentVersions)
  const deployedVersion = deployedAppVersion()

  const byDay = new Map<
    string,
    { version: string; channel: ReleaseChannel; client: DeviceClient; os: DeviceOs; devices: Set<string> }
  >()
  for (const event of events) {
    let cursor = new Date(event.firstSeenAt)
    cursor.setUTCHours(0, 0, 0, 0)
    if (cursor < windowStart) cursor = new Date(windowStart)

    // The device reported this version between firstSeenAt and lastSeenAt, so
    // it counts as "on it" for those days only — a device that moved to 2.3.6
    // last week should not keep inflating 2.3.5 today.
    const lastDay = new Date(event.lastSeenAt)
    lastDay.setUTCHours(0, 0, 0, 0)
    const eventClient = (event.client as DeviceClient) || 'desktop'
    const eventOs = (event.os as DeviceOs) || 'unknown'
    while (cursor <= lastDay) {
      const day = isoDay(cursor)
      const key = `${day}\u0000${eventClient}\u0000${eventOs}\u0000${event.version}`
      let bucket = byDay.get(key)
      if (!bucket) {
        bucket = {
          version: event.version,
          channel: (event.channel as ReleaseChannel) || parseChannel(event.version),
          client: eventClient,
          os: eventOs,
          devices: new Set<string>(),
        }
        byDay.set(key, bucket)
      }
      bucket.devices.add(event.deviceId)
      cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000)
    }
  }

  const adoption: AppVersionAdoptionPoint[] = [...byDay.entries()]
    .map(([key, bucket]) => ({
      date: key.slice(0, key.indexOf('\u0000')),
      version: bucket.version,
      channel: bucket.channel,
      client: bucket.client,
      os: bucket.os,
      devices: bucket.devices.size,
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.devices - a.devices)

  return {
    generatedAt: now.toISOString(),
    deployedVersion,
    windowDays: days,
    desktop: aggregateInstalls(partitioned.desktop, { latestMode: 'deploy', deployedVersion, currentVersions }),
    cli: aggregateInstalls(partitioned.cli, { latestMode: 'none', currentVersions }),
    adoption,
  }
}

// ============================================================================
// Active devices (per-machine list)
// ============================================================================

/**
 * How stale a heartbeat can be and still count as "online".
 *
 * The desktop pings `/api/api-keys/heartbeat` every 5 minutes while it runs, so
 * three missed beats is a closed laptop; mobile reports on foreground only.
 */
export const ONLINE_WINDOW_MINUTES = 15

export interface ActiveDeviceRow {
  /** `sha256(deviceId)` prefix — the raw id never leaves the server. */
  id: string
  client: DeviceClient
  os: DeviceOs
  osLabel: string
  arch: DeviceArch
  version: string
  channel: ReleaseChannel
  userId: string | null
  firstSeenAt: string
  lastSeenAt: string | null
  online: boolean
  /** Hours since the last heartbeat, or null when the device never reported. */
  idleHours: number | null
}

export interface ActiveDevicesData {
  generatedAt: string
  onlineWindowMinutes: number
  windowDays: number
  includeDormant: boolean
  totals: { devices: number; online: number; active: number; dormant: number }
  devices: ActiveDeviceRow[]
}

function deviceHandle(deviceId: string): string {
  return createHash('sha256').update(deviceId).digest('hex').slice(0, 10)
}

/**
 * Which machine is alive, not just how many.
 *
 * `getAppInstalls` answers "how many"; this answers "which" — one row per
 * device with its last heartbeat and an `online` flag, so an operator can tell
 * a live install from a key nobody has touched since July. Version and OS come
 * from the same snapshots the aggregates use, so a device's row here always
 * agrees with the count it contributes to.
 */
export async function getActiveDevices(
  options: {
    days?: number
    includeDormant?: boolean
    limit?: number
    client?: DeviceClient
  } = {},
): Promise<ActiveDevicesData> {
  const days = Math.min(Math.max(Math.trunc(options.days ?? 30) || 30, 1), 365)
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 500) || 500, 1), 1000)
  const includeDormant = options.includeDormant ?? false
  const now = new Date()
  const activeCutoff = now.getTime() - days * 24 * 60 * 60 * 1000
  const onlineCutoff = now.getTime() - ONLINE_WINDOW_MINUTES * 60 * 1000

  const [keys, currentVersions] = await Promise.all([
    prisma.apiKey.findMany({
      where: { kind: 'device', revokedAt: null, deviceId: { not: null } },
      select: DEVICE_KEY_SELECT,
    }),
    loadCurrentDeviceVersions(),
  ])
  const rows = toInstallRows(keys)

  const firstSeen = new Map<string, number>()
  for (const row of rows) {
    if (!row.deviceId) continue
    const at = row.createdAt.getTime()
    const previous = firstSeen.get(row.deviceId)
    if (previous === undefined || at < previous) firstSeen.set(row.deviceId, at)
  }

  const scoped = buildDeviceSnapshots(rows, currentVersions)
    .map<ActiveDeviceRow>((snapshot) => {
      const last = snapshot.row.lastSeenAt ? snapshot.row.lastSeenAt.getTime() : null
      return {
        id: deviceHandle(snapshot.deviceId),
        client: snapshot.client,
        os: snapshot.os,
        osLabel: deviceOsLabel(snapshot.os),
        arch: snapshot.arch,
        version: snapshot.version,
        channel: snapshot.channel,
        userId: snapshot.row.userId ?? null,
        firstSeenAt: new Date(
          firstSeen.get(snapshot.deviceId) ?? snapshot.row.createdAt.getTime(),
        ).toISOString(),
        lastSeenAt: last === null ? null : new Date(last).toISOString(),
        online: last !== null && last >= onlineCutoff,
        idleHours: last === null ? null : Math.round(((now.getTime() - last) / 3_600_000) * 10) / 10,
      }
    })
    .filter((device) => (options.client ? device.client === options.client : true))

  const isActive = (device: ActiveDeviceRow): boolean =>
    device.lastSeenAt !== null && new Date(device.lastSeenAt).getTime() >= activeCutoff

  const online = scoped.filter((device) => device.online).length
  const active = scoped.filter(isActive).length

  const devices = scoped
    .filter((device) => includeDormant || isActive(device))
    .sort(
      (a, b) =>
        Number(b.online) - Number(a.online) ||
        (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '') ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit)

  return {
    generatedAt: now.toISOString(),
    onlineWindowMinutes: ONLINE_WINDOW_MINUTES,
    windowDays: days,
    includeDormant,
    totals: { devices: scoped.length, online, active, dormant: scoped.length - active },
    devices,
  }
}

// ============================================================================
// Active Users Timeseries (rolling DAU / WAU / MAU)
// ============================================================================

export interface ActiveUsersTimeseriesPoint {
  date: string
  dau: number
  wau: number
  mau: number
}

/** Union the distinct-member sets for the `windowDays` ending on `day`. */
function rollingUnionSize(
  byDay: Map<string, Set<string>>,
  day: Date,
  windowDays: number,
): number {
  const u = new Set<string>()
  const cursor = new Date(day)
  for (let i = 0; i < windowDays; i++) {
    const set = byDay.get(isoDay(cursor))
    if (set) for (const id of set) u.add(id)
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return u.size
}

/**
 * Daily active-user trend. DAU = distinct active members that day; WAU/MAU are
 * rolling 7 / 30-day distinct counts. Activity is derived from usage events
 * (each carries `createdAt` + `memberId`), with a 29-day lookback so the
 * rolling windows are correct from the first rendered day.
 */
export async function getActiveUsersTimeseries(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
): Promise<ActiveUsersTimeseriesPoint[]> {
  const { from, to } = periodToWindow(period)
  const lookbackFrom = new Date(from.getTime() - 29 * 24 * 60 * 60 * 1000)

  // One row per (day, member) instead of one per event: the rolling windows only
  // ever need to know *who* was active on a day, so the distinct pairs are
  // computed by the database (SHO-311) — 59 days of events used to cross the
  // wire to build these sets.
  // Settled days come from the day cache; only the open edges are scanned.
  const pairs = await withClosedDayCache(
    dayCacheKey('active-user-pairs:v1', { workspaceId: scope.workspaceId ?? null, projectId: scope.projectId ?? null }),
    { from: lookbackFrom, to },
    (windowFrom, windowTo) => {
      const dialect = sqlDialect()
      const conditions = [
        `t."createdAt" >= ${dialect.bind(windowFrom)}`,
        `t."createdAt" < ${dialect.bind(windowTo)}`,
        `t."memberId" <> 'system'`,
      ]
      if (scope.workspaceId) conditions.push(`t."workspaceId" = ${dialect.bind(scope.workspaceId)}`)
      if (scope.projectId) conditions.push(`t."projectId" = ${dialect.bind(scope.projectId)}`)
      return prisma.$queryRawUnsafe<any[]>(
        `SELECT ${dialect.day('t."createdAt"')} AS "day", t."memberId" AS "memberId"
      FROM "usage_events" t
      WHERE ${conditions.join(' AND ')}
      GROUP BY 1, 2`,
        ...dialect.params,
      )
    },
    (row) => asDay(row.day),
  )

  const byDay = new Map<string, Set<string>>()
  for (const pair of pairs) {
    const d = asDay(pair.day)
    if (!byDay.has(d)) byDay.set(d, new Set())
    byDay.get(d)!.add(String(pair.memberId))
  }

  const days: ActiveUsersTimeseriesPoint[] = []
  const cursor = new Date(from)
  cursor.setUTCHours(0, 0, 0, 0)
  const last = new Date(to)
  last.setUTCHours(0, 0, 0, 0)
  while (cursor <= last) {
    days.push({
      date: isoDay(cursor),
      dau: byDay.get(isoDay(cursor))?.size ?? 0,
      wau: rollingUnionSize(byDay, cursor, 7),
      mau: rollingUnionSize(byDay, cursor, 30),
    })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

// ============================================================================
// Active devices per day
// ============================================================================

export interface DeviceActivityPoint {
  date: string
  /** Distinct devices active that UTC day. */
  daily: number
  /** Distinct devices active in the rolling 7 days ending that day. */
  weekly: number
  /** Distinct devices active in the rolling 30 days ending that day. */
  monthly: number
  byOs: { macos: number; windows: number; linux: number; unknown: number }
  byClient: { desktop: number; cli: number }
}

export interface DeviceActivityTimeseries {
  /** Earliest `day` in the table, or null before the first device is seen. */
  trackingSince: string | null
  points: DeviceActivityPoint[]
}

/**
 * Devices active per day from `device_active_days`.
 *
 * The per-device list only knows each machine's *last* heartbeat, so it can
 * answer "how many are alive now" but not "how many were alive on 3 November".
 * This series comes from the day rows the touch path writes (SHO-477).
 *
 * Rolling windows read 29 days before the window so the first day it reports
 * is a full 30-day count, not a partial one. Days with no rows are zero-filled,
 * so the chart never jumps a gap; only days before the table's first row are
 * meaningless, and `trackingSince` lets the caller drop them.
 */
export async function getDeviceActivityTimeseries(
  options: { days?: number } = {},
): Promise<DeviceActivityTimeseries> {
  const days = Math.min(Math.max(Math.trunc(options.days ?? 30) || 30, 1), 365)
  const dayMs = 24 * 60 * 60 * 1000
  const to = new Date()
  to.setUTCHours(0, 0, 0, 0)
  const from = new Date(to.getTime() - (days - 1) * dayMs)
  const lookbackStart = new Date(from.getTime() - 29 * dayMs)

  const [rows, earliest] = await Promise.all([
    prisma.deviceActiveDay.findMany({
      where: { day: { gte: isoDay(lookbackStart), lte: isoDay(to) } },
      select: { deviceId: true, day: true, os: true, client: true, lastSeenAt: true },
    }),
    prisma.deviceActiveDay.findFirst({ orderBy: { day: 'asc' }, select: { day: true } }),
  ])

  // One count per device per day. Two regions can each tag the same
  // (device, day), so collapse on the newest sighting here rather than in the
  // query — that keeps `byOs` and `byClient` summing to `daily` by
  // construction instead of double-counting a device tagged twice.
  const perDay = new Map<string, Map<string, { os: string; client: string; at: number }>>()
  for (const row of rows) {
    const day = String(row.day).slice(0, 10)
    let devices = perDay.get(day)
    if (!devices) {
      devices = new Map()
      perDay.set(day, devices)
    }
    const at = row.lastSeenAt ? new Date(row.lastSeenAt).getTime() : 0
    const seen = devices.get(row.deviceId)
    if (seen && seen.at > at) continue
    devices.set(row.deviceId, { os: row.os ?? 'unknown', client: row.client ?? 'desktop', at })
  }

  const byDay = new Map<string, Set<string>>()
  for (const [day, devices] of perDay) byDay.set(day, new Set(devices.keys()))

  const points: DeviceActivityPoint[] = []
  const cursor = new Date(from)
  while (cursor <= to) {
    const date = isoDay(cursor)
    const devices = perDay.get(date)
    const byOs = { macos: 0, windows: 0, linux: 0, unknown: 0 }
    const byClient = { desktop: 0, cli: 0 }
    for (const device of devices?.values() ?? []) {
      if (device.os === 'macos' || device.os === 'windows' || device.os === 'linux') byOs[device.os] += 1
      else byOs.unknown += 1
      if (device.client === 'cli') byClient.cli += 1
      else byClient.desktop += 1
    }
    points.push({
      date,
      daily: devices?.size ?? 0,
      weekly: rollingUnionSize(byDay, cursor, 7),
      monthly: rollingUnionSize(byDay, cursor, 30),
      byOs,
      byClient,
    })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }

  return { trackingSince: earliest?.day ?? null, points }
}

// ============================================================================
// Quality & Efficiency Timeseries
// ============================================================================

export interface QualityTimeseriesPoint {
  date: string
  /** Prompt-cache hit rate as a percentage (0-100), like every other rate here. */
  cacheHitRatio: number
  costPerMessage: number
  costPerActiveUser: number
  /** Everything the day cost — chat plus every media/billed type (SHO-355). */
  spendUsd?: number
  /** The chat-only part of `spendUsd` (tokens), the base of `costPerMessage`. */
  chatSpendUsd?: number
  agentEscalatedRate: number
  agentLoopRate: number
  agentMaxTurnsRate: number
}

/**
 * Daily quality & efficiency series: cache hit ratio and unit economics from
 * usage events, plus agent quality rates from agent cost metrics. Rates are
 * returned as percentages (0-100); costs in USD. Zero-filled per day.
 */
export async function getQualityTimeseries(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
): Promise<QualityTimeseriesPoint[]> {
  const { from, to } = periodToWindow(period)

  // Three grouped statements instead of three raw scans (SHO-311): the token
  // sums, the spend and the distinct active members all come back per day, and
  // the message and agent-run counts are `COUNT(*)`/`SUM(flag)` per day.
  interface Acc {
    cached: number
    cacheWrite: number
    input: number
    spend: number
    chatSpend: number
    activeUsers: number
    messages: number
    runs: number
    escalated: number
    loop: number
    maxTurns: number
  }
  const acc = new Map<string, Acc>()
  const ensure = (d: string): Acc => {
    let a = acc.get(d)
    if (!a) {
      a = { cached: 0, cacheWrite: 0, input: 0, spend: 0, chatSpend: 0, activeUsers: 0, messages: 0, runs: 0, escalated: 0, loop: 0, maxTurns: 0 }
      acc.set(d, a)
    }
    return a
  }

  // Each statement is grouped by day, so settled days come from the day cache
  // and only the open edges of the window are scanned.
  const scopeKey = { workspaceId: scope.workspaceId ?? null, projectId: scope.projectId ?? null }
  const [usageDays, messageRows, agentDays] = await Promise.all([
    withClosedDayCache(dayCacheKey('quality-usage:v1', scopeKey), { from, to }, (windowFrom, windowTo) => {
      const d = sqlDialect()
      const conditions = [
        `t."createdAt" >= ${d.bind(windowFrom)}`,
        `t."createdAt" < ${d.bind(windowTo)}`,
        // Every billed type: the day's cost is everything the user cost, media
        // included (SHO-355). The per-message figure below stays chat-only.
        `t."actionType" IN (${USAGE_METERED_ACTION_TYPES.map((type) => `'${type}'`).join(', ')})`,
      ]
      if (scope.workspaceId) conditions.push(`t."workspaceId" = ${d.bind(scope.workspaceId)}`)
      if (scope.projectId) conditions.push(`t."projectId" = ${d.bind(scope.projectId)}`)
      // Same per-event cost rule as the spend chart: billed, else the recorded
      // provider cost, else the cost inside `actionMetadata` — except a refused
      // hosting/storage row, which cost us nothing (SHO-670).
      const cost = `(CASE WHEN ${refusedZeroCostSql('t')} THEN 0
          WHEN t."billedUsd" > 0 THEN t."billedUsd"
          WHEN t."rawUsd" IS NOT NULL AND t."rawUsd" > 0 THEN t."rawUsd"
          ELSE COALESCE(${d.jsonNumber('t."actionMetadata"', 'rawUsd')}, ${d.jsonNumber('t."actionMetadata"', 'dollarCost')}, 0) END)`
      // An image hour is not a message cost, so `costPerMessage` keeps the
      // chat-only spend; the spend line itself is everything.
      const chatSpend = `(CASE WHEN t."actionType" IN ('ai_proxy_completion', 'chat_message') THEN ${cost} ELSE 0 END)`
      const sql = `SELECT ${d.day('t."createdAt"')} AS "day",
          ${d.sumReal(d.jsonNumber('t."actionMetadata"', 'cachedInputTokens'))} AS "cached",
          ${d.sumReal(d.jsonNumber('t."actionMetadata"', 'cacheWriteTokens'))} AS "cacheWrite",
          ${d.sumReal(d.jsonNumber('t."actionMetadata"', 'inputTokens'))} AS "input",
          ${d.sumReal(cost)} AS "spend",
          ${d.sumReal(chatSpend)} AS "chatSpend",
          COUNT(DISTINCT CASE WHEN t."memberId" <> 'system' THEN t."memberId" END) AS "activeUsers"
        FROM "usage_events" t
        WHERE ${conditions.join(' AND ')}
        GROUP BY 1`
      return prisma.$queryRawUnsafe<any[]>(sql, ...d.params)
    }, (row) => asDay(row.day)),
    withClosedDayCache(dayCacheKey('quality-messages:v1', scopeKey), { from, to }, async (windowFrom, windowTo) => {
      const d = sqlDialect()
      const conditions = [
        `t."createdAt" >= ${d.bind(windowFrom)}`,
        `t."createdAt" < ${d.bind(windowTo)}`,
        `t."role" = 'user'`,
        `t."agent" = 'technical'`,
      ]
      const scoped = scope.projectId
        ? { join: ' JOIN "chat_sessions" s ON s."id" = t."sessionId"', condition: `s."contextId" = ${d.bind(scope.projectId)}` }
        : scope.workspaceId
          ? {
              join: ' JOIN "chat_sessions" s ON s."id" = t."sessionId" JOIN "projects" p ON p."id" = s."contextId"',
              condition: `p."workspaceId" = ${d.bind(scope.workspaceId)}`,
            }
          : null
      const byDay = await countByDay(
        d,
        `"chat_messages" t${scoped?.join ?? ''}`,
        scoped ? [...conditions, scoped.condition] : conditions,
      )
      return [...byDay].map(([day, count]) => ({ day, count }))
    }, (row) => row.day),
    withClosedDayCache(dayCacheKey('quality-agent-runs:v1', scopeKey), { from, to }, (windowFrom, windowTo) => {
      const d = sqlDialect()
      const conditions = [
        `t."createdAt" >= ${d.bind(windowFrom)}`,
        `t."createdAt" < ${d.bind(windowTo)}`,
        // `qualityUnknown` rows are excluded before they count as a run.
        // `jsonTrue` is a `CASE … THEN 1 ELSE 0 END`, i.e. an integer: Postgres
        // rejects `NOT <integer>` (42804), so compare instead of negating.
        `(${d.jsonTrue('t."metadata"', 'qualityUnknown')} = 0)`,
      ]
      if (scope.workspaceId) conditions.push(`t."workspaceId" = ${d.bind(scope.workspaceId)}`)
      if (scope.projectId) conditions.push(`t."projectId" = ${d.bind(scope.projectId)}`)
      const flag = (column: string) => `COALESCE(SUM(CASE WHEN t."${column}" THEN 1 ELSE 0 END), 0)`
      const sql = `SELECT ${d.day('t."createdAt"')} AS "day",
          COUNT(*) AS "runs",
          ${flag('escalated')} AS "escalated",
          ${flag('loopDetected')} AS "loop",
          ${flag('hitMaxTurns')} AS "maxTurns"
        FROM "agent_cost_metrics" t
        WHERE ${conditions.join(' AND ')}
        GROUP BY 1`
      return prisma.$queryRawUnsafe<any[]>(sql, ...d.params)
    }, (row) => asDay(row.day)),
  ])
  const messageDays = new Map<string, number>()
  for (const row of messageRows) messageDays.set(row.day, (messageDays.get(row.day) ?? 0) + toNum(row.count))

  for (const row of usageDays) {
    const a = ensure(asDay(row.day))
    a.cached += toNum(row.cached)
    a.cacheWrite += toNum(row.cacheWrite)
    a.input += toNum(row.input)
    a.spend += toNum(row.spend)
    a.chatSpend += toNum(row.chatSpend)
    a.activeUsers += toNum(row.activeUsers)
  }
  for (const [day, count] of messageDays) ensure(day).messages += count
  for (const row of agentDays) {
    const a = ensure(asDay(row.day))
    a.runs += toNum(row.runs)
    a.escalated += toNum(row.escalated)
    a.loop += toNum(row.loop)
    a.maxTurns += toNum(row.maxTurns)
  }

  const pct = (num: number, den: number) => (den > 0 ? (num / den) * 100 : 0)

  const days: QualityTimeseriesPoint[] = []
  const cursor = new Date(from)
  cursor.setUTCHours(0, 0, 0, 0)
  const last = new Date(to)
  last.setUTCHours(0, 0, 0, 0)
  while (cursor <= last) {
    const key = isoDay(cursor)
    const a = acc.get(key)
    const activeUsers = a?.activeUsers ?? 0
    days.push({
      date: key,
      // `promptCacheHitRatio` is a 0-1 fraction (per-model rows and the
      // cache-efficiency eval report it that way); this series is 0-100.
      cacheHitRatio: a ? 100 * promptCacheHitRatio(a.cached, a.input, a.cacheWrite) : 0,
      // A hosting hour is not a message cost: the per-message figure stays on
      // chat spend, while cost per active user is everything the user costs.
      costPerMessage: a && a.messages > 0 ? a.chatSpend / a.messages : 0,
      costPerActiveUser: a && activeUsers > 0 ? a.spend / activeUsers : 0,
      spendUsd: a?.spend ?? 0,
      chatSpendUsd: a?.chatSpend ?? 0,
      agentEscalatedRate: a ? pct(a.escalated, a.runs) : 0,
      agentLoopRate: a ? pct(a.loop, a.runs) : 0,
      agentMaxTurnsRate: a ? pct(a.maxTurns, a.runs) : 0,
    })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return days
}

// ============================================================================
// Usage Log (AI Proxy Completions)
// ============================================================================

/** A single usage event with user info and extracted metadata. */
export interface UsageLogEntry {
  id: string
  userId: string
  userName: string | null
  userEmail: string
  userImage: string | null
  model: string
  provider: string
  /** Billed category (`chat`, `image`, `voice`, …); null only for unregistered types. */
  category?: UsageCategory | null
  inputTokens: number
  outputTokens: number
  totalTokens: number
  billedUsd: number
  rawUsd: number
  /** Provider price for this request (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  durationMs: number
  success: boolean
  createdAt: string
  /**
   * Raw action type (e.g. `ai_proxy_completion`, `voice_minutes_inbound`).
   * UIs can switch on this to render a badge; older entries may omit it.
   */
  actionType?: string
  /** Generations/events this line represents (>1 for a split media line). */
  requests?: number
  /**
   * Metadata snapshot useful for the billing panel (voice call direction,
   * phone numbers, billed minutes). Opaque record — UIs should feature-detect.
   */
  metadata?: Record<string, unknown>
}

/** Aggregated usage per user+model pair. */
export interface UsageSummaryEntry {
  userId: string
  userName: string | null
  userEmail: string
  userImage: string | null
  model: string
  provider: string
  /** Billed category for this user × model row. */
  category?: UsageCategory | null
  requestCount: number
  totalInputTokens: number
  totalOutputTokens: number
  totalTokens: number
  totalBilledUsd: number
  totalRawUsd: number
  /** Provider price for this user × model (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed rows with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  avgDurationMs: number
  /** Prompt tokens served from the provider's cache. */
  totalCachedInputTokens: number
  /**
   * Cache-hit ratio for this model: cached / (uncached + cached + cache-write).
   * Same formula as the org-wide daily figure in `getQualityTimeseries`, but per
   * model — `hoshi-2-0` is the one to watch, because DeepSeek caches implicitly
   * and gives us no breakpoint to set (SHO-82).
   */
  cacheHitRatio: number
  unpricedRequests: number
}

/**
 * Get a paginated log of AI proxy usage events with user info.
 * Scope-aware: no scope = platform-wide, workspaceId = workspace-scoped.
 */
export async function getUsageLog(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
  options: { page?: number; limit?: number; userId?: string; model?: string } = {}
) {
  const since = periodToDate(period)
  const page = options.page ?? 1
  const limit = Math.min(options.limit ?? 50, 100)

  const where: any = {
    actionType: {
      in: [...USAGE_METERED_ACTION_TYPES],
    },
    createdAt: { gte: since },
  }
  if (scope.workspaceId) where.workspaceId = scope.workspaceId
  if (scope.projectId) where.projectId = scope.projectId
  if (scope.userId) where.memberId = scope.userId
  if (options.userId) where.memberId = options.userId
  if (options.model) {
    where.actionMetadata = { path: ['model'], string_contains: options.model }
  }

  const [events, total] = await Promise.all([
    prisma.usageEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.usageEvent.count({ where }),
  ])

  // Collect unique userIds from memberId field
  const userIds = [...new Set(events.map((e) => e.memberId).filter((id) => id !== 'system'))]
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true, image: true },
  })
  const userMap = new Map(users.map((u) => [u.id, u]))

  // Stored model ids are opaque UUIDs after the catalog-uuid migration; resolve
  // them to human display names (alias / static-catalog aware) for the UI.
  const modelLabels = await modelRegistry.resolveModelLabels(
    events
      .filter((e) => !(typeof e.actionType === 'string' && e.actionType.startsWith('voice_')))
      .map((e) => {
        const m = parseMeta(e.actionMetadata)
        return (m.model || m.modelUsed || 'unknown') as string
      }),
  )

  const entries: UsageLogEntry[] = events.flatMap((event) => {
    const user = userMap.get(event.memberId)
    const actionType = String(event.actionType)
    return expandUsageEvent({
      actionType,
      billedUsd: event.billedUsd,
      rawUsd: event.rawUsd,
      actionMetadata: event.actionMetadata,
    }).map((line) => {
      const lineMetaForLabel = line.meta
      const label = usageLabelFor(line.actionType, lineMetaForLabel, modelLabels)
      // A refused hosting/storage charge cost us nothing: the row's `rawUsd` is
      // our own list price (for published hosting, the whole backlog), so it
      // must not show up as provider cost here either (SHO-670).
      const refusedZero = isRefusedZeroCostUsage(line.actionType, event.source)
      const split = splitUsageCost({
        billedUsd: line.billedUsd,
        rawUsd: refusedZero ? 0 : line.rawUsd,
        actionMetadata: lineMetaForLabel,
        actionType: line.actionType,
        source: event.source,
      })
      const isFolded = lineMetaForLabel.foldedIntoChatTurn === true
      return {
        id: isFolded ? `${event.id}:${line.actionType}` : event.id,
        userId: event.memberId,
        userName: user?.name ?? null,
        userEmail: user?.email ?? event.memberId,
        userImage: user?.image ?? null,
        model: label.model,
        provider: label.provider,
        category: label.category,
        inputTokens: isFolded ? 0 : (lineMetaForLabel.inputTokens || 0),
        outputTokens: isFolded ? 0 : (lineMetaForLabel.outputTokens || 0),
        totalTokens: isFolded ? 0 : (lineMetaForLabel.totalTokens || 0),
        billedUsd: line.billedUsd,
        rawUsd: refusedZero ? 0 : line.rawUsd,
        modelCostUsd: split.modelCostUsd,
        shogoFeeUsd: split.shogoFeeUsd,
        unitemizedUsd: split.unitemizedUsd,
        durationMs: isFolded
          ? 0
          : ((lineMetaForLabel.durationSeconds ?? 0) * 1000 || lineMetaForLabel.durationMs || 0),
        success: lineMetaForLabel.success !== false,
        createdAt: event.createdAt.toISOString(),
        actionType: line.actionType,
        requests: line.requests,
        metadata: lineMetaForLabel as Record<string, unknown>,
      }
    })
  })

  return { entries, total, page, limit }
}

/**
 * Get aggregated usage summary grouped by user + model.
 * Scope-aware: no scope = platform-wide, workspaceId = workspace-scoped.
 */
export async function getUsageSummary(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
  options: { page?: number; limit?: number; excludeInternal?: boolean } = {}
) {
  const since = periodToDate(period)
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(Math.max(1, options.limit ?? 25), 1000)
  const excludeInternal = options.excludeInternal ?? false

  // When excluding internal users, build the set of internal member ids up
  // front so we can skip their events during aggregation.
  const internalIds = excludeInternal ? await getInternalUserIds() : null

  // The rows this summary needs already exist, rolled up per
  // (day × member × action type × source × model × provider) by the Usage tab's
  // one-scan aggregate — and that scan is cached (SHO-140, SHO-311). Reading it
  // costs a few thousand group rows instead of ~926k events with their
  // `actionMetadata` (the 7.4 s `/me/analytics/usage-summary`).
  // Media folded into a `chat_message` row is re-attributed before aggregation,
  // so an image generated on a Claude turn is not billed against Claude.
  const groups = expandUsageGroups(await loadUsageGroups(scope, since, new Date()))
  const metered = USAGE_METERED_ACTION_TYPES as readonly string[]

  // One row per (member, model, category): the same model can bill chat tokens
  // and an image in the window, and those are two different lines.
  const aggregateMap = new Map<string, UsageModelAggregate & { category: UsageCategory | null }>()
  let countedEvents = 0
  for (const group of groups) {
    if (!metered.includes(group.actionType)) continue
    if (internalIds?.has(group.memberId)) continue
    countedEvents += group.requests
    const category = usageCategoryFor(group.actionType)
    // The one shared resolver (plan §4): without it this read path shipped an
    // empty provider for every non-chat row and `unknown` for hosting/social
    // (SHO-355 AC3). `modelLabels` still upgrades a raw id to its display name
    // once it has been read.
    const { model: label, provider: resolvedProvider } = usageLabelFor(
      group.actionType,
      { model: group.model, provider: group.provider },
    )
    const key = `${group.memberId}::${label}::${category ?? 'none'}`
    const existing = aggregateMap.get(key)
    if (existing) {
      existing.requestCount += group.requests
      existing.totalInputTokens += group.inputTokens
      existing.totalOutputTokens += group.outputTokens
      existing.totalTokens += group.totalTokens
      existing.totalBilledUsd += group.billedUsd
      existing.totalRawUsd += group.rawUsd
      existing.modelCostUsd += group.modelCostUsd
      existing.shogoFeeUsd += group.shogoFeeUsd
      existing.unitemizedUsd += group.unitemizedUsd
      existing.totalDurationMs += group.durationMs
      existing.totalCachedInputTokens += group.cachedInputTokens
      existing.totalCacheWriteTokens += group.cacheWriteTokens
      existing.unpricedRequests += group.unpricedRequests
      continue
    }
    aggregateMap.set(key, {
      userId: group.memberId,
      model: label,
      provider: resolvedProvider,
      category,
      requestCount: group.requests,
      totalInputTokens: group.inputTokens,
      totalOutputTokens: group.outputTokens,
      totalTokens: group.totalTokens,
      totalBilledUsd: group.billedUsd,
      totalRawUsd: group.rawUsd,
      modelCostUsd: group.modelCostUsd,
      shogoFeeUsd: group.shogoFeeUsd,
      unitemizedUsd: group.unitemizedUsd,
      totalDurationMs: group.durationMs,
      totalCachedInputTokens: group.cachedInputTokens,
      totalCacheWriteTokens: group.cacheWriteTokens,
      unpricedRequests: group.unpricedRequests,
    })
  }

  // Resolve user info
  const userIds = [...new Set([...aggregateMap.values()].map((a) => a.userId).filter((id) => id !== 'system'))]
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true, image: true },
  })
  const userMap = new Map(users.map((u) => [u.id, u]))

  // Stored model ids are opaque UUIDs after the catalog-uuid migration; resolve
  // them to human display names for the UI (uniqueModels still counts raw ids).
  const modelLabels = await modelRegistry.resolveModelLabels(
    [...aggregateMap.values()].map((a) => a.model),
  )

  // Also get tool call counts per user (from ToolCallLog → ChatSession → Project)
  // We aggregate tool calls through the workspace scope if available
  const totalToolCalls = await countToolCalls(scope, since)

  const summaries: UsageSummaryEntry[] = [...aggregateMap.values()]
    .map((agg) => {
      const user = userMap.get(agg.userId)
      return {
        userId: agg.userId,
        userName: user?.name ?? null,
        userEmail: user?.email ?? agg.userId,
        userImage: user?.image ?? null,
        // `agg.model` is already the display label (the raw id is resolved in the
        // loop), so the catalog lookup is only a second chance for an id the
        // label passes through unchanged.
        model: modelLabels.get(agg.model) ?? agg.model,
        provider: agg.provider,
        category: agg.category,
        requestCount: agg.requestCount,
        totalInputTokens: agg.totalInputTokens,
        totalOutputTokens: agg.totalOutputTokens,
        totalTokens: agg.totalTokens,
        totalBilledUsd: agg.totalBilledUsd,
        totalRawUsd: agg.totalRawUsd,
        modelCostUsd: agg.modelCostUsd,
        shogoFeeUsd: agg.shogoFeeUsd,
        unitemizedUsd: agg.unitemizedUsd,
        avgDurationMs: agg.requestCount > 0 ? Math.round(agg.totalDurationMs / agg.requestCount) : 0,
        totalCachedInputTokens: agg.totalCachedInputTokens,
        cacheHitRatio: promptCacheHitRatio(
          agg.totalCachedInputTokens,
          agg.totalInputTokens,
          agg.totalCacheWriteTokens,
        ),
        unpricedRequests: agg.unpricedRequests,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  // Compute totals across the full (unpaginated) result set.
  const totals = {
    totalRequests: countedEvents,
    totalInputTokens: summaries.reduce((s, e) => s + e.totalInputTokens, 0),
    totalOutputTokens: summaries.reduce((s, e) => s + e.totalOutputTokens, 0),
    totalTokens: summaries.reduce((s, e) => s + e.totalTokens, 0),
    totalBilledUsd: summaries.reduce((s, e) => s + e.totalBilledUsd, 0),
    totalRawUsd: summaries.reduce((s, e) => s + e.totalRawUsd, 0),
    modelCostUsd: summaries.reduce((s, e) => s + e.modelCostUsd, 0),
    shogoFeeUsd: summaries.reduce((s, e) => s + e.shogoFeeUsd, 0),
    unitemizedUsd: summaries.reduce((s, e) => s + e.unitemizedUsd, 0),
    shogoFeePercent: SHOGO_FEE_PERCENT,
    unpricedRequests: summaries.reduce((s, e) => s + e.unpricedRequests, 0),
    totalToolCalls,
    uniqueUsers: new Set(summaries.map((s) => s.userId)).size,
    uniqueModels: new Set([...aggregateMap.values()].map((a) => a.model)).size,
  }

  // Paginate the aggregated rows (the list can get very long in prod).
  const total = summaries.length
  const paged = summaries.slice((page - 1) * limit, (page - 1) * limit + limit)

  return { summaries: paged, totals, total, page, limit }
}

/**
 * The one definition of "this chat session belongs to workspace W" (SHO-598).
 *
 * A session belongs to a workspace directly (`workspaceId` set, `contextId`
 * null — the workspace's own agent chats) or through the project it runs in.
 * Both kinds count; a project-only join silently dropped the first (SHO-140).
 *
 * The rule used to be written as an `OR` across the two relations in every
 * reader. Prisma renders that as LEFT JOINs plus a post-join `OR`, so Postgres
 * could not drive the scan from the workspace: it walked every tenant's rows in
 * the window and joined each one. `tool_call_logs` took 53–119 s in prod that
 * way; resolving the workspace to its session ids with an indexed subquery
 * (`chat_sessions.workspaceId`, `projects.workspaceId`) takes 0.39 s warm for
 * the same window on the same data.
 *
 * `UNION ALL` can repeat an id (a session with both a `workspaceId` and a
 * project `contextId`); every use is inside `IN`, where a duplicate is
 * harmless, so no `DISTINCT` is paid for on the hot path.
 */
function workspaceSessionIdUnion(d: SqlDialect, workspaceIds: string[]): string {
  // Bound per branch: `?` is positional on SQLite, so a placeholder cannot be
  // reused there the way Postgres reuses `$1`.
  const idsFor = () => workspaceIds.map((id) => d.bind(id)).join(', ')
  return 'SELECT "id" FROM "chat_sessions"'
    + ` WHERE "workspaceId" IN (${idsFor()})`
    + ' UNION ALL SELECT cs."id" FROM "chat_sessions" cs'
    + ' JOIN "projects" p ON p."id" = cs."contextId"'
    + ` WHERE p."workspaceId" IN (${idsFor()})`
}

/**
 * The workspace's session ids as a subquery, for a raw-SQL predicate
 * (`"chatSessionId" IN ${workspaceSessionIdsSql(d, [id])}`).
 *
 * An empty scope is not "every workspace": `IN (NULL)` matches nothing, which
 * is what a reader must return for a scope it was given nothing for.
 */
export function workspaceSessionIdsSql(d: SqlDialect, workspaceIds: string[]): string {
  if (workspaceIds.length === 0) return '(NULL)'
  return `(${workspaceSessionIdUnion(d, workspaceIds)})`
}

/**
 * The same ids as a plain list, for Prisma callers that need rows
 * (`chatSessionId: { in: ids }`, paged through
 * {@link findManyInSessionIdChunks}).
 *
 * Never hand this list to Prisma in one `in`: each id is a bound parameter and
 * Prisma allows 999 per statement on SQLite (32,766 on Postgres), which a
 * workspace with a few thousand chats exceeds (SHO-671). Counts do not use this
 * at all — {@link countToolCalls} keeps the ids in a subquery.
 *
 * Resolve it once per read, not once per query.
 */
export async function workspaceSessionIds(workspaceIds: string[]): Promise<string[]> {
  if (workspaceIds.length === 0) return []
  const d = sqlDialect()
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT DISTINCT "id" FROM (${workspaceSessionIdUnion(d, workspaceIds)}) ws`,
    ...d.params,
  )
  return rows.map((row) => String(row.id))
}

/**
 * Completed tool calls in a scope and window.
 *
 * `ToolCallLog` has no workspace column: it reaches the workspace through its
 * chat session. The session ids stay a subquery in SQL (`workspaceSessionIdsSql`)
 * — never a relation `OR` (SHO-598) and never a bound id list: Prisma caps a
 * statement at 999 binds on SQLite and 32,766 on Postgres, and a workspace with
 * thousands of chats hit that cap on the desktop (P2029, the Usage tab failed,
 * SHO-671). Keeping the ids in the database also measured ~8× faster on Local
 * User Personal (28 ms vs 225 ms for 2,963 sessions). The session join is only
 * added when the scope filters on a session, so the platform-wide count reads
 * the table alone as it always did.
 */
async function countToolCalls(scope: AnalyticsScope, since?: Date): Promise<number> {
  const bySession = !!(scope.projectId || scope.workspaceId)
  const read = (d: SqlDialect, windowFrom?: Date, windowTo?: Date, perDay = false) => {
    const conditions = [`tc."status" = 'complete'`]
    if (scope.userId) conditions.push(`tc."userId" = ${d.bind(scope.userId)}`)
    if (scope.projectId) {
      conditions.push(`cs."contextId" = ${d.bind(scope.projectId)}`)
    } else if (scope.workspaceId) {
      conditions.push(`tc."chatSessionId" IN ${workspaceSessionIdsSql(d, [scope.workspaceId])}`)
    }
    if (windowFrom) conditions.push(`tc."createdAt" >= ${d.bind(windowFrom)}`)
    if (windowTo) conditions.push(`tc."createdAt" < ${d.bind(windowTo)}`)
    return prisma.$queryRawUnsafe<{ day?: unknown; count: unknown }[]>(
      `SELECT ${perDay ? `${d.day('tc."createdAt"')} AS "day", ` : ''}COUNT(*) AS "count" FROM "tool_call_logs" tc`
        + (bySession ? ' JOIN "chat_sessions" cs ON cs."id" = tc."chatSessionId"' : '')
        + ` WHERE ${conditions.join(' AND ')}`
        + (perDay ? ' GROUP BY 1' : ''),
      ...d.params,
    )
  }
  if (!since) {
    const [row] = await read(sqlDialect())
    return toNum(row?.count)
  }
  // Counted per day so settled days come from the day cache.
  const rows = await withClosedDayCache(
    dayCacheKey('tool-call-count:v1', { ...scope }),
    { from: since, to: new Date() },
    (windowFrom, windowTo) => read(sqlDialect(), windowFrom, windowTo, true),
    (row) => asDay(row.day),
  )
  return rows.reduce((sum, row) => sum + toNum(row.count), 0)
}

// ============================================================================
// Usage Dashboard (the whole Usage tab from one scan)
// ============================================================================

/**
 * One aggregated row of `usage_events` for a workspace over a window.
 *
 * The Usage tab used to `findMany` every event three times and aggregate in JS
 * — 42 MB of `actionMetadata` out of Postgres per scan on a 148k-event
 * workspace (SHO-140). Everything the tab shows is a sum over these rows, so
 * the JSON is opened inside the database and only the roll-up travels.
 */
/**
 * The media folded into a `chat_message` row, summed for the group.
 * Billed/raw USD plus how many generations it was, and the model that made it.
 */
export interface UsageMediaSplit {
  billedUsd: number
  rawUsd: number
  requests: number
  model: string | null
}

export const USAGE_MEDIA_KINDS = ['image', 'video', '3d', 'music'] as const
export type UsageMediaKind = (typeof USAGE_MEDIA_KINDS)[number]

const MEDIA_ACTION_TYPES: Record<UsageMediaKind, string> = {
  image: 'ai_image_generation',
  video: 'ai_video_generation',
  '3d': 'ai_3d_generation',
  music: 'ai_music_generation',
}

function emptyMediaSplits(): Record<UsageMediaKind, UsageMediaSplit> {
  return {
    image: { billedUsd: 0, rawUsd: 0, requests: 0, model: null },
    video: { billedUsd: 0, rawUsd: 0, requests: 0, model: null },
    '3d': { billedUsd: 0, rawUsd: 0, requests: 0, model: null },
    music: { billedUsd: 0, rawUsd: 0, requests: 0, model: null },
  }
}

interface UsageGroupRow {
  day: string
  memberId: string
  actionType: string
  source: string
  model: string
  provider: string
  requests: number
  billedUsd: number
  rawUsd: number
  metaRawUsd: number
  costUsd: number
  /** Provider price for the rows in this group (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed rows with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  /**
   * Image/video/3D/music spend folded into a `chat_message` turn (the
   * `generate_image` tool path). `expandUsageGroups` turns each non-zero kind
   * into its own group so the cost is attributed to the media model (SHO-355).
   */
  media: Record<UsageMediaKind, UsageMediaSplit>
  inputTokens: number
  outputTokens: number
  /**
   * `meta.totalTokens` exactly as recorded (0 when absent) — the chart's rule
   * (`getSpendTimeseries` uses `meta.totalTokens || 0`).
   */
  totalTokensField: number
  /**
   * What the summary reports: the recorded field, else input + output + cached
   * + cache-write, matching `aggregateUsageByModel`.
   */
  totalTokens: number
  cachedInputTokens: number
  cacheWriteTokens: number
  durationMs: number
  unpricedRequests: number
}

export interface UsageDashboardOptions {
  period?: AnalyticsPeriod
  fromIso?: string
  toIso?: string
  groupBy?: 'model' | 'user' | 'source' | 'category'
  metric?: 'spend' | 'tokens' | 'requests'
  topN?: number
  page?: number
  limit?: number
}

/**
 * Every number the Usage tab renders, derived from a single scan of
 * `usage_events`. Shapes are identical to `getUsageSummary`,
 * `getSpendTimeseries` and `getUsageAnalytics` so the existing UI components
 * need no change (the totals are covered by the golden fixture test).
 */
export async function getUsageDashboard(
  scope: AnalyticsScope = {},
  options: UsageDashboardOptions = {},
) {
  const { from, to } = periodToWindow(options.period, options.fromIso, options.toIso)
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(Math.max(1, options.limit ?? 50), 1000)
  const groupBy = options.groupBy ?? 'model'
  const metric = options.metric ?? 'spend'
  const topN = options.topN ?? 8

  const rawGroups = await loadUsageGroups(scope, from, to)
  // Media folded into a chat turn becomes its own group here, once, so the
  // summary, the chart and the breakdown all attribute it to the media model
  // (SHO-355). Totals are unchanged.
  const groups = expandUsageGroups(rawGroups)

  // Everything below is a roll-up of `groups`: no further database reads except
  // the two label lookups (users, model names) and the tool-call count.
  const metered = groups.filter((g) => METERED_ACTION_TYPE_SET.has(g.actionType))
  // The log's page count is the number of stored events, not of split lines.
  const meteredEventCount = rawGroups
    .filter((g) => METERED_ACTION_TYPE_SET.has(g.actionType))
    .reduce((sum, g) => sum + g.requests, 0)

  const memberIds = [...new Set(groups.map((g) => g.memberId))].filter((id) => id !== 'system')
  const models = [...new Set(metered.map((g) => g.model))]
  const [users, modelLabels, totalToolCalls] = await Promise.all([
    memberIds.length === 0
      ? Promise.resolve([] as { id: string; name: string | null; email: string; image: string | null }[])
      : prisma.user.findMany({
        where: { id: { in: memberIds } },
        select: { id: true, name: true, email: true, image: true },
      }),
    modelRegistry.resolveModelLabels(models),
    countToolCalls(scope, from),
  ])
  const userMap = new Map(users.map((u) => [u.id, u]))
  const labelFor = (model: string, actionType?: string) =>
    actionType
      ? usageLabelFor(actionType, { model }, modelLabels).model
      : (modelLabels.get(model) ?? model)
  // The resolver owns the `unknown` sentinel and the category fallback, so no
  // reader needs its own guard.
  const displayModelFor = (actionType: string, model: string) =>
    usageLabelFor(actionType, { model }, modelLabels).model
  const displayProviderFor = (actionType: string, model: string, provider: string) =>
    usageLabelFor(actionType, { model, provider: provider || undefined }).provider

  return {
    window: { from: from.toISOString(), to: to.toISOString(), period: options.period ?? '30d' },
    summary: buildUsageDashboardSummary(metered, {
      userMap,
      labelFor,
      displayModelFor,
      displayProviderFor,
      totalToolCalls,
      page,
      limit,
    }),
    timeseries: buildUsageDashboardTimeseries(groups, {
      from,
      to,
      groupBy,
      metric,
      topN,
      labelFor,
      userMap,
    }),
    usage: buildUsageDashboardBreakdown(metered),
    logCount: meteredEventCount,
  }
}

/** The metered action types as a Set, for the in-memory roll-ups. */
const METERED_ACTION_TYPE_SET: Set<string> = new Set(USAGE_METERED_ACTION_TYPES)

/**
 * One grouped scan of `usage_events` for a scope + window, cached for the
 * Analytics TTL so an open, a chart toggle and a re-render share it.
 */
export async function loadUsageGroups(
  scope: AnalyticsScope,
  from: Date,
  to: Date,
): Promise<UsageGroupRow[]> {
  const key = analyticsCacheKey({ ...scope, from, to, shape: 'usage-groups' })
  // The rows are grouped by day, so settled days come from the day cache and
  // only the open edges of the window are scanned.
  return withAnalyticsCache(key, ANALYTICS_CACHE_DEFAULT_TTL_MS, () =>
    withClosedDayCache(
      dayCacheKey('usage-groups:v1', { ...scope }),
      { from, to },
      (windowFrom, windowTo) => scanUsageGroups(scope, windowFrom, windowTo),
      (row) => row.day,
    ),
  )
}

async function scanUsageGroups(
  scope: AnalyticsScope,
  from: Date,
  to: Date,
): Promise<UsageGroupRow[]> {
  // Which engine decides how the JSON is read, because the two disagree about
  // the cost (measured, SHO-140):
  //  - Postgres: `jsonb` operators roll the whole window up in the database, so
  //    ~42 MB of `actionMetadata` per scan never crosses the wire. That is the
  //    cloud fix.
  //  - SQLite (desktop): `json_extract` cannot use an index, so reading ten
  //    keys per row costs more than shipping the row to Node — the plan's own
  //    measurement was 93 ms in SQL against 33 ms for the scan underneath. Here
  //    the JSON is parsed in Node instead, but from **one** scan: the old code
  //    scanned the same window three times for the three shapes.
  // Either way this is one statement/one pass over `usage_events`, and it is the
  // same function for both tracks — no desktop-only vs cloud-only behaviour, the
  // numbers are identical (golden fixture test).
  if (process.env.SHOGO_LOCAL_MODE === 'true') return scanUsageGroupsInNode(scope, from, to)
  return scanUsageGroupsInSql(scope, from, to)
}

/**
 * The desktop path: one row scan, rolled up in Node. `actionMetadata` is read
 * here on purpose — on a local SQLite file there is no wire to protect, and
 * `json_extract` per key over every row is measurably slower than `JSON.parse`.
 */
async function scanUsageGroupsInNode(
  scope: AnalyticsScope,
  from: Date,
  to: Date,
): Promise<UsageGroupRow[]> {
  const where: Prisma.UsageEventWhereInput = { createdAt: { gte: from, lt: to } }
  if (scope.workspaceId) where.workspaceId = scope.workspaceId
  if (scope.projectId) where.projectId = scope.projectId
  if (scope.userId) where.memberId = scope.userId

  const events = await prisma.usageEvent.findMany({
    where,
    select: {
      memberId: true,
      actionType: true,
      source: true,
      billedUsd: true,
      rawUsd: true,
      createdAt: true,
      actionMetadata: true,
    },
  })

  const groups = new Map<string, UsageGroupRow>()
  for (const event of events) {
    const meta = parseMeta(event.actionMetadata)
    // A JSON number only, so a legacy string value counts as 0 — the same rule
    // as the `jsonb_typeof(...) = 'number'` / `typeof(json_extract(...))` guard
    // on the SQL paths.
    const numOrNull = (key: string): number | null => {
      const value = meta[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }
    const num = (key: string) => numOrNull(key) ?? 0

    const billedUsd = Number(event.billedUsd ?? 0)
    const metaRaw = numOrNull('rawUsd') ?? numOrNull('dollarCost') ?? 0
    // `??`, not `||`: `aggregateUsageByModel` reads
    // `event.rawUsd ?? Number(meta.rawUsd ?? meta.dollarCost ?? 0)`, so a
    // row that only carries the cost in `actionMetadata` (the
    // `ai_live_session_minutes` shape) must still contribute its money.
    const rawUsd = event.rawUsd ?? metaRaw
    const refusedZero = isRefusedZeroCostUsage(event.actionType, event.source)
    const costUsd = refusedZero ? 0 : billedUsd > 0 ? billedUsd : rawUsd > 0 ? rawUsd : metaRaw
    // Split per row, before summing: the clamp (`min(raw, billed)`) is not
    // distributive, so a group total must be the sum of its rows' splits.
    const split = splitUsageCost({
      billedUsd: event.billedUsd,
      rawUsd: event.rawUsd,
      actionMetadata: event.actionMetadata,
      actionType: event.actionType,
      source: event.source,
    })
    const inputTokens = num('inputTokens')
    const outputTokens = num('outputTokens')
    const cachedInputTokens = num('cachedInputTokens')
    const cacheWriteTokens = num('cacheWriteTokens')
    const totalTokensField = num('totalTokens')

    const day = isoDay(event.createdAt)
    const memberId = String(event.memberId)
    const actionType = String(event.actionType)
    const source = String(event.source)
    const model = String(meta.model ?? meta.modelUsed ?? 'unknown')
    const provider = String(meta.provider ?? '')
    const key = `${day}::${memberId}::${actionType}::${source}::${model}::${provider}`

    let group = groups.get(key)
    if (!group) {
      group = {
        day,
        memberId,
        actionType,
        source,
        model,
        provider,
        requests: 0,
        billedUsd: 0,
        rawUsd: 0,
        metaRawUsd: 0,
        costUsd: 0,
        modelCostUsd: 0,
        shogoFeeUsd: 0,
        unitemizedUsd: 0,
        media: emptyMediaSplits(),
        inputTokens: 0,
        outputTokens: 0,
        totalTokensField: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        durationMs: 0,
        unpricedRequests: 0,
      }
      groups.set(key, group)
    }

    group.requests += 1
    group.billedUsd += billedUsd
    group.rawUsd += rawUsd
    group.metaRawUsd += metaRaw
    group.costUsd += costUsd
    group.modelCostUsd += split.modelCostUsd
    group.shogoFeeUsd += split.shogoFeeUsd
    group.unitemizedUsd += split.unitemizedUsd
    group.inputTokens += inputTokens
    group.outputTokens += outputTokens
    group.totalTokensField += totalTokensField
    group.totalTokens += totalTokensField !== 0
      ? totalTokensField
      : inputTokens + outputTokens + cachedInputTokens + cacheWriteTokens
    group.cachedInputTokens += cachedInputTokens
    group.cacheWriteTokens += cacheWriteTokens
    group.durationMs += num('durationMs')
    if (meta.pricingUnknown === true) group.unpricedRequests += 1

    // Media folded into this turn's chat row (SHO-355) — split out afterwards.
    if (actionType === 'chat_message') {
      for (const kind of USAGE_MEDIA_KINDS) {
        const keys = USAGE_MEDIA_META_KEYS[kind]
        const billed = num(keys.billed)
        const raw = num(keys.raw)
        if (billed === 0 && raw === 0) continue
        const splitByKind = group.media[kind]
        splitByKind.billedUsd += billed
        splitByKind.rawUsd += raw
        splitByKind.requests += num(keys.count)
        if (!splitByKind.model) splitByKind.model = metaModel(meta, keys.models, keys.model)
      }
    }
  }

  return [...groups.values()]
}

async function scanUsageGroupsInSql(
  scope: AnalyticsScope,
  from: Date,
  to: Date,
): Promise<UsageGroupRow[]> {
  // The JSON keys live in `actionMetadata`. Reading them in the aggregation
  // keeps ~42 MB of JSON per scan in the database instead of shipping it to Node
  // to be summed — the whole reason the cloud page is slow.
  //
  // Postgres only: `scanUsageGroups` sends SQLite down the Node path above.
  // Written as one parameterised statement rather than through the `Prisma.sql`
  // tag so this module keeps importing only `prisma` (tests in this package
  // replace `lib/prisma` wholesale, and the tag would need the `Prisma`
  // namespace from it). Values are always bound, never interpolated.
  const params: unknown[] = []
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }

  const where: string[] = []
  if (scope.workspaceId) where.push(`"workspaceId" = ${bind(scope.workspaceId)}`)
  if (scope.projectId) where.push(`"projectId" = ${bind(scope.projectId)}`)
  if (scope.userId) where.push(`"memberId" = ${bind(scope.userId)}`)
  where.push(`"createdAt" >= ${bind(from)}`, `"createdAt" < ${bind(to)}`)

  const day = `DATE_TRUNC('day', "createdAt")`

  // A JSON number only, so a legacy string value counts as 0 like the old
  // `Number(meta.x || 0)` path did. `numOrNull` keeps the difference between
  // "absent" and "zero" for the cost fallback below.
  const numOrNull = (key: string) => `(CASE WHEN jsonb_typeof("actionMetadata"->'${key}') = 'number'`
    + ` THEN ("actionMetadata"->>'${key}')::numeric ELSE NULL END)`
  const num = (key: string) => `COALESCE(${numOrNull(key)}, 0)`

  const rawModel = `COALESCE("actionMetadata"->>'model', "actionMetadata"->>'modelUsed', 'unknown')`
  const rawProvider = `COALESCE("actionMetadata"->>'provider', '')`
  const rawUnpriced = `CASE WHEN jsonb_typeof("actionMetadata"->'pricingUnknown') = 'boolean' AND ("actionMetadata"->>'pricingUnknown')::boolean THEN 1 ELSE 0 END`

  const input = num('inputTokens')
  const output = num('outputTokens')
  const cached = num('cachedInputTokens')
  const cacheWrite = num('cacheWriteTokens')
  const totalTokens = num('totalTokens')
  // Same per-event fallback as `eventCostUsd` in `getSpendTimeseries`: the
  // billed amount when it exists, else the recorded provider cost.
  const metaRaw = `COALESCE(${numOrNull('rawUsd')}, ${numOrNull('dollarCost')}, 0)`
  // The provider cost when one is recorded anywhere, NULL when it is not — the
  // difference between "free" and "we don't know" that `splitUsageCost` keeps.
  const rawKnown = `COALESCE("rawUsd", ${numOrNull('rawUsd')}, ${numOrNull('dollarCost')})`
  // A refused hosting/storage charge cost us nothing: its `rawUsd` is our own
  // list price (and, for published hosting, the whole cumulative backlog), so it
  // is 0 in every money column here too (SHO-670).
  const refusedZero = refusedZeroCostSql('')
  // Same split as `splitUsageCost`, per row, so the clamp is applied before the
  // SUM. `model + fee + unitemized` equals the `costUsd` CASE below.
  const modelCost = `CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 THEN LEAST(COALESCE(${rawKnown}, 0), "billedUsd")
          WHEN COALESCE("rawUsd", 0) > 0 THEN "rawUsd"
          ELSE ${metaRaw}
        END`
  const shogoFee = `CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 AND ${rawKnown} IS NOT NULL
            THEN "billedUsd" - LEAST(${rawKnown}, "billedUsd")
          ELSE 0
        END`
  const unitemized = `CASE
          WHEN "billedUsd" > 0 AND ${rawKnown} IS NULL THEN "billedUsd"
          ELSE 0
        END`

  // Media folded into a `chat_message` row (SHO-355), one triple per kind plus
  // the model that produced it. Only chat rows carry them; every other group
  // gets 0 / NULL, exactly like the Node scan.
  const mediaColumns = USAGE_MEDIA_KINDS.map((kind) => {
    const keys = USAGE_MEDIA_META_KEYS[kind]
    const key = kind === '3d' ? 'threeD' : kind
    const model = `COALESCE("actionMetadata"->>'${keys.model}', "actionMetadata"->'${keys.models}'->>0)`
    return `      COALESCE(SUM(${num(keys.billed)}), 0) AS "${key}BilledUsd",
      COALESCE(SUM(${num(keys.raw)}), 0) AS "${key}RawUsd",
      COALESCE(SUM(${num(keys.count)}), 0) AS "${key}Requests",
      MIN(${model}) AS "${key}Model"`
  }).join(',\n')

  const sql = `SELECT
      ${day}                          AS "day",
      "memberId"                      AS "memberId",
      "actionType"                    AS "actionType",
      "source"                        AS "source",
      ${rawModel}                     AS "model",
      ${rawProvider}                  AS "provider",
      COUNT(*)                        AS "requests",
      COALESCE(SUM("billedUsd"), 0)   AS "billedUsd",
      COALESCE(SUM(COALESCE("rawUsd", ${metaRaw})), 0) AS "rawUsd",
      COALESCE(SUM(${metaRaw}), 0)    AS "metaRawUsd",
      COALESCE(SUM(
        CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 THEN "billedUsd"
          WHEN COALESCE("rawUsd", 0) > 0 THEN "rawUsd"
          ELSE ${metaRaw}
        END
      ), 0)                           AS "costUsd",
      COALESCE(SUM(${modelCost}), 0)  AS "modelCostUsd",
      COALESCE(SUM(${shogoFee}), 0)   AS "shogoFeeUsd",
      COALESCE(SUM(${unitemized}), 0) AS "unitemizedUsd",
      COALESCE(SUM(${input}), 0)      AS "inputTokens",
      COALESCE(SUM(${output}), 0)     AS "outputTokens",
      COALESCE(SUM(${totalTokens}), 0) AS "totalTokensField",
      COALESCE(SUM(
        CASE WHEN ${totalTokens} <> 0 THEN ${totalTokens}
             ELSE ${input} + ${output} + ${cached} + ${cacheWrite} END
      ), 0)                           AS "totalTokens",
      COALESCE(SUM(${cached}), 0)     AS "cachedInputTokens",
      COALESCE(SUM(${cacheWrite}), 0) AS "cacheWriteTokens",
      COALESCE(SUM(${num('durationMs')}), 0) AS "durationMs",
      COALESCE(SUM(${rawUnpriced}), 0) AS "unpricedRequests",
${mediaColumns}
    FROM "usage_events"
    WHERE ${where.join(' AND ')}
    GROUP BY 1, 2, 3, 4, 5, 6`

  const rows = await prisma.$queryRawUnsafe<any[]>(sql, ...params)

  return rows.map((r) => {
    const media = emptyMediaSplits()
    for (const kind of USAGE_MEDIA_KINDS) {
      const key = kind === '3d' ? 'threeD' : kind
      media[kind] = {
        billedUsd: Number(r[`${key}BilledUsd`] ?? 0),
        rawUsd: Number(r[`${key}RawUsd`] ?? 0),
        requests: Number(r[`${key}Requests`] ?? 0),
        model: r[`${key}Model`] ? String(r[`${key}Model`]) : null,
      }
    }
    return {
      // `DATE_TRUNC` comes back as a Date through the pg driver; a driver (or a
      // test double) handing back the raw timestamp string must not lose the
      // bucket, or the day would never merge with the zero-filled series.
      day: r.day instanceof Date ? isoDay(r.day) : isoDay(new Date(String(r.day))),
      memberId: String(r.memberId),
      actionType: String(r.actionType),
      source: String(r.source),
      model: String(r.model ?? 'unknown'),
      provider: String(r.provider ?? ''),
      requests: Number(r.requests),
      billedUsd: Number(r.billedUsd),
      rawUsd: Number(r.rawUsd),
      metaRawUsd: Number(r.metaRawUsd),
      costUsd: Number(r.costUsd),
      modelCostUsd: Number(r.modelCostUsd),
      shogoFeeUsd: Number(r.shogoFeeUsd),
      unitemizedUsd: Number(r.unitemizedUsd),
      media,
      inputTokens: Number(r.inputTokens),
      outputTokens: Number(r.outputTokens),
      totalTokensField: Number(r.totalTokensField),
      totalTokens: Number(r.totalTokens),
      cachedInputTokens: Number(r.cachedInputTokens),
      cacheWriteTokens: Number(r.cacheWriteTokens),
      durationMs: Number(r.durationMs),
      unpricedRequests: Number(r.unpricedRequests),
    }
  })
}

/**
 * Split a group whose `chat_message` row folded media spend into the media's own
 * group(s), so the dashboard shows the image/video/3D/music cost against the
 * model that produced it instead of the chat model (SHO-355).
 *
 * Totals are preserved: the media dollars are subtracted from the chat group and
 * added back as their own groups. A group with no folded media comes back
 * unchanged, which is every row recorded before the itemisation existed.
 */
export function expandUsageGroups(groups: UsageGroupRow[]): UsageGroupRow[] {
  const out: UsageGroupRow[] = []
  for (const g of groups) {
    const present = USAGE_MEDIA_KINDS
      .map((kind) => ({ kind, split: g.media[kind] }))
      .filter(({ split }) => split.billedUsd > 0 || split.rawUsd > 0)
    if (g.actionType !== 'chat_message' || present.length === 0) {
      out.push(g)
      continue
    }

    const mediaBilled = present.reduce((sum, { split }) => sum + split.billedUsd, 0)
    const mediaRaw = present.reduce((sum, { split }) => sum + split.rawUsd, 0)

    const mediaGroups: UsageGroupRow[] = []
    let mediaModelCost = 0
    let mediaFee = 0
    let mediaUnitemized = 0
    let mediaCost = 0
    for (const { kind, split } of present) {
      const billed = split.billedUsd
      const raw = split.rawUsd
      const modelCost = billed > 0 ? Math.min(raw, billed) : raw
      const fee = billed > 0 ? billed - modelCost : 0
      const unitemized = billed > 0 && raw <= 0 ? billed : 0
      const cost = billed > 0 ? billed : raw
      mediaModelCost += modelCost
      mediaFee += fee
      mediaUnitemized += unitemized
      mediaCost += cost
      const model = split.model ?? USAGE_CATEGORY_LABELS[usageCategoryFor(MEDIA_ACTION_TYPES[kind]) ?? 'chat']
      mediaGroups.push({
        day: g.day,
        memberId: g.memberId,
        actionType: MEDIA_ACTION_TYPES[kind],
        source: g.source,
        model,
        provider: usageLabelFor(MEDIA_ACTION_TYPES[kind], { model }).provider,
        requests: Math.max(1, split.requests),
        billedUsd: billed,
        rawUsd: raw,
        metaRawUsd: raw,
        costUsd: cost,
        modelCostUsd: modelCost,
        shogoFeeUsd: fee,
        unitemizedUsd: unitemized,
        media: emptyMediaSplits(),
        inputTokens: 0,
        outputTokens: 0,
        totalTokensField: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        durationMs: 0,
        unpricedRequests: 0,
      })
    }

    out.push({
      ...g,
      billedUsd: Math.max(0, g.billedUsd - mediaBilled),
      rawUsd: Math.max(0, g.rawUsd - mediaRaw),
      costUsd: Math.max(0, g.costUsd - mediaCost),
      modelCostUsd: Math.max(0, g.modelCostUsd - mediaModelCost),
      shogoFeeUsd: Math.max(0, g.shogoFeeUsd - mediaFee),
      unitemizedUsd: Math.max(0, g.unitemizedUsd - mediaUnitemized),
      media: emptyMediaSplits(),
    })
    out.push(...mediaGroups)
  }
  return out
}

interface UsageDashboardLabels {
  userMap: Map<string, { name: string | null; email: string; image: string | null }>
  labelFor: (model: string) => string
  /** Model label that falls back to the category ("Published hosting"). */
  displayModelFor?: (actionType: string, model: string) => string
  /** Provider that falls back per category instead of always `anthropic`. */
  displayProviderFor?: (actionType: string, model: string, provider: string) => string
  totalToolCalls: number
  page: number
  limit: number
}

/** Same rows, totals and pagination as `getUsageSummary`. */
function buildUsageDashboardSummary(
  groups: UsageGroupRow[],
  { userMap, labelFor, displayModelFor, displayProviderFor, totalToolCalls, page, limit }: UsageDashboardLabels,
) {
  const modelLabel = displayModelFor ?? ((_actionType: string, model: string) => labelFor(model))
  const providerLabel = displayProviderFor ?? ((_actionType: string, _model: string, provider: string) => provider)
  const byMemberModel = new Map<string, {
    memberId: string
    model: string
    provider: string
    category: UsageCategory | null
    requests: number
    inputTokens: number
    outputTokens: number
    totalTokens: number
    billedUsd: number
    rawUsd: number
    modelCostUsd: number
    shogoFeeUsd: number
    unitemizedUsd: number
    durationMs: number
    cachedInputTokens: number
    cacheWriteTokens: number
    unpricedRequests: number
  }>()

  for (const g of groups) {
    const label = modelLabel(g.actionType, g.model)
    // Keyed by category, not action type: `ai_proxy_completion` and
    // `chat_message` are both chat spend against the same model, so they are one
    // row — the same grouping `getUsageSummary` uses, which is what keeps the
    // dashboard equal to the read paths it replaced.
    const category = usageCategoryFor(g.actionType)
    const key = `${g.memberId}::${label}::${category ?? 'none'}`
    const agg = byMemberModel.get(key)
    if (agg) {
      agg.requests += g.requests
      agg.inputTokens += g.inputTokens
      agg.outputTokens += g.outputTokens
      agg.totalTokens += g.totalTokens
      agg.billedUsd += g.billedUsd
      agg.rawUsd += g.rawUsd
      agg.modelCostUsd += g.modelCostUsd
      agg.shogoFeeUsd += g.shogoFeeUsd
      agg.unitemizedUsd += g.unitemizedUsd
      agg.durationMs += g.durationMs
      agg.cachedInputTokens += g.cachedInputTokens
      agg.cacheWriteTokens += g.cacheWriteTokens
      agg.unpricedRequests += g.unpricedRequests
    } else {
      byMemberModel.set(key, {
        memberId: g.memberId,
        model: label,
        provider: providerLabel(g.actionType, g.model, g.provider),
        category,
        requests: g.requests,
        inputTokens: g.inputTokens,
        outputTokens: g.outputTokens,
        totalTokens: g.totalTokens,
        billedUsd: g.billedUsd,
        rawUsd: g.rawUsd,
        modelCostUsd: g.modelCostUsd,
        shogoFeeUsd: g.shogoFeeUsd,
        unitemizedUsd: g.unitemizedUsd,
        durationMs: g.durationMs,
        cachedInputTokens: g.cachedInputTokens,
        cacheWriteTokens: g.cacheWriteTokens,
        unpricedRequests: g.unpricedRequests,
      })
    }
  }

  const summaries: UsageSummaryEntry[] = [...byMemberModel.values()]
    .map((agg): UsageSummaryEntry => {
      const user = userMap.get(agg.memberId)
      return {
        userId: agg.memberId,
        userName: user?.name ?? null,
        userEmail: user?.email ?? agg.memberId,
        userImage: user?.image ?? null,
        model: agg.model,
        provider: agg.provider,
        category: agg.category,
        requestCount: agg.requests,
        totalInputTokens: agg.inputTokens,
        totalOutputTokens: agg.outputTokens,
        totalTokens: agg.totalTokens,
        totalBilledUsd: agg.billedUsd,
        totalRawUsd: agg.rawUsd,
        modelCostUsd: agg.modelCostUsd,
        shogoFeeUsd: agg.shogoFeeUsd,
        unitemizedUsd: agg.unitemizedUsd,
        avgDurationMs: agg.requests > 0 ? Math.round(agg.durationMs / agg.requests) : 0,
        totalCachedInputTokens: agg.cachedInputTokens,
        cacheHitRatio: promptCacheHitRatio(
          agg.cachedInputTokens,
          agg.inputTokens,
          agg.cacheWriteTokens,
        ),
        unpricedRequests: agg.unpricedRequests,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const totals = {
    totalRequests: groups.reduce((s, g) => s + g.requests, 0),
    totalInputTokens: summaries.reduce((s, e) => s + e.totalInputTokens, 0),
    totalOutputTokens: summaries.reduce((s, e) => s + e.totalOutputTokens, 0),
    totalTokens: summaries.reduce((s, e) => s + e.totalTokens, 0),
    totalBilledUsd: summaries.reduce((s, e) => s + e.totalBilledUsd, 0),
    totalRawUsd: summaries.reduce((s, e) => s + e.totalRawUsd, 0),
    modelCostUsd: summaries.reduce((s, e) => s + e.modelCostUsd, 0),
    shogoFeeUsd: summaries.reduce((s, e) => s + e.shogoFeeUsd, 0),
    unitemizedUsd: summaries.reduce((s, e) => s + e.unitemizedUsd, 0),
    shogoFeePercent: SHOGO_FEE_PERCENT,
    unpricedRequests: summaries.reduce((s, e) => s + e.unpricedRequests, 0),
    totalToolCalls,
    uniqueUsers: new Set(summaries.map((s) => s.userId)).size,
    uniqueModels: new Set([...byMemberModel.values()].map((a) => a.model)).size,
  }

  return {
    summaries: summaries.slice((page - 1) * limit, (page - 1) * limit + limit),
    totals,
    total: summaries.length,
    page,
    limit,
  }
}

/** Same series, totals and zero-filled days as `getSpendTimeseries`. */
function buildUsageDashboardTimeseries(
  groups: UsageGroupRow[],
  {
    from,
    to,
    groupBy,
    metric,
    topN,
    labelFor,
    userMap,
  }: {
    from: Date
    to: Date
    groupBy: 'model' | 'user' | 'source' | 'category'
    metric: 'spend' | 'tokens' | 'requests'
    topN: number
    // `actionType` lets a model-grouped series fall back to its own category's
    // name instead of surfacing the `unknown` sentinel (SHO-355 QA round 2).
    labelFor: (model: string, actionType?: string) => string
    userMap: UsageDashboardLabels['userMap']
  },
): SpendTimeseriesData {
  const byDay = new Map<string, Map<string, number>>()
  const seriesTotals = new Map<string, number>()
  let totalSpendUsd = 0
  let totalIncludedUsd = 0
  let totalOnDemandUsd = 0
  let modelCostUsd = 0
  let shogoFeeUsd = 0
  let unitemizedUsd = 0

  for (const g of groups) {
    if (!METERED_ACTION_TYPE_SET.has(g.actionType)) continue
    const series = groupBy === 'user'
      ? (userMap.get(g.memberId)?.email || userMap.get(g.memberId)?.name || g.memberId)
      : groupBy === 'source'
        ? g.source
        : groupBy === 'category'
          ? (() => {
              const category = usageCategoryFor(g.actionType)
              return category ? USAGE_CATEGORY_LABELS[category] : g.actionType
            })()
          : labelFor(g.model, g.actionType)
    // The chart has always read the recorded `totalTokens` field only
    // (`meta.totalTokens || 0` in `getSpendTimeseries`), so a row with no
    // `totalTokens` contributes nothing here even though the summary derives a
    // value from its input/output counts.
    const value = metric === 'tokens'
      ? g.totalTokensField
      : metric === 'requests'
        ? g.requests
        : g.costUsd

    if (!byDay.has(g.day)) byDay.set(g.day, new Map())
    const dayMap = byDay.get(g.day)!
    dayMap.set(series, (dayMap.get(series) ?? 0) + value)
    seriesTotals.set(series, (seriesTotals.get(series) ?? 0) + value)

    totalSpendUsd += g.costUsd
    modelCostUsd += g.modelCostUsd
    shogoFeeUsd += g.shogoFeeUsd
    unitemizedUsd += g.unitemizedUsd
    if (g.source === 'overage') totalOnDemandUsd += g.costUsd
    else totalIncludedUsd += g.costUsd
  }

  const ranked = [...seriesTotals.entries()].sort((a, b) => b[1] - a[1])
  const top = new Set(ranked.slice(0, topN).map(([k]) => k))
  const collapsed = new Set(ranked.slice(topN).map(([k]) => k))
  const includeOther = collapsed.size > 0
  const models = ranked.slice(0, topN).map(([k]) => k)
  if (includeOther) models.push('Other')

  const days: SpendTimeseriesPoint[] = []
  for (const key of zeroFilledDays(from, to)) {
    const sourceMap = byDay.get(key) ?? new Map<string, number>()
    const byModel: Record<string, number> = {}
    for (const m of models) byModel[m] = 0
    let dayTotal = 0
    for (const [series, value] of sourceMap.entries()) {
      const targetKey = top.has(series) ? series : (collapsed.has(series) ? 'Other' : series)
      byModel[targetKey] = (byModel[targetKey] ?? 0) + value
      dayTotal += value
    }
    days.push({ date: key, byModel, total: dayTotal })
  }

  return {
    days,
    totals: {
      totalSpendUsd,
      totalIncludedUsd,
      totalOnDemandUsd,
      modelCostUsd,
      shogoFeeUsd,
      unitemizedUsd,
      shogoFeePercent: SHOGO_FEE_PERCENT,
      uniqueModels: seriesTotals.size,
    },
    models,
    groupBy,
    metric,
  }
}

/**
 * Same breakdown as `getUsageAnalytics`, restricted to the billed types, plus the
 * category roll-up the Usage tab's "Group by: Category" reads (SHO-355).
 */
function buildUsageDashboardBreakdown(groups: UsageGroupRow[]) {
  const byActionType: Record<string, { count: number; totalSpendUsd: number; category?: UsageCategory }> = {}
  const byCategory: Record<string, { count: number; totalSpendUsd: number }> = {}
  const bySource: Record<string, number> = {}
  const byMember = new Map<string, number>()
  const daily = new Map<string, number>()
  let totalSpendUsd = 0
  let totalEvents = 0

  for (const g of groups) {
    totalEvents += g.requests
    totalSpendUsd += g.billedUsd
    const category = usageCategoryFor(g.actionType)
    const action = byActionType[g.actionType] ?? { count: 0, totalSpendUsd: 0, category: category ?? undefined }
    action.count += g.requests
    action.totalSpendUsd += g.billedUsd
    byActionType[g.actionType] = action
    if (category) {
      const bucket = byCategory[category] ?? { count: 0, totalSpendUsd: 0 }
      bucket.count += g.requests
      bucket.totalSpendUsd += g.billedUsd
      byCategory[category] = bucket
    }
    bySource[g.source] = (bySource[g.source] ?? 0) + g.billedUsd
    byMember.set(g.memberId, (byMember.get(g.memberId) ?? 0) + g.billedUsd)
    daily.set(g.day, (daily.get(g.day) ?? 0) + g.requests)
  }

  return {
    totalEvents,
    totalSpendUsd,
    byActionType,
    byCategory,
    bySource,
    topConsumers: [...byMember.entries()]
      .map(([memberId, spend]) => ({ memberId, totalSpendUsd: spend }))
      .sort((a, b) => b.totalSpendUsd - a.totalSpendUsd)
      .slice(0, 10),
    dailyUsage: [...daily.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  }
}

/** Every UTC day key from `from` to `to` inclusive, in order. */
function zeroFilledDays(from: Date, to: Date): string[] {
  const keys: string[] = []
  const cursor = new Date(from)
  cursor.setUTCHours(0, 0, 0, 0)
  const last = new Date(to)
  last.setUTCHours(0, 0, 0, 0)
  while (cursor <= last) {
    keys.push(isoDay(cursor))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return keys
}

// ============================================================================
// Chat Analytics
// ============================================================================

/**
 * Get chat analytics - sessions, messages, tool calls.
 */
export async function getChatAnalytics(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d'
) {
  const since = periodToDate(period)

  // Counted in the database (SHO-311): the page needs four numbers and a daily
  // series, not one row per session plus a per-session message count.
  //
  // Every number here is bounded by the period's start (SHO-598): the session
  // series always was, so an unbounded message count divided all-time messages
  // by the window's sessions and reported a nonsense average.
  //
  // Workspace scope matches sessions by id, the same rule `countToolCalls`
  // uses (SHO-140): a session belongs to the workspace directly or through its
  // project. The old project-only `EXISTS` also left workspace-level chats out
  // of the tile entirely.
  const sessionScope = (d: SqlDialect, alias: string) =>
    scope.projectId
      ? `${alias}."contextId" = ${d.bind(scope.projectId)}`
      : scope.workspaceId
        ? `${alias}."id" IN ${workspaceSessionIdsSql(d, [scope.workspaceId])}`
        : null

  const dayDialect = sqlDialect()
  const dayConditions = [`t."createdAt" >= ${dayDialect.bind(since)}`]
  const dayScope = sessionScope(dayDialect, 't')
  if (dayScope) dayConditions.push(dayScope)
  const [byDay, totalMessages, totalToolCalls] = await Promise.all([
    countByDay(dayDialect, '"chat_sessions" t', dayConditions),
    (() => {
      const d = sqlDialect()
      const conditions = [
        `t."role" = 'user'`,
        `t."agent" = 'technical'`,
        `t."createdAt" >= ${d.bind(since)}`,
      ]
      const scoped = sessionScope(d, 'cs')
      if (scoped) conditions.push(scoped)
      return prisma
        .$queryRawUnsafe<any[]>(
          `SELECT COUNT(*) AS "count" FROM "chat_messages" t`
            + ' JOIN "chat_sessions" cs ON cs."id" = t."sessionId"'
            + ` WHERE ${conditions.join(' AND ')}`,
          ...d.params,
        )
        .then((rows) => toNum(rows[0]?.count))
    })(),
    (() => {
      const d = sqlDialect()
      const conditions = [`t."createdAt" >= ${d.bind(since)}`]
      const scoped = sessionScope(d, 'cs')
      if (scoped) conditions.push(scoped)
      return prisma
        .$queryRawUnsafe<any[]>(
          'SELECT COUNT(*) AS "count" FROM "tool_call_logs" t'
            + ' JOIN "chat_sessions" cs ON cs."id" = t."chatSessionId"'
            + ` WHERE ${conditions.join(' AND ')}`,
          ...d.params,
        )
        .then((rows) => toNum(rows[0]?.count))
    })(),
  ])

  const totalSessions = [...byDay.values()].reduce((sum, count) => sum + count, 0)
  const avgMessagesPerSession =
    totalSessions > 0 ? Math.round((totalMessages / totalSessions) * 10) / 10 : 0

  // Sessions created per day
  const dailySessions = [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, count]) => ({ date, count }))

  return {
    totalSessions,
    totalMessages,
    totalToolCalls,
    avgMessagesPerSession,
    dailySessions,
  }
}

// ============================================================================
// Project Analytics
// ============================================================================

/**
 * Get project analytics - status distribution, tier breakdown, most active.
 */
export async function getProjectAnalytics(
  scope: AnalyticsScope = {},
  options: { projectWhere?: Record<string, unknown> } = {},
) {
  // Workspace-scoped calls back a user-facing `mostActive` project list
  // (`scoped-analytics.ts`), so hidden (companion builder-delegate)
  // projects are excluded there. The platform-wide admin call (no
  // `workspaceId`) intentionally keeps everything for operational visibility.
  // `projectWhere` narrows the list to the projects the caller can read.
  const where = {
    ...(scope.workspaceId ? { workspaceId: scope.workspaceId, hidden: false } : {}),
    ...(options.projectWhere ? { AND: [options.projectWhere] } : {}),
  }

  const projects = await prisma.project.findMany({
    where,
    select: {
      id: true,
      name: true,
      status: true,
      tier: true,
      createdAt: true,
      _count: {
        select: {
          chatSessions: true,
          usageEvents: true,
        },
      },
    },
  })

  // Status distribution
  const byStatus = new Map<string, number>()
  for (const p of projects) {
    byStatus.set(p.status, (byStatus.get(p.status) || 0) + 1)
  }

  // Tier distribution
  const byTier = new Map<string, number>()
  for (const p of projects) {
    byTier.set(p.tier, (byTier.get(p.tier) || 0) + 1)
  }

  // Most active by usage events
  const mostActive = projects
    .map((p) => ({
      id: p.id,
      name: p.name,
      chatSessions: p._count.chatSessions,
      usageEvents: p._count.usageEvents,
    }))
    .sort((a, b) => b.usageEvents - a.usageEvents)
    .slice(0, 10)

  return {
    totalProjects: projects.length,
    byStatus: Object.fromEntries(byStatus),
    byTier: Object.fromEntries(byTier),
    mostActive,
  }
}

// ============================================================================
// Billing Analytics
// ============================================================================

/**
 * Get billing analytics - subscriptions by plan, revenue indicators.
 */
export async function getBillingAnalytics(scope: AnalyticsScope = {}) {
  const where = scope.workspaceId ? { workspaceId: scope.workspaceId } : {}

  const subscriptions = await prisma.subscription.findMany({
    where,
    select: {
      planId: true,
      status: true,
      billingInterval: true,
    },
  })

  // By plan
  const byPlan = new Map<string, number>()
  for (const sub of subscriptions) {
    byPlan.set(sub.planId, (byPlan.get(sub.planId) || 0) + 1)
  }

  // By status
  const byStatus = new Map<string, number>()
  for (const sub of subscriptions) {
    byStatus.set(sub.status, (byStatus.get(sub.status) || 0) + 1)
  }

  // By billing interval
  const byInterval = new Map<string, number>()
  for (const sub of subscriptions) {
    byInterval.set(sub.billingInterval, (byInterval.get(sub.billingInterval) || 0) + 1)
  }

  // Free vs paid ratio (workspaces without active subscriptions)
  const totalWorkspaces = await prisma.workspace.count(
    scope.workspaceId ? { where: { id: scope.workspaceId } } : undefined
  )
  const paidWorkspaces = subscriptions.filter((s) => s.status === 'active').length
  const freeWorkspaces = totalWorkspaces - paidWorkspaces

  return {
    totalSubscriptions: subscriptions.length,
    activeSubscriptions: subscriptions.filter((s) => s.status === 'active').length,
    byPlan: Object.fromEntries(byPlan),
    byStatus: Object.fromEntries(byStatus),
    byInterval: Object.fromEntries(byInterval),
    freeWorkspaces,
    paidWorkspaces,
  }
}

// ============================================================================
// Internal User Exclusion
// ============================================================================

// Defined once, in `lib/internal-accounts.ts` — see that file for why Odin is
// matched as `@getodin.%` rather than one domain at a time.
const isSqlite = process.env.SHOGO_LOCAL_MODE === 'true'

/**
 * Coerce a value that may be a `bigint` (returned by Prisma `$queryRaw*` for
 * SQLite/Postgres `COUNT(*)` and similar aggregates) into a plain `number`.
 *
 * Hono's `c.json()` calls `JSON.stringify`, which throws on `BigInt`. Raw SQL
 * `CAST(... AS INTEGER)` doesn't help on SQLite — Prisma still returns 64-bit
 * integers as `bigint`. Always run aggregate columns through this before
 * returning them from a service function.
 */
function toNum(v: unknown): number {
  if (v === null || v === undefined) return 0
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'number') return v
  return Number(v)
}

/** Like `toNum` but preserves null/undefined (for nullable averages). */
function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'number') return v
  const n = Number(v)
  return Number.isNaN(n) ? null : n
}

export function realUserWhere(): Prisma.UserWhereInput {
  const insensitive = !isSqlite
  return {
    AND: [
      { role: { not: INTERNAL_ROLE } },
      // One NOT per clause, ANDed: an address is excluded when it matches any
      // one of them (NOT clauseA AND NOT clauseB == NOT (clauseA OR clauseB)).
      ...internalEmailClauses(insensitive).map((clause) => ({ NOT: clause })),
    ],
  }
}

function realUserEmailNotLike(alias = 'u'): string {
  const likeOp = isSqlite ? 'NOT LIKE' : 'NOT ILIKE'
  return INTERNAL_EMAIL_PATTERNS
    .map(p => `${alias}."email" ${likeOp} '${p}'`)
    .concat([`${alias}."role" != '${INTERNAL_ROLE}'`])
    .join(' AND ')
}

/**
 * Resolve the set of internal user ids (super admins + Shogo/test domains) so
 * in-memory aggregations (usage summary, workspace activity) can skip them when
 * `excludeInternal` is requested. Inverse of {@link realUserWhere}.
 */
export async function getInternalUserIds(): Promise<Set<string>> {
  const rows = await prisma.user.findMany({
    where: {
      OR: [
        { role: INTERNAL_ROLE },
        ...internalEmailClauses(!isSqlite),
      ],
    },
    select: { id: true },
  })
  return new Set(rows.map(r => r.id))
}

// ============================================================================
// User Funnel
// ============================================================================

/**
 * Rows `(userId, createdAt)` of messages a person typed themselves.
 *
 * Both chat surfaces count — workspace-agent chats and project chats — and the
 * author is `cm.authorUserId` (stamped server-side since #1724); older rows
 * fall back to the project creator (project chats) or the session's owner
 * (workspace chats). `agent = 'technical'` drops project_call prompts, which
 * are `role = 'user'` but written by another agent, so they are not the
 * person's own words.
 *
 * One definition, shared by the funnel and the first-72h cohorts: when the two
 * disagree about what "sent a message" means, their numbers stop lining up.
 * The caller must have a `real_users` CTE (with `id`/`createdAt`) in scope when
 * it filters these rows to post-signup messages.
 */
function typedUserMessageRows(): string {
  return `
        SELECT COALESCE(cm."authorUserId", p."createdBy", cs."createdByUserId") AS "userId",
               cm."createdAt" AS "createdAt"
        FROM "chat_messages" cm
        JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
        LEFT JOIN "projects" p ON p."id" = cs."contextId"
        -- 'technical' excludes project_call prompts (role 'user', written by another agent).
        WHERE cm."role" = 'user' AND cm."agent" = 'technical'`
}

export interface FunnelResult {
  signups: number
  onboarded: number
  createdProject: number
  sentMessage: number
  engaged: number
  /** Users who opened one of their own previews (users.firstPreviewSeenAt). */
  sawPreview: number
  /** Users a usage gate blocked at least once (users.firstCapHitAt). */
  hitCap: number
  avgMinToFirstProject: number | null
  avgMinToFirstMessage: number | null
}

export async function getUserFunnel(
  period: AnalyticsPeriod = '30d',
  excludeInternal = true,
  asOf?: Date,
): Promise<FunnelResult> {
  const since = periodStartAsOf(period, asOf)
  const filter =
    (excludeInternal ? `AND ${realUserEmailNotLike()}` : '') +
    (asOf ? ` AND u."createdAt" < ${isSqlite ? '?' : '$2'}` : '')

  const result = await prisma.$queryRawUnsafe<Record<keyof FunnelResult, unknown>[]>(
    isSqlite
      ? `
    WITH real_users AS (
      SELECT u."id", u."email", u."onboardingCompleted", u."createdAt",
             u."firstPreviewSeenAt", u."firstCapHitAt"
      FROM "users" u
      WHERE u."createdAt" >= ? ${filter}
    ),
    user_projects AS (
      SELECT p."createdBy" AS "userId", MIN(p."createdAt") AS "firstProjectAt"
      FROM "projects" p
      WHERE p."createdBy" IS NOT NULL
      GROUP BY p."createdBy"
    ),
    user_messages AS (
      -- Both surfaces count: workspace-agent chats and project chats. The
      -- author is cm.authorUserId (stamped server-side since #1724); older
      -- rows fall back to the project creator (project chats) or the
      -- session's owner (workspace chats). Crediting only p.createdBy missed
      -- every workspace-chat message — the surface most people actually use.
      SELECT um."userId",
             COUNT(*) AS "msgCount",
             MIN(um."createdAt") AS "firstMessageAt"
      FROM (${typedUserMessageRows()}
      ) um
      -- Only messages sent after this person signed up. Without the bound, a
      -- project they inherited (copied, imported, from a template) credits
      -- pre-signup history and makes the average negative.
      JOIN real_users ru ON ru."id" = um."userId" AND um."createdAt" >= ru."createdAt"
      GROUP BY um."userId"
    ),
    user_msg_totals AS (
      SELECT "userId", CAST("msgCount" AS INTEGER) AS "totalMessages",
             "firstMessageAt"
      FROM user_messages
    )
    SELECT
      CAST(COUNT(ru."id") AS INTEGER) AS "signups",
      CAST(COUNT(CASE WHEN ru."onboardingCompleted" THEN 1 END) AS INTEGER) AS "onboarded",
      CAST(COUNT(up."userId") AS INTEGER) AS "createdProject",
      CAST(COUNT(CASE WHEN umt."totalMessages" > 0 THEN 1 END) AS INTEGER) AS "sentMessage",
      CAST(COUNT(CASE WHEN umt."totalMessages" >= 5 THEN 1 END) AS INTEGER) AS "engaged",
      CAST(COUNT(CASE WHEN ru."firstPreviewSeenAt" IS NOT NULL THEN 1 END) AS INTEGER) AS "sawPreview",
      CAST(COUNT(CASE WHEN ru."firstCapHitAt" IS NOT NULL THEN 1 END) AS INTEGER) AS "hitCap",
      ROUND(AVG((julianday(up."firstProjectAt") - julianday(ru."createdAt")) * 1440.0), 1) AS "avgMinToFirstProject",
      ROUND(AVG((julianday(umt."firstMessageAt") - julianday(ru."createdAt")) * 1440.0), 1) AS "avgMinToFirstMessage"
    FROM real_users ru
    LEFT JOIN user_projects up ON up."userId" = ru."id"
    LEFT JOIN user_msg_totals umt ON umt."userId" = ru."id"
  `
      : `
    WITH real_users AS (
      SELECT u."id", u."email", u."onboardingCompleted", u."createdAt",
             u."firstPreviewSeenAt", u."firstCapHitAt"
      FROM "users" u
      WHERE u."createdAt" >= $1 ${filter}
    ),
    user_projects AS (
      SELECT p."createdBy" AS "userId", MIN(p."createdAt") AS "firstProjectAt"
      FROM "projects" p
      WHERE p."createdBy" IS NOT NULL
      GROUP BY p."createdBy"
    ),
    user_messages AS (
      -- Both surfaces count: workspace-agent chats and project chats. The
      -- author is cm.authorUserId (stamped server-side since #1724); older
      -- rows fall back to the project creator (project chats) or the
      -- session's owner (workspace chats). Crediting only p.createdBy missed
      -- every workspace-chat message — the surface most people actually use.
      SELECT um."userId",
             COUNT(*) AS "msgCount",
             MIN(um."createdAt") AS "firstMessageAt"
      FROM (${typedUserMessageRows()}
      ) um
      -- Only messages sent after this person signed up. Without the bound, a
      -- project they inherited (copied, imported, from a template) credits
      -- pre-signup history and makes the average negative.
      JOIN real_users ru ON ru."id" = um."userId" AND um."createdAt" >= ru."createdAt"
      GROUP BY um."userId"
    ),
    user_msg_totals AS (
      SELECT "userId", "msgCount"::int AS "totalMessages",
             "firstMessageAt"
      FROM user_messages
    )
    SELECT
      COUNT(ru."id")::int AS "signups",
      COUNT(CASE WHEN ru."onboardingCompleted" THEN 1 END)::int AS "onboarded",
      COUNT(up."userId")::int AS "createdProject",
      COUNT(CASE WHEN umt."totalMessages" > 0 THEN 1 END)::int AS "sentMessage",
      COUNT(CASE WHEN umt."totalMessages" >= 5 THEN 1 END)::int AS "engaged",
      COUNT(CASE WHEN ru."firstPreviewSeenAt" IS NOT NULL THEN 1 END)::int AS "sawPreview",
      COUNT(CASE WHEN ru."firstCapHitAt" IS NOT NULL THEN 1 END)::int AS "hitCap",
      ROUND(AVG(EXTRACT(EPOCH FROM (up."firstProjectAt" - ru."createdAt")) / 60.0)::numeric, 1)::float AS "avgMinToFirstProject",
      ROUND(AVG(EXTRACT(EPOCH FROM (umt."firstMessageAt" - ru."createdAt")) / 60.0)::numeric, 1)::float AS "avgMinToFirstMessage"
    FROM real_users ru
    LEFT JOIN user_projects up ON up."userId" = ru."id"
    LEFT JOIN user_msg_totals umt ON umt."userId" = ru."id"
  `,
    since,
    ...(asOf ? [asOf] : []),
  )

  const row = result[0]
  if (!row) {
    return {
      signups: 0, onboarded: 0, createdProject: 0, sentMessage: 0, engaged: 0,
      sawPreview: 0, hitCap: 0,
      avgMinToFirstProject: null, avgMinToFirstMessage: null,
    }
  }
  return {
    signups: toNum(row.signups),
    onboarded: toNum(row.onboarded),
    createdProject: toNum(row.createdProject),
    sentMessage: toNum(row.sentMessage),
    engaged: toNum(row.engaged),
    sawPreview: toNum(row.sawPreview),
    hitCap: toNum(row.hitCap),
    avgMinToFirstProject: toNumOrNull(row.avgMinToFirstProject),
    avgMinToFirstMessage: toNumOrNull(row.avgMinToFirstMessage),
  }
}

// ============================================================================
// First-72-hours cohorts (SHO-703)
// ============================================================================
//
// What does a paying customer do in the first three days that someone who
// leaves does not? The ads agent reads this with an `analytics:read`-only key
// to target the behaviour that predicts conversion, so it is aggregates only —
// no email, id or name ever comes back, and no per-user row leaves the service.

/** The window every metric is scoped to, in hours. */
export const FIRST_72H_WINDOW_HOURS = 72

/** Linear-interpolation percentile over an ascending array (null when empty). */
function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  const weight = position - lower
  return sorted[lower] * (1 - weight) + sorted[upper] * weight
}

function round2(value: number | null): number | null {
  return value === null ? null : Math.round(value * 100) / 100
}

export interface First72hDistribution {
  p25: number | null
  median: number | null
  p75: number | null
  mean: number | null
}

/**
 * p25/median/p75/mean of a per-user value.
 *
 * Zeros are included: a cohort member who sent nothing is a real 0 in the
 * distribution, not a missing row. An empty cohort is all-null, never NaN.
 */
export function first72hDistribution(values: number[]): First72hDistribution {
  if (values.length === 0) return { p25: null, median: null, p75: null, mean: null }
  const sorted = [...values].sort((a, b) => a - b)
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  return {
    p25: round2(quantile(sorted, 0.25)),
    median: round2(quantile(sorted, 0.5)),
    p75: round2(quantile(sorted, 0.75)),
    mean: round2(mean),
  }
}

export interface First72hMilestone {
  /** Percentage of the cohort that reached the milestone (0-100). */
  reachedPct: number | null
  /** Median hours from signup to the milestone, over those who reached it. */
  medianHoursToReach: number | null
}

function first72hMilestone(hours: Array<number | null>, users: number): First72hMilestone {
  if (users === 0) return { reachedPct: null, medianHoursToReach: null }
  const reached = hours.filter((value): value is number => value !== null)
  const sorted = [...reached].sort((a, b) => a - b)
  return {
    reachedPct: round2((reached.length / users) * 100),
    medianHoursToReach: round2(quantile(sorted, 0.5)),
  }
}

export interface First72hCohortStats {
  users: number
  metrics: {
    messages: First72hDistribution
    activeDays: First72hDistribution
    projectsCreated: First72hDistribution
    builds: First72hDistribution
    publishes: First72hDistribution
  }
  milestones: {
    firstMessage: First72hMilestone
    firstProject: First72hMilestone
    firstBuild: First72hMilestone
    firstPublish: First72hMilestone
  }
  /** Paid cohort only; null when no paid user has a first-payment timestamp. */
  medianHoursToFirstPayment?: number | null
}

export type First72hCohortName = 'paid' | 'churned' | 'active_free'

export interface First72hCohortsResult {
  period: AnalyticsPeriod
  excludeInternal: boolean
  inactiveDays: number
  windowHours: typeof FIRST_72H_WINDOW_HOURS
  generatedAt: string
  /** Users in the signup window dropped because 72h has not elapsed yet. */
  excludedIncompleteWindow: number
  /** Unpaid users too new to classify and with no recent activity. */
  unclassified: number
  definitions: Record<string, string>
  cohorts: Record<First72hCohortName, First72hCohortStats>
}

/** A user's first-72h behaviour, already reduced to numbers in SQL. */
interface First72hUserRow {
  userId: string
  signupAt: string | Date | null
  isPaid: number | bigint | null
  messages: number | bigint | null
  activeDays: number | bigint | null
  firstMessageAt: string | Date | null
  lastMessageAt: string | Date | null
  projectsCreated: number | bigint | null
  firstProjectAt: string | Date | null
  builds: number | bigint | null
  firstBuildAt: string | Date | null
  publishes: number | bigint | null
  firstPublishAt: string | Date | null
  firstPaidAt: string | Date | null
  firstPreviewSeenAt: string | Date | null
}

/**
 * A timestamp as the driver returned it.
 *
 * Postgres hands back a `Date`; SQLite (desktop) stores and returns DateTimes
 * as ISO-8601 text. Both parse to the same instant, so the arithmetic below
 * stays engine-agnostic.
 */
function asDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export interface First72hCohortOptions {
  excludeInternal?: boolean
  inactiveDays?: number
  asOf?: Date
}

/**
 * `GET /analytics/first-72h-cohorts` — what paying, churned and active-free
 * signups did inside `[signup, signup + 72h)`.
 *
 * Every metric is aggregated per user in one statement (portable: the only
 * dialect-specific piece is `secondsBetween`/`floorDays` on the shared
 * {@link SqlDialect}), then the percentiles are computed here over those rows.
 * Only users whose 72h window has fully elapsed are classified; the rest are
 * reported in `excludedIncompleteWindow`.
 */
export async function getFirst72hCohorts(
  period: AnalyticsPeriod = '90d',
  options: First72hCohortOptions = {},
): Promise<First72hCohortsResult> {
  const excludeInternal = options.excludeInternal ?? true
  const inactiveDays = options.inactiveDays ?? 14
  const asOf = options.asOf ?? new Date()
  const since = periodStartAsOf(period, asOf)
  const internalFilter = excludeInternal ? `AND ${realUserEmailNotLike('u')}` : ''
  const windowSeconds = FIRST_72H_WINDOW_HOURS * 3600
  const inactiveSeconds = inactiveDays * 24 * 3600

  const d = sqlDialect()

  const sql = `
    WITH real_users AS (
      SELECT u."id", u."createdAt", u."firstPreviewSeenAt"
      FROM "users" u
      WHERE u."createdAt" >= ${d.bind(since)} AND u."createdAt" < ${d.bind(asOf)} ${internalFilter}
    ),
    typed_messages AS (
      ${typedUserMessageRows()}
    ),
    msgs_in_window AS (
      SELECT tm."userId",
             COUNT(*) AS "messages",
             MIN(tm."createdAt") AS "firstMessageAt",
             COUNT(DISTINCT ${d.floorDays('tm."createdAt"', 'ru."createdAt"')}) AS "activeDays"
      FROM typed_messages tm
      JOIN real_users ru ON ru."id" = tm."userId"
      WHERE ${d.secondsBetween('tm."createdAt"', 'ru."createdAt"')} >= 0
        AND ${d.secondsBetween('tm."createdAt"', 'ru."createdAt"')} < ${d.bind(windowSeconds)}
      GROUP BY tm."userId"
    ),
    user_activity AS (
      -- Any typed message after signup, not just inside the 72h window: churn
      -- is "has not been active in the last inactiveDays".
      SELECT tm."userId", MAX(tm."createdAt") AS "lastMessageAt"
      FROM typed_messages tm
      JOIN real_users ru ON ru."id" = tm."userId"
      WHERE ${d.secondsBetween('tm."createdAt"', 'ru."createdAt"')} >= 0
      GROUP BY tm."userId"
    ),
    paid_users AS (
      -- A paying owner, not a teammate they invited and not a trial that never
      -- charged. firstPaidAt is authoritative; status covers rows written
      -- before that column existed.
      SELECT m."userId" AS "userId", MIN(s."firstPaidAt") AS "firstPaidAt"
      FROM "members" m
      JOIN "subscriptions" s ON s."workspaceId" = m."workspaceId"
      WHERE m."role" = 'owner'
        AND (s."firstPaidAt" IS NOT NULL OR s."status" IN ('active', 'past_due'))
      GROUP BY m."userId"
    ),
    user_projects AS (
      SELECT p."createdBy" AS "userId",
             COUNT(*) AS "projectsCreated",
             MIN(p."createdAt") AS "firstProjectAt"
      FROM "projects" p
      JOIN real_users ru ON ru."id" = p."createdBy"
      WHERE ${d.secondsBetween('p."createdAt"', 'ru."createdAt"')} >= 0
        AND ${d.secondsBetween('p."createdAt"', 'ru."createdAt"')} < ${d.bind(windowSeconds)}
      GROUP BY p."createdBy"
    ),
    checkpoints_in_window AS (
      SELECT p."createdBy" AS "userId",
             c."id" AS "id",
             c."projectId" AS "projectId",
             c."createdAt" AS "createdAt",
             c."commitMessage" AS "commitMessage",
             c."isAutomatic" AS "isAutomatic",
             c."filesChanged" AS "filesChanged"
      FROM "project_checkpoints" c
      JOIN "projects" p ON p."id" = c."projectId"
      JOIN real_users ru ON ru."id" = p."createdBy"
      WHERE ${d.secondsBetween('c."createdAt"', 'ru."createdAt"')} >= 0
        AND ${d.secondsBetween('c."createdAt"', 'ru."createdAt"')} < ${d.bind(windowSeconds)}
    ),
    build_checkpoints AS (
      -- A build is an automatic checkpoint that changed files. The seed commit
      -- every project starts from and the publish markers are not builds.
      SELECT cp."userId", cp."createdAt"
      FROM checkpoints_in_window cp
      WHERE cp."isAutomatic" = TRUE
        AND cp."filesChanged" > 0
        AND cp."commitMessage" NOT LIKE 'Published %'
        AND EXISTS (
          SELECT 1 FROM "project_checkpoints" earlier
          WHERE earlier."projectId" = cp."projectId"
            AND (earlier."createdAt" < cp."createdAt"
              OR (earlier."createdAt" = cp."createdAt" AND earlier."id" < cp."id"))
        )
    ),
    user_builds AS (
      SELECT "userId", COUNT(*) AS "builds", MIN("createdAt") AS "firstBuildAt"
      FROM build_checkpoints
      GROUP BY "userId"
    ),
    user_publishes AS (
      SELECT "userId", COUNT(*) AS "publishes", MIN("createdAt") AS "firstPublishAt"
      FROM checkpoints_in_window
      WHERE "commitMessage" LIKE 'Published %'
      GROUP BY "userId"
    ),
    published_at_events AS (
      -- projects.publishedAt is overwritten by every republish, so it is only
      -- a lower bound — it still catches a first publish whose checkpoint row
      -- was never written (best-effort in the publish pipeline).
      SELECT p."createdBy" AS "userId", p."publishedAt" AS "at"
      FROM "projects" p
      JOIN real_users ru ON ru."id" = p."createdBy"
      WHERE p."publishedAt" IS NOT NULL
        AND ${d.secondsBetween('p."publishedAt"', 'ru."createdAt"')} >= 0
        AND ${d.secondsBetween('p."publishedAt"', 'ru."createdAt"')} < ${d.bind(windowSeconds)}
    ),
    first_publish AS (
      SELECT "userId", MIN("at") AS "at"
      FROM (
        SELECT "userId", "firstPublishAt" AS "at" FROM user_publishes
        UNION ALL
        SELECT "userId", "at" FROM published_at_events
      ) publish_events
      GROUP BY "userId"
    )
    SELECT
      ru."id" AS "userId",
      ru."createdAt" AS "signupAt",
      CASE WHEN paid."userId" IS NULL THEN 0 ELSE 1 END AS "isPaid",
      mi."messages" AS "messages",
      mi."activeDays" AS "activeDays",
      mi."firstMessageAt" AS "firstMessageAt",
      ua."lastMessageAt" AS "lastMessageAt",
      up."projectsCreated" AS "projectsCreated",
      up."firstProjectAt" AS "firstProjectAt",
      ub."builds" AS "builds",
      ub."firstBuildAt" AS "firstBuildAt",
      pub."publishes" AS "publishes",
      fp."at" AS "firstPublishAt",
      paid."firstPaidAt" AS "firstPaidAt",
      ru."firstPreviewSeenAt" AS "firstPreviewSeenAt"
    FROM real_users ru
    LEFT JOIN msgs_in_window mi ON mi."userId" = ru."id"
    LEFT JOIN user_activity ua ON ua."userId" = ru."id"
    LEFT JOIN paid_users paid ON paid."userId" = ru."id"
    LEFT JOIN user_projects up ON up."userId" = ru."id"
    LEFT JOIN user_builds ub ON ub."userId" = ru."id"
    LEFT JOIN user_publishes pub ON pub."userId" = ru."id"
    LEFT JOIN first_publish fp ON fp."userId" = ru."id"
  `

  const rows = await prisma.$queryRawUnsafe<First72hUserRow[]>(sql, ...d.params)

  const withinWindow = (value: number | null): number | null =>
    value !== null && value >= 0 && value < FIRST_72H_WINDOW_HOURS ? value : null

  interface ClassifiedUser {
    messages: number
    activeDays: number
    projectsCreated: number
    builds: number
    publishes: number
    firstMessageHours: number | null
    firstProjectHours: number | null
    firstBuildHours: number | null
    firstPublishHours: number | null
    firstPaymentHours: number | null
  }

  const buckets: Record<First72hCohortName, ClassifiedUser[]> = {
    paid: [],
    churned: [],
    active_free: [],
  }
  let excludedIncompleteWindow = 0
  let unclassified = 0

  for (const row of rows) {
    const signupAt = asDateOrNull(row.signupAt)
    if (!signupAt) continue
    const secondsSinceSignup = (asOf.getTime() - signupAt.getTime()) / 1000
    // A user whose 72h window has not closed cannot be measured or classified.
    if (secondsSinceSignup < windowSeconds) {
      excludedIncompleteWindow += 1
      continue
    }

    const isPaid = toNum(row.isPaid) === 1
    const lastActivityAt = asDateOrNull(row.lastMessageAt)
    const activeRecently =
      lastActivityAt !== null && lastActivityAt.getTime() >= asOf.getTime() - inactiveSeconds * 1000

    let cohort: First72hCohortName | 'unclassified'
    if (isPaid) cohort = 'paid'
    else if (activeRecently) cohort = 'active_free'
    else if (secondsSinceSignup >= inactiveSeconds) cohort = 'churned'
    else cohort = 'unclassified'

    if (cohort === 'unclassified') {
      unclassified += 1
      continue
    }

    /** Hours from signup to `value`, or null when the event never happened. */
    const hoursSinceSignup = (value: unknown): number | null => {
      const at = asDateOrNull(value)
      return at === null ? null : (at.getTime() - signupAt.getTime()) / 3_600_000
    }

    const buildHours = withinWindow(hoursSinceSignup(row.firstBuildAt))
    const previewHours = withinWindow(hoursSinceSignup(row.firstPreviewSeenAt))
    const firstBuildHours =
      buildHours === null
        ? previewHours
        : previewHours === null
          ? buildHours
          : Math.min(buildHours, previewHours)

    buckets[cohort].push({
      messages: toNum(row.messages),
      activeDays: toNum(row.activeDays),
      projectsCreated: toNum(row.projectsCreated),
      builds: toNum(row.builds),
      publishes: toNum(row.publishes),
      firstMessageHours: withinWindow(hoursSinceSignup(row.firstMessageAt)),
      firstProjectHours: withinWindow(hoursSinceSignup(row.firstProjectAt)),
      firstBuildHours,
      firstPublishHours: withinWindow(hoursSinceSignup(row.firstPublishAt)),
      firstPaymentHours: hoursSinceSignup(row.firstPaidAt),
    })
  }

  const statsFor = (members: ClassifiedUser[]): First72hCohortStats => {
    const users = members.length
    const metric = (pick: (user: ClassifiedUser) => number) =>
      first72hDistribution(members.map(pick))
    return {
      users,
      metrics: {
        messages: metric((user) => user.messages),
        activeDays: metric((user) => user.activeDays),
        projectsCreated: metric((user) => user.projectsCreated),
        builds: metric((user) => user.builds),
        publishes: metric((user) => user.publishes),
      },
      milestones: {
        firstMessage: first72hMilestone(members.map((user) => user.firstMessageHours), users),
        firstProject: first72hMilestone(members.map((user) => user.firstProjectHours), users),
        firstBuild: first72hMilestone(members.map((user) => user.firstBuildHours), users),
        firstPublish: first72hMilestone(members.map((user) => user.firstPublishHours), users),
      },
    }
  }

  const paidStats = statsFor(buckets.paid)
  const paidHours = buckets.paid
    .map((user) => user.firstPaymentHours)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b)
  paidStats.medianHoursToFirstPayment = round2(quantile(paidHours, 0.5))

  return {
    period,
    excludeInternal,
    inactiveDays,
    windowHours: FIRST_72H_WINDOW_HOURS,
    generatedAt: asOf.toISOString(),
    excludedIncompleteWindow,
    unclassified,
    definitions: {
      paid: 'Owner of a workspace whose subscription has paid at least once (firstPaidAt set) or is active/past_due; invited teammates and never-charged trials do not count.',
      churned: 'Not paid, signed up at least inactiveDays ago, and has not typed a message in the last inactiveDays.',
      active_free: 'Not paid and has typed a message in the last inactiveDays.',
      messages: 'Messages the person typed themselves, across both chat surfaces; agent, system and project_call messages are excluded (same definition as the signup funnel).',
      builds: 'Automatic file-changing checkpoints on projects they created; publish checkpoints and each project\'s first (seed) checkpoint are excluded.',
      publishes: 'Publish checkpoints on projects they created; the firstPublish milestone also counts projects.publishedAt.',
    },
    cohorts: {
      paid: paidStats,
      churned: statsFor(buckets.churned),
      active_free: statsFor(buckets.active_free),
    },
  }
}

// ============================================================================
// User Activity Table
// ============================================================================

export interface UserActivity {
  id: string
  name: string | null
  email: string
  sourceTag: string | null
  signupAt: string
  lastActiveAt: string | null
  projects: number
  messages: number
  sessions: number
  toolCalls: number
  spendUsd: number
}

export async function getUserActivityTable(
  period: AnalyticsPeriod = '30d',
  options: { page?: number; limit?: number; sort?: string; excludeInternal?: boolean; asOf?: Date } = {}
): Promise<{ users: UserActivity[]; total: number; page: number; limit: number }> {
  const since = periodStartAsOf(period, options.asOf)
  const page = options.page ?? 1
  const limit = Math.min(options.limit ?? 20, 100)
  const excludeInternal = options.excludeInternal ?? true

  const userWhere: Prisma.UserWhereInput = {
    createdAt: { gte: since, ...(options.asOf ? { lt: options.asOf } : {}) },
    ...(excludeInternal ? realUserWhere() : {}),
  }

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where: userWhere,
      select: {
        id: true,
        name: true,
        email: true,
        createdAt: true,
        signupAttribution: { select: { sourceTag: true } },
        sessions: {
          select: { updatedAt: true },
          orderBy: { updatedAt: 'desc' },
          take: 1,
        },
        _count: {
          select: {
            members: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.user.count({ where: userWhere }),
  ])

  const userIds = users.map(u => u.id)

  const [projectCounts, messageCounts, sessionCounts, toolCallCounts, usdSums] =
    await Promise.all([
      prisma.project.groupBy({
        by: ['createdBy'],
        where: { createdBy: { in: userIds } },
        _count: true,
      }),
      isSqlite
        ? prisma.$queryRawUnsafe<{ userId: string; count: number }[]>(`
            SELECT p."createdBy" AS "userId", CAST(COUNT(cm."id") AS INTEGER) AS "count"
            FROM "chat_messages" cm
            JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
            JOIN "projects" p ON p."id" = cs."contextId"
            WHERE cm."role" = 'user' AND cm."agent" = 'technical' AND p."createdBy" IN (${userIds.map(() => '?').join(',')})
            GROUP BY p."createdBy"
          `, ...userIds)
        : prisma.$queryRawUnsafe<{ userId: string; count: number }[]>(`
            SELECT p."createdBy" AS "userId", COUNT(cm."id")::int AS "count"
            FROM "chat_messages" cm
            JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
            JOIN "projects" p ON p."id" = cs."contextId"
            WHERE cm."role" = 'user' AND cm."agent" = 'technical' AND p."createdBy" = ANY($1::text[])
            GROUP BY p."createdBy"
          `, userIds),
      isSqlite
        ? prisma.$queryRawUnsafe<{ userId: string; count: number }[]>(`
            SELECT p."createdBy" AS "userId", CAST(COUNT(DISTINCT cs."id") AS INTEGER) AS "count"
            FROM "chat_sessions" cs
            JOIN "projects" p ON p."id" = cs."contextId"
            WHERE p."createdBy" IN (${userIds.map(() => '?').join(',')})
            GROUP BY p."createdBy"
          `, ...userIds)
        : prisma.$queryRawUnsafe<{ userId: string; count: number }[]>(`
            SELECT p."createdBy" AS "userId", COUNT(DISTINCT cs."id")::int AS "count"
            FROM "chat_sessions" cs
            JOIN "projects" p ON p."id" = cs."contextId"
            WHERE p."createdBy" = ANY($1::text[])
            GROUP BY p."createdBy"
          `, userIds),
      isSqlite
        ? prisma.$queryRawUnsafe<{ userId: string; count: number }[]>(`
            SELECT p."createdBy" AS "userId", CAST(COUNT(tcl."id") AS INTEGER) AS "count"
            FROM "tool_call_logs" tcl
            JOIN "chat_sessions" cs ON cs."id" = tcl."chatSessionId"
            JOIN "projects" p ON p."id" = cs."contextId"
            WHERE p."createdBy" IN (${userIds.map(() => '?').join(',')})
            GROUP BY p."createdBy"
          `, ...userIds)
        : prisma.$queryRawUnsafe<{ userId: string; count: number }[]>(`
            SELECT p."createdBy" AS "userId", COUNT(tcl."id")::int AS "count"
            FROM "tool_call_logs" tcl
            JOIN "chat_sessions" cs ON cs."id" = tcl."chatSessionId"
            JOIN "projects" p ON p."id" = cs."contextId"
            WHERE p."createdBy" = ANY($1::text[])
            GROUP BY p."createdBy"
          `, userIds),
      prisma.usageEvent.groupBy({
        by: ['memberId'],
        where: { memberId: { in: userIds } },
        _sum: { billedUsd: true },
      }),
    ])

  const projectMap = new Map(projectCounts.map(r => [r.createdBy!, toNum(r._count)]))
  const messageMap = new Map(messageCounts.map(r => [r.userId, toNum(r.count)]))
  const sessionMap = new Map(sessionCounts.map(r => [r.userId, toNum(r.count)]))
  const toolCallMap = new Map(toolCallCounts.map(r => [r.userId, toNum(r.count)]))
  const usdMap = new Map(usdSums.map(r => [r.memberId, Number(r._sum.billedUsd ?? 0)]))

  const result: UserActivity[] = users.map(u => ({
    id: u.id,
    name: u.name,
    email: u.email,
    sourceTag: (u as any).signupAttribution?.sourceTag ?? null,
    signupAt: u.createdAt.toISOString(),
    lastActiveAt: u.sessions[0]?.updatedAt?.toISOString() ?? null,
    projects: projectMap.get(u.id) ?? 0,
    messages: messageMap.get(u.id) ?? 0,
    sessions: sessionMap.get(u.id) ?? 0,
    toolCalls: toolCallMap.get(u.id) ?? 0,
    spendUsd: usdMap.get(u.id) ?? 0,
  }))

  return { users: result, total, page, limit }
}

// ============================================================================
// Digest totals
// ============================================================================

export interface DigestTotals {
  /** Distinct real users who sent at least one message in the period. */
  activeUsers: number
  totalMessages: number
  totalSessions: number
  totalToolCalls: number
  totalSpendUsd: number
}

/**
 * Platform totals for the daily digest, computed with aggregate queries over
 * the whole period.
 *
 * The digest used to derive these from `getUserActivityTable(..., { limit: 100 })`
 * and read `activeUsers` off that table's `total` — which is the number of
 * *sign-ups* in the window, not users who did anything, and the sums stopped at
 * the first 100 rows. Both made the digest understate a busy day and describe a
 * quiet one as busy. Internal accounts are excluded here as everywhere else, by
 * joining `users` and reusing {@link realUserEmailNotLike}.
 */
export async function getDigestTotals(options: {
  period?: AnalyticsPeriod
  asOf?: Date
} = {}): Promise<DigestTotals> {
  const period = options.period ?? '30d'
  const since = periodStartAsOf(period, options.asOf)
  const until = options.asOf ?? new Date()
  const userFilter = realUserEmailNotLike()

  const [messageRows, sessionRows, toolCallRows, spendRows] = await Promise.all([
    isSqlite
      ? prisma.$queryRawUnsafe<{ activeUsers: number; messages: number }[]>(
          `
          SELECT CAST(COUNT(DISTINCT p."createdBy") AS INTEGER) AS "activeUsers",
                 CAST(COUNT(cm."id") AS INTEGER) AS "messages"
          FROM "chat_messages" cm
          JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
          JOIN "projects" p ON p."id" = cs."contextId"
          JOIN "users" u ON u."id" = p."createdBy"
          WHERE cm."role" = 'user' AND cm."agent" = 'technical'
            AND cm."createdAt" >= ? AND ${userFilter}
        `,
          since,
        )
      : prisma.$queryRawUnsafe<{ activeUsers: number; messages: number }[]>(
          `
          SELECT COUNT(DISTINCT p."createdBy")::int AS "activeUsers",
                 COUNT(cm."id")::int AS "messages"
          FROM "chat_messages" cm
          JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
          JOIN "projects" p ON p."id" = cs."contextId"
          JOIN "users" u ON u."id" = p."createdBy"
          WHERE cm."role" = 'user' AND cm."agent" = 'technical'
            AND cm."createdAt" >= $1 AND cm."createdAt" < $2 AND ${userFilter}
        `,
          since,
          until,
        ),
    isSqlite
      ? prisma.$queryRawUnsafe<{ count: number }[]>(
          `
          SELECT CAST(COUNT(DISTINCT cs."id") AS INTEGER) AS "count"
          FROM "chat_sessions" cs
          JOIN "projects" p ON p."id" = cs."contextId"
          JOIN "users" u ON u."id" = p."createdBy"
          WHERE cs."createdAt" >= ? AND ${userFilter}
        `,
          since,
        )
      : prisma.$queryRawUnsafe<{ count: number }[]>(
          `
          SELECT COUNT(DISTINCT cs."id")::int AS "count"
          FROM "chat_sessions" cs
          JOIN "projects" p ON p."id" = cs."contextId"
          JOIN "users" u ON u."id" = p."createdBy"
          WHERE cs."createdAt" >= $1 AND ${userFilter}
        `,
          since,
        ),
    isSqlite
      ? prisma.$queryRawUnsafe<{ count: number }[]>(
          `
          SELECT CAST(COUNT(tcl."id") AS INTEGER) AS "count"
          FROM "tool_call_logs" tcl
          JOIN "chat_sessions" cs ON cs."id" = tcl."chatSessionId"
          JOIN "projects" p ON p."id" = cs."contextId"
          JOIN "users" u ON u."id" = p."createdBy"
          WHERE tcl."createdAt" >= ? AND ${userFilter}
        `,
          since,
        )
      : prisma.$queryRawUnsafe<{ count: number }[]>(
          `
          SELECT COUNT(tcl."id")::int AS "count"
          FROM "tool_call_logs" tcl
          JOIN "chat_sessions" cs ON cs."id" = tcl."chatSessionId"
          JOIN "projects" p ON p."id" = cs."contextId"
          JOIN "users" u ON u."id" = p."createdBy"
          WHERE tcl."createdAt" >= $1 AND ${userFilter}
        `,
          since,
        ),
    // Spend is attributed to a member, not a project, so join on that instead.
    isSqlite
      ? prisma.$queryRawUnsafe<{ usd: number }[]>(
          `
          SELECT COALESCE(SUM(ue."billedUsd"), 0) AS "usd"
          FROM "usage_events" ue
          JOIN "users" u ON u."id" = ue."memberId"
          WHERE ue."createdAt" >= ? AND ${userFilter}
        `,
          since,
        )
      : prisma.$queryRawUnsafe<{ usd: number }[]>(
          `
          SELECT COALESCE(SUM(ue."billedUsd"), 0)::float8 AS "usd"
          FROM "usage_events" ue
          JOIN "users" u ON u."id" = ue."memberId"
          WHERE ue."createdAt" >= $1 AND ${userFilter}
        `,
          since,
        ),
  ])

  return {
    activeUsers: toNum(messageRows[0]?.activeUsers),
    totalMessages: toNum(messageRows[0]?.messages),
    totalSessions: toNum(sessionRows[0]?.count),
    totalToolCalls: toNum(toolCallRows[0]?.count),
    totalSpendUsd: Number(spendRows[0]?.usd ?? 0),
  }
}

// ============================================================================
// Tool Call Analytics
// ============================================================================

export interface ToolCallStat {
  toolName: string
  total: number
  errors: number
  successRate: number
  avgDurationMs: number
}

export interface ToolCallAnalyticsResult {
  tools: ToolCallStat[]
  totals: { totalCalls: number; totalErrors: number; successRate: number }
  daily: { date: string; calls: number; errors: number; successRate: number }[]
  total: number
  page: number
  limit: number
}

/**
 * Decide whether a tool call failed. Going forward the writer records
 * `status: 'error'` directly; for historical rows (always written as
 * 'complete') we fall back to inspecting the stored `result` JSON for common
 * error markers.
 */
/**
 * The `toolCallFailed` rule, as a SQL predicate (SHO-311).
 *
 * Selecting `result` for every tool call in the window was the single largest
 * read on the platform — 610k rows, ~754 MB, to count errors — so the rule the
 * old JS function applied row by row now runs inside the aggregate and `result`
 * never leaves the database. Every branch is preserved:
 *
 *   status = 'error'  ·  success === false  ·  isError === true
 *   error present and not false  ·  state.toLowerCase() === 'error'
 *   text starts with the word "error"  ·  a JSON-string result that does
 */
function toolCallFailedSql(d: SqlDialect, column = 'tc."result"'): string {
  return `(CASE`
    + ` WHEN tc."status" = 'error' THEN 1`
    + ` WHEN ${d.jsonFalse(column, 'success')} = 1 THEN 1`
    + ` WHEN ${d.jsonTrue(column, 'isError')} = 1 THEN 1`
    + ` WHEN ${d.jsonPresentNotFalse(column, 'error')} = 1 THEN 1`
    + ` WHEN ${d.jsonTextIsError(column, 'state')} = 1 THEN 1`
    + ` WHEN ${d.jsonTextStartsWithError(column, 'text')} = 1 THEN 1`
    + ` WHEN ${d.jsonStringStartsWithError(column)} = 1 THEN 1`
    + ` ELSE 0 END)`
}

/**
 * Tool-call usage and success-rate analytics. Per-tool counts + success rate,
 * overall totals, and a zero-filled daily {calls, errors, successRate} series.
 * Scope-aware through the shared workspace session scope (SHO-598).
 */
export async function getToolCallAnalytics(
  scope: AnalyticsScope = {},
  period: AnalyticsPeriod = '30d',
  options: { excludeInternal?: boolean; page?: number; limit?: number } = {},
): Promise<ToolCallAnalyticsResult> {
  const { from, to } = periodToWindow(period)
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(Math.max(1, options.limit ?? 10), 100)

  const internal = options.excludeInternal ? await getInternalUserIds() : null

  // The project join is only there for `excludeInternal`, which reads the
  // project's owner: joining it always would hand the planner a join it cannot
  // use (SHO-598). The session join stays — every row must still reach a
  // session to be in scope at all.
  const fromFor = (withProject: boolean) => `FROM "tool_call_logs" tc`
    + ' JOIN "chat_sessions" cs ON cs."id" = tc."chatSessionId"'
    + (withProject ? ' LEFT JOIN "projects" pj ON pj."id" = cs."contextId"' : '')
  // Same session scope as `countToolCalls`: a session belongs to a workspace
  // directly or through its project, and the ids come from one indexed
  // subquery instead of a post-join `OR` (SHO-140, SHO-598). No `status` filter
  // here — an error row is a call the page counts *and* classifies.
  const conditionsFor = (d: SqlDialect, windowFrom: Date, windowTo: Date) => {
    const conditions = [
      `tc."createdAt" >= ${d.bind(windowFrom)}`,
      `tc."createdAt" < ${d.bind(windowTo)}`,
    ]
    if (scope.userId) conditions.push(`tc."userId" = ${d.bind(scope.userId)}`)
    if (scope.projectId) conditions.push(`cs."contextId" = ${d.bind(scope.projectId)}`)
    else if (scope.workspaceId) {
      conditions.push(`tc."chatSessionId" IN ${workspaceSessionIdsSql(d, [scope.workspaceId])}`)
    }
    if (internal && internal.size > 0) {
      conditions.push(`(pj."createdBy" IS NULL OR pj."createdBy" NOT IN (${[...internal].map((id) => d.bind(id)).join(', ')}))`)
    }
    return conditions
  }
  const from_ = fromFor(!!internal && internal.size > 0)

  // One pass over the window, grouped by (day, tool). Classifying a call reads
  // its `result` JSON, which is the expensive part of every row, so the totals,
  // the tool table and the daily series are all folded from this one result
  // instead of three scans that each re-read every row. A month is ~1M rows in
  // production; the grouped result is days × tools (a few thousand). Settled
  // days come from the day cache, so only the open edges are scanned.
  const cells = await withClosedDayCache(
    dayCacheKey('tool-calls:v1', { ...scope, internal: internal ? [...internal].sort().join(',') : null }),
    { from, to },
    (windowFrom, windowTo) => {
      const d = sqlDialect()
      return prisma.$queryRawUnsafe<any[]>(
        `SELECT ${d.day('tc."createdAt"')} AS "day", tc."toolName" AS "toolName", COUNT(*) AS "calls",`
          + ` COALESCE(SUM(${toolCallFailedSql(d)}), 0) AS "errors",`
          + ' COALESCE(SUM(tc."duration"), 0) AS "durationSum",'
          + ' COUNT(tc."duration") AS "durationCount"'
          + ` ${from_} WHERE ${conditionsFor(d, windowFrom, windowTo).join(' AND ')} GROUP BY 1, 2`,
        ...d.params,
      )
    },
    (row) => asDay(row.day),
  )

  const perTool = new Map<string, { total: number; errors: number; durationSum: number; durationCount: number }>()
  const perDay = new Map<string, { calls: number; errors: number }>()
  let totalCalls = 0
  let totalErrors = 0
  for (const row of cells) {
    const calls = toNum(row.calls)
    const errors = toNum(row.errors)
    totalCalls += calls
    totalErrors += errors

    const name = String(row.toolName)
    const tool = perTool.get(name) ?? { total: 0, errors: 0, durationSum: 0, durationCount: 0 }
    tool.total += calls
    tool.errors += errors
    tool.durationSum += toNum(row.durationSum)
    tool.durationCount += toNum(row.durationCount)
    perTool.set(name, tool)

    const day = asDay(row.day)
    const bucket = perDay.get(day) ?? { calls: 0, errors: 0 }
    bucket.calls += calls
    bucket.errors += errors
    perDay.set(day, bucket)
  }

  // Ranked by call count, ties by name — the order the paged SQL used to apply.
  const ranked = [...perTool.entries()].sort(
    ([nameA, a], [nameB, b]) => b.total - a.total || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0),
  )
  const tools: ToolCallStat[] = ranked.slice((page - 1) * limit, page * limit).map(([toolName, t]) => ({
    toolName,
    total: t.total,
    errors: t.errors,
    successRate: t.total > 0 ? ((t.total - t.errors) / t.total) * 100 : 100,
    avgDurationMs: t.durationCount > 0 ? Math.round(t.durationSum / t.durationCount) : 0,
  }))

  const daily: { date: string; calls: number; errors: number; successRate: number }[] = []
  const cursor = new Date(from)
  cursor.setUTCHours(0, 0, 0, 0)
  const last = new Date(to)
  last.setUTCHours(0, 0, 0, 0)
  while (cursor <= last) {
    const key = isoDay(cursor)
    const d = perDay.get(key)
    const calls = d?.calls ?? 0
    const errors = d?.errors ?? 0
    daily.push({
      date: key,
      calls,
      errors,
      successRate: calls > 0 ? ((calls - errors) / calls) * 100 : 100,
    })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }

  return {
    tools,
    totals: {
      totalCalls,
      totalErrors,
      successRate: totalCalls > 0 ? ((totalCalls - totalErrors) / totalCalls) * 100 : 100,
    },
    daily,
    total: perTool.size,
    page,
    limit,
  }
}

// ============================================================================
// Workspace Activity Table
// ============================================================================

export interface WorkspaceActivity {
  workspaceId: string
  name: string
  projects: number
  members: number
  messages: number
  toolCalls: number
  spendUsd: number
  /** Part of `spendUsd` from model calls made with a Shogo API key and no project (desktop, CLI, API). */
  apiSpendUsd: number
}

/**
 * Per-workspace activity table ranked by period spend and paginated. Heavy
 * per-workspace joins (messages, tool calls) only run for the current page.
 */
export async function getWorkspaceActivityTable(
  period: AnalyticsPeriod = '30d',
  options: { page?: number; limit?: number; excludeInternal?: boolean } = {},
): Promise<{ workspaces: WorkspaceActivity[]; total: number; page: number; limit: number }> {
  const since = periodToDate(period)
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(Math.max(1, options.limit ?? 20), 100)
  const excludeInternal = options.excludeInternal ?? true

  let workspaces = await prisma.workspace.findMany({ select: { id: true, name: true } })

  if (excludeInternal) {
    const internal = await getInternalUserIds()
    // One `SELECT DISTINCT` instead of every membership row in the platform
    // (SHO-311): the filter only needs the set of workspaces that have a
    // non-internal member.
    const d = sqlDialect()
    const conditions = ['t.\"workspaceId\" IS NOT NULL']
    if (internal.size > 0) {
      conditions.push(`t.\"userId\" NOT IN (${[...internal].map((id) => d.bind(id)).join(', ')})`)
    }
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT DISTINCT t.\"workspaceId\" AS \"workspaceId\" FROM \"members\" t WHERE ${conditions.join(' AND ')}`,
      ...d.params,
    )
    const realWs = new Set(rows.map((row) => String(row.workspaceId)))
    workspaces = workspaces.filter((w) => realWs.has(w.id))
  }

  // Spend over the period is the ranking key.
  const spendRows = await prisma.usageEvent.groupBy({
    by: ['workspaceId'],
    where: { createdAt: { gte: since } },
    _sum: { billedUsd: true },
  })
  const spendMap = new Map(spendRows.map((r) => [r.workspaceId, r._sum.billedUsd ?? 0]))

  const ranked = workspaces
    .map((w) => ({ id: w.id, name: w.name, spendUsd: spendMap.get(w.id) ?? 0 }))
    .sort((a, b) => b.spendUsd - a.spendUsd)

  const total = ranked.length
  const pageRows = ranked.slice((page - 1) * limit, (page - 1) * limit + limit)
  const ids = pageRows.map((w) => w.id)

  if (ids.length === 0) {
    return { workspaces: [], total, page, limit }
  }

  // A chat belongs to a workspace through its project (`contextId`) or, for a
  // workspace-context chat (companion, workspace agent), directly through
  // `chat_sessions.workspaceId` with no `contextId`. Counting only the project
  // join showed 0 messages for workspaces whose chats are all workspace chats.
  // Two index-friendly branches (project → sessions, workspace → sessions)
  // summed per workspace, rather than a COALESCE no index can serve.
  const perWorkspaceCount = (table: string, sessionFk: string, extraWhere: string) => {
    const inIds = isSqlite ? `IN (${ids.map(() => '?').join(',')})` : '= ANY($2::text[])'
    const since$ = isSqlite ? '?' : '$1'
    const count = isSqlite ? 'CAST(COUNT(t."id") AS INTEGER)' : 'COUNT(t."id")::int'
    const sql = `
      SELECT x."wid" AS "wid", ${isSqlite ? 'CAST(SUM(x."n") AS INTEGER)' : 'SUM(x."n")::int'} AS "count" FROM (
        SELECT p."workspaceId" AS "wid", ${count} AS "n"
        FROM "${table}" t
        JOIN "chat_sessions" cs ON cs."id" = t."${sessionFk}"
        JOIN "projects" p ON p."id" = cs."contextId"
        WHERE ${extraWhere} t."createdAt" >= ${since$} AND p."workspaceId" ${inIds}
        GROUP BY p."workspaceId"
        UNION ALL
        SELECT cs."workspaceId" AS "wid", ${count} AS "n"
        FROM "${table}" t
        JOIN "chat_sessions" cs ON cs."id" = t."${sessionFk}"
        WHERE ${extraWhere} t."createdAt" >= ${since$} AND cs."contextId" IS NULL AND cs."workspaceId" ${inIds}
        GROUP BY cs."workspaceId"
      ) x
      GROUP BY x."wid"
    `
    return isSqlite
      ? prisma.$queryRawUnsafe<{ wid: string; count: number }[]>(sql, since, ...ids, since, ...ids)
      : prisma.$queryRawUnsafe<{ wid: string; count: number }[]>(sql, since, ids)
  }
  const [projectCounts, memberCounts, messageRows, toolRows, apiSpendRows] = await Promise.all([
    prisma.project.groupBy({ by: ['workspaceId'], where: { workspaceId: { in: ids } }, _count: true }),
    prisma.member.groupBy({ by: ['workspaceId'], where: { workspaceId: { in: ids }, projectId: null }, _count: true }),
    perWorkspaceCount('chat_messages', 'sessionId', `t."role" = 'user' AND t."agent" = 'technical' AND`),
    perWorkspaceCount('tool_call_logs', 'chatSessionId', ''),
    // Model calls billed with no project: a Shogo API key (the desktop app's
    // "Shogo Local" key, the CLI, the OpenAI-compatible API). Their messages
    // live on the caller's machine, so this explains spend with few messages.
    prisma.usageEvent.groupBy({
      by: ['workspaceId'],
      where: { workspaceId: { in: ids }, projectId: null, actionType: 'ai_proxy_completion', createdAt: { gte: since } },
      _sum: { billedUsd: true },
    }),
  ])

  const projectMap = new Map(projectCounts.map((r) => [r.workspaceId!, toNum(r._count)]))
  const memberMap = new Map(memberCounts.map((r) => [r.workspaceId!, toNum(r._count)]))
  const messageMap = new Map(messageRows.map((r) => [r.wid, toNum(r.count)]))
  const toolMap = new Map(toolRows.map((r) => [r.wid, toNum(r.count)]))
  const apiSpendMap = new Map(apiSpendRows.map((r) => [r.workspaceId, toNum(r._sum.billedUsd)]))

  const result: WorkspaceActivity[] = pageRows.map((w) => ({
    workspaceId: w.id,
    name: w.name,
    projects: projectMap.get(w.id) ?? 0,
    members: memberMap.get(w.id) ?? 0,
    messages: messageMap.get(w.id) ?? 0,
    toolCalls: toolMap.get(w.id) ?? 0,
    spendUsd: w.spendUsd,
    apiSpendUsd: apiSpendMap.get(w.id) ?? 0,
  }))

  return { workspaces: result, total, page, limit }
}

// ============================================================================
// Template Engagement
// ============================================================================

export interface TemplateStats {
  templateId: string
  projects: number
  avgMessages: number
  totalToolCalls: number
  engagementRate: number
}

export async function getTemplateEngagement(
  excludeInternal = true
): Promise<{ templates: TemplateStats[] }> {
  const filter = excludeInternal ? `AND ${realUserEmailNotLike()}` : ''

  const rows = await prisma.$queryRawUnsafe<{
    templateId: string
    projects: number
    avgMessages: number
    totalToolCalls: number
    engagedUsers: number
    totalUsers: number
  }[]>(
    // Template provenance moved from `Project.templateId` to
    // `MarketplaceInstall.listingId → MarketplaceListing.slug` during
    // the templates → marketplace consolidation. The output `templateId`
    // field is preserved (analytics dashboards still read it under that
    // key) but is now sourced from the listing slug.
    isSqlite
      ? `
    WITH template_projects AS (
      SELECT ml."slug" AS "templateId", p."id" AS "projectId", p."createdBy"
      FROM "projects" p
      JOIN "users" u ON u."id" = p."createdBy"
      JOIN "marketplace_installs" mi ON mi."projectId" = p."id"
      JOIN "marketplace_listings" ml ON ml."id" = mi."listingId"
      WHERE 1=1 ${filter}
    ),
    project_msgs AS (
      SELECT tp."templateId", tp."projectId", tp."createdBy",
             CAST(COUNT(cm."id") AS INTEGER) AS "msgCount"
      FROM template_projects tp
      LEFT JOIN "chat_sessions" cs ON cs."contextId" = tp."projectId"
      LEFT JOIN "chat_messages" cm ON cm."sessionId" = cs."id" AND cm."role" = 'user' AND cm."agent" = 'technical'
      GROUP BY tp."templateId", tp."projectId", tp."createdBy"
    ),
    project_tools AS (
      SELECT tp."templateId", CAST(COUNT(tcl."id") AS INTEGER) AS "toolCalls"
      FROM template_projects tp
      LEFT JOIN "chat_sessions" cs ON cs."contextId" = tp."projectId"
      LEFT JOIN "tool_call_logs" tcl ON tcl."chatSessionId" = cs."id"
      GROUP BY tp."templateId"
    )
    SELECT
      pm."templateId" AS "templateId",
      CAST(COUNT(DISTINCT pm."projectId") AS INTEGER) AS "projects",
      ROUND(AVG(pm."msgCount"), 1) AS "avgMessages",
      CAST(COALESCE(MAX(pt."toolCalls"), 0) AS INTEGER) AS "totalToolCalls",
      CAST(COUNT(DISTINCT CASE WHEN pm."msgCount" >= 2 THEN pm."createdBy" END) AS INTEGER) AS "engagedUsers",
      CAST(COUNT(DISTINCT pm."createdBy") AS INTEGER) AS "totalUsers"
    FROM project_msgs pm
    LEFT JOIN project_tools pt ON pt."templateId" = pm."templateId"
    GROUP BY pm."templateId"
    ORDER BY "projects" DESC
  `
      : `
    WITH template_projects AS (
      SELECT ml."slug" AS "templateId", p."id" AS "projectId", p."createdBy"
      FROM "projects" p
      JOIN "users" u ON u."id" = p."createdBy"
      JOIN "marketplace_installs" mi ON mi."projectId" = p."id"
      JOIN "marketplace_listings" ml ON ml."id" = mi."listingId"
      WHERE 1=1 ${filter}
    ),
    project_msgs AS (
      SELECT tp."templateId", tp."projectId", tp."createdBy",
             COUNT(cm."id")::int AS "msgCount"
      FROM template_projects tp
      LEFT JOIN "chat_sessions" cs ON cs."contextId" = tp."projectId"
      LEFT JOIN "chat_messages" cm ON cm."sessionId" = cs."id" AND cm."role" = 'user' AND cm."agent" = 'technical'
      GROUP BY tp."templateId", tp."projectId", tp."createdBy"
    ),
    project_tools AS (
      SELECT tp."templateId", COUNT(tcl."id")::int AS "toolCalls"
      FROM template_projects tp
      LEFT JOIN "chat_sessions" cs ON cs."contextId" = tp."projectId"
      LEFT JOIN "tool_call_logs" tcl ON tcl."chatSessionId" = cs."id"
      GROUP BY tp."templateId"
    )
    SELECT
      pm."templateId" AS "templateId",
      COUNT(DISTINCT pm."projectId")::int AS "projects",
      ROUND(AVG(pm."msgCount")::numeric, 1)::float AS "avgMessages",
      COALESCE(MAX(pt."toolCalls"), 0)::int AS "totalToolCalls",
      COUNT(DISTINCT CASE WHEN pm."msgCount" >= 2 THEN pm."createdBy" END)::int AS "engagedUsers",
      COUNT(DISTINCT pm."createdBy")::int AS "totalUsers"
    FROM project_msgs pm
    LEFT JOIN project_tools pt ON pt."templateId" = pm."templateId"
    GROUP BY pm."templateId"
    ORDER BY "projects" DESC
  `
  )

  return {
    templates: rows.map(r => {
      const totalUsers = toNum(r.totalUsers)
      const engagedUsers = toNum(r.engagedUsers)
      return {
        templateId: r.templateId,
        projects: toNum(r.projects),
        avgMessages: toNum(r.avgMessages),
        totalToolCalls: toNum(r.totalToolCalls),
        engagementRate: totalUsers > 0
          ? Math.round((engagedUsers / totalUsers) * 100)
          : 0,
      }
    }),
  }
}

// ============================================================================
// Chat Conversations (for AI Digest)
// ============================================================================

export interface ConversationThread {
  userName: string | null
  projectName: string
  templateId: string | null
  source?: string
  messages: { role: string; content: string; sentAt: string }[]
}

const ASSISTANT_TRUNCATE_LENGTH = 1000

export async function getChatConversations(
  since: Date,
  excludeInternal = true,
  until?: Date,
): Promise<{ conversations: ConversationThread[] }> {
  const filter = excludeInternal ? `AND ${realUserEmailNotLike()}` : ''
  const untilParam = isSqlite ? '?' : '$2'
  const chatUntil = until ? `AND cm."createdAt" < ${untilParam}` : ''
  const proxyUntil = until ? `AND pt."createdAt" < ${untilParam}` : ''

  const rows = await prisma.$queryRawUnsafe<{
    sessionId: string
    userName: string | null
    projectName: string
    templateId: string | null
    source: string
    role: string
    content: string
    sentAt: Date
  }[]>(
    // Template id (legacy field name, retained for digest formatting) is
    // pulled from the marketplace listing slug via a LEFT JOIN — projects
    // that pre-date the marketplace install (or that were never sourced
    // from a listing) simply have a NULL templateId.
    isSqlite
      ? `
    SELECT
      cs."id" AS "sessionId",
      u."name" AS "userName",
      p."name" AS "projectName",
      ml."slug" AS "templateId",
      'cloud_chat' AS "source",
      cm."role",
      CASE
        WHEN cm."role" = 'assistant' AND LENGTH(cm."content") > ${ASSISTANT_TRUNCATE_LENGTH}
        THEN substr(cm."content", -${ASSISTANT_TRUNCATE_LENGTH})
        ELSE cm."content"
      END AS "content",
      cm."createdAt" AS "sentAt"
    FROM "chat_messages" cm
    JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
    JOIN "projects" p ON p."id" = cs."contextId"
    JOIN "users" u ON u."id" = p."createdBy"
    LEFT JOIN "marketplace_installs" mi ON mi."projectId" = p."id"
    LEFT JOIN "marketplace_listings" ml ON ml."id" = mi."listingId"
    WHERE cm."createdAt" >= ? ${chatUntil} AND cm."agent" = 'technical' ${filter}
    ORDER BY "sessionId", "sentAt" ASC
  `
      : `
    SELECT
      cs."id" AS "sessionId",
      u."name" AS "userName",
      p."name" AS "projectName",
      ml."slug" AS "templateId",
      'cloud_chat' AS "source",
      cm."role",
      CASE
        WHEN cm."role" = 'assistant' AND LENGTH(cm."content") > ${ASSISTANT_TRUNCATE_LENGTH}
        THEN RIGHT(cm."content", ${ASSISTANT_TRUNCATE_LENGTH})
        ELSE cm."content"
      END AS "content",
      cm."createdAt" AS "sentAt"
    FROM "chat_messages" cm
    JOIN "chat_sessions" cs ON cs."id" = cm."sessionId"
    JOIN "projects" p ON p."id" = cs."contextId"
    JOIN "users" u ON u."id" = p."createdBy"
    LEFT JOIN "marketplace_installs" mi ON mi."projectId" = p."id"
    LEFT JOIN "marketplace_listings" ml ON ml."id" = mi."listingId"
    WHERE cm."createdAt" >= $1 ${chatUntil} AND cm."agent" = 'technical' ${filter}
    UNION ALL
    SELECT
      COALESCE(pt."chatSessionId", CONCAT('proxy:', pt."turnId")) AS "sessionId",
      u."name" AS "userName",
      COALESCE(pr."name", 'Proxy traffic') AS "projectName",
      NULL AS "templateId",
      pt."source" AS "source",
      'user' AS "role",
      LEFT(pt."userText", ${ASSISTANT_TRUNCATE_LENGTH}) AS "content",
      pt."createdAt" AS "sentAt"
    FROM "ai_analysis_turns" pt
    LEFT JOIN "users" u ON u."id" = pt."userId"
    LEFT JOIN "projects" pr ON pr."id" = pt."projectId"
    WHERE pt."source" <> 'cloud_chat'
      AND pt."createdAt" >= $1 ${proxyUntil}
      AND pt."userText" IS NOT NULL
      ${excludeInternal ? `AND (u."id" IS NULL OR (${realUserEmailNotLike()}))` : ''}
    UNION ALL
    SELECT
      COALESCE(pt."chatSessionId", CONCAT('proxy:', pt."turnId")) AS "sessionId",
      u."name" AS "userName",
      COALESCE(pr."name", 'Proxy traffic') AS "projectName",
      NULL AS "templateId",
      pt."source" AS "source",
      'assistant' AS "role",
      RIGHT(pt."assistantText", ${ASSISTANT_TRUNCATE_LENGTH}) AS "content",
      pt."createdAt" AS "sentAt"
    FROM "ai_analysis_turns" pt
    LEFT JOIN "users" u ON u."id" = pt."userId"
    LEFT JOIN "projects" pr ON pr."id" = pt."projectId"
    WHERE pt."source" <> 'cloud_chat'
      AND pt."createdAt" >= $1 ${proxyUntil}
      AND pt."assistantText" IS NOT NULL
      ${excludeInternal ? `AND (u."id" IS NULL OR (${realUserEmailNotLike()}))` : ''}
    ORDER BY "sessionId", "sentAt" ASC
  `,
    since,
    ...(until ? [until] : []),
  )

  const grouped = new Map<string, ConversationThread>()
  for (const row of rows) {
    if (!grouped.has(row.sessionId)) {
      grouped.set(row.sessionId, {
        userName: row.userName,
        projectName: row.projectName,
        templateId: row.templateId,
        source: row.source,
        messages: [],
      })
    }
    grouped.get(row.sessionId)!.messages.push({
      role: row.role,
      content: row.content,
      sentAt: row.sentAt.toISOString(),
    })
  }

  return { conversations: Array.from(grouped.values()) }
}

// ============================================================================
// Source Breakdown
// ============================================================================

export interface SourceBreakdownEntry {
  tag: string
  count: number
  projectRate: number
  messageRate: number
}

export async function getSourceBreakdown(
  period: AnalyticsPeriod = '30d',
  excludeInternal = true,
  asOf?: Date,
): Promise<{ sources: SourceBreakdownEntry[] }> {
  const since = periodStartAsOf(period, asOf)
  const filter =
    (excludeInternal ? `AND ${realUserEmailNotLike()}` : '') +
    (asOf ? ` AND u."createdAt" < ${isSqlite ? '?' : '$2'}` : '')

  const rows = await prisma.$queryRawUnsafe<{
    tag: string
    count: number
    withProject: number
    withMessage: number
  }[]>(
    isSqlite
      ? `
    SELECT
      COALESCE(sa."sourceTag", 'unknown') AS "tag",
      CAST(COUNT(DISTINCT u."id") AS INTEGER) AS "count",
      CAST(COUNT(DISTINCT CASE WHEN p."id" IS NOT NULL THEN u."id" END) AS INTEGER) AS "withProject",
      CAST(COUNT(DISTINCT CASE WHEN cm."id" IS NOT NULL THEN u."id" END) AS INTEGER) AS "withMessage"
    FROM "users" u
    LEFT JOIN "signup_attributions" sa ON sa."userId" = u."id"
    LEFT JOIN "projects" p ON p."createdBy" = u."id"
    LEFT JOIN "chat_sessions" cs ON cs."contextId" = p."id"
    LEFT JOIN "chat_messages" cm ON cm."sessionId" = cs."id" AND cm."role" = 'user' AND cm."agent" = 'technical'
    WHERE u."createdAt" >= ? ${filter}
    GROUP BY COALESCE(sa."sourceTag", 'unknown')
    ORDER BY "count" DESC
  `
      : `
    SELECT
      COALESCE(sa."sourceTag", 'unknown') AS "tag",
      COUNT(DISTINCT u."id")::int AS "count",
      COUNT(DISTINCT CASE WHEN p."id" IS NOT NULL THEN u."id" END)::int AS "withProject",
      COUNT(DISTINCT CASE WHEN cm."id" IS NOT NULL THEN u."id" END)::int AS "withMessage"
    FROM "users" u
    LEFT JOIN "signup_attributions" sa ON sa."userId" = u."id"
    LEFT JOIN "projects" p ON p."createdBy" = u."id"
    LEFT JOIN "chat_sessions" cs ON cs."contextId" = p."id"
    LEFT JOIN "chat_messages" cm ON cm."sessionId" = cs."id" AND cm."role" = 'user' AND cm."agent" = 'technical'
    WHERE u."createdAt" >= $1 ${filter}
    GROUP BY COALESCE(sa."sourceTag", 'unknown')
    ORDER BY "count" DESC
  `,
    since,
    ...(asOf ? [asOf] : []),
  )

  return {
    sources: rows.map(r => {
      const count = toNum(r.count)
      const withProject = toNum(r.withProject)
      const withMessage = toNum(r.withMessage)
      return {
        tag: r.tag,
        count,
        projectRate: count > 0 ? Math.round((withProject / count) * 100) : 0,
        messageRate: count > 0 ? Math.round((withMessage / count) * 100) : 0,
      }
    }),
  }
}

// ============================================================================
// Source Tag Derivation
// ============================================================================

export function deriveSourceTag(data: {
  utmSource?: string | null
  utmMedium?: string | null
  referrer?: string | null
  method?: string | null
}): string {
  const src = data.utmSource?.toLowerCase()
  const med = data.utmMedium?.toLowerCase()

  if (src && med === 'cpc') {
    return `${src}-ads`
  }
  if (src) {
    return src
  }
  if (data.referrer) {
    try {
      const host = new URL(data.referrer).hostname.replace('www.', '')
      if (host.includes('google')) return 'organic:google'
      if (host.includes('bing')) return 'organic:bing'
      return `referral:${host}`
    } catch {
      return 'referral'
    }
  }
  if (data.method === 'google') return 'google-oauth'
  return 'direct'
}

// ============================================================================
// Creator Stats (admin: marketplace metrics + per-creator platform usage)
// ============================================================================

export interface CreatorStat {
  userId: string
  displayName: string
  name: string | null
  email: string
  creatorTier: string
  reputationScore: number
  verified: boolean
  totalAgentsPublished: number
  totalInstalls: number
  averageAgentRating: number
  totalVersionsShipped: number
  followerCount: number
  /** Lifetime marketplace earnings, in USD (converted from cents). */
  totalEarningsUsd: number
  pendingPayoutUsd: number
  totalPaidOutUsd: number
  /** Lifetime Shogo platform spend by this creator's account, in USD. */
  spendUsd: number
}

/**
 * Admin creator stats: every marketplace creator with their denormalized
 * marketplace metrics joined to their lifetime platform usage spend.
 *
 * Platform spend is attributed by walking `CreatorProfile.userId -> Member ->
 * UsageEvent.memberId` and summing `billedUsd`, since usage is metered per
 * workspace member, not per creator.
 */
export async function getCreatorStats(): Promise<CreatorStat[]> {
  const creators = await prisma.creatorProfile.findMany({
    orderBy: { totalInstalls: 'desc' },
    include: {
      user: { select: { id: true, name: true, email: true } },
    },
  })

  if (creators.length === 0) return []

  const userIds = creators.map((c) => c.userId)

  // Map each member row owned by a creator back to its creator userId, so we
  // can attribute usage_events (keyed by memberId) to the right creator.
  const members = await prisma.member.findMany({
    where: { userId: { in: userIds } },
    select: { id: true, userId: true },
  })
  const memberToUser = new Map<string, string>(
    members.map((m) => [m.id, m.userId])
  )
  const memberIds = members.map((m) => m.id)

  const spendByUser = new Map<string, number>()
  if (memberIds.length > 0) {
    const events = await prisma.usageEvent.findMany({
      where: { memberId: { in: memberIds } },
      select: { memberId: true, billedUsd: true },
    })
    for (const ev of events) {
      const uid = memberToUser.get(ev.memberId)
      if (!uid) continue
      spendByUser.set(uid, (spendByUser.get(uid) ?? 0) + (ev.billedUsd ?? 0))
    }
  }

  return creators.map((c) => ({
    userId: c.userId,
    displayName: c.displayName,
    name: c.user?.name ?? null,
    email: c.user?.email ?? '',
    creatorTier: String(c.creatorTier),
    reputationScore: c.reputationScore,
    verified: c.verified,
    totalAgentsPublished: c.totalAgentsPublished,
    totalInstalls: c.totalInstalls,
    averageAgentRating: c.averageAgentRating,
    totalVersionsShipped: c.totalVersionsShipped,
    followerCount: c.followerCount,
    totalEarningsUsd: c.totalEarningsInCents / 100,
    pendingPayoutUsd: c.pendingPayoutInCents / 100,
    totalPaidOutUsd: c.totalPaidOutInCents / 100,
    spendUsd: spendByUser.get(c.userId) ?? 0,
  }))
}

/** One published marketplace listing, summarized for the creator profile. */
export interface CreatorListingSummary {
  id: string
  title: string
  slug: string
  status: string
  pricingModel: string
  installCount: number
  averageRating: number
  reviewCount: number
  currentVersion: string
  publishedAt: string | null
}

/**
 * Affiliate-program 360 for a creator who is also an affiliate. Null when the
 * creator never enrolled in the affiliate program.
 */
export interface CreatorAffiliateSummary {
  /** Affiliate row id — needed for admin actions (content approval, payout). */
  id: string
  code: string
  status: string
  /** Per-affiliate L1 commission override in basis points (null = tier rate). */
  commissionRateBps: number | null
  /** Per-creator content-CPM override in cents/1k views (null = platform CPM). */
  contentCpmCents: number | null
  /** Per-creator per-video lifetime earnings cap in cents (null = no/platform cap). */
  contentPerVideoCapCents: number | null
  totalEarningsUsd: number
  pendingPayoutUsd: number
  totalPaidOutUsd: number
  /** Approved, unpaid commissions an admin can release right now, in USD. */
  payableUsd: number
  /** Stripe Connect payout state: not_setup | pending_verification | verified. */
  payoutStatus: string
  /** Video-creator (content CPM) program application gate. */
  contentProgramStatus: 'none' | 'pending' | 'approved' | 'rejected'
  contentAppliedAt: string | null
  contentReviewedAt: string | null
  contentReviewedBy: string | null
  contentRejectionReason: string | null
  /** Users last-click-attributed to this affiliate. */
  referralCount: number
  /** Direct downline affiliates (children in the upline tree). */
  downlineCount: number
  /** Lifetime commission split by earning channel, in USD. */
  referralEarningsUsd: number
  contentEarningsUsd: number
  /** Connected Instagram / TikTok handles for the content-CPM program. */
  socialAccounts: CreatorSocialAccountSummary[]
}

/** One connected social handle on a creator's affiliate (content-CPM). */
export interface CreatorSocialAccountSummary {
  id: string
  platform: string
  handle: string
  verificationStatus: string
  verifiedAt: string | null
  lastPolledAt: string | null
  lastError: string | null
  createdAt: string
}

/** Full per-creator profile: stats + published agents + affiliate 360. */
export interface CreatorProfileDetail extends CreatorStat {
  bio: string | null
  avatarUrl: string | null
  websiteUrl: string | null
  createdAt: string
  badges: { badgeType: string; earnedAt: string }[]
  listings: CreatorListingSummary[]
  affiliate: CreatorAffiliateSummary | null
}

/**
 * Admin per-creator profile. Joins the creator's marketplace profile, their
 * published listings, lifetime platform spend (the same Member -> UsageEvent
 * walk as getCreatorStats), and — when the creator also enrolled as an
 * affiliate — their affiliate/commission summary. Returns null when no
 * CreatorProfile exists for `userId`.
 */
export async function getCreatorProfileDetail(
  userId: string,
): Promise<CreatorProfileDetail | null> {
  const creator = await prisma.creatorProfile.findUnique({
    where: { userId },
    include: {
      user: { select: { id: true, name: true, email: true } },
      badges: { select: { badgeType: true, earnedAt: true }, orderBy: { earnedAt: 'desc' } },
      listings: {
        orderBy: { installCount: 'desc' },
        select: {
          id: true,
          title: true,
          slug: true,
          status: true,
          pricingModel: true,
          installCount: true,
          averageRating: true,
          reviewCount: true,
          currentVersion: true,
          publishedAt: true,
        },
      },
    },
  })
  if (!creator) return null

  // Lifetime platform spend: usage is metered per workspace member, so walk
  // this creator's Member rows back to their UsageEvents and sum billedUsd.
  const members = await prisma.member.findMany({ where: { userId }, select: { id: true } })
  const memberIds = members.map((m) => m.id)
  let spendUsd = 0
  if (memberIds.length > 0) {
    const events = await prisma.usageEvent.findMany({
      where: { memberId: { in: memberIds } },
      select: { billedUsd: true },
    })
    spendUsd = events.reduce((sum, ev) => sum + (ev.billedUsd ?? 0), 0)
  }

  // Affiliate 360 — nullable; not every creator enrolled in the program.
  const affiliate = await prisma.affiliate.findUnique({
    where: { userId },
    include: {
      _count: { select: { attributions: true, children: true } },
      commissions: { select: { source: true, amountCents: true, status: true, payoutId: true } },
      socialAccounts: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          platform: true,
          handle: true,
          verificationStatus: true,
          verifiedAt: true,
          lastPolledAt: true,
          lastError: true,
          createdAt: true,
        },
      },
    },
  })

  let affiliateSummary: CreatorAffiliateSummary | null = null
  if (affiliate) {
    let referralCents = 0
    let contentCents = 0
    let payableCents = 0
    for (const com of affiliate.commissions) {
      if (String(com.source) === 'content') contentCents += com.amountCents
      else referralCents += com.amountCents
      // Approved + not yet attached to a payout = releasable now.
      if (String(com.status) === 'approved' && !com.payoutId) payableCents += com.amountCents
    }
    affiliateSummary = {
      id: affiliate.id,
      code: affiliate.code,
      status: String(affiliate.status),
      commissionRateBps: affiliate.commissionRateBps,
      contentCpmCents: affiliate.contentCpmCents,
      contentPerVideoCapCents: affiliate.contentPerVideoCapCents,
      totalEarningsUsd: affiliate.totalEarningsCents / 100,
      pendingPayoutUsd: affiliate.pendingPayoutCents / 100,
      totalPaidOutUsd: affiliate.totalPaidOutCents / 100,
      payableUsd: payableCents / 100,
      payoutStatus: String(affiliate.payoutStatus),
      contentProgramStatus:
        (String(affiliate.contentProgramStatus) as CreatorAffiliateSummary['contentProgramStatus']) ??
        'none',
      contentAppliedAt: affiliate.contentAppliedAt ? affiliate.contentAppliedAt.toISOString() : null,
      contentReviewedAt: affiliate.contentReviewedAt
        ? affiliate.contentReviewedAt.toISOString()
        : null,
      contentReviewedBy: affiliate.contentReviewedBy ?? null,
      contentRejectionReason: affiliate.contentRejectionReason ?? null,
      referralCount: affiliate._count.attributions,
      downlineCount: affiliate._count.children,
      referralEarningsUsd: referralCents / 100,
      contentEarningsUsd: contentCents / 100,
      socialAccounts: affiliate.socialAccounts.map((s) => ({
        id: s.id,
        platform: String(s.platform),
        handle: s.handle,
        verificationStatus: String(s.verificationStatus),
        verifiedAt: s.verifiedAt ? s.verifiedAt.toISOString() : null,
        lastPolledAt: s.lastPolledAt ? s.lastPolledAt.toISOString() : null,
        lastError: s.lastError ?? null,
        createdAt: s.createdAt.toISOString(),
      })),
    }
  }

  return {
    userId: creator.userId,
    displayName: creator.displayName,
    name: creator.user?.name ?? null,
    email: creator.user?.email ?? '',
    creatorTier: String(creator.creatorTier),
    reputationScore: creator.reputationScore,
    verified: creator.verified,
    totalAgentsPublished: creator.totalAgentsPublished,
    totalInstalls: creator.totalInstalls,
    averageAgentRating: creator.averageAgentRating,
    totalVersionsShipped: creator.totalVersionsShipped,
    followerCount: creator.followerCount,
    totalEarningsUsd: creator.totalEarningsInCents / 100,
    pendingPayoutUsd: creator.pendingPayoutInCents / 100,
    totalPaidOutUsd: creator.totalPaidOutInCents / 100,
    spendUsd,
    bio: creator.bio,
    avatarUrl: creator.avatarUrl,
    websiteUrl: creator.websiteUrl,
    createdAt: creator.createdAt.toISOString(),
    badges: creator.badges.map((b) => ({
      badgeType: String(b.badgeType),
      earnedAt: b.earnedAt.toISOString(),
    })),
    listings: creator.listings.map((l) => ({
      id: l.id,
      title: l.title,
      slug: l.slug,
      status: String(l.status),
      pricingModel: String(l.pricingModel),
      installCount: l.installCount,
      averageRating: l.averageRating,
      reviewCount: l.reviewCount,
      currentVersion: l.currentVersion,
      publishedAt: l.publishedAt ? l.publishedAt.toISOString() : null,
    })),
    affiliate: affiliateSummary,
  }
}

// ============================================================================
// Workspace Heartbeats (SHO-182)
// ============================================================================

export type HeartbeatPeriod = '24h' | '7d' | '30d'

export const HEARTBEAT_PERIODS: readonly HeartbeatPeriod[] = ['24h', '7d', '30d']

/** The window an admin cares about first: the incident SHO-178 found was 24h. */
export const DEFAULT_HEARTBEAT_PERIOD: HeartbeatPeriod = '24h'

export function parseHeartbeatPeriod(raw: unknown): HeartbeatPeriod {
  return typeof raw === 'string' && (HEARTBEAT_PERIODS as readonly string[]).includes(raw)
    ? (raw as HeartbeatPeriod)
    : DEFAULT_HEARTBEAT_PERIOD
}

const HEARTBEAT_PERIOD_HOURS: Record<HeartbeatPeriod, number> = {
  '24h': 24,
  '7d': 24 * 7,
  '30d': 24 * 30,
}

export interface WorkspaceHeartbeatsAgent {
  projectId: string
  projectName: string
  owner: { userId: string; name: string | null; email: string | null } | null
  enabled: boolean
  intervalSeconds: number
  quietHours: { start: string; end: string; timezone: string | null } | null
  lastHeartbeatAt: string | null
  nextHeartbeatAt: string | null
  /** `AgentConfig.modelName` — what the heartbeat is *configured* to run on. */
  configuredModel: string
  /** Display label for `configuredModel` (a catalog id is a UUID post-migration). */
  configuredModelLabel: string | null
  /** What the charges actually ran on, so a config/actual mismatch is visible. */
  modelsUsed: Array<{
    model: string
    billedUsd: number
    modelCostUsd: number
    shogoFeeUsd: number
    unitemizedUsd: number
  }>
  ticks: number
  billedUsd: number
  rawUsd: number
  /** Provider price (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  totalTokens: number
  avgUsdPerTick: number | null
  /** Filled by the route: whether the caller may PATCH this project's heartbeat. */
  canEdit: boolean
}

export interface WorkspaceHeartbeats {
  period: HeartbeatPeriod
  window: { from: string; to: string }
  totals: {
    /** Projects with `heartbeatEnabled` in the caller's scope. */
    agentsEnabled: number
    /** Of those (and the turned-off ones), how many charged in the window. */
    agentsWithSpend: number
    ticks: number
    billedUsd: number
    rawUsd: number
    /** Provider price (the "Model cost" line). */
    modelCostUsd: number
    /** What we add on top of the provider price (the "Shogo fee" line). */
    shogoFeeUsd: number
    /** Billed with no recorded provider cost (pre-2026-04-24). */
    unitemizedUsd: number
    /** The fee as a percentage of model cost, derived from MARKUP_MULTIPLIER. */
    shogoFeePercent: number
    totalTokens: number
    /** Every metered charge in the window, so the UI can show "x% of spend". */
    workspaceBilledUsd: number
  }
  daily: Array<{ date: string; heartbeatUsd: number; otherUsd: number }>
  agents: WorkspaceHeartbeatsAgent[]
}

/**
 * One (day, project, heartbeat?) bucket of `usage_events`. Both dialects produce
 * exactly this, so the shaping below is written once.
 */
interface HeartbeatChargeGroup {
  day: string
  /** Project the charge belongs to, or '' when nothing names one. */
  projectId: string
  heartbeat: boolean
  model: string
  charges: number
  billedUsd: number
  rawUsd: number
  /** Provider price (the "Model cost" line). */
  modelCostUsd: number
  /** What we add on top of the provider price (the "Shogo fee" line). */
  shogoFeeUsd: number
  /** Billed with no recorded provider cost (pre-2026-04-24). */
  unitemizedUsd: number
  totalTokens: number
}

function heartbeatWindow(period: HeartbeatPeriod, now: Date): { from: Date; to: Date } {
  return { from: new Date(now.getTime() - HEARTBEAT_PERIOD_HOURS[period] * 3_600_000), to: now }
}

/** UTC day keys covering `[from, to]`, so the chart never jumps a gap. */
function heartbeatDayKeys(from: Date, to: Date): string[] {
  const keys: string[] = []
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()))
  const last = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate())
  while (cursor.getTime() <= last) {
    keys.push(isoDay(cursor))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return keys
}

/**
 * The charge the row actually cost. `billedUsd` is 0 for included-quota and
 * local-mode usage, so the provider cost is the fallback — the same rule
 * `getSpendTimeseries` uses, which is what makes the totals here reconcile with
 * the Usage tab for the same window.
 */
function effectiveCost(billedUsd: number, rawUsd: number, metaRawUsd: number): number {
  if (billedUsd > 0) return billedUsd
  if (rawUsd > 0) return rawUsd
  return metaRawUsd
}

/**
 * Heartbeat (and total) charges for a workspace window, one row per
 * (day, project, heartbeat?, model).
 *
 * Same dialect split as `scanUsageGroups` (SHO-140, measured): Postgres rolls the
 * JSON up in the database so the window's `actionMetadata` never crosses the
 * wire; SQLite has no index for `json_extract` and ships the rows to Node
 * instead. Both return identical groups — the parity test runs the same fixture
 * through both.
 */
async function scanHeartbeatCharges(
  workspaceId: string,
  from: Date,
  to: Date,
): Promise<HeartbeatChargeGroup[]> {
  if (process.env.SHOGO_LOCAL_MODE === 'true') return scanHeartbeatChargesInNode(workspaceId, from, to)
  return scanHeartbeatChargesInSql(workspaceId, from, to)
}

async function scanHeartbeatChargesInNode(
  workspaceId: string,
  from: Date,
  to: Date,
): Promise<HeartbeatChargeGroup[]> {
  const events = await prisma.usageEvent.findMany({
    where: {
      workspaceId,
      actionType: { in: [...USAGE_METERED_ACTION_TYPES] },
      createdAt: { gte: from, lt: to },
    },
    select: {
      projectId: true,
      billedUsd: true,
      rawUsd: true,
      actionType: true,
      source: true,
      actionMetadata: true,
      createdAt: true,
    },
  })

  const groups = new Map<string, HeartbeatChargeGroup>()
  for (const event of events) {
    const meta = parseMeta(event.actionMetadata)
    const numOrNull = (key: string): number | null => {
      const value = meta[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }
    const num = (key: string) => numOrNull(key) ?? 0

    const sessionId = typeof meta.chatSessionId === 'string' ? meta.chatSessionId : null
    const heartbeat = isHeartbeatChatSessionId(sessionId)
    // A per-tick session id names the project the tick ran for; before SHO-178
    // every tick shared `heartbeat`, so the row's own project is all there is.
    const projectId = (heartbeat ? heartbeatSessionProjectId(sessionId) : null) ?? event.projectId ?? ''
    const billedUsd = Number(event.billedUsd ?? 0)
    const metaRaw = numOrNull('rawUsd') ?? numOrNull('dollarCost') ?? 0
    // A refused hosting/storage charge cost us nothing: `rawUsd` on it is our
    // own list price, not a provider's bill (SHO-670).
    const refusedZero = isRefusedZeroCostUsage(event.actionType, event.source)
    const rawUsd = refusedZero ? 0 : event.rawUsd ?? metaRaw
    const totalTokensField = num('totalTokens')
    const totalTokens = totalTokensField !== 0
      ? totalTokensField
      : num('inputTokens') + num('outputTokens') + num('cachedInputTokens') + num('cacheWriteTokens')

    const day = isoDay(event.createdAt)
    const model = String(meta.model ?? meta.modelUsed ?? 'unknown')
    const key = `${day}::${projectId}::${heartbeat ? 1 : 0}::${model}`
    const split = splitUsageCost({
      billedUsd: event.billedUsd,
      rawUsd: refusedZero ? 0 : event.rawUsd,
      actionMetadata: meta,
      actionType: event.actionType,
      source: event.source,
    })

    let group = groups.get(key)
    if (!group) {
      group = { day, projectId, heartbeat, model, charges: 0, billedUsd: 0, rawUsd: 0, modelCostUsd: 0, shogoFeeUsd: 0, unitemizedUsd: 0, totalTokens: 0 }
      groups.set(key, group)
    }
    group.charges += 1
    group.billedUsd += effectiveCost(billedUsd, rawUsd, metaRaw)
    group.rawUsd += rawUsd
    group.modelCostUsd += split.modelCostUsd
    group.shogoFeeUsd += split.shogoFeeUsd
    group.unitemizedUsd += split.unitemizedUsd
    group.totalTokens += totalTokens
  }

  return [...groups.values()]
}

async function scanHeartbeatChargesInSql(
  workspaceId: string,
  from: Date,
  to: Date,
): Promise<HeartbeatChargeGroup[]> {
  const params: unknown[] = []
  const bind = (value: unknown) => {
    params.push(value)
    return `$${params.length}`
  }

  const numOrNull = (key: string) => `(CASE WHEN jsonb_typeof("actionMetadata"->'${key}') = 'number'`
    + ` THEN ("actionMetadata"->>'${key}')::numeric ELSE NULL END)`
  const num = (key: string) => `COALESCE(${numOrNull(key)}, 0)`

  const session = `COALESCE("actionMetadata"->>'chatSessionId', '')`
  // Exact id or the `heartbeat:` prefix — never `heartbeat-notes`.
  const isHeartbeat = `(${session} = 'heartbeat' OR ${session} LIKE 'heartbeat:%')`
  // `heartbeat:<projectId>:<tickId>` names its project; the bare id does not.
  const sessionProject = `NULLIF(split_part(${session}, ':', 2), '')`
  const project = `COALESCE(CASE WHEN ${isHeartbeat} THEN ${sessionProject} END, "projectId", '')`
  const modeled = `COALESCE("actionMetadata"->>'model', "actionMetadata"->>'modelUsed', 'unknown')`
  const input = num('inputTokens')
  const output = num('outputTokens')
  const cached = num('cachedInputTokens')
  const cacheWrite = num('cacheWriteTokens')
  const totalTokens = num('totalTokens')
  const metaRaw = `COALESCE(${numOrNull('rawUsd')}, ${numOrNull('dollarCost')}, 0)`
  const rawKnown = `COALESCE("rawUsd", ${numOrNull('rawUsd')}, ${numOrNull('dollarCost')})`
  // A refused hosting/storage charge cost us nothing (SHO-670): its `rawUsd` is
  // our own list price, so it is 0 in every money column here too.
  const refusedZero = refusedZeroCostSql('')
  const modelCost = `CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 THEN LEAST(COALESCE(${rawKnown}, 0), "billedUsd")
          WHEN COALESCE("rawUsd", 0) > 0 THEN "rawUsd"
          ELSE ${metaRaw}
        END`
  const shogoFee = `CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 AND ${rawKnown} IS NOT NULL
            THEN "billedUsd" - LEAST(${rawKnown}, "billedUsd")
          ELSE 0
        END`
  const unitemized = `CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 AND ${rawKnown} IS NULL THEN "billedUsd"
          ELSE 0
        END`

  const actionTypes = USAGE_METERED_ACTION_TYPES.map((t) => bind(t)).join(', ')

  const sql = `SELECT
      DATE_TRUNC('day', "createdAt")   AS "day",
      ${project}                       AS "projectId",
      (${isHeartbeat})                 AS "heartbeat",
      ${modeled}                       AS "model",
      COUNT(*)                         AS "charges",
      COALESCE(SUM(
        CASE
          WHEN ${refusedZero} THEN 0
          WHEN "billedUsd" > 0 THEN "billedUsd"
          WHEN COALESCE("rawUsd", 0) > 0 THEN "rawUsd"
          ELSE ${metaRaw}
        END
      ), 0)                            AS "billedUsd",
      COALESCE(SUM(
        CASE WHEN ${refusedZero} THEN 0 ELSE COALESCE("rawUsd", ${metaRaw}) END
      ), 0)                            AS "rawUsd",
      COALESCE(SUM(${modelCost}), 0)   AS "modelCostUsd",
      COALESCE(SUM(${shogoFee}), 0)    AS "shogoFeeUsd",
      COALESCE(SUM(${unitemized}), 0)  AS "unitemizedUsd",
      COALESCE(SUM(
        CASE WHEN ${totalTokens} <> 0 THEN ${totalTokens}
             ELSE ${input} + ${output} + ${cached} + ${cacheWrite} END
      ), 0)                            AS "totalTokens"
    FROM "usage_events"
    WHERE "workspaceId" = ${bind(workspaceId)}
      AND "createdAt" >= ${bind(from)}
      AND "createdAt" < ${bind(to)}
      AND "actionType" IN (${actionTypes})
    GROUP BY 1, 2, 3, 4`

  const rows = await prisma.$queryRawUnsafe<any[]>(sql, ...params)

  return rows.map((r) => ({
    day: r.day instanceof Date ? isoDay(r.day) : isoDay(new Date(String(r.day))),
    projectId: String(r.projectId ?? ''),
    heartbeat: r.heartbeat === true || r.heartbeat === 1 || r.heartbeat === 't',
    model: String(r.model ?? 'unknown'),
    charges: Number(r.charges),
    billedUsd: Number(r.billedUsd),
    rawUsd: Number(r.rawUsd),
    modelCostUsd: Number(r.modelCostUsd),
    shogoFeeUsd: Number(r.shogoFeeUsd),
    unitemizedUsd: Number(r.unitemizedUsd),
    totalTokens: Number(r.totalTokens),
  }))
}

/**
 * Every agent in the workspace with a heartbeat on — plus any that spent in the
 * window and has since been switched off — with its schedule and what it cost.
 *
 * Read-side only: the heartbeat session id that tags these charges has been
 * written since the billing session existed, so no backfill is needed. A
 * heartbeat tick opens and closes one billing session, so `ticks` is the count
 * of `usage_events` rows (one per turn) and `avgUsdPerTick` is meaningful.
 *
 * `projectWhere` narrows the report to the projects the caller can see (members
 * get their own; the route passes nothing for admins).
 */
export async function getWorkspaceHeartbeats(
  workspaceId: string,
  options: {
    period?: HeartbeatPeriod
    projectWhere?: Record<string, unknown>
    now?: Date
  } = {},
): Promise<WorkspaceHeartbeats> {
  const period = options.period ?? DEFAULT_HEARTBEAT_PERIOD
  const { from, to } = heartbeatWindow(period, options.now ?? new Date())
  const scoped = options.projectWhere !== undefined

  const [projects, groups] = await Promise.all([
    prisma.project.findMany({
      where: {
        workspaceId,
        ...(scoped ? { AND: [options.projectWhere as Record<string, unknown>] } : {}),
      },
      select: { id: true, name: true, createdBy: true },
    }),
    scanHeartbeatCharges(workspaceId, from, to),
  ])

  const projectIds = projects.map((p) => p.id)
  const [configs, users] = await Promise.all([
    projectIds.length
      ? prisma.agentConfig.findMany({
        where: { projectId: { in: projectIds } },
        select: {
          projectId: true,
          heartbeatEnabled: true,
          heartbeatInterval: true,
          nextHeartbeatAt: true,
          lastHeartbeatAt: true,
          quietHoursStart: true,
          quietHoursEnd: true,
          quietHoursTimezone: true,
          modelName: true,
        },
      })
      : Promise.resolve([]),
    (async () => {
      const createdBy = [...new Set(projects.map((p) => p.createdBy).filter((id): id is string => !!id))]
      if (!createdBy.length) return new Map<string, { name: string | null; email: string | null }>()
      const rows = await prisma.user.findMany({
        where: { id: { in: createdBy } },
        select: { id: true, name: true, email: true },
      })
      return new Map(rows.map((u) => [u.id, { name: u.name ?? null, email: u.email ?? null }]))
    })(),
  ])

  const configByProject = new Map(configs.map((c) => [c.projectId, c]))
  const allowed = new Set(projectIds)

  // A member's report must not be diluted by spend on projects they cannot see,
  // so their denominator is their own scope. An admin's is the whole workspace.
  const inScope = groups.filter((g) => !scoped || allowed.has(g.projectId))

  const perProject = new Map<string, {
    ticks: number
    billedUsd: number
    rawUsd: number
    modelCostUsd: number
    shogoFeeUsd: number
    unitemizedUsd: number
    totalTokens: number
    models: Map<string, { billedUsd: number; modelCostUsd: number; shogoFeeUsd: number; unitemizedUsd: number }>
  }>()
  const daily = new Map<string, { heartbeatUsd: number; otherUsd: number }>()
  const totals = {
    agentsEnabled: 0,
    agentsWithSpend: 0,
    ticks: 0,
    billedUsd: 0,
    rawUsd: 0,
    modelCostUsd: 0,
    shogoFeeUsd: 0,
    unitemizedUsd: 0,
    shogoFeePercent: SHOGO_FEE_PERCENT,
    totalTokens: 0,
    workspaceBilledUsd: 0,
  }

  for (const group of inScope) {
    const bucket = daily.get(group.day) ?? { heartbeatUsd: 0, otherUsd: 0 }
    if (group.heartbeat) {
      bucket.heartbeatUsd += group.billedUsd
      totals.ticks += group.charges
      totals.billedUsd += group.billedUsd
      totals.rawUsd += group.rawUsd
      totals.modelCostUsd += group.modelCostUsd
      totals.shogoFeeUsd += group.shogoFeeUsd
      totals.unitemizedUsd += group.unitemizedUsd
      totals.totalTokens += group.totalTokens

      const usage = perProject.get(group.projectId) ?? (() => {
        const fresh = {
          ticks: 0,
          billedUsd: 0,
          rawUsd: 0,
          modelCostUsd: 0,
          shogoFeeUsd: 0,
          unitemizedUsd: 0,
          totalTokens: 0,
          models: new Map<string, { billedUsd: number; modelCostUsd: number; shogoFeeUsd: number; unitemizedUsd: number }>(),
        }
        perProject.set(group.projectId, fresh)
        return fresh
      })()
      usage.ticks += group.charges
      usage.billedUsd += group.billedUsd
      usage.rawUsd += group.rawUsd
      usage.modelCostUsd += group.modelCostUsd
      usage.shogoFeeUsd += group.shogoFeeUsd
      usage.unitemizedUsd += group.unitemizedUsd
      usage.totalTokens += group.totalTokens
      const model = usage.models.get(group.model) ?? { billedUsd: 0, modelCostUsd: 0, shogoFeeUsd: 0, unitemizedUsd: 0 }
      model.billedUsd += group.billedUsd
      model.modelCostUsd += group.modelCostUsd
      model.shogoFeeUsd += group.shogoFeeUsd
      model.unitemizedUsd += group.unitemizedUsd
      usage.models.set(group.model, model)
    } else {
      bucket.otherUsd += group.billedUsd
    }
    daily.set(group.day, bucket)
    totals.workspaceBilledUsd += group.billedUsd
  }

  const modelLabels = await modelRegistry.resolveModelLabels(
    configs.map((c) => c.modelName ?? '').filter((id) => !!id),
  )

  const agents: WorkspaceHeartbeatsAgent[] = []
  for (const project of projects) {
    const config = configByProject.get(project.id)
    const usage = perProject.get(project.id)
    const enabled = config?.heartbeatEnabled === true
    // Off-but-spent still shows: the money was spent in this window either way.
    if (!enabled && !usage) continue

    if (enabled) totals.agentsEnabled += 1
    if (usage && usage.ticks > 0) totals.agentsWithSpend += 1

    const configuredModel = config?.modelName ?? ''
    const quietStart = config?.quietHoursStart ?? null
    const quietEnd = config?.quietHoursEnd ?? null
    const ownerId = project.createdBy ?? null

    agents.push({
      projectId: project.id,
      projectName: project.name,
      owner: ownerId ? { userId: ownerId, ...(users.get(ownerId) ?? { name: null, email: null }) } : null,
      enabled,
      intervalSeconds: config?.heartbeatInterval ?? 1800,
      quietHours: quietStart && quietEnd
        ? { start: quietStart, end: quietEnd, timezone: config?.quietHoursTimezone ?? null }
        : null,
      lastHeartbeatAt: config?.lastHeartbeatAt ? config.lastHeartbeatAt.toISOString() : null,
      nextHeartbeatAt: enabled && config?.nextHeartbeatAt ? config.nextHeartbeatAt.toISOString() : null,
      configuredModel,
      configuredModelLabel: configuredModel ? (modelLabels.get(configuredModel) ?? configuredModel) : null,
      modelsUsed: usage
        ? [...usage.models.entries()]
          .map(([model, cost]) => ({
            model,
            billedUsd: cost.billedUsd,
            modelCostUsd: cost.modelCostUsd,
            shogoFeeUsd: cost.shogoFeeUsd,
            unitemizedUsd: cost.unitemizedUsd,
          }))
          .sort((a, b) => b.billedUsd - a.billedUsd)
        : [],
      ticks: usage?.ticks ?? 0,
      billedUsd: usage?.billedUsd ?? 0,
      rawUsd: usage?.rawUsd ?? 0,
      modelCostUsd: usage?.modelCostUsd ?? 0,
      shogoFeeUsd: usage?.shogoFeeUsd ?? 0,
      unitemizedUsd: usage?.unitemizedUsd ?? 0,
      totalTokens: usage?.totalTokens ?? 0,
      avgUsdPerTick: usage && usage.ticks > 0 ? usage.billedUsd / usage.ticks : null,
      canEdit: false,
    })
  }

  // Highest spend first: the whole point is spotting the burn.
  agents.sort((a, b) => b.billedUsd - a.billedUsd || a.projectName.localeCompare(b.projectName))

  return {
    period,
    window: { from: from.toISOString(), to: to.toISOString() },
    totals,
    daily: heartbeatDayKeys(from, to).map((date) => ({
      date,
      heartbeatUsd: daily.get(date)?.heartbeatUsd ?? 0,
      otherUsd: daily.get(date)?.otherUsd ?? 0,
    })),
    agents,
  }
}

