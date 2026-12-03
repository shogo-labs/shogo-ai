import { describe, expect, mock, test } from 'bun:test'

// A minimal state store: the hook has a fixed number of `useState` calls, so a
// per-conversation reset plus direct setters is enough to observe `status` and
// `conversationId` without a renderer.
let stateValues: unknown[] = []
let stateCursor = 0
;(globalThis as { __resetHookState?: () => void }).__resetHookState = () => {
  stateValues = []
  stateCursor = 0
}
// The hook's returned object captures its state at call time (there is no
// renderer here), so assertions read the store instead: 0 is `status`, 4 is
// `sessionId`.
;(globalThis as { __hookState?: (index: number) => unknown }).__hookState = (index) => stateValues[index]

mock.module('react', () => ({
  useState: (initial: unknown) => {
    const index = stateCursor++
    if (!(index in stateValues)) stateValues[index] = initial
    const set = (next: unknown) => {
      stateValues[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[index]) : next
    }
    return [stateValues[index], set]
  },
  useRef: (initial: unknown) => ({ current: initial }),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
}))

class FakeDataChannel {
  readyState = 'open'
  sent: any[] = []
  onopen: (() => void) | null = null
  onmessage: ((message: { data: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  send(message: string) {
    this.sent.push(JSON.parse(message))
  }
  close() {
    this.readyState = 'closed'
  }
}

class FakePeerConnection {
  static last: FakePeerConnection
  channel = new FakeDataChannel()
  iceGatheringState = 'complete'
  connectionState = 'new'
  localDescription: { sdp: string } | null = null
  ontrack: unknown = null
  onconnectionstatechange: unknown = null
  closedByHook = false
  constructor() {
    FakePeerConnection.last = this
  }
  addTrack() {}
  createDataChannel() {
    return this.channel
  }
  async createOffer() {
    return { type: 'offer', sdp: 'offer-sdp' }
  }
  async setLocalDescription(offer: { sdp: string }) {
    this.localDescription = offer
  }
  async setRemoteDescription() {}
  close() {
    this.closedByHook = true
  }
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readyState = 0
  sent: any[] = []
  closed = false
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this)
    queueMicrotask(() => {
      this.readyState = 1
    })
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.closed = true
    this.readyState = 3
  }
  receive(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
  parsed() {
    return this.sent
  }
}

interface FakeSource {
  buffer: { duration: number; sampleRate: number } | null
  startedAt: number | null
  stopped: boolean
  connect: () => void
  start: (at: number) => void
  stop: () => void
  onended: (() => void) | null
}

const createdBuffers: Array<{ length: number; sampleRate: number }> = []
const createdSources: FakeSource[] = []

class FakeAnalyser {
  fftSize = 0
  frequencyBinCount = 128
  getByteFrequencyData() {}
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  sampleRate: number
  state = 'running'
  currentTime = 0
  destination = {}
  audioWorklet = { addModule: async () => {} }
  constructor(options?: { sampleRate?: number }) {
    this.sampleRate = options?.sampleRate ?? 48000
    FakeAudioContext.instances.push(this)
  }
  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} }
  }
  createAnalyser() {
    return new FakeAnalyser()
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} }
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    createdBuffers.push({ length, sampleRate })
    return {
      duration: length / sampleRate,
      sampleRate,
      getChannelData: () => new Float32Array(length),
    }
  }
  createBufferSource(): FakeSource {
    const source: FakeSource = {
      buffer: null,
      startedAt: null,
      stopped: false,
      connect() {},
      start(at: number) {
        source.startedAt = at
      },
      stop() {
        source.stopped = true
      },
      onended: null,
    }
    createdSources.push(source)
    return source
  }
  async resume() {}
  async close() {}
}

class FakeAudioWorkletNode {
  static instances: FakeAudioWorkletNode[] = []
  port: { onmessage: ((event: { data: Float32Array }) => void) | null } = { onmessage: null }
  constructor() {
    FakeAudioWorkletNode.instances.push(this)
  }
  connect() {}
  disconnect() {}
}

Object.assign(globalThis, {
  window: Object.assign(globalThis, { location: { origin: 'http://localhost:8002' } }),
  // The analyser poll loop is a no-op headless: one frame is scheduled and
  // never runs again, which is all the hook needs to keep its ref non-null.
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  RTCPeerConnection: FakePeerConnection,
  AudioContext: FakeAudioContext,
  AudioWorkletNode: FakeAudioWorkletNode,
  WebSocket: FakeWebSocket,
  navigator: {
    mediaDevices: {
      getUserMedia: async () => ({
        getTracks: () => [],
        getAudioTracks: () => [],
      }),
    },
  },
})

const { useLiveVoiceConversation, isWebSocketLiveSession } = await import('../react/useLiveVoiceConversation')

const BASE64_AUDIO = Buffer.from(new Int16Array([1000, -1000, 2000])).toString('base64')

