// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import type { ProxyTokenPayload } from './ai-proxy-token'
import { prisma } from './prisma'
import { MARKUP_MULTIPLIER } from './usage-cost'
import { getMergedModelEntrySync } from '../services/model-registry.service'
import {
  calculateLiveSessionCost,
  calculateLiveTokenCost,
  getModelEntry,
  type LiveTokenUsage,
} from '@shogo/model-catalog'
import { recordUsage } from '../routes/ai-proxy'
import * as billingService from '../services/billing-runtime'
import { isNonProjectSentinel } from './project-sentinel'

export interface LiveSessionMeterContext {
  sessionId: string
  tokenPayload: ProxyTokenPayload
  model: string
  backendModel?: string
  transport: 'websocket' | 'webrtc' | 'sideband'
  responseIds: Set<string>
  /**
   * Relay clock start, used for the elapsed `seconds` on token-billed sessions
   * (the provider reports no duration of its own).
   */
  startedAtMs?: number
  /** Running token totals for a session billed from the provider's usage report. */
  liveUsage?: LiveTokenUsage
  /** Running provider cost for those tokens, in USD before markup. */
  liveRawUsd?: number
  /**
   * Seconds this session has spent in standby so far, accumulated from the
   * provider's `session.paused`/`session.resumed` events on the server clock.
   */
  standbySeconds?: number
  /** When the current standby interval started, if the session is in standby. */
  standbySince?: number
}

/**
 * The Project FK a meter row carries, or `null` for workspace-level billing.
 *
 * A workspace runtime with no attached project mints its `AI_PROXY_TOKEN` with
 * the `'workspace'` sentinel projectId, and an API-key caller carries
 * `'api-key'`. None of them is a real `Project` row, so writing one is a
 * `live_session_meters_projectId_fkey` violation — the row never lands, and the
 * sideband attach then answers 403 `session_not_found` for a session that was
 * created fine (SHO-679).
 */
function billingProjectId(payload: ProxyTokenPayload): string | null {
  return isNonProjectSentinel(payload.projectId) ? null : (payload.projectId || null)
}

function billingMemberId(payload: ProxyTokenPayload): string {
  return payload.userId || 'system'
}

function liveCost(model: string, seconds: number, standbySeconds = 0): number {
  const entry = getMergedModelEntrySync(model) ?? getModelEntry(model)
  if (!entry?.usdPerMinute || !Number.isFinite(seconds) || seconds <= 0) return 0
  const standbyPerMinute = entry.usdPerMinuteStandby ?? entry.usdPerMinute
  const standby = Number.isFinite(standbySeconds)
    ? Math.min(Math.max(standbySeconds, 0), seconds)
    : 0
  return ((seconds - standby) / 60) * entry.usdPerMinute + (standby / 60) * standbyPerMinute
}

/**
 * Close an open standby interval and return the session's total standby seconds.
 * The sideband's own clock is the only source: OpenAI reports cumulative
 * `usage.seconds` without splitting active from standby time, and this process
 * is the one watching every upstream event. Nothing the client sends reaches
 * this counter.
 */
function closeStandbyInterval(context: LiveSessionMeterContext, now = Date.now()): number {
  if (context.standbySince !== undefined) {
    const elapsed = Math.max(0, (now - context.standbySince) / 1000)
    context.standbySince = undefined
    context.standbySeconds = (context.standbySeconds ?? 0) + elapsed
  }
  return context.standbySeconds ?? 0
}

/** The catalog entry for a meter's model — a catalog slug or a DB row id. */
function liveEntry(model: string) {
  return getMergedModelEntrySync(model) ?? getModelEntry(model)
}

/**
 * Provider cost for a session's token totals, in USD before markup. Zero for a
 * model billed by the minute: `livePricing` is what selects the token path, and
 * a row cannot invent it (there is no schema field for per-modality prices).
 */
function liveTokenCost(model: string, usage: LiveTokenUsage): number {
  const entry = liveEntry(model)
  if (!entry?.livePricing) return 0
  return calculateLiveTokenCost(entry.apiModel || model, usage)
}

function asTokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function modalityTokens(details: unknown, modality: string): number {
  if (!Array.isArray(details)) return 0
  return details.reduce<number>((sum, row) => {
    if (!row || typeof row !== 'object') return sum
    const { modality: name, tokenCount } = row as { modality?: unknown; tokenCount?: unknown }
    return name === modality ? sum + asTokens(tokenCount) : sum
  }, 0)
}

/**
 * Split one Gemini `usageMetadata` report into billable buckets.
 *
 * Gemini's totals are **per turn**, and the prompt count already includes the
 * whole conversation that turn was given — so summing them across a session is
 * the correct total, not double counting (checked against a live session
 * 2026-12-03: turn 1 prompt 123, turn 2 prompt 199 where turn 1 had produced
 * 47 audio + 32 thought tokens).
 *
 * The per-modality details don't always add up to `promptTokenCount` (the turn
 * that follows a tool call reports AUDIO only, leaving the tool result's text
 * unreported), so the totals are taken from `promptTokenCount` /
 * `responseTokenCount` and the audio split from the details: whatever the
 * details don't attribute to audio counts as text. That keeps the bill exact
 * against Google's own tally rather than exact per modality.
 */
