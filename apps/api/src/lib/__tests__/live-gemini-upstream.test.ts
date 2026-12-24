// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `startGeminiUpstream` against a fake Google socket. Covers the parts of the
 * Gemini leg the relay relies on: the setup we actually send, the session-id
 * announcement, frame forwarding, the metering hook, and survival of Google's
 * connection rotation (`goAway` + resumption).
 *
 *   bun test apps/api/src/lib/__tests__/live-gemini-upstream.test.ts
 */

import { describe, expect, test } from 'bun:test'
import {
  GEMINI_LIVE_WS_URL,
  startGeminiUpstream,
  withGeminiSessionDefaults,
  type GeminiSocketLike,
} from '../live-gemini-upstream'

class FakeSocket implements GeminiSocketLike {
  static instances: FakeSocket[] = []
  sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((error: unknown) => void) | null = null

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {
    FakeSocket.instances.push(this)
  }

  send(data: unknown) {
    this.sent.push(String(data))
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.onclose?.({ code: 1000 })
  }

  open() {
    this.onopen?.()
  }

  receive(frame: Record<string, unknown> | string) {
    const text = typeof frame === 'string' ? frame : JSON.stringify(frame)
    this.onmessage?.({ data: new TextEncoder().encode(text) })
  }

  /** Google closes a connection it is rotating; the client never asked. */
  drop(code = 1006) {
    this.closed = true
    this.onclose?.({ code })
  }

  parsed(): Array<Record<string, any>> {
    return this.sent.map((frame) => JSON.parse(frame))
  }
}

function reset() {
  FakeSocket.instances = []
}

async function flush(times = 3) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const TARGET = { url: GEMINI_LIVE_WS_URL, headers: { 'x-goog-api-key': 'test-key' } }

