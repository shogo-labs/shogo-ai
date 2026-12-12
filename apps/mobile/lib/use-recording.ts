// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react'
import { Platform } from 'react-native'
import { createHttpClient, API_URL } from './api'
import { usePlatformConfig } from './platform-config'
import { useNativeRecorder } from './native-recorder'
import {
  LiveTranscriptionError,
  liveEventsUrl,
  meetingsApi,
  notifyMeetingsChanged,
  postLiveChunk,
  requestStreamTicket,
  uploadMeetingAudio,
  usePersonalMeetingsWorkspaceId,
  type TranscriptSegmentView,
} from './meetings-api'
import { createLiveAudioContext, createPcmTap, createPushTap, type LiveCapture, type PcmTap } from './live-audio'
import { NATIVE_PCM_SAMPLE_RATE } from './native-pcm'
import { toWsBase } from './live-stream'
import { startAdaptiveLive } from './live-transcription'
import { useLiveMeetingTranscript } from './use-live-meeting-transcript'
import { errorMessage } from './error-message'

export { formatDuration } from './format-duration'

/** Shown when the desktop recorder reports `mic_permission_denied`. */
const MIC_BLOCKED_MESSAGE =
  'Microphone access is blocked. Allow Shogo in System Settings > Privacy & Security > Microphone, then try again.'

/**
 * Rough notes typed while recording, shared by every `useRecording()` caller
 * so stopping from the floating indicator still sends what the meetings
 * screen captured.
 */
let recordingNotes = ''
const notesListeners = new Set<() => void>()
function setRecordingNotes(next: string) {
  recordingNotes = next
  notesListeners.forEach((l) => l())
}
function subscribeRecordingNotes(listener: () => void) {
  notesListeners.add(listener)
  return () => notesListeners.delete(listener)
}
const getRecordingNotes = () => recordingNotes

export interface LiveTranscriptState {
  segments: TranscriptSegmentView[]
  /** Words still being said; the next settled segment replaces it. */
  partial: string | null
  /** Why live transcription stopped, shown instead of the transcript. */
  unavailable: string | null
  /** A problem that doesn't stop the transcript (some audio was skipped), shown beneath it. */
  notice: string | null
}

const EMPTY_LIVE: LiveTranscriptState = { segments: [], partial: null, unavailable: null, notice: null }
const LIVE_NO_TEXT_NOTICE = 'No live words yet. Check Settings; the full transcript is still made when you stop.'
let liveTranscript: LiveTranscriptState = EMPTY_LIVE
const liveListeners = new Set<() => void>()
function setLiveTranscript(next: Partial<LiveTranscriptState> | null) {
  liveTranscript = next ? { ...liveTranscript, ...next } : EMPTY_LIVE
  liveListeners.forEach((l) => l())
}
function subscribeLive(listener: () => void) {
  liveListeners.add(listener)
  return () => liveListeners.delete(listener)
}
const getLiveTranscript = () => liveTranscript

/** Must stay well under the server's stale-draft window (10 minutes). */
const RECORDING_HEARTBEAT_MS = 60_000

/**
 * How long a recording waits for the personal workspace id before it gives up
 * and uploads chunks instead. The id comes from a lookup that runs behind the
 * first screen (SHO-705), so it can land after the person has pressed record;
 * on a cold stack that used to mean the live transcript never even asked for a
 * ticket. Long enough to cover that lookup, short enough that a genuinely
 * missing workspace still falls back rather than hanging the recorder.
 */
const WORKSPACE_ID_WAIT_MS = 20_000

/** Callers parked until the hook above sees a workspace id for the first time. */
const workspaceWaiters = new Set<(id: string) => void>()

