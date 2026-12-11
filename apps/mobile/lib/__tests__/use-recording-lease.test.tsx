// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-718 — only the window that started a recording may renew it.
 *
 * The floating indicator runs `useRecording()` in another window. It learns the
 * id from `/api/local/meetings/recording/status`, and its 60 s draft heartbeat
 * then renewed the server-side lease for a recording nobody was recording. A tab
 * closed mid-recording therefore kept the indicator (and its stop control) on
 * screen for the life of the process, on every page, over whatever was at
 * top-right — which is what turned one red spec into three.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { act, cleanup, renderHook } from '@testing-library/react'

/** Every draft save this window sent, in order. */
const beats: string[] = []
/** What `/api/local/meetings/recording/status` answers, as another window would see it. */
let status = { isRecording: false, id: null as string | null, duration: 0 }
/** The id `/api/local/meetings/recording/start` hands this window. */
let startedId = 'brec-mine'

const realLiveAudio = await import('../live-audio')
const realLiveTranscription = await import('../live-transcription')

// The real `../api`, `../platform-config`, `../native-recorder` and
// `../meetings-api` pull Expo modules that are not linked under `bun test`, so
// these four are replaced outright with the surface `useRecording` uses.
mock.module('../api', () => ({
  API_URL: 'http://localhost:8002',
  createHttpClient: () => ({
    get: async (path: string) => ({
      data: path.includes('recording/status') ? status : {},
    }),
    post: async (path: string) => ({
      data: path.includes('recording/start') ? { id: startedId } : {},
    }),
    patch: async () => ({ data: {} }),
    put: async () => ({ data: {} }),
  }),
}))

mock.module('../platform-config', () => ({
  usePlatformConfig: () => ({ localMode: true, configLoaded: true }),
}))

mock.module('../native-recorder', () => ({
  useNativeRecorder: () => ({
    available: false,
    isRecording: false,
    duration: 0,
    start: async () => ({}),
    stop: async () => null,
    pcm: { available: false, start: async () => false, stop: async () => {} },
  }),
}))

mock.module('../meetings-api', () => {
  class LiveTranscriptionError extends Error {
    constructor(message: string, readonly status: number) {
      super(message)
    }
  }
  return {
    LiveTranscriptionError,
    liveEventsUrl: (workspaceId: string, recordingId: string) => `/api/workspaces/${workspaceId}/meetings/recordings/${recordingId}/live/events`,
    meetingsApi: () => ({
      saveRecordingDraft: async (recordingId: string) => {
        beats.push(recordingId)
        return null
      },
      getRecordingDraft: async () => null,
    }),
    notifyMeetingsChanged: () => {},
    postLiveChunk: async () => ({ transcript: { segments: [] } }),
    requestStreamTicket: async () => ({ ticket: 't', path: '/api/meetings/live-stream', backend: 'openai' }),
    uploadMeetingAudio: async () => null,
    usePersonalMeetingsWorkspaceId: () => 'ws-1',
  }
})

// The mic tap and the socket are not what this test is about; ownership is
// decided before either is touched.
mock.module('../live-audio', () => ({
  ...realLiveAudio,
  createLiveAudioContext: () => null,
  createPcmTap: () => null,
}))

mock.module('../live-transcription', () => ({
  ...realLiveTranscription,
  startAdaptiveLive: () => ({
    stop: async () => ({ complete: false, chunks: 0, seconds: 0 }),
  }),
}))

const { useRecording } = await import('../use-recording')

/** Let the status poll land and React commit. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
}

beforeEach(() => {
  beats.length = 0
  status = { isRecording: false, id: null, duration: 0 }
  startedId = 'brec-mine'
  ;(globalThis as any).MediaRecorder = class {
    static isTypeSupported() {
      return true
    }
    state = 'inactive'
    mimeType = 'audio/webm'
    ondataavailable: ((event: any) => void) | null = null
    onstop: (() => void) | null = null
    start() {
      this.state = 'recording'
    }
    stop() {
      this.state = 'inactive'
      // The real recorder fires `onstop` (the upload) after stopping.
      queueMicrotask(() => this.onstop?.())
    }
  }
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
  })
})

afterEach(() => cleanup())

describe('recording lease', () => {
  test('a window that only observes a recording does not renew its lease', async () => {
    // Another tab started it; this window sees it through the status poll.
    status = { isRecording: true, id: 'brec-elsewhere', duration: 42 }
    const { result } = renderHook(() => useRecording())
    await settle()

    expect(result.current.isRecording).toBe(true)
    expect(result.current.recordingId).toBe('brec-elsewhere')
    expect(beats).toEqual([])
  })

  test('the window that started the recording keeps its lease alive', async () => {
    const { result } = renderHook(() => useRecording())
    await settle()

    await act(async () => {
      await result.current.startRecording()
    })
    await settle()

    expect(result.current.isRecording).toBe(true)
    expect(result.current.recordingId).toBe('brec-mine')
    expect(beats).toEqual(['brec-mine'])
  })

  test('stopping the recording hands the lease back', async () => {
    const { result } = renderHook(() => useRecording())
    await settle()
    await act(async () => {
      await result.current.startRecording()
    })
    await settle()
    expect(beats).toEqual(['brec-mine'])

    beats.length = 0
    await act(async () => {
      await result.current.stopRecording()
    })
    await settle()
    // No further heartbeat for a recording this window no longer owns.
    expect(beats).toEqual([])
  })
})
