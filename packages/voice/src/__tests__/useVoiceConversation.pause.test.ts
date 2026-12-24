import { beforeEach, describe, expect, mock, test } from 'bun:test'

// 0 convaiConversationId, 1 isPaused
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

/** What the wrapped ElevenLabs conversation was told to do. */
const elevenLabs = {
  status: 'connected' as 'connected' | 'connecting' | 'disconnected',
  muted: false,
  outputVolume: 0.65,
  muteCalls: [] as boolean[],
  volumeCalls: [] as number[],
}

mock.module('@elevenlabs/react', () => ({
  useConversation: () => ({
    status: elevenLabs.status,
    isSpeaking: false,
    isListening: !elevenLabs.muted,
    isMuted: elevenLabs.muted,
    setMuted: (muted: boolean) => {
      elevenLabs.muted = muted
      elevenLabs.muteCalls.push(muted)
    },
    setVolume: ({ volume }: { volume: number }) => {
      elevenLabs.outputVolume = volume
      elevenLabs.volumeCalls.push(volume)
    },
    getOutputVolume: () => elevenLabs.outputVolume,
    startSession: () => {},
    endSession: () => {},
    sendContextualUpdate: () => {},
    sendUserMessage: () => {},
    sendUserActivity: () => {},
    getOutputByteFrequencyData: () => null,
  }),
}))

const { useVoiceConversation } = await import('../react/useVoiceConversation')

function connect(status: 'connected' | 'disconnected' = 'connected') {
  ;(globalThis as { __resetHookState?: () => void }).__resetHookState?.()
  elevenLabs.status = status
  elevenLabs.muted = false
  elevenLabs.outputVolume = 0.65
  elevenLabs.muteCalls = []
  elevenLabs.volumeCalls = []
  return useVoiceConversation({ characterName: 'Shogo' })
}

const hookState = (index: number) =>
  (globalThis as { __hookState: (index: number) => unknown }).__hookState(index)

describe('useVoiceConversation pause (ElevenLabs)', () => {
  beforeEach(() => {
    elevenLabs.status = 'connected'
  })

  test('pause mutes the microphone and turns output down, and says it bills anyway', () => {
    const conversation = connect()

    conversation.pause()

    expect(elevenLabs.muteCalls).toEqual([true])
    expect(elevenLabs.volumeCalls).toEqual([0])
    expect(hookState(1)).toBe(true)
    // Convai has no pause: the session keeps billing per connected minute.
    expect(conversation.pauseMode).toBe('mute-only')
  })

  test('resume restores the mute state and the output volume from before the pause', () => {
    const conversation = connect()
    const volumeBefore = elevenLabs.outputVolume

    conversation.pause()
    conversation.resume()

    expect(elevenLabs.muteCalls).toEqual([true, false])
    expect(elevenLabs.volumeCalls).toEqual([0, volumeBefore])
    expect(hookState(1)).toBe(false)
  })

  test('a mute change while paused only changes what resume applies', () => {
    const conversation = connect()

    conversation.pause()
    conversation.setMuted(true)
    // The microphone stays muted while paused, so nothing reaches ElevenLabs.
    expect(elevenLabs.muteCalls).toEqual([true])

    conversation.resume()
    expect(elevenLabs.muteCalls).toEqual([true, true])
  })

  test('pause does nothing when there is no session to pause', () => {
    const conversation = connect('disconnected')

    conversation.pause()

    expect(elevenLabs.muteCalls).toEqual([])
    expect(elevenLabs.volumeCalls).toEqual([])
    expect(hookState(1)).toBe(false)
  })
})