async function connectSocket(
  options: Partial<Parameters<typeof useLiveVoiceConversation>[0]> = {},
) {
  FakeWebSocket.instances = []
  createdBuffers.length = 0
  createdSources.length = 0
  FakeAudioContext.instances = []
  FakeAudioWorkletNode.instances = []
  ;(globalThis as { __resetHookState?: () => void }).__resetHookState?.()
  const conversation = useLiveVoiceConversation({
    mintSession: async () => ({ transport: 'websocket', url: '/api/ai/v1/live/sessions?ticket=abc' }),
    websocketBaseUrl: 'http://api.example',
    ...options,
  })
  await conversation.start()
  const socket = FakeWebSocket.instances[0]
  await new Promise((resolve) => setTimeout(resolve, 0))
  return { conversation, socket }
}

describe('useLiveVoiceConversation websocket transport', () => {
  test('recognises the socket mint and connects to the resolved URL', async () => {
    expect(isWebSocketLiveSession({ transport: 'websocket', url: '/x' })).toBe(true)
    expect(isWebSocketLiveSession({ sessionId: 's', sdp: 'a' })).toBe(false)

    const { socket } = await connectSocket()
    expect(socket.url).toBe('ws://api.example/api/ai/v1/live/sessions?ticket=abc')
    // The WebRTC peer connection is dropped for a socket session.
    expect(FakePeerConnection.last.closedByHook).toBe(true)
  })

  test('reports connecting, then connected on setupComplete, and adopts the minted session id', async () => {
    const { socket } = await connectSocket()
    const hookState = (globalThis as { __hookState: (index: number) => unknown }).__hookState
    expect(hookState(0)).toBe('connecting')

    socket.receive({ shogo: { sessionId: 'glive_1' } })
    socket.receive({ setupComplete: {} })
    expect(hookState(4)).toBe('glive_1')
    expect(hookState(0)).toBe('connected')
  })

  test('plays 24 kHz audio and flushes the queue on interruption', async () => {
    const { socket } = await connectSocket()
    socket.receive({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: BASE64_AUDIO } }] },
      },
    })
    expect(createdBuffers).toHaveLength(1)
    expect(createdBuffers[0].sampleRate).toBe(24000)
    expect(createdSources[0].startedAt).not.toBeNull()

    socket.receive({ serverContent: { interrupted: true } })
    expect(createdSources[0].stopped).toBe(true)
  })

  test('emits user and agent transcripts, flushing on turnComplete', async () => {
    const onMessage = mock(() => {})
    const { socket } = await connectSocket({ onMessage })
    socket.receive({
      serverContent: {
        inputTranscription: { text: 'make the header blue' },
        outputTranscription: { text: 'Sure, on it.' },
        turnComplete: true,
      },
    })
    expect(onMessage).toHaveBeenCalledWith({ source: 'user', message: 'make the header blue' })
    expect(onMessage).toHaveBeenCalledWith({ source: 'agent', message: 'Sure, on it.' })
  })

  test('delegates with the request text and answers with a toolResponse', async () => {
    const onDelegation = mock(async () => 'Started the header change.')
    const { socket } = await connectSocket({ onDelegation })

    socket.receive({ toolCall: { functionCalls: [
      { id: 'call_1', name: 'delegate_to_shogo', args: { request: 'Add a blue header' } },
    ] } })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(onDelegation).toHaveBeenCalledWith(expect.objectContaining({
      delegationId: 'call_1',
      request: 'Add a blue header',
    }))
    expect(socket.parsed().at(-1)).toEqual({
      toolResponse: {
        functionResponses: [{ id: 'call_1', name: 'delegate_to_shogo', response: { result: 'Started the header change.' } }],
      },
    })
  })

  test('answers a client tool and drops an answer the provider cancelled', async () => {
    const send_to_chat = mock((params: Record<string, unknown>) => `queued: ${params.text}`)
    const { socket } = await connectSocket({ clientTools: { send_to_chat } })

    socket.receive({ toolCall: { functionCalls: [{ id: 'call_2', name: 'send_to_chat', args: { text: 'build it' } }] } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(socket.parsed().at(-1)).toEqual({
      toolResponse: {
        functionResponses: [{ id: 'call_2', name: 'send_to_chat', response: { result: 'queued: build it' } }],
      },
    })

    socket.receive({ toolCallCancellation: { ids: ['call_3'] } })
    socket.receive({ toolCall: { functionCalls: [{ id: 'call_3', name: 'send_to_chat', args: { text: 'nope' } }] } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const answers = socket.parsed().filter((frame) => frame.toolResponse)
    expect(answers).toHaveLength(1)
  })

  test('mute sends an audioStreamEnd and stops the turn; user messages and context use Gemini frames', async () => {
    const { conversation, socket } = await connectSocket()
    conversation.setMuted(true)
    conversation.sendContextualUpdate('context')
    conversation.sendUserMessage('say hi')

    const sent = socket.parsed()
    expect(sent).toContainEqual({ realtimeInput: { audioStreamEnd: true } })
    expect(sent).toContainEqual({
      clientContent: { turns: [{ role: 'user', parts: [{ text: 'context' }] }], turnComplete: false },
    })
    expect(sent).toContainEqual({ realtimeInput: { text: 'say hi' } })
  })

  test('sendUserActivity sends nothing, and end closes the socket exactly once', async () => {
    const { conversation, socket } = await connectSocket()
    const before = socket.parsed().length
    conversation.sendUserActivity()
    expect(socket.parsed()).toHaveLength(before)

    conversation.end()
    expect(socket.closed).toBe(true)
    // No OpenAI session.close frame reaches Gemini.
    expect(socket.parsed().some((frame) => frame.type === 'session.close')).toBe(false)
  })
})

describe('useLiveVoiceConversation pause (Gemini socket)', () => {
  // 0 status, 5 isPaused, 6 pauseMode, 7 isStandby
  const hookState = (index: number) =>
    (globalThis as { __hookState: (index: number) => unknown }).__hookState(index)

  /** Feeds 100 ms of microphone audio through the tap the hook installed. */
  function speak(amplitude = 0.5) {
    const node = FakeAudioWorkletNode.instances.at(-1)
    const samples = new Float32Array(4800).fill(amplitude)
    node?.port.onmessage?.({ data: samples })
  }

  const audioFrames = (socket: FakeWebSocket) =>
    socket.parsed().filter((frame) => frame.realtimeInput?.audio)

  test('pause stops sending audio, ends the input stream once and drops the reply', async () => {
    const { conversation, socket } = await connectSocket()
    socket.receive({ setupComplete: {} })
    speak()
    expect(audioFrames(socket).length).toBeGreaterThan(0)

    const audioPart = {
      inlineData: { mimeType: 'audio/pcm;rate=24000', data: BASE64_AUDIO },
    }
    socket.receive({ serverContent: { modelTurn: { parts: [audioPart] } } })
    expect(createdSources).toHaveLength(1)

    conversation.pause()
    expect(hookState(5)).toBe(true)
    expect(hookState(6)).toBe('silent')

    // The reply that was playing is flushed out of the speaker.
    expect(createdSources[0].stopped).toBe(true)

    const sentAfterPause = socket.parsed().length
    speak()
    expect(socket.parsed()).toHaveLength(sentAfterPause)
    expect(
      socket.parsed().filter((frame) => frame.realtimeInput?.audioStreamEnd === true),
    ).toHaveLength(1)

    // Audio that arrives late is dropped rather than queued for `resume()`.
    socket.receive({ serverContent: { modelTurn: { parts: [audioPart] } } })
    expect(createdBuffers).toHaveLength(1)
  })

  test('transcripts keep flowing to history while paused', async () => {
    const onMessage = mock(() => {})
    const { conversation, socket } = await connectSocket({ onMessage })
    socket.receive({ setupComplete: {} })

    conversation.pause()
    socket.receive({
      serverContent: { outputTranscription: { text: 'Paused but still talking.' }, turnComplete: true },
    })

    expect(onMessage).toHaveBeenCalledWith({ source: 'agent', message: 'Paused but still talking.' })
  })

  test('resume restarts the audio stream on the same socket without an audioStreamEnd', async () => {
    const { conversation, socket } = await connectSocket()
    socket.receive({ setupComplete: {} })

    conversation.pause()
    speak()
    const before = socket.parsed().length

    conversation.resume()
    expect(hookState(5)).toBe(false)
    // Nothing is sent to reopen the stream: the next audio frame does it.
    expect(socket.parsed()).toHaveLength(before)
    expect(socket.closed).toBe(false)
    expect(FakeWebSocket.instances).toHaveLength(1)

    speak()
    expect(audioFrames(socket).length).toBeGreaterThan(0)
  })

  test('a relay reconnect during a pause leaves the client socket open and paused', async () => {
    const { conversation, socket } = await connectSocket()
    socket.receive({ setupComplete: {} })
    conversation.pause()

    // The relay rotates the upstream connection invisibly to the client (Google
    // sends goAway to the relay, which resumes with its handle). The client
    // socket sees only the new setup confirmation.
    socket.receive({ setupComplete: {} })
    speak()
    expect(audioFrames(socket)).toHaveLength(0)
    expect(socket.closed).toBe(false)
    expect(hookState(5)).toBe(true)

    conversation.resume()
    speak()
    expect(audioFrames(socket).length).toBeGreaterThan(0)
  })

  test('unmuting no longer sends an audioStreamEnd toggle', async () => {
    const { conversation, socket } = await connectSocket()
    socket.receive({ setupComplete: {} })

    conversation.setMuted(true)
    conversation.setMuted(false)

    const streamEnds = socket.parsed().filter((frame) => 'audioStreamEnd' in (frame.realtimeInput ?? {}))
    expect(streamEnds).toEqual([{ realtimeInput: { audioStreamEnd: true } }])
  })
})
