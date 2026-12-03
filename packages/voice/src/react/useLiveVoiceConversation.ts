// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  BaseVoiceConversationResult,
  ClientToolFn,
  LivePauseMode,
  VoicePauseControls,
} from '../shared/index.js'
import { requestMicStream } from './mic-access.js'

export interface LiveVoiceSessionResponse {
  sessionId: string
  sdp: string
}

/**
 * A Gemini Live session: WebSocket-only, with the audio and the prompt handled
 * in this hook rather than by WebRTC.
 */
export interface LiveWebSocketSessionResponse {
  transport: 'websocket'
  /** Socket URL. A relative URL is resolved against `websocketBaseUrl`. */
  url: string
  /** Subprotocols to request, when the endpoint needs a ticket in one. */
  protocols?: string[]
  sessionId?: string
}

export type LiveSessionMint = LiveVoiceSessionResponse | LiveWebSocketSessionResponse

/** Whether a mint answer selects the WebSocket transport instead of WebRTC. */
export function isWebSocketLiveSession(mint: LiveSessionMint): mint is LiveWebSocketSessionResponse {
  return (mint as LiveWebSocketSessionResponse)?.transport === 'websocket'
}

export interface LiveTranscriptTurn {
  role: 'user' | 'assistant'
  text: string
}

export interface LiveDelegationRequest {
  delegationId: string
  /**
   * The task text, when the provider sends one. Gemini Live's
   * `delegate_to_shogo({ request })` carries it; GPT-Live's delegation event
   * does not, so those callers only get the transcript.
   */
  request?: string
  /** Recent conversation, oldest first, including the turn that triggered the delegation. */
  transcript: LiveTranscriptTurn[]
}

export interface UseLiveVoiceConversationOptions {
  /**
   * Mint a live session. GPT-Live takes the browser's SDP offer and answers
   * with an SDP answer; Gemini Live ignores the offer and answers with a socket
   * URL. The hook branches on the shape.
   */
  mintSession: (sdp: string) => Promise<LiveSessionMint>
  /** Base for a relative `url` from a websocket mint. Defaults to `location.origin`. */
  websocketBaseUrl?: string
  /** Function tools for sessions that use Responses delegation. */
  clientTools?: Record<string, ClientToolFn>
  /**
   * Answer a delegation. With GPT-Live the handler gets the recent transcript
   * (that event carries no task text); with Gemini Live it also gets the
   * `request` argument. A returned string is sent back as spoken commentary.
   */
  onDelegation?: (request: LiveDelegationRequest) => Promise<string | null | void>
  onError?: (error: unknown) => void
  onMessage?: (message: { source: string; message: string }) => void
}

export type UseLiveVoiceConversationResult = BaseVoiceConversationResult &
  VoicePauseControls & {
    /** Recent transcript across sessions started by this hook, oldest first. */
    getTranscript: () => LiveTranscriptTurn[]
    /**
     * GPT-Live only: whether the session is in standby right now (it stopped
     * processing after the idle timeout and bills at the standby rate until
     * speech wakes it).
     */
    isStandby: boolean
  }

type LiveStatus = BaseVoiceConversationResult['status']

interface LiveEvent {
  type?: string
  delta?: string
  content?: string
  event?: LiveEvent
  session?: { id?: string }
  item?: {
    type?: string
    call_id?: string
    name?: string
    arguments?: string
  }
  delegation?: { id?: string; target?: string }
  error?: { message?: string }
  [key: string]: unknown
}

/** Gemini Live: the function name EZ Mode declares for background work. */
const GEMINI_DELEGATE_TOOL = 'delegate_to_shogo'
/** Gemini's input rate. Its output rate is 24 kHz. */
const GEMINI_INPUT_RATE = 16_000
const GEMINI_OUTPUT_RATE = 24_000
/** 100 ms of audio per frame, matching the rate Gemini expects to be fed at. */
const GEMINI_CHUNK_SECONDS = 0.1
const SPEAKING_THRESHOLD = 8

function parseEvent(data: unknown): LiveEvent | null {
  try {
    const text = typeof data === 'string' ? data : String(data)
    const event = JSON.parse(text) as LiveEvent
    return event && typeof event === 'object' ? event : null
  } catch {
    return null
  }
}

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        pc.removeEventListener('icegatheringstatechange', onStateChange)
        resolve()
      }
    }
    pc.addEventListener('icegatheringstatechange', onStateChange)
    window.setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onStateChange)
      resolve()
    }, 2000)
  })
}

