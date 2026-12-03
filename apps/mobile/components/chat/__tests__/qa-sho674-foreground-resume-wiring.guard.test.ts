// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA (SHO-674) — the foreground re-check must actually run for a turn that
 * `useChat` still calls `streaming`.
 *
 * `foreground-resume.test.ts` proves the decision (`decideForegroundResume` /
 * `resumeTurnAfterForeground`), but the production bug was in the *wiring*:
 * the `AppState` handler called `attachToLiveTurnIfAny()` +
 * `repaintIfBehindPersistedTail()`, and both return immediately while
 * `isStreamingRef` is true. After a background the socket is half-open, so the
 * one case that mattered was the one the recheck skipped (SHOGO-IOS-10:
 * `elapsedMs 297363`, `probeAnswered false`, Retry over a running turn).
 *
 * A decision function cannot regress that, and a mutation of the panel would
 * only be caught by a device or a browser spec. This is the cheap structural
 * half, in the same idiom as `chat-panel-inactive-tab.guard.test.ts`: the five
 * places the fix connects to the panel, so deleting one of them reds here
 * instead of shipping a fix that fixes nothing.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const MOBILE = join(import.meta.dir, '../../..')
const panel = readFileSync(join(MOBILE, 'components/chat/ChatPanel.tsx'), 'utf8')

/** The `onForeground` callback plus the two listeners that drive it. */
const foregroundRegion = panel.slice(
  panel.indexOf('const onForeground = useCallback('),
  panel.indexOf('const wasTransportStreamingRef'),
)
/** The stall-recovery loop, from its gate to the per-turn attempt budget. */
const recoveryRegion = panel.slice(
  panel.indexOf('const attemptStallRecovery = useCallback('),
  panel.indexOf('stallRecoveryRef.current = attemptStallRecovery'),
)
/** The stall watchdog effect's tick. */
const watchdogRegion = panel.slice(
  panel.indexOf('if (!isStreaming || !isActive) return'),
  panel.indexOf('if (decision === "stay-attached")'),
)
/** The durable-turn lifecycle markers, where `turnStarted` is tracked. */
const lifecycleRegion = panel.slice(
  panel.indexOf('if (dataPart.type === "data-turn-start")'),
  panel.indexOf('if (dataPart.type === "data-turn-complete")'),
)

describe('foreground re-check is wired for both platforms (SHO-674 §A/§8)', () => {
  test('the regions the rest of this file asserts on still exist', () => {
    expect(foregroundRegion.length).toBeGreaterThan(2_000)
    expect(recoveryRegion.length).toBeGreaterThan(1_000)
    expect(watchdogRegion.length).toBeGreaterThan(500)
    expect(lifecycleRegion.length).toBeGreaterThan(200)
  })

  test('native AppState and web visibilitychange/focus call the one handler', () => {
    expect(foregroundRegion).toContain('AppState.addEventListener("change"')
    expect(foregroundRegion).toContain('if (state === "active") onForeground()')
    expect(foregroundRegion).toContain('document.addEventListener("visibilitychange", onVisibility)')
    expect(foregroundRegion).toContain('window.addEventListener("focus", onForeground)')
    // The old code handed both of these to `recheck()`, which skipped a
    // streaming turn; nothing may call the idle pair from a listener again.
    expect(foregroundRegion).not.toContain('const recheck = () =>')
  })
})

describe('a streaming turn is decided, not skipped (SHO-674 §A)', () => {
  test('the streaming branch is handled before the idle attach/repaint pair', () => {
    const streamingBranch = foregroundRegion.indexOf('if (isStreamingRef.current)')
    const attach = foregroundRegion.indexOf('attachToLiveTurnIfAny()')
    expect(streamingBranch).toBeGreaterThan(-1)
    expect(attach).toBeGreaterThan(-1)
    // Reading order = run order here: the streaming branch returns, so the
    // attach/repaint pair only runs for a turn that is not streaming.
    expect(streamingBranch).toBeLessThan(attach)
  })

  test('the streaming branch asks the runtime through the shared decision', () => {
    expect(foregroundRegion).toContain('resumeTurnAfterForeground({')
    expect(foregroundRegion).toContain('FOREGROUND_BYTE_GRACE_MS')
    // All four outcomes act: reattach, reload saved history, verify, Retry.
    expect(foregroundRegion).toContain('"stop-and-reattach"')
    expect(foregroundRegion).toContain('"stop-and-reload"')
    expect(foregroundRegion).toContain('"stop-and-verify"')
    expect(foregroundRegion).toContain('guardedAutoResumeStream("stall-recovery")')
  })

  test('the progress clock is reset on a real return, not on every window focus', () => {
    // The `document`-only listener that reset it never fired on native; the
    // reset now lives in the shared handler and is gated on having been away.
    expect(panel).not.toContain('resolveProgressAfterVisibilityChange')
    expect(foregroundRegion).toContain('const wasAway = appBackgroundedAtRef.current !== null')
    expect(foregroundRegion).toContain('if (wasAway) lastChatProgressAtRef.current = now')
  })
})

describe('nothing probes while the app is away (SHO-674 §D)', () => {
  test('the watchdog tick returns before probing in the background', () => {
    const gate = watchdogRegion.indexOf('if (!appIsForegroundNow()) return')
    expect(gate).toBeGreaterThan(-1)
    expect(gate).toBeLessThan(watchdogRegion.indexOf('isChatStalled({'))
    expect(gate).toBeLessThan(watchdogRegion.indexOf('probeChatTurnBounded('))
  })

  test('attemptStallRecovery parks instead of spending its budget', () => {
    const gate = recoveryRegion.indexOf('stallRecoveryGate(appIsForegroundNow()) === "park"')
    expect(gate).toBeGreaterThan(-1)
    // Before the probe loop, and before the in-flight flag is set.
    expect(gate).toBeLessThan(recoveryRegion.indexOf('for (let attempt = 1'))
    expect(gate).toBeLessThan(recoveryRegion.indexOf('stallRecoveryInFlightRef.current = true'))
    // Parked work is restarted by the foreground handler.
    expect(foregroundRegion).toContain('parkedStallRecoveryRef.current')
    expect(foregroundRegion).toContain('stallRecoveryRef.current?.()')
  })
})

describe('the stall threshold matches the runtime heartbeat (SHO-674 §B)', () => {
  test('turn-start is tracked from the frame the runtime sends it with', () => {
    expect(lifecycleRegion).toContain('turnStreamStartedRef.current = true')
    // A new send is pre-turn-start again, or a cold start would get the short
    // threshold it was written to avoid.
    expect(panel.match(/turnStreamStartedRef\.current = false/g)?.length ?? 0).toBeGreaterThanOrEqual(3)
  })

  test('both the trip test and the decision get turnStarted', () => {
    expect(watchdogRegion).toContain('turnStreamStartedRef.current && currentTurnIdRef.current !== null')
    expect(watchdogRegion).toContain('turnStarted,')
    const stalledCall = watchdogRegion.slice(
      watchdogRegion.indexOf('isChatStalled({'),
      watchdogRegion.indexOf('isChatStalled({') + 300,
    )
    expect(stalledCall).toContain('turnStarted')
    const decisionCall = watchdogRegion.slice(watchdogRegion.indexOf('decideStallTrip({'))
    expect(decisionCall.slice(0, 300)).toContain('turnStarted')
  })
})
