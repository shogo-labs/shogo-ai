// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Gated live smoke test for Gemini 4 Live.
 *
 * Opens a real session through the relay's Google leg (`startGeminiUpstream`,
 * the module the Live relay calls for a `setup` frame), sends a text turn, and
 * proves the whole path works against Google: setup accepted, audio coming
 * back, an output transcript, and usage we can bill from.
 *
 * Skipped unless GOOGLE_API_KEY is set. QA runs it with the staging key:
 *
 *   GOOGLE_API_KEY=$(cat ~/.config/shogo/google-staging.key) \
 *     bun test apps/api/src/lib/__tests__/gemini-live.smoke.test.ts
 */

import { describe, expect, test } from 'bun:test'
import { GEMINI_LIVE_WS_URL, startGeminiUpstream } from '../live-gemini-upstream'

const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY?.trim() || ''
const TIMEOUT_MS = 40_000

interface Collected {
  setupComplete: boolean
  audioChunks: number
  audioBytes: number
  outputTranscript: string
  usage: Record<string, any> | null
}

describe.skipIf(!GOOGLE_API_KEY)('Gemini 4 Live — live smoke', () => {
  test('a real session returns setupComplete, audio, a transcript and usage', async () => {
    const collected: Collected = {
      setupComplete: false,
      audioChunks: 0,
      audioBytes: 0,
      outputTranscript: '',
      usage: null,
    }

    let resolveDone: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    let handle: ReturnType<typeof startGeminiUpstream> | null = null
    let turnSent = false

    handle = startGeminiUpstream({
      client: {
        send: (data) => {
          const frame = typeof data === 'string' ? JSON.parse(data) : null
          if (!frame) return
          if (frame.setupComplete !== undefined) {
            collected.setupComplete = true
            if (!turnSent) {
              turnSent = true
              // A text turn is enough to prove the audio path: Gemini answers
              // spoken even when it was addressed in text.
              handle?.send(JSON.stringify({
                realtimeInput: { text: 'Say hello in exactly three words.' },
              }))
            }
          }
          const serverContent = frame.serverContent
          if (serverContent) {
            for (const part of serverContent.modelTurn?.parts ?? []) {
              const inline = part?.inlineData
              if (!inline?.data || !String(inline.mimeType ?? '').startsWith('audio/')) continue
              collected.audioChunks += 1
              collected.audioBytes += Buffer.from(inline.data, 'base64').byteLength
            }
            if (typeof serverContent.outputTranscription?.text === 'string') {
              collected.outputTranscript += serverContent.outputTranscription.text
            }
          }
          if (frame.usageMetadata) {
            collected.usage = frame.usageMetadata
            resolveDone()
          }
        },
      },
      setup: {
        model: 'models/gemini-4-live',
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
          thinkingConfig: { thinkingLevel: 'LOW' },
        },
        systemInstruction: { parts: [{ text: 'You are a terse test assistant. Answer in one short sentence.' }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
      // Exactly what the relay builds for a native Google session: the key in a
      // header, never the URL.
      target: { url: GEMINI_LIVE_WS_URL, headers: { 'x-goog-api-key': GOOGLE_API_KEY } },
      onClose: () => resolveDone(),
      log: (message, detail) => console.warn(`[gemini-smoke] ${message}`, detail ?? ''),
    })

    const timedOut = await Promise.race([
      done.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), TIMEOUT_MS)),
    ])
    handle.close()

    expect(timedOut).toBe(false)
    expect(collected.setupComplete).toBe(true)
    expect(collected.audioChunks).toBeGreaterThan(0)
    expect(collected.audioBytes).toBeGreaterThan(0)
    expect(collected.outputTranscript.trim().length).toBeGreaterThan(0)
    expect(collected.usage).not.toBeNull()
    expect(Number(collected.usage?.promptTokenCount ?? 0)).toBeGreaterThan(0)
    expect(Number(collected.usage?.responseTokenCount ?? 0)).toBeGreaterThan(0)
  }, TIMEOUT_MS + 10_000)
})