/** Session append events accept at most 500 tokens of content each. */
function splitContext(text: string): string[] {
  const chunks: string[] = []
  for (let offset = 0; offset < text.length; offset += 1800) {
    chunks.push(text.slice(offset, offset + 1800))
  }
  return chunks.length ? chunks : ['']
}

const TRANSCRIPT_HISTORY_MAX = 30

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/** Float32 samples in [-1, 1] to little-endian PCM16, as Gemini expects. */
function encodePcm16(samples: Float32Array): Uint8Array {
  const pcm = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]))
    pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
  }
  return new Uint8Array(pcm.buffer)
}

/** Linear resample; the mic runs at the AudioContext rate (usually 48 kHz). */
function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples
  const ratio = fromRate / toRate
  const length = Math.floor(samples.length / ratio)
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const position = i * ratio
    const lower = Math.floor(position)
    const upper = Math.min(lower + 1, samples.length - 1)
    const weight = position - lower
    out[i] = samples[lower] * (1 - weight) + samples[upper] * weight
  }
  return out
}

const PCM_TAP_WORKLET = `
class ShogoPcmTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel && channel.length) this.port.postMessage(new Float32Array(channel))
    return true
  }
}
registerProcessor('shogo-pcm-tap', ShogoPcmTap)
`

interface GeminiPlayback {
  context: AudioContext
  gain: GainNode
  analyser: AnalyserNode
  sources: Set<AudioBufferSourceNode>
  nextStartAt: number
}

interface GeminiMic {
  context: AudioContext
  source: MediaStreamAudioSourceNode
  node: AudioNode
  pending: Float32Array
  rate: number
  workletUrl: string | null
}

function audioContextCtor(): typeof AudioContext | undefined {
  return (
    window.AudioContext ||
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  )
}

/**
 * GPT-Live and Gemini Live conversation hook. The mint route is injected so
 * this package stays transport-focused and can be used by SDK consumers too.
 */