function newRecordingId(): string {
  return `wrec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function getDesktop(): any | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null
  const d = (window as any).shogoDesktop
  return d?.isDesktop ? d : null
}

/**
 * Hook for managing meeting recording state.
 *
 * Works in four modes:
 *  - Electron desktop: communicates via window.shogoDesktop IPC bridge
 *  - Browser/local mode: captures audio via MediaRecorder, uploads to API
 *  - Browser/cloud and native phone: records locally, uploads to the
 *    personal workspace for server-side transcription
 *  - API polling fallback: polls status for external recording sources
 *
 * Notes typed while recording are saved to the recording's draft meeting
 * when the server knows the recording id (desktop + local), and sent with
 * the upload otherwise.
 */
export function useRecording() {
  const [isRecording, setIsRecording] = useState(false)
  const [duration, setDuration] = useState(0)
  const [recordingId, setRecordingId] = useState<string | null>(null)
  const [isUploading, setIsUploading] = useState(false)
  const desktop = useRef(getDesktop())
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const durationRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)
  const recordingStartTime = useRef<number>(0)
  const { localMode, configLoaded } = usePlatformConfig()
  const native = useNativeRecorder()
  const workspaceId = usePersonalMeetingsWorkspaceId()
  const workspaceIdRef = useRef(workspaceId)
  workspaceIdRef.current = workspaceId
  // Callers that need the id the moment it exists (the live-transcript ticket
  // does) wait here instead of failing; see `resolveWorkspaceId`.
  useEffect(() => {
    if (!workspaceId) return
    for (const resolve of workspaceWaiters) resolve(workspaceId)
    workspaceWaiters.clear()
  }, [workspaceId])
  const notes = useSyncExternalStore(subscribeRecordingNotes, getRecordingNotes, getRecordingNotes)
  const live = useSyncExternalStore(subscribeLive, getLiveTranscript, getLiveTranscript)
  const [error, setError] = useState<string | null>(null)
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const liveCaptureRef = useRef<LiveCapture | null>(null)
  const liveNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * The recording this window started. Only it may renew the recording's
   * server-side lease: the floating indicator runs this hook in another window,
   * adopts the id from the status poll, and its draft heartbeat used to renew a
   * recording nobody was recording — so a tab closed mid-recording kept the
   * indicator (and its stop control) on screen for the life of the process.
   */
  const ownedRecordingIdRef = useRef<string | null>(null)

  /**
   * The personal workspace id, waiting for it when the lookup behind first paint
   * has not landed yet. Recording can start before it does, and the ticket
   * request cannot be minted without it — so ask for a few more seconds instead
   * of declaring the live transcript unavailable.
   */
  const resolveWorkspaceId = useCallback((): Promise<string> => {
    const current = workspaceIdRef.current
    if (current) return Promise.resolve(current)
    return new Promise<string>((resolve, reject) => {
      const wait = (id: string) => {
        clearTimeout(timer)
        workspaceWaiters.delete(wait)
        resolve(id)
      }
      const timer = setTimeout(() => {
        workspaceWaiters.delete(wait)
        reject(new Error('Personal workspace not loaded'))
      }, WORKSPACE_ID_WAIT_MS)
      workspaceWaiters.add(wait)
    })
  }, [])

  /**
   * Transcribe the browser's mic stream into the draft meeting: streamed in
   * real time when the server can, in uploaded chunks when it can't.
   */
  const beginLive = useCallback((tap: PcmTap, liveRecordingId: string): LiveCapture => {
    if (liveNoticeTimerRef.current) clearTimeout(liveNoticeTimerRef.current)
    let announced = false
    const clearNoTextNotice = () => {
      if (liveNoticeTimerRef.current) {
        clearTimeout(liveNoticeTimerRef.current)
        liveNoticeTimerRef.current = null
      }
    }
    liveNoticeTimerRef.current = setTimeout(() => {
      liveNoticeTimerRef.current = null
      const current = getLiveTranscript()
      if (!current.segments.length && !current.partial && !current.unavailable) {
        setLiveTranscript({ notice: LIVE_NO_TEXT_NOTICE })
      }
    }, 10_000)
    const announce = () => {
      if (announced) return
      announced = true
      notifyMeetingsChanged()
    }
    let streamed: TranscriptSegmentView[] = []
    const capture: LiveCapture = startAdaptiveLive({
      tap,
      wsBase: toWsBase(API_URL),
      getTicket: async () => {
        // The workspace lookup runs behind the first screen (SHO-705), so wait
        // for it rather than throwing and silently dropping to chunk upload.
        return requestStreamTicket(await resolveWorkspaceId(), liveRecordingId)
      },
      onMode: (mode) => {
        if (mode === 'chunks') {
          clearNoTextNotice()
          setLiveTranscript({
            notice: 'Live streaming is unavailable. Check Settings; the full transcript is still made when you stop.',
          })
        } else {
          setLiveTranscript({ notice: null })
        }
      },
      handlers: {
        onPartial: (message) => {
          clearNoTextNotice()
          setLiveTranscript({ partial: message.text, unavailable: null })
          announce()
        },
        onFinal: (message) => {
          clearNoTextNotice()
          streamed = [...streamed, message.segment]
          setLiveTranscript({ segments: streamed, partial: null, unavailable: null, notice: null })
          announce()
        },
        onStatus: (message) => setLiveTranscript({ notice: message.state === 'error' ? (message.message ?? null) : null }),
      },
      postChunk: async (chunk) => {
        // Read at send time: recording can start before the workspace id loads.
        const wsId = workspaceIdRef.current
        if (!wsId) throw new Error('Personal workspace not loaded')
        try {
          const res = await postLiveChunk(wsId, liveRecordingId, chunk)
          clearNoTextNotice()
          setLiveTranscript({ segments: res.transcript.segments, partial: null, unavailable: null, notice: null })
          announce()
        } catch (err) {
          // 409/404: the recording finished or isn't ours. 503: no transcription backend, so every chunk would fail.
          if (err instanceof LiveTranscriptionError && (err.status === 503 || err.status === 409 || err.status === 404)) {
            if (err.status === 503) setLiveTranscript({ unavailable: err.message })
            void liveCaptureRef.current?.stop({ discard: true })
          }
          throw err
        }
      },
    })
    liveCaptureRef.current = capture
    return capture
  }, [])

  const startLive = useCallback(
    (stream: MediaStream, liveRecordingId: string, audioContext: AudioContext | null) => {
      setLiveTranscript(null)
      const tap = createPcmTap(stream, audioContext)
      if (!tap) {
        void audioContext?.close().catch(() => {})
        setLiveTranscript({
          unavailable: 'Live streaming is unavailable. Check Settings; the full transcript is still made when you stop.',
        })
        return
      }
      beginLive(tap, liveRecordingId)
    },
    [beginLive],
  )

  /** Phone: live transcript from the native PCM tap, alongside the m4a that expo-audio records. */
  const startNativeLive = useCallback(
    async (liveRecordingId: string) => {
      setLiveTranscript(null)
      if (!native.pcm.available) return
      const tap = createPushTap(NATIVE_PCM_SAMPLE_RATE)
      const capture = beginLive(tap, liveRecordingId)
      const started = await native.pcm.start((frame) => tap.push(frame))
      if (!started && liveCaptureRef.current === capture) {
        liveCaptureRef.current = null
        void capture.stop({ discard: true })
      }
    },
    [beginLive, native],
  )

  /** Resolves to the chunk count to send with the upload when the live transcript covers the whole recording. */
  const stopLive = useCallback(async (recordingSeconds: number): Promise<number | undefined> => {
    if (liveNoticeTimerRef.current) {
      clearTimeout(liveNoticeTimerRef.current)
      liveNoticeTimerRef.current = null
    }
    const capture = liveCaptureRef.current
    liveCaptureRef.current = null
    if (!capture) return undefined
    const summary = await capture.stop()
    // Allow for the mic starting a moment after the recording clock.
    return summary.complete && summary.seconds >= recordingSeconds - 3 ? summary.chunks : undefined
  }, [])

  // Electron IPC mode
  useEffect(() => {
    const d = desktop.current
    if (!d) return

    d.getRecordingStatus().then((status: any) => {
      setIsRecording(status.isRecording)
      setDuration(status.duration)
      setRecordingId(status.id)
    })

    const onStarted = (data: { id: string; path: string }) => {
      setIsRecording(true)
      setRecordingId(data.id)
      setDuration(0)
      setRecordingNotes('')
      setLiveTranscript(null)
    }

    const onDuration = (data: { id: string; duration: number }) => {
      setDuration(data.duration)
    }

    const onStopped = (data: { id: string; audioPath: string; duration: number; liveChunks?: number }) => {
      setIsRecording(false)
      setRecordingId(null)
      setDuration(0)

      // In the Electron IPC flow, we create the meeting here because the API's
      // /recording/stop endpoint is not called (only IPC is used).
      // `recordingId` finishes the draft the island's notepad wrote into.
      const http = createHttpClient()
      http.post('/api/local/meetings', {
        audioPath: data.audioPath,
        duration: data.duration,
        recordingId: data.id,
        liveChunks: data.liveChunks,
      })
        .catch((err: any) => console.error('Failed to create meeting record:', err))
        .finally(notifyMeetingsChanged)
      setRecordingNotes('')
      setLiveTranscript(null)
    }

    d.onRecordingStarted(onStarted)
    d.onRecordingDuration(onDuration)
    d.onRecordingStopped(onStopped)

    return () => {
      d.removeRecordingListeners?.()
    }
  }, [])

  // Desktop: the main process sends live chunks without a session, so tell it
  // which workspace this app reads meetings from.
  useEffect(() => {
    if (workspaceId) desktop.current?.setMeetingsWorkspace?.(workspaceId)
  }, [workspaceId])

  // Desktop: the main process streams audio to the API; watch the transcript form.
  const watchDesktopLive = !!desktop.current && isRecording && !!recordingId && !!workspaceId
  const pollDraft = useCallback(async () => {
    if (!workspaceId || !recordingId) return null
    const draft = await meetingsApi(workspaceId).getRecordingDraft(recordingId)
    return draft ? { transcript: draft.transcript, status: draft.status } : null
  }, [workspaceId, recordingId])
  const desktopLive = useLiveMeetingTranscript({
    url: watchDesktopLive && workspaceId && recordingId ? liveEventsUrl(workspaceId, recordingId) : null,
    poll: pollDraft,
  })
  useEffect(() => {
    if (!watchDesktopLive) return
    setLiveTranscript({
      segments: desktopLive.segments,
      partial: desktopLive.partial,
      notice: desktopLive.notice,
      unavailable: null,
    })
  }, [watchDesktopLive, desktopLive])

  // API polling mode (non-Electron, local only): poll frequently while recording, slowly when idle
  useEffect(() => {
    if (desktop.current) return
    if (Platform.OS !== 'web') return
    if (!configLoaded || !localMode) return
    // Don't poll while we have an active browser MediaRecorder — we manage state locally
    if (mediaRecorderRef.current) return

    const http = createHttpClient()
    const poll = async () => {
      try {
        const { data } = await http.get<{
          isRecording: boolean
          id: string | null
          duration: number
        }>('/api/local/meetings/recording/status')
        if (!mediaRecorderRef.current) {
          setIsRecording(data.isRecording)
          setRecordingId(data.id)
          setDuration(data.duration)
        }
      } catch {}
    }

    poll()

    const interval = isRecording ? 1_000 : 10_000
    pollRef.current = setInterval(poll, interval)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [isRecording, configLoaded, localMode])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (durationRef.current) clearInterval(durationRef.current)
      if (liveNoticeTimerRef.current) clearTimeout(liveNoticeTimerRef.current)
      liveCaptureRef.current?.stop({ discard: true })
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
      }
    }
  }, [])

  const uploadAudio = useCallback(async (blob: Blob, recDuration: number, localRecordingId: string | null, liveChunks?: number) => {
    setIsUploading(true)
    try {
      let uploadBlob = blob
      let filename = 'recording.webm'

      try {
        const wavBlob = await convertToWav(blob)
        if (wavBlob.size > 44) {
          uploadBlob = wavBlob
          filename = 'recording.wav'
          console.log(`[Recording] Converted to WAV: ${wavBlob.size} bytes`)
        } else {
          console.warn('[Recording] WAV conversion produced empty file, uploading raw audio')
        }
      } catch (convErr: any) {
        console.warn('[Recording] WAV conversion failed, uploading raw audio:', errorMessage(convErr))
      }

      // Use raw fetch because the SDK HttpClient JSON-serializes all bodies,
      // which would turn FormData into "{}" instead of multipart.
      const formData = new FormData()
      formData.append('audio', uploadBlob, filename)
      formData.append('duration', String(recDuration))
      if (localRecordingId) formData.append('recordingId', localRecordingId)
      if (liveChunks !== undefined) formData.append('liveChunks', String(liveChunks))

      const res = await fetch(`${API_URL}/api/local/meetings/recording/upload`, {
        method: 'POST',
        body: formData,
        credentials: Platform.OS === 'web' ? 'include' : 'omit',
      })

      if (!res.ok) {
        const errBody = await res.text()
        console.error('Upload failed:', res.status, errBody)
      }
    } catch (err: any) {
      console.error('Failed to upload recording:', err)
    } finally {
      setIsUploading(false)
      notifyMeetingsChanged()
    }
  }, [])

  const isDesktop = !!desktop.current
  const nativeMode = Platform.OS !== 'web' && native.available
  // Cloud web has no local recording bridge: record in the page, upload to the workspace.
  const cloudBrowser = Platform.OS === 'web' && !isDesktop && configLoaded && !localMode

  // Keep the draft alive: the server closes drafts that stop checking in.
  // Desktop's main process heartbeats for itself, and a window that only shows
  // the indicator for someone else's recording must not renew the lease (see
  // `ownedRecordingIdRef`).
  const browserRecording = (nativeMode ? native.isRecording : isRecording) && !isDesktop && (localMode || cloudBrowser || nativeMode)
  useEffect(() => {
    if (!browserRecording || !recordingId || ownedRecordingIdRef.current !== recordingId) return
    const beat = () => {
      const wsId = workspaceIdRef.current
      if (wsId) meetingsApi(wsId).saveRecordingDraft(recordingId, {}).catch(() => {})
    }
    beat()
    const interval = setInterval(beat, RECORDING_HEARTBEAT_MS)
    return () => clearInterval(interval)
  }, [browserRecording, recordingId])

  const updateNotes = useCallback(
    (next: string) => {
      setRecordingNotes(next)
      if (!recordingId || !(isDesktop || localMode || cloudBrowser || nativeMode)) return
      if (draftTimer.current) clearTimeout(draftTimer.current)
      draftTimer.current = setTimeout(() => {
        // Wait for the workspace id instead of dropping the write: notes typed
        // in the first seconds of a recording used to be lost silently when the
        // lookup (which runs behind the first screen, SHO-705) had not landed.
        void resolveWorkspaceId()
          .then((wsId) => meetingsApi(wsId).saveRecordingDraft(recordingId, { notes: next }))
          .catch((err: any) => console.warn('[Recording] Could not save notes:', err?.message ?? err))
      }, 600)
    },
    [recordingId, isDesktop, localMode, cloudBrowser, nativeMode, resolveWorkspaceId],
  )

  /**
   * Write the recording's notes now instead of waiting for the debounce. Called
   * on Stop, where the last few hundred milliseconds of typing would otherwise
   * be dropped because the upload finishes the meeting first.
   */
  const flushRecordingNotes = useCallback(
    async (liveRecordingId: string | null) => {
      if (!liveRecordingId) return
      if (draftTimer.current) {
        clearTimeout(draftTimer.current)
        draftTimer.current = null
      }
      const notes = getRecordingNotes()
      if (!notes.trim()) return
      const wsId = await resolveWorkspaceId().catch(() => null)
      if (!wsId) return
      await meetingsApi(wsId)
        .saveRecordingDraft(liveRecordingId, { notes })
        .catch((err: any) => console.warn('[Recording] Could not save notes:', err?.message ?? err))
    },
    [resolveWorkspaceId],
  )

  const uploadToWorkspace = useCallback(
    async (
      audio: Parameters<typeof uploadMeetingAudio>[1],
      recDuration: number,
      source: 'mobile' | 'upload',
      liveRecordingId?: string | null,
      liveChunks?: number,
    ) => {
      const wsId = await resolveWorkspaceId().catch(() => null)
      if (!wsId) {
        setError('Your personal workspace is still loading. Try again in a moment.')
        return null
      }
      setIsUploading(true)
      try {
        const meeting = await uploadMeetingAudio(wsId, audio, {
          source,
          duration: recDuration,
          notes: getRecordingNotes(),
          recordingId: liveRecordingId ?? undefined,
          liveChunks,
        })
        setRecordingNotes('')
        return meeting
      } catch (err: any) {
        console.error('Failed to upload recording:', err)
        setError(err?.message || 'Upload failed')
        return null
      } finally {
        setIsUploading(false)
        notifyMeetingsChanged()
      }
    },
    [resolveWorkspaceId],
  )

  return {
    isRecording: nativeMode ? native.isRecording : isRecording,
    duration: nativeMode ? native.duration : duration,
    recordingId,
    isUploading,
    error,
    clearError: useCallback(() => setError(null), []),
    notes,
    setNotes: updateNotes,
    /** Transcript of the recording so far. */
    liveTranscript: live,
    startRecording: useCallback(async () => {
      setError(null)
      const d = desktop.current
      if (d) {
        const result = await d.startRecording()
        if (result && 'error' in result) {
          console.error('Failed to start recording:', result.error)
          setError(result.error === 'mic_permission_denied' ? MIC_BLOCKED_MESSAGE : String(result.error))
        }
        return
      }

      if (nativeMode) {
        setRecordingNotes('')
        const result = await native.start().catch((err: any) => ({ error: err?.message || 'Could not start recording' }))
        if ('error' in result) {
          setError(result.error)
          return
        }
        const liveRecordingId = newRecordingId()
        ownedRecordingIdRef.current = liveRecordingId
        setRecordingId(liveRecordingId)
        void startNativeLive(liveRecordingId)
        return
      }

      // Browser-based recording via MediaRecorder
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.mediaDevices) {
        // Created before the first await, while the click's user activation is
        // still valid; made after getUserMedia the context can stay suspended
        // and the live transcript never hears anything.
        const liveContext = createLiveAudioContext()
        // Set once the API has been told a recording started, so a failure
        // after that point can undo it (see the catch below).
        let registeredRecordingId: string | null = null
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
          streamRef.current = stream

          // Prefer wav/webm; browser support varies
          const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
            ? 'audio/webm;codecs=opus'
            : MediaRecorder.isTypeSupported('audio/webm')
              ? 'audio/webm'
              : ''

          const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
          chunksRef.current = []

          recorder.ondataavailable = (e) => {
            if (e.data.size > 0) chunksRef.current.push(e.data)
          }

          recorder.start(1000)
          mediaRecorderRef.current = recorder
          recordingStartTime.current = Date.now()
          setRecordingNotes('')

          // Notify the local API about recording start (for status polling by other clients)
          let liveRecordingId = newRecordingId()
          if (localMode) {
            try {
              const http = createHttpClient()
              const { data } = await http.post<{ id: string } | { error: string }>(
                '/api/local/meetings/recording/start',
                {},
              )
              if (data && 'id' in data) {
                liveRecordingId = data.id
                registeredRecordingId = data.id
              }
            } catch {}
          }
          ownedRecordingIdRef.current = liveRecordingId
          setRecordingId(liveRecordingId)
          startLive(stream, liveRecordingId, liveContext)

          setIsRecording(true)
          setDuration(0)

          // Local duration counter
          durationRef.current = setInterval(() => {
            setDuration(Math.round((Date.now() - recordingStartTime.current) / 1000))
          }, 1000)

          return
        } catch (err: any) {
          void liveContext?.close().catch(() => {})
          console.error('Failed to access microphone:', err)
          // The API was already told this recording had started: undo it, or
          // the floating indicator keeps a stop control for a recording that
          // never began until the lease goes stale.
          if (registeredRecordingId) {
            ownedRecordingIdRef.current = null
            void createHttpClient()
              .post('/api/local/meetings/recording/stop', {})
              .catch(() => {})
          }
          if (!localMode) {
            setError('Microphone access was blocked. Allow it in your browser to record.')
            return
          }
          // Fall through to API-only mode
        }
      }

      if (!localMode) return

      // Fallback: API-only start (will fail if no bridge, but shows the error)
      try {
        const http = createHttpClient()
        const { data } = await http.post<{ id: string; audioPath: string } | { error: string }>(
          '/api/local/meetings/recording/start',
          {},
        )
        if ('error' in data) {
          console.error('Failed to start recording:', data.error)
          setError(data.error)
        } else {
          setIsRecording(true)
          setRecordingId(data.id)
          setDuration(0)
        }
      } catch (err: any) {
        console.error('Failed to start recording:', err)
      }
    }, [nativeMode, native, localMode, startLive, startNativeLive]),
    stopRecording: useCallback(async () => {
      const d = desktop.current
      if (d) {
        const result = await d.stopRecording()
        // `recording-stopped` arrives once the live transcript's last chunk lands; don't show "recording" meanwhile.
        if (!(result && 'error' in result)) {
          setIsRecording(false)
          setDuration(0)
        }
        return
      }

      if (nativeMode) {
        const recording = await native.stop().catch(() => null)
        const liveRecordingId = recordingId
        await native.pcm.stop().catch(() => {})
        if (!recording) {
          void liveCaptureRef.current?.stop({ discard: true })
          liveCaptureRef.current = null
          ownedRecordingIdRef.current = null
          setRecordingId(null)
          setLiveTranscript(null)
          setError('The recording could not be saved.')
          return
        }
        setIsUploading(true)
        const coveredChunks = await stopLive(recording.duration).finally(() => setIsUploading(false))
        await uploadToWorkspace(
          { kind: 'uri', uri: recording.uri, filename: 'meeting.m4a', type: 'audio/mp4' },
          recording.duration,
          'mobile',
          liveRecordingId,
          coveredChunks,
        )
        ownedRecordingIdRef.current = null
        setRecordingId(null)
        setLiveTranscript(null)
        return
      }

      // Stop browser MediaRecorder and upload
      const recorder = mediaRecorderRef.current
      if (recorder && recorder.state !== 'inactive') {
        const recDuration = Math.round((Date.now() - recordingStartTime.current) / 1000)
        const localRecordingId = recordingId

        if (durationRef.current) {
          clearInterval(durationRef.current)
          durationRef.current = null
        }

        const liveChunks = stopLive(recDuration)
        return new Promise<void>((resolve) => {
          recorder.onstop = async () => {
            const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
            chunksRef.current = []
            mediaRecorderRef.current = null

            if (streamRef.current) {
              streamRef.current.getTracks().forEach((t) => t.stop())
              streamRef.current = null
            }

            setIsRecording(false)
            ownedRecordingIdRef.current = null
            setRecordingId(null)
            setDuration(0)
            setIsUploading(true)
            const coveredChunks = await liveChunks

            if (!localMode) {
              await uploadToWorkspace(
                { kind: 'blob', blob, filename: 'meeting.webm' },
                recDuration,
                'upload',
                localRecordingId,
                coveredChunks,
              )
              setLiveTranscript(null)
              resolve()
              return
            }

            // Notify API of stop — if the bridge handled it, audio is already
            // on disk and a meeting record was created server-side; skip upload.
            // Notes typed in the last moments are still inside the 600 ms
            // debounce, so write them before the upload finishes the meeting;
            // otherwise pressing Stop loses them (SHO-718).
            await flushRecordingNotes(localRecordingId)
            let bridgeHandled = false
            try {
              const http = createHttpClient()
              const { data } = await http.post<{ mode?: string }>('/api/local/meetings/recording/stop', {})
              if (data && data.mode !== 'browser') bridgeHandled = true
            } catch {}

            if (!bridgeHandled) {
              await uploadAudio(blob, recDuration, localRecordingId, coveredChunks)
            } else {
              setIsUploading(false)
            }
            setRecordingNotes('')
            setLiveTranscript(null)
            resolve()
          }
          recorder.stop()
        })
      }

      if (!localMode) return

      // Fallback: API-only stop
      try {
        const http = createHttpClient()
        await http.post('/api/local/meetings/recording/stop', {})
        setIsRecording(false)
        ownedRecordingIdRef.current = null
        setRecordingId(null)
        setDuration(0)
      } catch (err: any) {
        console.error('Failed to stop recording:', err)
      }
    }, [uploadAudio, uploadToWorkspace, nativeMode, native, localMode, recordingId, stopLive, flushRecordingNotes]),
    isDesktop,
    isLocal: localMode,
    isNative: nativeMode,
    /** This surface can show a live transcript (phones need the native audio tap). */
    liveSupported: !nativeMode || native.pcm.available,
    /** Any capture path is available on this surface. */
    canRecord: isDesktop || localMode || nativeMode || cloudBrowser,
    workspaceId,
  }
}

async function convertToWav(blob: Blob): Promise<Blob> {
  const arrayBuffer = await blob.arrayBuffer()

  // Use default sample rate for decoding, then resample via OfflineAudioContext
  const decodeCtx = new (window.AudioContext || (window as any).webkitAudioContext)()
  let audioBuffer: AudioBuffer
  try {
    audioBuffer = await decodeCtx.decodeAudioData(arrayBuffer.slice(0))
  } finally {
    await decodeCtx.close().catch(() => {})
  }

  const targetSampleRate = 16000
  const numChannels = 1
  const bitsPerSample = 16
  const frameCount = Math.max(1, Math.ceil(audioBuffer.duration * targetSampleRate))

  console.log(`[Recording] Decoded audio: ${audioBuffer.duration.toFixed(2)}s, ${audioBuffer.sampleRate}Hz, ${audioBuffer.numberOfChannels}ch -> resampling to ${targetSampleRate}Hz mono (${frameCount} frames)`)

  const offlineCtx = new OfflineAudioContext(numChannels, frameCount, targetSampleRate)
  const source = offlineCtx.createBufferSource()
  source.buffer = audioBuffer
  source.connect(offlineCtx.destination)
  source.start(0)

  const rendered = await offlineCtx.startRendering()
  const pcmData = rendered.getChannelData(0)

  if (pcmData.length === 0) {
    throw new Error('Rendered audio buffer is empty')
  }

  const int16 = new Int16Array(pcmData.length)
  for (let i = 0; i < pcmData.length; i++) {
    const s = Math.max(-1, Math.min(1, pcmData[i]))
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }

  const dataBytes = int16.length * 2
  const header = new ArrayBuffer(44)
  const view = new DataView(header)

  writeString(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeString(view, 8, 'WAVE')
  writeString(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, targetSampleRate, true)
  view.setUint32(28, targetSampleRate * numChannels * (bitsPerSample / 8), true)
  view.setUint16(32, numChannels * (bitsPerSample / 8), true)
  view.setUint16(34, bitsPerSample, true)
  writeString(view, 36, 'data')
  view.setUint32(40, dataBytes, true)

  return new Blob([header, int16.buffer], { type: 'audio/wav' })
}

function writeString(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i))
  }
}