describe('startGeminiUpstream', () => {
  test('sends one setup with resumption and compression, and never the key in the URL', async () => {
    reset()
    const frames: string[] = []
    startGeminiUpstream({
      client: { send: (data) => frames.push(String(data)) },
      setup: { model: 'models/gemini-4-live', generationConfig: { responseModalities: ['AUDIO'] } },
      target: TARGET,
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })

    const socket = FakeSocket.instances[0]
    expect(socket.url).toBe(GEMINI_LIVE_WS_URL)
    expect(socket.url).not.toContain('test-key')
    expect(socket.headers['x-goog-api-key']).toBe('test-key')
    socket.open()

    const sent = socket.parsed()
    expect(sent).toHaveLength(1)
    expect(sent[0].setup.model).toBe('models/gemini-4-live')
    expect(sent[0].setup.sessionResumption).toEqual({})
    expect(sent[0].setup.contextWindowCompression).toEqual({ slidingWindow: {} })
    expect(sent[0].setup.generationConfig).toEqual({ responseModalities: ['AUDIO'] })
    expect(frames).toHaveLength(0)
  })

  test('announces the minted session id before setupComplete and forwards the rest verbatim', async () => {
    reset()
    const frames: string[] = []
    const metered: string[] = []
    let minted = 0
    startGeminiUpstream({
      client: { send: (data) => frames.push(String(data)) },
      setup: { model: 'models/gemini-4-live' },
      target: TARGET,
      onSetupComplete: () => {
        minted += 1
        return 'glive_test'
      },
      onFrame: (raw) => metered.push(raw),
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })

    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({ setupComplete: {} })
    await flush()

    expect(minted).toBe(1)
    expect(frames[0]).toBe(JSON.stringify({ shogo: { sessionId: 'glive_test' } }))
    expect(frames[1]).toBe(JSON.stringify({ setupComplete: {} }))

    socket.receive({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAEC' } }] },
        outputTranscription: { text: 'Hello' },
        turnComplete: true,
      },
    })
    socket.receive({ usageMetadata: { promptTokenCount: 10, responseTokenCount: 5 } })
    expect(frames).toHaveLength(4)
    expect(JSON.parse(frames[2]).serverContent.outputTranscription.text).toBe('Hello')
    expect(JSON.parse(frames[3]).usageMetadata.promptTokenCount).toBe(10)
    // Every forwarded frame reaches the meter; the session-id frame is ours.
    expect(metered).toHaveLength(3)
  })

  test('holds client audio until the session is live, then replays it in order', async () => {
    reset()
    const handle = startGeminiUpstream({
      client: { send: () => {} },
      setup: { model: 'models/gemini-4-live' },
      target: TARGET,
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })
    const socket = FakeSocket.instances[0]
    socket.open()

    handle.send(JSON.stringify({ realtimeInput: { audio: { data: 'first' } } }))
    handle.send(JSON.stringify({ realtimeInput: { audio: { data: 'second' } } }))
    expect(socket.sent).toHaveLength(1) // just the setup

    socket.receive({ setupComplete: {} })
    await flush()
    const audio = socket.parsed().filter((frame) => frame.realtimeInput)
    expect(audio.map((frame) => frame.realtimeInput.audio.data)).toEqual(['first', 'second'])
  })

  test('survives a goAway close: keeps the client open, resumes with the handle, replays buffered audio once', async () => {
    reset()
    const frames: string[] = []
    let closed = 0
    const handle = startGeminiUpstream({
      client: { send: (data) => frames.push(String(data)) },
      setup: { model: 'models/gemini-4-live', generationConfig: {} },
      target: TARGET,
      onSetupComplete: () => 'glive_1',
      onClose: () => {
        closed += 1
      },
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })

    const first = FakeSocket.instances[0]
    first.open()
    first.receive({ setupComplete: {} })
    first.receive({ sessionResumptionUpdate: { newHandle: 'handle-1', resumable: true } })
    first.receive({ goAway: { timeLeft: '10s' } })
    await flush()

    handle.send(JSON.stringify({ realtimeInput: { audio: { data: 'during-gap' } } }))
    first.drop()
    expect(closed).toBe(0)

    await new Promise((resolve) => setTimeout(resolve, 400))
    const resumed = FakeSocket.instances[1]
    expect(resumed).toBeDefined()
    resumed.open()
    expect(resumed.parsed()[0].setup.sessionResumption).toEqual({ handle: 'handle-1' })
    resumed.receive({ setupComplete: {} })
    await flush()

    const replayed = resumed.parsed().filter((frame) => frame.realtimeInput)
    expect(replayed.map((frame) => frame.realtimeInput.audio.data)).toEqual(['during-gap'])
    // One session id frame for the whole call, not one per upstream connection.
    expect(frames.filter((frame) => JSON.parse(frame).shogo)).toHaveLength(1)
    expect(closed).toBe(0)
  })

  test('ends the call when a resume cannot be attempted', async () => {
    reset()
    let closed = 0
    startGeminiUpstream({
      client: { send: () => {} },
      setup: { model: 'models/gemini-4-live' },
      target: TARGET,
      onClose: () => {
        closed += 1
      },
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })

    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({ setupComplete: {} })
    await flush()
    // No resumption handle was ever issued, so the call is over.
    socket.drop()
    expect(closed).toBe(1)
  })

  test('a forwarding desktop is a plain pipe: closed upstream ends the call', async () => {
    reset()
    const frames: string[] = []
    let closed = 0
    startGeminiUpstream({
      client: { send: (data) => frames.push(String(data)) },
      setup: { model: 'models/gemini-4-live' },
      target: { url: 'wss://cloud.example/api/ai/v1/live/sessions', headers: { Authorization: 'Bearer shogo' } },
      forwarding: true,
      onClose: () => {
        closed += 1
      },
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })

    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({ setupComplete: {} })
    socket.receive({ sessionResumptionUpdate: { newHandle: 'handle-1' } })
    await flush()
    // No local session id: the cloud relay minted and announced it.
    expect(frames.some((frame) => JSON.parse(frame).shogo)).toBe(false)

    socket.drop()
    expect(closed).toBe(1)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  test('close() is deliberate: no reconnect, one onClose', async () => {
    reset()
    let closed = 0
    const handle = startGeminiUpstream({
      client: { send: () => {} },
      setup: { model: 'models/gemini-4-live' },
      target: TARGET,
      onClose: () => {
        closed += 1
      },
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive({ sessionResumptionUpdate: { newHandle: 'handle-1' } })
    handle.close()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(closed).toBe(1)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  test('an unparseable upstream frame is forwarded rather than dropped', async () => {
    reset()
    const frames: string[] = []
    startGeminiUpstream({
      client: { send: (data) => frames.push(String(data)) },
      setup: { model: 'models/gemini-4-live' },
      target: TARGET,
      openSocket: (url, headers) => new FakeSocket(url, headers),
    })
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.receive('not json')
    expect(frames).toEqual(['not json'])
  })
})

describe('withGeminiSessionDefaults', () => {
  test('fills in missing long-call settings and leaves a caller’s own alone', () => {
    const filled = withGeminiSessionDefaults({ model: 'models/gemini-4-live' })
    expect(filled.sessionResumption).toEqual({})
    expect(filled.contextWindowCompression).toEqual({ slidingWindow: {} })

    const custom = withGeminiSessionDefaults({
      model: 'models/gemini-4-live',
      contextWindowCompression: {},
    })
    expect(custom.contextWindowCompression).toEqual({})
  })
})
