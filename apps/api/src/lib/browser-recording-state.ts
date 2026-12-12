// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Server-side status of the browser recorder in local mode.
 *
 * The page that records tells this process when it starts and when it stops, and
 * every window polls the status so the floating indicator follows a recording
 * across tabs. That flag could only ever be cleared by the page that set it: a
 * tab closed or reloaded mid-recording left `isRecording: true` for the life of
 * the process, so every later window showed a stop control for a meeting nobody
 * was recording. The recorder's own traffic (its 60 s draft heartbeat and its
 * audio chunks) is the liveness signal now — if it goes quiet for longer than a
 * heartbeat can be late, the recording is over and the flag clears itself.
 */

export interface BrowserRecordingStatus {
  isRecording: boolean
  id: string | null
  /** Seconds since the recording started; 0 when not recording. */
  duration: number
}

/**
 * Three beats of the recorder's 60 s heartbeat, so one slow request or a laptop
 * asleep for a moment does not end a meeting, and a closed tab is noticed in
 * minutes rather than never.
 */
export const BROWSER_RECORDING_STALE_MS = 3 * 60_000

interface State {
  isRecording: boolean
  id: string | null
  startedAt: number
  lastActivityAt: number
}

const IDLE: State = { isRecording: false, id: null, startedAt: 0, lastActivityAt: 0 }

let state: State = { ...IDLE }

export function startBrowserRecording(id: string, now = Date.now()): void {
  state = { isRecording: true, id, startedAt: now, lastActivityAt: now }
}

/** Ends the recording and returns what a stop response needs. */
export function stopBrowserRecording(now = Date.now()): { id: string | null; duration: number } {
  const id = state.isRecording ? state.id : null
  const duration = state.isRecording ? Math.round((now - state.startedAt) / 1000) : 0
  state = { ...IDLE }
  return { id, duration }
}

/**
 * The recorder is alive: it saved its draft or sent audio for this recording.
 * Ignored when the id does not match, so a stale page cannot keep an old
 * recording alive.
 */
export function touchBrowserRecording(recordingId: string | null | undefined, now = Date.now()): void {
  if (!state.isRecording || !recordingId || state.id !== recordingId) return
  state = { ...state, lastActivityAt: now }
}

/** Whether a recording is running, clearing one whose recorder has gone quiet. */
export function browserRecordingStatus(now = Date.now()): BrowserRecordingStatus {
  if (state.isRecording && now - state.lastActivityAt > BROWSER_RECORDING_STALE_MS) {
    state = { ...IDLE }
  }
  return {
    isRecording: state.isRecording,
    id: state.id,
    duration: state.isRecording ? Math.round((now - state.startedAt) / 1000) : 0,
  }
}

/** Test hook: forget any recording without reporting it. */
export function resetBrowserRecording(): void {
  state = { ...IDLE }
}