export function useLiveVoiceConversation(
  options: UseLiveVoiceConversationOptions,
): UseLiveVoiceConversationResult {
  const { mintSession } = options
  const [status, setStatus] = useState<LiveStatus>('disconnected')
  const [isSpeaking, setIsSpeaking] = useState(false)
  const [isListening, setIsListening] = useState(false)
  const [isMuted, setIsMuted] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const [pauseMode, setPauseMode] = useState<LivePauseMode>('silent')
  const [isStandby, setIsStandby] = useState(false)

  const optionsRef = useRef(options)
  optionsRef.current = options
  const pcRef = useRef<RTCPeerConnection | null>(null)
  const dataChannelRef = useRef<RTCDataChannel | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const frequencyRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const speakingFrameRef = useRef<number | null>(null)
  const inputTranscriptRef = useRef('')
  const outputTranscriptRef = useRef('')
  const historyRef = useRef<LiveTranscriptTurn[]>([])
  const closingRef = useRef(false)
  const mutedRef = useRef(false)
  // Pausing is separate from muting: it silences the microphone and the speaker
  // on every transport, and `mutedRef` keeps the mute state that `resume()`
  // restores.
  const pausedRef = useRef(false)
  // WebSocket (Gemini Live) session state.
  const socketRef = useRef<WebSocket | null>(null)
  const playbackRef = useRef<GeminiPlayback | null>(null)
  const micRef = useRef<GeminiMic | null>(null)
  const cancelledToolsRef = useRef<Set<string>>(new Set())

  const emit = useCallback((source: 'user' | 'agent', message: string) => {
    const text = message.trim()
    if (!text) return
    const history = historyRef.current
    history.push({ role: source === 'user' ? 'user' : 'assistant', text })
    if (history.length > TRANSCRIPT_HISTORY_MAX) history.splice(0, history.length - TRANSCRIPT_HISTORY_MAX)
    optionsRef.current.onMessage?.({ source, message: text })
  }, [])

  const flushTranscripts = useCallback(() => {
    const input = inputTranscriptRef.current.trim()
    const output = outputTranscriptRef.current.trim()
    inputTranscriptRef.current = ''
    outputTranscriptRef.current = ''
    if (input) emit('user', input)
    if (output) emit('agent', output)
  }, [emit])

  const sendEvent = useCallback((event: Record<string, unknown>) => {
    const channel = dataChannelRef.current
    if (channel?.readyState === 'open') channel.send(JSON.stringify(event))
  }, [])

  /** Frames for a Gemini Live socket; the WebRTC data channel never sees them. */
  const sendSocketEvent = useCallback((event: Record<string, unknown>) => {
    const socket = socketRef.current
    if (socket?.readyState === 1) socket.send(JSON.stringify(event))
  }, [])

  const updateSpeaking = useCallback(() => {
    const analyser = analyserRef.current
    if (analyser) {
      const data = frequencyRef.current ??
        (new Uint8Array(analyser.frequencyBinCount) as Uint8Array<ArrayBuffer>)
      frequencyRef.current = data
      analyser.getByteFrequencyData(data)
      let sum = 0
      for (const value of data) sum += value
      setIsSpeaking(data.length > 0 && sum / data.length > SPEAKING_THRESHOLD)
    }
    if (pcRef.current || socketRef.current) {
      speakingFrameRef.current = requestAnimationFrame(updateSpeaking)
    }
  }, [])

  // ── Gemini Live: playback ────────────────────────────────────────────────

  const flushPlayback = useCallback(() => {
    const playback = playbackRef.current
    if (!playback) return
    for (const source of playback.sources) {
      try {
        source.stop()
      } catch {}
    }
    playback.sources.clear()
    playback.nextStartAt = 0
  }, [])

  const enqueuePcm24k = useCallback((bytes: Uint8Array) => {
    const playback = playbackRef.current
    // Paused: a turn the model was already producing is dropped rather than
    // played late, and its transcript still reaches history.
    if (!playback || pausedRef.current || bytes.byteLength < 2) return
    const sampleCount = Math.floor(bytes.byteLength / 2)
    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2)
    const buffer = playback.context.createBuffer(1, sampleCount, GEMINI_OUTPUT_RATE)
    const channel = buffer.getChannelData(0)
    for (let i = 0; i < sampleCount; i++) channel[i] = view.getInt16(i * 2, true) / 0x8000
    const source = playback.context.createBufferSource()
    source.buffer = buffer
    source.connect(playback.gain)
    const startAt = Math.max(playback.context.currentTime, playback.nextStartAt)
    source.start(startAt)
    playback.nextStartAt = startAt + buffer.duration
    playback.sources.add(source)
    source.onended = () => playback.sources.delete(source)
  }, [])

  // ── Gemini Live: microphone ──────────────────────────────────────────────

  const sendAudioChunk = useCallback((samples: Float32Array) => {
    if (mutedRef.current || pausedRef.current || closingRef.current) return
    const socket = socketRef.current
    if (!socket || socket.readyState !== 1) return
    socket.send(JSON.stringify({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}`,
          data: bytesToBase64(encodePcm16(samples)),
        },
      },
    }))
  }, [])

  const onMicSamples = useCallback((samples: Float32Array) => {
    const mic = micRef.current
    if (!mic || mutedRef.current) return
    // Paused: nothing is captured for sending, and the frame buffer is dropped
    // so resuming does not replay the audio the model was not allowed to hear.
    if (pausedRef.current) {
      mic.pending = new Float32Array(0)
      return
    }
    const merged = new Float32Array(mic.pending.length + samples.length)
    merged.set(mic.pending)
    merged.set(samples, mic.pending.length)
    const frameSize = Math.round(mic.rate * GEMINI_CHUNK_SECONDS)
    let offset = 0
    while (merged.length - offset >= frameSize) {
      const frame = merged.subarray(offset, offset + frameSize)
      sendAudioChunk(resample(frame, mic.rate, GEMINI_INPUT_RATE))
      offset += frameSize
    }
    mic.pending = merged.slice(offset)
  }, [sendAudioChunk])

  const startMicTap = useCallback(async (stream: MediaStream) => {
    const AudioContextImpl = audioContextCtor()
    if (!AudioContextImpl) throw new Error('Voice capture is not available in this browser')
    const context = new AudioContextImpl()
    const source = context.createMediaStreamSource(stream)
    // A zero-gain path to the destination keeps the graph pulled without
    // echoing the microphone back to the speakers.
    const silent = context.createGain()
    silent.gain.value = 0
    silent.connect(context.destination)
    const mic: GeminiMic = {
      context,
      source,
      node: silent,
      pending: new Float32Array(0),
      rate: context.sampleRate,
      workletUrl: null,
    }
    micRef.current = mic
    const emitSamples = (samples: Float32Array) => onMicSamples(samples)
    if (context.audioWorklet) {
      try {
        const url = URL.createObjectURL(new Blob([PCM_TAP_WORKLET], { type: 'application/javascript' }))
        mic.workletUrl = url
        await context.audioWorklet.addModule(url)
        const node = new AudioWorkletNode(context, 'shogo-pcm-tap')
        node.port.onmessage = (event) => emitSamples(event.data as Float32Array)
        source.connect(node)
        node.connect(silent)
        mic.node = node
        if (context.state === 'suspended') await context.resume().catch(() => {})
        return
      } catch {
        // Fall through to the ScriptProcessor path on engines without worklets.
      }
    }
    const processor = context.createScriptProcessor(2048, 1, 1)
    processor.onaudioprocess = (event) => emitSamples(new Float32Array(event.inputBuffer.getChannelData(0)))
    source.connect(processor)
    processor.connect(silent)
    mic.node = processor
    if (context.state === 'suspended') await context.resume().catch(() => {})
  }, [onMicSamples])

  const startPlayback = useCallback(() => {
    const AudioContextImpl = audioContextCtor()
    if (!AudioContextImpl) return
    const context = new AudioContextImpl()
    const gain = context.createGain()
    const analyser = context.createAnalyser()
    analyser.fftSize = 256
    gain.connect(analyser)
    analyser.connect(context.destination)
    playbackRef.current = { context, gain, analyser, sources: new Set(), nextStartAt: 0 }
    analyserRef.current = analyser
    frequencyRef.current = new Uint8Array(analyser.frequencyBinCount)
    if (speakingFrameRef.current === null) {
      speakingFrameRef.current = requestAnimationFrame(updateSpeaking)
    }
    if (context.state === 'suspended') void context.resume().catch(() => {})
  }, [updateSpeaking])

  // ── Gemini Live: events ──────────────────────────────────────────────────

  const answerToolCalls = useCallback(async (toolCall: unknown) => {
    const calls = (toolCall as { functionCalls?: unknown })?.functionCalls
    if (!Array.isArray(calls)) return
    const responses: Array<{ id: string; name: string; response: Record<string, unknown> }> = []
    for (const raw of calls) {
      const call = raw as { id?: unknown; name?: unknown; args?: unknown }
      const id = typeof call.id === 'string' ? call.id : ''
      const name = typeof call.name === 'string' ? call.name : ''
      if (!name) continue
      const args = (call.args && typeof call.args === 'object' ? call.args : {}) as Record<string, unknown>
      let result = ''
      if (name === GEMINI_DELEGATE_TOOL) {
        const onDelegation = optionsRef.current.onDelegation
        flushTranscripts()
        if (!onDelegation) {
          result = 'Background work is not available in this session.'
        } else {
          const request = typeof args.request === 'string' ? args.request : ''
          let answer: string | null | void
          try {
            answer = await onDelegation({
              delegationId: id,
              ...(request ? { request } : {}),
              transcript: [...historyRef.current],
            })
          } catch (error) {
            optionsRef.current.onError?.(error)
            answer = 'That request failed before it could finish. Nothing was confirmed.'
          }
          const text = typeof answer === 'string' ? answer.trim() : ''
          result = text || 'Started. I will report back when it finishes.'
        }
      } else {
        const tool = optionsRef.current.clientTools?.[name]
        try {
          result = tool ? String(await tool(args)) : `Unknown tool: ${name}`
        } catch (error) {
          result = `Tool failed: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      if (cancelledToolsRef.current.has(id)) {
        cancelledToolsRef.current.delete(id)
        continue
      }
      responses.push({ id, name, response: { result } })
    }
    if (responses.length === 0) return
    sendSocketEvent({ toolResponse: { functionResponses: responses } })
  }, [flushTranscripts, sendSocketEvent])

  const handleGeminiEvent = useCallback((event: LiveEvent) => {
    if (event.setupComplete !== undefined) {
      setStatus('connected')
      setIsListening(!mutedRef.current && !pausedRef.current)
    }
    const shogo = (event as { shogo?: { sessionId?: unknown } }).shogo
    if (shogo && typeof shogo.sessionId === 'string') setSessionId(shogo.sessionId)

    const serverContent = (event as {
      serverContent?: {
        interrupted?: boolean
        turnComplete?: boolean
        modelTurn?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }
        inputTranscription?: { text?: string }
        outputTranscription?: { text?: string }
      }
    }).serverContent
    if (serverContent) {
      if (serverContent.interrupted) flushPlayback()
      for (const part of serverContent.modelTurn?.parts ?? []) {
        const inline = part?.inlineData
        if (!inline?.data || !String(inline.mimeType ?? '').startsWith('audio/')) continue
        enqueuePcm24k(base64ToBytes(inline.data))
      }
      if (typeof serverContent.inputTranscription?.text === 'string') {
        inputTranscriptRef.current += serverContent.inputTranscription.text
      }
      if (typeof serverContent.outputTranscription?.text === 'string') {
        outputTranscriptRef.current += serverContent.outputTranscription.text
      }
      if (serverContent.turnComplete) flushTranscripts()
    }

    const toolCall = (event as { toolCall?: unknown }).toolCall
    if (toolCall) void answerToolCalls(toolCall)
    const cancellation = (event as { toolCallCancellation?: { ids?: unknown } }).toolCallCancellation
    if (Array.isArray(cancellation?.ids)) {
      for (const id of cancellation.ids) {
        if (typeof id === 'string') cancelledToolsRef.current.add(id)
      }
    }
    const error = (event as { error?: { message?: string } }).error
    if (error) {
      optionsRef.current.onError?.(new Error(error.message || 'Gemini Live error'))
    }
  }, [answerToolCalls, enqueuePcm24k, flushPlayback, flushTranscripts])

  // ── GPT-Live: events ─────────────────────────────────────────────────────

  const handleEvent = useCallback(async (event: LiveEvent) => {
    const nested = event.type === 'response.event' && event.event ? event.event : event
    const type = nested.type ?? ''

    if (type === 'session.started' || type === 'session.created') {
      setStatus('connected')
      setIsListening(!mutedRef.current && !pausedRef.current)
      const id = typeof nested.session?.id === 'string' ? nested.session.id : null
      if (id) setSessionId(id)
      // A session minted with `wake_policy: { type: 'speech' }` and an
      // `idle_timeout_s` drops into standby on its own once it goes quiet, which
      // is what makes pausing cheaper. It cannot be added later: `session.update`
      // only accepts Responses delegation settings.
      const started = nested.session as
        | { wake_policy?: { type?: string }; idle_timeout_s?: unknown }
        | undefined
      const standby =
        started?.wake_policy?.type === 'speech' && typeof started?.idle_timeout_s === 'number'
      setPauseMode(standby ? 'standby' : 'silent')
    }
    if (type === 'session.paused') {
      // A session that reached standby can be billed at the standby rate — say so
      // even if the startup config was not visible to this hook.
      setPauseMode('standby')
      setIsStandby(true)
    }
    // Speech woke the session. While we are paused the user cannot have caused
    // it (we send silence), so the speaker stays off until `resume()`.
    if (type === 'session.resumed') setIsStandby(false)
    if (type === 'session.closed') {
      flushTranscripts()
      setStatus('disconnected')
      setIsListening(false)
      setIsStandby(false)
    }
    if (type === 'error') {
      optionsRef.current.onError?.(new Error(event.error?.message || 'GPT-Live error'))
    }
    if (type === 'session.input_transcript.delta' || type === 'input_audio_transcription.delta') {
      inputTranscriptRef.current += event.delta ?? ''
    }
    if (type === 'session.output_transcript.delta' || type === 'response.audio_transcript.delta') {
      outputTranscriptRef.current += event.delta ?? ''
    }
    if (
      type === 'session.input_transcript.done' ||
      type === 'input_audio_transcription.completed' ||
      type === 'session.output_transcript.done' ||
      type === 'response.audio_transcript.done' ||
      type === 'response.done' ||
      type === 'response.completed'
    ) {
      flushTranscripts()
    }

    if (
      type === 'session.delegation.created' &&
      nested.delegation?.target !== 'responses' &&
      typeof nested.delegation?.id === 'string'
    ) {
      const onDelegation = optionsRef.current.onDelegation
      if (!onDelegation) return
      const delegationId = nested.delegation.id
      flushTranscripts()
      let result: string | null | void
      try {
        result = await onDelegation({ delegationId, transcript: [...historyRef.current] })
      } catch (error) {
        optionsRef.current.onError?.(error)
        result = 'That request failed before it could finish. Nothing was confirmed.'
      }
      const text = typeof result === 'string' ? result.trim() : ''
      if (!text) return
      for (const content of splitContext(text)) {
        sendEvent({
          type: 'session.commentary.append',
          delegation_id: delegationId,
          content,
        })
      }
      return
    }

    const item = nested.item
    if (type === 'response.output_item.done' && item?.type === 'function_call') {
      const tool = optionsRef.current.clientTools?.[item.name ?? '']
      if (!tool || !item.call_id) return
      let args: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(item.arguments || '{}')
        if (parsed && typeof parsed === 'object') args = parsed
      } catch {
        // The model occasionally completes an empty argument string for
        // zero-argument tools; the empty object is the correct input.
      }
      let output: string
      try {
        output = String(await tool(args))
      } catch (error) {
        output = `Tool failed: ${error instanceof Error ? error.message : String(error)}`
      }
      sendEvent({
        type: 'response.item.create',
        item: {
          type: 'function_call_output',
          call_id: item.call_id,
          output,
        },
      })
      sendEvent({ type: 'response.create' })
    }
  }, [flushTranscripts, sendEvent])

  // ── teardown ─────────────────────────────────────────────────────────────

  const teardownWebSocket = useCallback(() => {
    const socket = socketRef.current
    socketRef.current = null
    if (socket) {
      try {
        socket.close()
      } catch {}
    }
    const playback = playbackRef.current
    playbackRef.current = null
    if (playback) {
      for (const source of playback.sources) {
        try {
          source.stop()
        } catch {}
      }
      playback.sources.clear()
      void playback.context.close().catch(() => {})
    }
    const mic = micRef.current
    micRef.current = null
    if (mic) {
      try {
        mic.source.disconnect()
        mic.node.disconnect()
      } catch {}
      void mic.context.close().catch(() => {})
      if (mic.workletUrl) URL.revokeObjectURL(mic.workletUrl)
    }
    cancelledToolsRef.current.clear()
  }, [])

  const resetPauseState = useCallback(() => {
    pausedRef.current = false
    setIsPaused(false)
    setIsStandby(false)
    setPauseMode('silent')
  }, [])

  const end = useCallback(() => {
    closingRef.current = true
    flushTranscripts()
    if (!socketRef.current) sendEvent({ type: 'session.close' })
    dataChannelRef.current?.close()
    pcRef.current?.close()
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop())
    audioRef.current?.pause()
    teardownWebSocket()
    if (speakingFrameRef.current !== null) cancelAnimationFrame(speakingFrameRef.current)
    speakingFrameRef.current = null
    pcRef.current = null
    dataChannelRef.current = null
    mediaStreamRef.current = null
    analyserRef.current = null
    frequencyRef.current = null
    audioContextRef.current?.close().catch(() => {})
    audioContextRef.current = null
    setIsSpeaking(false)
    setIsListening(false)
    setSessionId(null)
    setStatus('disconnected')
    resetPauseState()
  }, [flushTranscripts, resetPauseState, sendEvent, teardownWebSocket])

  // ── connect ──────────────────────────────────────────────────────────────

  const startWebSocketSession = useCallback(async (
    mint: LiveWebSocketSessionResponse,
    stream: MediaStream,
  ) => {
    const base = optionsRef.current.websocketBaseUrl ||
      (typeof window !== 'undefined' ? window.location.origin : '')
    if (!base) throw new Error('A base URL is required to open the live voice socket')
    const absolute = new URL(mint.url, base).toString().replace(/^http/, 'ws')
    const SocketImpl = (window as typeof window & { WebSocket?: typeof WebSocket }).WebSocket
    if (!SocketImpl) throw new Error('WebSocket is not available in this browser')
    const socket = mint.protocols?.length
      ? new SocketImpl(absolute, mint.protocols)
      : new SocketImpl(absolute)
    socketRef.current = socket
    if (mint.sessionId) setSessionId(mint.sessionId)
    // Handlers first: Google can complete the setup before the microphone tap
    // finishes starting, and that frame carries the session id.
    socket.onmessage = (message) => {
      const event = parseEvent(message.data)
      if (event) handleGeminiEvent(event)
    }
    socket.onerror = () => {
      optionsRef.current.onError?.(new Error('Gemini Live connection error'))
    }
    socket.onclose = () => {
      if (closingRef.current) return
      flushTranscripts()
      teardownWebSocket()
      setIsSpeaking(false)
      setIsListening(false)
      setStatus('disconnected')
      resetPauseState()
    }
    startPlayback()
    await startMicTap(stream)
  }, [flushTranscripts, handleGeminiEvent, resetPauseState, startMicTap, startPlayback, teardownWebSocket])

  const startWebRtcSession = useCallback(async (
    mint: LiveVoiceSessionResponse,
    pc: RTCPeerConnection,
  ) => {
    await pc.setRemoteDescription({ type: 'answer', sdp: mint.sdp })
    setSessionId(mint.sessionId)
    setStatus('connected')
  }, [])

  const startInternal = useCallback(async () => {
    if (status === 'connected' || status === 'connecting') end()
    closingRef.current = false
    setStatus('connecting')
    try {
      const stream = await requestMicStream({ audio: true })
      mediaStreamRef.current = stream
      const pc = new RTCPeerConnection()
      pcRef.current = pc
      stream.getTracks().forEach((track) => pc.addTrack(track, stream))

      const channel = pc.createDataChannel('oai-events')
      dataChannelRef.current = channel
      channel.onopen = () => {
        if (!closingRef.current && socketRef.current === null) setIsListening(!mutedRef.current)
      }
      channel.onmessage = (message) => {
        const event = parseEvent(message.data)
        if (event) void handleEvent(event)
      }
      channel.onerror = (event) => optionsRef.current.onError?.(event)

      pc.ontrack = (event) => {
        if (pcRef.current !== pc) return
        const remoteStream = event.streams[0]
        if (!remoteStream) return
        const audio = new Audio()
        audio.autoplay = true
        audio.srcObject = remoteStream
        audioRef.current = audio
        void audio.play().catch(() => {})
        try {
          const AudioContextImpl = audioContextCtor()
          if (AudioContextImpl) {
            const context = new AudioContextImpl()
            const source = context.createMediaStreamSource(remoteStream)
            const analyser = context.createAnalyser()
            analyser.fftSize = 256
            source.connect(analyser)
            audioContextRef.current = context
            analyserRef.current = analyser
            frequencyRef.current = new Uint8Array(analyser.frequencyBinCount)
            if (speakingFrameRef.current === null) {
              speakingFrameRef.current = requestAnimationFrame(updateSpeaking)
            }
          }
        } catch {
          // Audio playback is still useful when analyser APIs are unavailable.
        }
      }
      pc.onconnectionstatechange = () => {
        // A socket session drops this peer connection on purpose; its state
        // changes are not connection failures.
        if (pcRef.current !== pc) return
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState) && !closingRef.current) {
          optionsRef.current.onError?.(new Error(`GPT-Live connection ${pc.connectionState}`))
          end()
        }
      }

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      await waitForIceGathering(pc)
      const localSdp = pc.localDescription?.sdp
      if (!localSdp) throw new Error('Failed to create a WebRTC offer')
      const answer = await mintSession(localSdp)
      if (isWebSocketLiveSession(answer)) {
        // Gemini Live: no WebRTC leg. Drop the unused peer connection and run
        // the socket transport on the same microphone stream.
        try {
          channel.close()
        } catch {}
        pc.close()
        pcRef.current = null
        dataChannelRef.current = null
        await startWebSocketSession(answer, stream)
        return
      }
      await startWebRtcSession(answer, pc)
    } catch (error) {
      end()
      optionsRef.current.onError?.(error)
      throw error
    }
  }, [end, handleEvent, mintSession, startWebRtcSession, startWebSocketSession, status, updateSpeaking])

  const start = useCallback(async () => {
    await startInternal()
  }, [startInternal])

  const restart = useCallback(async () => {
    end()
    await new Promise((resolve) => window.setTimeout(resolve, 120))
    await startInternal()
  }, [end, startInternal])

  const setMuted = useCallback((muted: boolean) => {
    mutedRef.current = muted
    // A paused session keeps its microphone silent; `resume()` applies whichever
    // mute state this call left behind.
    mediaStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !muted && !pausedRef.current
    })
    if (socketRef.current) {
      // Gemini has no mute event, and `audioStreamEnd` means "the input stream
      // ended" rather than a toggle: send it once when input stops, and send
      // nothing when input resumes — the next audio frame restarts the stream.
      if (muted) sendSocketEvent({ realtimeInput: { audioStreamEnd: true } })
    } else {
      sendEvent({ type: muted ? 'session.input_audio.mute' : 'session.input_audio.unmute' })
    }
    setIsMuted(muted)
    setIsListening(!muted && !pausedRef.current && status === 'connected')
  }, [sendEvent, sendSocketEvent, status])

  const pause = useCallback(() => {
    if (pausedRef.current) return
    // Nothing is open yet (or the session already ended): there is nothing to
    // silence, and a pause recorded now would not survive the next `start()`.
    if (!mediaStreamRef.current && !socketRef.current) return
    pausedRef.current = true
    setIsPaused(true)
    setIsListening(false)
    if (socketRef.current) {
      // Gemini Live: end the input stream so the model finishes the turn it
      // already has, flush that turn out of the speaker, and drop whatever is
      // still arriving (transcripts keep flowing into history).
      sendSocketEvent({ realtimeInput: { audioStreamEnd: true } })
      flushPlayback()
      if (micRef.current) micRef.current.pending = new Float32Array(0)
      return
    }
    // GPT-Live: send silence instead of stopping the track — OpenAI expects the
    // microphone track to stay live, and silence is what lets the idle timeout
    // drop the session into standby. There is no client event that pauses
    // inference and none that cancels a reply in flight, so turning the speaker
    // off is what stops it being heard.
    mediaStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = false })
    if (audioRef.current) audioRef.current.muted = true
  }, [flushPlayback, sendSocketEvent])

  const resume = useCallback(() => {
    if (!pausedRef.current) return
    pausedRef.current = false
    setIsPaused(false)
    setIsListening(!mutedRef.current && status === 'connected')
    // Gemini Live: nothing to send — the next audio frame restarts the stream
    // on the socket that is already open.
    if (socketRef.current) return
    // GPT-Live: the same session wakes on the user's next words, with its history
    // intact.
    mediaStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !mutedRef.current
    })
    if (audioRef.current) audioRef.current.muted = false
  }, [status])

  const sendContextualUpdate = useCallback((text: string) => {
    if (socketRef.current) {
      sendSocketEvent({
        clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: false },
      })
      return
    }
    for (const content of splitContext(text)) {
      sendEvent({
        type: 'session.thinking.append',
        delegation_id: null,
        content,
      })
    }
  }, [sendEvent, sendSocketEvent])

  const sendUserMessage = useCallback((text: string) => {
    if (socketRef.current) {
      sendSocketEvent({ realtimeInput: { text } })
      return
    }
    sendEvent({
      type: 'session.commentary.append',
      delegation_id: null,
      content: text,
    })
  }, [sendEvent, sendSocketEvent])

  // Live models manage turn-taking themselves and have no commit / user-activity
  // client event, so there is nothing to nudge. Callers treat this as a
  // best-effort hint; sending an unsupported event makes the API reject it.
  const sendUserActivity = useCallback(() => {}, [])

  const getOutputByteFrequencyData = useCallback(() => {
    return frequencyRef.current
  }, [])

  const getTranscript = useCallback(() => [...historyRef.current], [])

  useEffect(() => () => end(), [end])

  return {
    start,
    end,
    restart,
    status,
    isSpeaking,
    isListening,
    isMuted,
    setMuted,
    pause,
    resume,
    isPaused,
    pauseMode,
    isStandby,
    getOutputByteFrequencyData,
    sendContextualUpdate,
    sendUserMessage,
    sendUserActivity,
    getTranscript,
    conversationId: sessionId,
    convaiConversationId: sessionId,
  }
}