export function geminiTokensFromUsage(usage: Record<string, unknown>): LiveTokenUsage {
  const prompt = asTokens(usage.promptTokenCount)
  const response = asTokens(usage.responseTokenCount)
  const thoughts = asTokens(usage.thoughtsTokenCount)
  const audioIn = Math.min(modalityTokens(usage.promptTokensDetails, 'AUDIO'), prompt)
  const audioOut = Math.min(modalityTokens(usage.responseTokensDetails, 'AUDIO'), response)
  return {
    audioInTokens: audioIn,
    textInTokens: prompt - audioIn,
    audioOutTokens: audioOut,
    // Thinking bills at the text-output rate, so it rides in this bucket.
    textOutTokens: response - audioOut + thoughts,
  }
}

/**
 * Observe one upstream Gemini frame. Only `usageMetadata` carries billing data;
 * elapsed time comes from the relay clock because Gemini reports no duration.
 *
 * The running total is written to the row while it is still unbilled so a
 * process that dies mid-call still bills what was observed.
 */
export async function observeGeminiEvent(
  context: LiveSessionMeterContext,
  raw: unknown,
): Promise<void> {
  const event = parseEvent(raw)
  const usage = event?.usageMetadata
  if (!usage || typeof usage !== 'object') return

  const tokens = geminiTokensFromUsage(usage as Record<string, unknown>)
  const running = context.liveUsage ?? {
    audioInTokens: 0,
    audioOutTokens: 0,
    textInTokens: 0,
    textOutTokens: 0,
  }
  running.audioInTokens = (running.audioInTokens ?? 0) + (tokens.audioInTokens ?? 0)
  running.audioOutTokens = (running.audioOutTokens ?? 0) + (tokens.audioOutTokens ?? 0)
  running.textInTokens = (running.textInTokens ?? 0) + (tokens.textInTokens ?? 0)
  running.textOutTokens = (running.textOutTokens ?? 0) + (tokens.textOutTokens ?? 0)
  context.liveUsage = running

  const rawUsd = liveTokenCost(context.model, running)
  context.liveRawUsd = rawUsd
  const seconds = context.startedAtMs === undefined
    ? 0
    : Math.max(0, (Date.now() - context.startedAtMs) / 1000)

  await prisma.liveSessionMeter.updateMany({
    where: { sessionId: context.sessionId, billed: false },
    data: { seconds, rawUsd },
  })
}

export async function ensureLiveSessionMeter(
  context: LiveSessionMeterContext,
  startedAt = new Date(),
): Promise<void> {
  const payload = context.tokenPayload
  await (prisma as any).liveSessionMeter.upsert({
    where: { sessionId: context.sessionId },
    create: {
      sessionId: context.sessionId,
      workspaceId: payload.workspaceId,
      projectId: billingProjectId(payload),
      memberId: billingMemberId(payload),
      model: context.model,
      backendModel: context.backendModel ?? null,
      transport: context.transport,
      startedAt,
    },
    update: {
      backendModel: context.backendModel ?? undefined,
      transport: context.transport,
      startedAt,
    },
  })
}

/**
 * Report a meter write that failed.
 *
 * The session is still returned to the caller — a metering failure must never
 * strand a live call — so this log is the only evidence it happened. The ids go
 * out as one JSON payload inside the message so SigNoz records an error-level
 * event whose body can be filtered by session, workspace and project (plain
 * `console.error(error)` alone is how SHO-679 hid for an hour).
 */
export function logLiveMeterFailure(
  where: string,
  context: LiveSessionMeterContext,
  error: unknown,
): void {
  console.error(
    `[Live] ${where} failed:`,
    JSON.stringify({
      sessionId: context.sessionId,
      workspaceId: context.tokenPayload.workspaceId,
      projectId: context.tokenPayload.projectId ?? null,
      model: context.model,
      transport: context.transport,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    }),
  )
}

