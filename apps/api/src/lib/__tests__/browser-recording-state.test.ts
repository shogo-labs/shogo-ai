// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A browser recording is only "running" while its recorder keeps checking in.
 * Before this, the flag could only be cleared by the page that set it, so a tab
 * closed mid-meeting left every later window showing a stop control for a
 * meeting nobody was recording (SHO-718).
 */
import { beforeEach, describe, expect, it } from 'bun:test'
import {
  BROWSER_RECORDING_STALE_MS,
  browserRecordingStatus,
  resetBrowserRecording,
  startBrowserRecording,
  stopBrowserRecording,
  touchBrowserRecording,
} from '../browser-recording-state'

const T0 = 1_700_000_000_000

describe('browser recording state', () => {
  beforeEach(() => resetBrowserRecording())

  it('is idle until a recording starts', () => {
    expect(browserRecordingStatus(T0)).toEqual({ isRecording: false, id: null, duration: 0 })
  })

  it('reports the recording and its duration once started', () => {
    startBrowserRecording('brec-1', T0)
    expect(browserRecordingStatus(T0 + 65_000)).toEqual({ isRecording: true, id: 'brec-1', duration: 65 })
  })

  it('stops on request, handing back the id and duration once', () => {
    startBrowserRecording('brec-1', T0)
    expect(stopBrowserRecording(T0 + 30_500)).toEqual({ id: 'brec-1', duration: 31 })
    expect(browserRecordingStatus(T0 + 31_000)).toEqual({ isRecording: false, id: null, duration: 0 })
    expect(stopBrowserRecording(T0 + 32_000)).toEqual({ id: null, duration: 0 })
  })

  it('ends a recording whose recorder went quiet', () => {
    startBrowserRecording('brec-1', T0)
    expect(browserRecordingStatus(T0 + BROWSER_RECORDING_STALE_MS).isRecording).toBe(true)
    expect(browserRecordingStatus(T0 + BROWSER_RECORDING_STALE_MS + 1)).toEqual({
      isRecording: false,
      id: null,
      duration: 0,
    })
  })

  it('stays alive while the recorder keeps checking in', () => {
    startBrowserRecording('brec-1', T0)
    // A heartbeat a minute, for ten minutes: never stale, and the duration still
    // counts from the start rather than from the last touch.
    for (let beat = 1; beat <= 10; beat += 1) {
      touchBrowserRecording('brec-1', T0 + beat * 60_000)
      expect(browserRecordingStatus(T0 + beat * 60_000 + 1).isRecording).toBe(true)
    }
    expect(browserRecordingStatus(T0 + 10 * 60_000)).toEqual({
      isRecording: true,
      id: 'brec-1',
      duration: 600,
    })
  })

  it('ignores a touch from a page that is not the recorder', () => {
    startBrowserRecording('brec-1', T0)
    touchBrowserRecording('brec-someone-else', T0 + 60_000)
    touchBrowserRecording(null, T0 + 60_000)
    expect(browserRecordingStatus(T0 + BROWSER_RECORDING_STALE_MS + 1).isRecording).toBe(false)
  })

  it('does not let a late touch revive a recording that already ended', () => {
    startBrowserRecording('brec-1', T0)
    expect(browserRecordingStatus(T0 + BROWSER_RECORDING_STALE_MS + 1).isRecording).toBe(false)
    touchBrowserRecording('brec-1', T0 + BROWSER_RECORDING_STALE_MS + 20_000)
    expect(browserRecordingStatus(T0 + BROWSER_RECORDING_STALE_MS + 21_000).isRecording).toBe(false)
  })
})
