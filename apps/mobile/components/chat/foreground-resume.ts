// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Pure decision logic for "the app came back to the foreground mid-turn".
 *
 * The reported bug (SHO-674): background the phone while an agent is
 * streaming, come back, and the chat sits on the partial reply it had when the
 * person left — for minutes, or for good. Two things made that happen:
 *
 *   1. The `AppState` → `active` handler ran `attachToLiveTurnIfAny` and then
 *      `repaintIfBehindPersistedTail`, and BOTH return immediately while
 *      `isStreaming` is true. After a background the socket is usually
 *      half-open: `useChat` still says `streaming` while no bytes arrive, so
 *      the one case that matters was the one the recheck skipped.
 *   2. The stall watchdog needed a full 180 s window to suspect a stream that
 *      had been provably dead since the app left (SHOGO-IOS-10:
 *      `elapsedMs 297363`, `probeAnswered false` — the first probe ran before
 *      the radio was back and the panel showed "Runtime unreachable").
 *
 * So returning to the foreground with a streaming body is its own decision,
 * and it needs the runtime's answer, not just client-side time. This module is
 * that decision, extracted (mirroring `stall-recovery.ts` /
 * `chat-stall-watchdog.ts`) so web (`visibilitychange`) and native
 * (`AppState`) share it and it can be tested without React or a device.
 */

import type { ChatTurnStatus } from "./probe-turn-status"

/**
 * How long a returned-to body gets to flush what the OS buffered for it before
 * it counts as silent.
 *
 * A live socket starts delivering the queued keepalives the moment the app is
 * active again, so a body with nothing to show inside this window is suspect.
 * Deliberately short: the watchdog already covers the slow case, and the whole
 * point is to stop waiting minutes for a socket that died while the app was
 * away.
 */
export const FOREGROUND_BYTE_GRACE_MS = 3_000

/**
 * Delays before each `/turn` probe on the resume path.
 *
 * The first probe used to run before the network was back and its silence was
 * read as "nothing is alive" (SHOGO-IOS-10: `probeAnswered false` on the very
 * first probe after a 5 minute background, and the panel fell through to a
 * hard `stop()` + Retry). Right after resume, an unanswered probe means "the
 * radio is not up yet", not "the runtime is gone", so the first one is free and
 * the rest back off (0.5 / 1 / 2 / 4 s) before any decision is made.
 */
export const FOREGROUND_PROBE_BACKOFF_MS = [0, 500, 1_000, 2_000, 4_000] as const

export interface ForegroundTurnProbe {
  /** Whether the runtime answered at all (see `ChatTurnSnapshot`). */
  answered: boolean
  status: ChatTurnStatus
}

export type ForegroundResumeAction =
  /** Nothing is streaming — the caller keeps the ordinary attach/repaint path. */
  | "idle"
  /** Bytes are still arriving: leave the live body alone. */
  | "healthy"
  /**
   * The body stayed silent, so ask the runtime. The answer decides between
   * `stop-and-reattach` / `stop-and-reload` / `stop-and-verify` below; this
   * action itself means "probe again" while the network wakes up.
   */
  | "probe"
  /** The turn is still running: drop the dead body and reattach from `lastSeq`. */
  | "stop-and-reattach"
  /** The turn already ended: drop the body and paint the full saved reply. */
  | "stop-and-reload"
  /** The runtime holds no turn for this session: paint history, verify, then Retry. */
  | "stop-and-verify"
  /** Every probe went unanswered — the existing unanswered path applies. */
  | "retry-banner"

export interface ForegroundResumeInput {
  /** `useChat` still believes a turn is in flight. */
  isStreaming: boolean
  /** Wall-clock ms since the last wire byte / `data-*` frame. */
  msSinceLastByte: number
  /** The runtime's answer. Omitted means "not asked yet". */
  probe?: ForegroundTurnProbe | null
  /** Override for {@link FOREGROUND_BYTE_GRACE_MS}. */
  graceMs?: number
}

/**
 * What the foreground handler should do about the stream on screen.
 *
 * `idle` is the only action that hands control back to the old
 * `attachToLiveTurnIfAny` → `repaintIfBehindPersistedTail` pair; everything
 * else is decided here so native and web cannot drift.
 */