function parseEvent(raw: unknown): Record<string, any> | null {
  try {
    const text =
      typeof raw === 'string'
        ? raw
        : raw instanceof Uint8Array
          ? new TextDecoder().decode(raw)
          : raw && typeof raw === 'object' && 'data' in raw
            ? String((raw as { data: unknown }).data)
            : null
    if (!text) return null
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Observe an upstream event. Duration is cumulative, so each update replaces
 * the stored value rather than adding to it.
 */
export async function observeLiveEvent(
  context: LiveSessionMeterContext,
  raw: unknown,
): Promise<void> {
  const event = parseEvent(raw)
  if (!event) return

  if (event.type === 'session.started' && typeof event.session?.id === 'string') {
    if (event.session.id !== context.sessionId) {
      context.sessionId = event.session.id
    }
    try {
      await ensureLiveSessionMeter(context)
    } catch (error) {
      // The row is what billing and the sideband attach hang off, but a meter
      // write must never take the call — or the rest of this frame — with it.
      logLiveMeterFailure('session.started meter write', context, error)
    }
  }

  // GPT-Live standby: the idle timeout stopped inference and the session bills at
  // the standby rate until speech wakes it.
  if (event.type === 'session.paused') {
    if (context.standbySince === undefined) context.standbySince = Date.now()
  }
  if (event.type === 'session.resumed' || event.type === 'session.closed') {
    closeStandbyInterval(context)
  }

  const seconds =
    typeof event.usage?.seconds === 'number'
      ? event.usage.seconds
      : typeof event.session?.usage?.seconds === 'number'
        ? event.session.usage.seconds
        : null
  if (seconds !== null && Number.isFinite(seconds)) {
    const total = Math.max(0, seconds)
    // Keep the running cost on the row while the session is unbilled, so a
    // process that dies mid-call still charges its standby seconds correctly.
    const standby = Math.min(context.standbySeconds ?? 0, total)
    await (prisma as any).liveSessionMeter.updateMany({
      where: { sessionId: context.sessionId, billed: false },
      data: { seconds: total, rawUsd: liveCost(context.model, total, standby) },
    })
  }

  // Responses delegation wraps Responses events in response.event. Bill the
  // backend token usage through the same path as normal Responses calls.
  if (event.type === 'response.event') {
    const nested = event.event
    const response = nested?.response
    const responseId = response?.id ?? nested?.response_id
    const usage = response?.usage
    if (nested?.type === 'response.completed' && usage && (!responseId || !context.responseIds.has(responseId))) {
      if (responseId) context.responseIds.add(responseId)
      const totalInput = Number(usage.input_tokens ?? 0)
      const cachedInput = Number(usage.input_tokens_details?.cached_tokens ?? 0)
      const output = Number(usage.output_tokens ?? 0)
      if (context.backendModel && (totalInput || cachedInput || output)) {
        void recordUsage(
          context.tokenPayload,
          context.backendModel,
          totalInput - cachedInput,
          output,
          cachedInput,
          0,
        )
      }
    }
  }
}

/** Finalize and charge a session exactly once. */
export async function finalizeLiveSessionMeter(
  context: LiveSessionMeterContext,
  options: { confirmed: boolean; seconds?: number } = { confirmed: true },
): Promise<void> {
  const row = await (prisma as any).liveSessionMeter.findUnique({
    where: { sessionId: context.sessionId },
  }) as { billed: boolean; seconds: number; rawUsd: number; model: string; workspaceId: string; projectId: string | null; memberId: string } | null
  if (!row || row.billed) return

  const seconds = Math.max(0, options.seconds ?? row.seconds ?? 0)
  // A session that closes while parked still owes standby time up to the close.
  const standbySeconds = Math.min(closeStandbyInterval(context), seconds)
  // Token-billed sessions (Gemini Live) charge the running total the provider's
  // own usage reports produced; the row holds it in case this process is not the
  // one that saw the last event, and the in-memory total wins when it is fresher.
  const tokenBilled = !!liveEntry(row.model)?.livePricing
  const minuteCost =
    liveCost(row.model, seconds, standbySeconds) ||
    calculateLiveSessionCost(row.model, seconds, standbySeconds)
  const rawUsd = tokenBilled
    ? Math.max(row.rawUsd ?? 0, context.liveRawUsd ?? 0)
    : Math.max(minuteCost, row.rawUsd ?? 0)
  const billedUsd = rawUsd * MARKUP_MULTIPLIER

  // Claim before charging to make simultaneous close/error paths idempotent.
  const claimed = await (prisma as any).liveSessionMeter.updateMany({
    where: { sessionId: context.sessionId, billed: false },
    data: {
      billed: true,
      seconds,
      rawUsd,
      billedUsd,
      usageConfirmed: options.confirmed,
      endedAt: new Date(),
    },
  })
  if (!claimed.count) return

  try {
    if (billedUsd > 0) {
      const debit = await billingService.consumeUsage({
        workspaceId: row.workspaceId,
        projectId: row.projectId,
        memberId: row.memberId,
        actionType: 'ai_live_session_minutes',
        rawUsd,
        billedUsd,
        actionMetadata: {
          sessionId: context.sessionId,
          model: row.model,
          transport: context.transport,
          seconds,
          usageConfirmed: options.confirmed,
          ...(standbySeconds > 0 ? { standbySeconds } : {}),
          ...(tokenBilled && context.liveUsage ? { tokens: context.liveUsage } : {}),
        },
      })
      if (!debit.success) {
        // Leave the row retryable, matching voice-meter's webhook behavior.
        await (prisma as any).liveSessionMeter.updateMany({
          where: { sessionId: context.sessionId },
          data: { billed: false },
        })
      }
    }
  } catch (error) {
    await (prisma as any).liveSessionMeter.updateMany({
      where: { sessionId: context.sessionId },
      data: { billed: false },
    }).catch(() => {})
    throw error
  }
}
