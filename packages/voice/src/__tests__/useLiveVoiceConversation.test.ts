import { describe, expect, mock, test } from 'bun:test'

// State lives in a small store so pause/standby state is observable without a
// renderer: 0 status, 1 isSpeaking, 2 isListening, 3 isMuted, 4 sessionId,
// 5 isPaused, 6 pauseMode, 7 isStandby.
let stateValues: unknown[] = []
let stateCursor = 0
;(globalThis as { __resetHookState?: () => void }).__resetHookState = () => {
  stateValues = []
  stateCursor = 0
}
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
  close() {}
}

interface FakeTrack {
  kind: string
  enabled: boolean
  stopped: boolean
  stop: () => void
}

let lastStream: ReturnType<typeof buildStream> | null = null

function buildStream() {
  const track: FakeTrack = {
    kind: 'audio',
    enabled: true,
    stopped: false,
    stop() { track.stopped = true },
  }
  return {
    track,
    getTracks: () => [track],
    getAudioTracks: () => [track],
  }
}

function makeStream() {
  lastStream = buildStream()
  return lastStream
}

/** The hook attaches an <audio> element to the remote track to mute playback. */
class FakeAudio {
  static instances: FakeAudio[] = []
  srcObject: unknown = null
  autoplay = false
  muted = false
  paused = true
  constructor() {
    FakeAudio.instances.push(this)
  }
  play() {
    this.paused = false
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
}

Object.assign(globalThis, {
  window: globalThis,
  RTCPeerConnection: FakePeerConnection,
  Audio: FakeAudio,
  navigator: {
    mediaDevices: {
      getUserMedia: async () => makeStream(),
    },
  },
})

const { useLiveVoiceConversation } = await import('../react/useLiveVoiceConversation')

async function connect(options: Partial<Parameters<typeof useLiveVoiceConversation>[0]> = {}) {
  ;(globalThis as { __resetHookState?: () => void }).__resetHookState?.()
  FakeAudio.instances = []
  lastStream = null
  const conversation = useLiveVoiceConversation({
    mintSession: async () => ({ sessionId: 'live-1', sdp: 'answer-sdp' }),
    ...options,
  })
  await conversation.start()
  const channel = FakePeerConnection.last.channel
  const receive = async (event: Record<string, unknown>) => {
    channel.onmessage?.({ data: JSON.stringify(event) })
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return { conversation, channel, receive }
}

describe('useLiveVoiceConversation user activity', () => {
  test('sendUserActivity sends nothing because GPT-Live has no commit event', async () => {
    const { conversation, channel } = await connect()
    const before = channel.sent.length

    conversation.sendUserActivity()

    expect(channel.sent).toHaveLength(before)
    expect(channel.sent.some((e) => e.type === 'session.input_audio.commit')).toBe(false)
  })
})

describe('useLiveVoiceConversation client delegation', () => {
  test('answers a delegation with the transcript and returns spoken commentary', async () => {
    const onDelegation = mock(async () => 'I queued the blue header change.')
    const onMessage = mock(() => {})
    const { conversation, channel, receive } = await connect({ onDelegation, onMessage })

    await receive({ type: 'session.output_transcript.delta', delta: 'Hi, what should we build?' })
    await receive({ type: 'session.output_transcript.done' })
    await receive({ type: 'session.input_transcript.delta', delta: 'Make the header ' })
    await receive({ type: 'session.input_transcript.delta', delta: 'blue.' })
    await receive({
      type: 'session.delegation.created',
      delegation: { id: 'item_1', type: 'delegation', target: 'client' },
    })

    const transcript = [
      { role: 'assistant', text: 'Hi, what should we build?' },
      { role: 'user', text: 'Make the header blue.' },
    ]
    expect(onDelegation).toHaveBeenCalledWith({ delegationId: 'item_1', transcript })
    expect(onMessage).toHaveBeenCalledWith({ source: 'user', message: 'Make the header blue.' })
    expect(channel.sent.at(-1)).toEqual({
      type: 'session.commentary.append',
      delegation_id: 'item_1',
      content: 'I queued the blue header change.',
    })
    expect(conversation.getTranscript()).toEqual(transcript)
  })

  test('ignores Responses delegations and empty results', async () => {
    const onDelegation = mock(async () => null)
    const { channel, receive } = await connect({ onDelegation })

    await receive({ type: 'session.delegation.created', delegation: { id: 'r1', target: 'responses' } })
    expect(onDelegation).not.toHaveBeenCalled()

    await receive({ type: 'session.delegation.created', delegation: { id: 'c1', target: 'client' } })
    expect(onDelegation).toHaveBeenCalledTimes(1)
    expect(channel.sent.filter((e) => e.type === 'session.commentary.append')).toHaveLength(0)
  })

  test('reports handler failures and tells GPT-Live nothing was confirmed', async () => {
    const onError = mock(() => {})
    const { channel, receive } = await connect({
      onDelegation: async () => { throw new Error('thinker down') },
      onError,
    })

    await receive({ type: 'session.delegation.created', delegation: { id: 'c2', target: 'client' } })

    expect(onError).toHaveBeenCalled()
    expect(channel.sent.at(-1)).toMatchObject({
      type: 'session.commentary.append',
      delegation_id: 'c2',
    })
    expect(channel.sent.at(-1).content).toMatch(/nothing was confirmed/i)
  })

  test('splits long results across commentary appends for the same delegation', async () => {
    const { channel, receive } = await connect({ onDelegation: async () => 'x'.repeat(4000) })

    await receive({ type: 'session.delegation.created', delegation: { id: 'c3', target: 'client' } })

    const appends = channel.sent.filter((e) => e.type === 'session.commentary.append')
    expect(appends.map((e) => e.content.length)).toEqual([1800, 1800, 400])
    expect(appends.every((e) => e.delegation_id === 'c3')).toBe(true)
  })
})


describe('useLiveVoiceConversation pause', () => {
  // 0 status, 5 isPaused, 6 pauseMode, 7 isStandby
  const hookState = (index: number) =>
    (globalThis as { __hookState: (index: number) => unknown }).__hookState(index)

  /** Fires the remote-track event the way a real peer connection does. */
  function attachOutput() {
    const pc = FakePeerConnection.last as unknown as {
      ontrack: (event: { streams: unknown[] }) => void
    }
    pc.ontrack({ streams: [{}] })
    return FakeAudio.instances.at(-1)!
  }

  async function receive(channel: FakeDataChannel, event: Record<string, unknown>) {
    channel.onmessage?.({ data: JSON.stringify(event) })
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  test('pause disables the microphone track and mutes output without stopping it', async () => {
    const { conversation, channel } = await connect()
    const audio = attachOutput()
    const stream = lastStream!

    conversation.pause()

    expect(stream.track.enabled).toBe(false)
    expect(stream.track.stopped).toBe(false)
    expect(audio.muted).toBe(true)
    expect(hookState(5)).toBe(true)
    // No GPT-Live client event pauses inference: silence is what does it.
    expect(channel.sent.some((e) => e.type === 'session.update')).toBe(false)

    conversation.resume()
    expect(stream.track.enabled).toBe(true)
    expect(audio.muted).toBe(false)
    expect(hookState(5)).toBe(false)
  })

  test('a session minted with a wake policy reports standby mode and tracks isStandby', async () => {
    const { channel } = await connect()

    await receive(channel, {
      type: 'session.started',
      session: { id: 'live-1', wake_policy: { type: 'speech' }, idle_timeout_s: 15 },
    })
    expect(hookState(6)).toBe('standby')

    await receive(channel, { type: 'session.paused' })
    expect(hookState(7)).toBe(true)

    await receive(channel, { type: 'session.resumed' })
    expect(hookState(7)).toBe(false)
  })

  test('a session without a wake policy stays at the active rate when paused', async () => {
    const { channel } = await connect()

    await receive(channel, { type: 'session.started', session: { id: 'live-1' } })
    expect(hookState(6)).toBe('silent')
  })

  test('a resumed event the user did not cause does not unmute output while paused', async () => {
    const { conversation, channel } = await connect()
    const audio = attachOutput()

    conversation.pause()
    // Our own commentary can wake the session; the speaker stays off until
    // `resume()` because the user cannot have spoken through a silenced mic.
    await receive(channel, { type: 'session.paused' })
    await receive(channel, { type: 'session.resumed' })

    expect(audio.muted).toBe(true)
    expect(hookState(7)).toBe(false)
  })

  test('resume restores the mute state from before the pause', async () => {
    const { conversation } = await connect()
    const stream = lastStream!

    conversation.setMuted(true)
    conversation.pause()
    expect(stream.track.enabled).toBe(false)

    conversation.resume()
    expect(stream.track.enabled).toBe(false)
    expect(hookState(3)).toBe(true)

    conversation.setMuted(false)
    expect(stream.track.enabled).toBe(true)
  })

  test('pause before a session exists is a no-op', async () => {
    ;(globalThis as { __resetHookState?: () => void }).__resetHookState?.()
    const conversation = useLiveVoiceConversation({
      mintSession: async () => ({ sessionId: 'live-1', sdp: 'answer-sdp' }),
    })

    conversation.pause()

    expect(hookState(5)).toBe(false)
  })

  test('a mute change while paused only changes what resume applies', async () => {
    const { conversation } = await connect()
    const stream = lastStream!

    conversation.pause()
    conversation.setMuted(false)

    expect(stream.track.enabled).toBe(false)

    conversation.resume()
    expect(stream.track.enabled).toBe(true)
  })
})