export function decideForegroundResume(
  input: ForegroundResumeInput,
): ForegroundResumeAction {
  if (!input.isStreaming) return "idle"
  const graceMs = input.graceMs ?? FOREGROUND_BYTE_GRACE_MS
  // A negative elapsed is clock skew, not a stall — treat it as fresh bytes.
  if (input.msSinceLastByte < graceMs) return "healthy"

  const probe = input.probe
  if (!probe || !probe.answered) return "probe"

  if (probe.status === "active") return "stop-and-reattach"
  if (
    probe.status === "completed" ||
    probe.status === "failed" ||
    probe.status === "aborted"
  ) {
    return "stop-and-reload"
  }
  return "stop-and-verify"
}

export interface ForegroundResumeResult {
  /** Never `"probe"`: an exhausted probe budget becomes `"retry-banner"`. */
  action: Exclude<ForegroundResumeAction, "probe">
  /** The first answered probe, or null when every attempt went unanswered. */
  probe: ForegroundTurnProbe | null
  attempts: number
  /** The caller moved on (session/turn switch) while a probe was in flight. */
  cancelled: boolean
}

/**
 * Run the foreground decision to a conclusion, retrying an unanswered probe
 * with {@link FOREGROUND_PROBE_BACKOFF_MS} before anything is decided.
 *
 * `sleep` is injectable so tests do not wait the real 7.5 s.
 */
export async function resumeTurnAfterForeground(opts: {
  isStreaming: boolean
  /** Read AFTER the flush grace — a body that delivered bytes is healthy. */
  msSinceLastByte: number
  probe: () => Promise<ForegroundTurnProbe>
  delaysMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
  graceMs?: number
  isCancelled?: () => boolean
}): Promise<ForegroundResumeResult> {
  const delays = opts.delaysMs ?? FOREGROUND_PROBE_BACKOFF_MS
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const cancelled = () => Boolean(opts.isCancelled?.())

  let action = decideForegroundResume({
    isStreaming: opts.isStreaming,
    msSinceLastByte: opts.msSinceLastByte,
    graceMs: opts.graceMs,
  })
  if (action !== "probe") {
    return { action: action as ForegroundResumeResult["action"], probe: null, attempts: 0, cancelled: false }
  }

  let attempts = 0
  for (const delay of delays) {
    if (cancelled()) break
    if (delay > 0) await sleep(delay)
    if (cancelled()) break
    attempts += 1
    let probe: ForegroundTurnProbe = { answered: false, status: "unknown" }
    try {
      probe = await opts.probe()
    } catch {
      probe = { answered: false, status: "unknown" }
    }
    if (cancelled()) break
    action = decideForegroundResume({
      isStreaming: opts.isStreaming,
      msSinceLastByte: opts.msSinceLastByte,
      probe,
      graceMs: opts.graceMs,
    })
    if (action !== "probe") {
      return { action, probe, attempts, cancelled: false }
    }
  }

  // Still unanswered after the network-wake retries: fall back to the
  // pre-existing unanswered path (drop the body, offer Retry).
  return {
    action: cancelled() ? "idle" : "retry-banner",
    probe: null,
    attempts,
    cancelled: cancelled(),
  }
}

export interface AppLifecycleSnapshot {
  /** `Platform.OS` — `"web"`, `"ios"`, `"android"`, … */
  platform: string
  /** `document.visibilityState === "hidden"` (web only). */
  documentHidden?: boolean
  /** `AppState.currentState` (native). */
  appState?: string | null
}

/**
 * Whether the app is on screen right now.
 *
 * Native `AppState` reports `"unknown"` on the very first read after launch,
 * and that must not count as "backgrounded" — parking recovery there would
 * leave a turn nobody follows. Only a state we know is away (`background` /
 * `inactive`) stops the work.
 */
export function isAppForeground(state: AppLifecycleSnapshot): boolean {
  if (state.platform === "web") return !state.documentHidden
  return state.appState !== "background" && state.appState !== "inactive"
}

export type StallRecoveryGate = "run" | "park"

/**
 * §D of SHO-674: a recovery must not spend its probe budget while the app is
 * away.
 *
 * Android kills the socket the moment the app is backgrounded (SHOGO-ANDROID-5,
 * ANDROID-2C `chat_stall_recovery_gave_up`, 52 events: every one of the 12
 * probes ran against a blocked radio, so recovery gave up and nothing re-armed
 * it). Parked here, restarted by the foreground handler.
 */
export function stallRecoveryGate(appActive: boolean): StallRecoveryGate {
  return appActive ? "run" : "park"
}
