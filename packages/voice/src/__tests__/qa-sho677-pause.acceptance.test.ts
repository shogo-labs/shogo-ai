// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-677 — pause() / resume() / isPaused / pauseMode on the
 * SDK's live voice hooks.
 *
 * Covers the criteria the provider-specific unit tests cannot: the shape of the
 * public surface (`useLiveVoiceConversation` and `useShogoVoice`), the SDK's
 * re-export chain, the ElevenLabs mute-only fallback as an SDK caller sees it,
 * the README contract, and that EZ Mode was left alone (AC 1, 4, 7, 9).
 *
 *   bun --no-env-file test src/__tests__/qa-sho677-pause.acceptance.test.ts
 */

import { describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// 0 convaiConversationId, 1 isPaused for useVoiceConversation; the live hook's
// pause state is index 5 (0 status, 5 isPaused, 6 pauseMode, 7 isStandby).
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

const { useLiveVoiceConversation } = await import('../react/useLiveVoiceConversation.js')
const { useShogoVoice } = await import('../react/useShogoVoice.js')

const hookState = (index: number) =>
  (globalThis as { __hookState: (index: number) => unknown }).__hookState(index)

const repoFile = (relative: string) =>
  readFileSync(new URL(`../../../../${relative}`, import.meta.url), 'utf8')

describe('SHO-677 acceptance — SDK pause surface', () => {
  test('AC 1: the live hook returns pause, resume, isPaused, pauseMode and isStandby', () => {
    ;(globalThis as { __resetHookState?: () => void }).__resetHookState?.()
    const conversation = useLiveVoiceConversation({
      mintSession: async () => ({ sessionId: 'live-1', sdp: 'answer-sdp' }),
    })

    expect(typeof conversation.pause).toBe('function')
    expect(typeof conversation.resume).toBe('function')
    expect(conversation.isPaused).toBe(false)
    // Defaults to the honest answer for a mint whose config the hook never saw.
    expect(conversation.pauseMode).toBe('silent')
    expect(conversation.isStandby).toBe(false)
  })

  test('AC 1 + 4: useShogoVoice exposes the same four and pauses mute-only', () => {
    ;(globalThis as { __resetHookState?: () => void }).__resetHookState?.()
    elevenLabs.status = 'connected'
    elevenLabs.muted = false
    elevenLabs.outputVolume = 0.65
    elevenLabs.muteCalls = []
    elevenLabs.volumeCalls = []

    const conversation = useShogoVoice()
    expect(typeof conversation.pause).toBe('function')
    expect(typeof conversation.resume).toBe('function')
    expect(conversation.isPaused).toBe(false)
    expect(conversation.pauseMode).toBe('mute-only')

    conversation.pause()
    expect(elevenLabs.muteCalls).toEqual([true])
    expect(elevenLabs.volumeCalls).toEqual([0])
    expect(hookState(1)).toBe(true)

    conversation.resume()
    expect(elevenLabs.muteCalls).toEqual([true, false])
    expect(elevenLabs.volumeCalls).toEqual([0, 0.65])
    expect(hookState(1)).toBe(false)
  })

  test('AC 1: the pause types are re-exported all the way to @shogo-ai/sdk/voice/react', () => {
    const voiceIndex = repoFile('packages/voice/src/react/index.ts')
    const voiceConversation = repoFile('packages/voice/src/react/conversation.ts')
    const sdkConversation = repoFile('packages/sdk/src/voice/react/conversation.ts')

    for (const source of [voiceIndex, voiceConversation]) {
      expect(source).toContain('LivePauseMode')
      expect(source).toContain('VoicePauseControls')
    }
    expect(sdkConversation).toContain('type LivePauseMode')
    expect(sdkConversation).toContain('type VoicePauseControls')
    // The SDK's runtime entry is a star re-export of the voice entry, so the
    // exported names above are what an app actually receives.
    expect(repoFile('packages/sdk/src/voice/react/index.ts')).toContain("export * from '@shogo-ai/voice/react'")
  })

  test('AC 7: the SDK README documents pause, the three pauseModes and the wake_policy mint', () => {
    const readme = repoFile('packages/sdk/README.md')

    expect(readme).toContain('### Pause and resume')
    expect(readme).toContain('`pauseMode`')
    for (const mode of ["'standby'", "'silent'", "'mute-only'"]) {
      expect(readme).toContain(mode)
    }
    expect(readme).toContain("wake_policy: { type: 'speech' }")
    expect(readme).toContain('idle_timeout_s')
    // An SDK caller has to be told that ElevenLabs still bills while paused.
    expect(readme).toContain('Per connected minute')
  })

  test('AC 9: EZ Mode files are untouched by the SDK pause work', () => {
    const ezModeSources = [
      repoFile('apps/api/src/routes/voice.ts'),
      repoFile('apps/mobile/components/voice-mode/EzModeChatPanel.web.tsx'),
      repoFile('apps/mobile/components/voice-mode/EzModeChatPanel.tsx'),
    ]

    for (const source of ezModeSources) {
      expect(source).not.toContain('pauseMode')
      expect(source).not.toContain('isPaused')
      expect(source).not.toContain('isStandby')
      expect(source).not.toContain('wake_policy')
    }
  })
})
