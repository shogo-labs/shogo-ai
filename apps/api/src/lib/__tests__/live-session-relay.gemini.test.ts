// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Live relay's provider branch. The first client frame decides where the
 * session goes: `session.start` is OpenAI, `setup` is Gemini. Everything after
 * that — validation, the meter, resumption — is covered by the modules below
 * this one; here we prove the wiring, including that Google's key rides in a
 * header and never in the URL.
 *
 *   bun test apps/api/src/lib/__tests__/live-session-relay.gemini.test.ts
 */

import { describe, expect, test, mock, beforeEach, afterEach } from 'bun:test'

const STATIC_GPT_LIVE = {
  id: 'gpt-live-1',
  provider: 'openai',
  apiModel: 'gpt-live-1',
  displayName: 'GPT-Live 1',
  shortDisplayName: 'GPT-Live 1',
  tier: 'standard',
  family: 'gpt',
  generation: 'current',
  kind: 'live',
  billingModel: 'gpt-live-1',
  maxOutputTokens: 0,
  usdPerMinute: 0.05,
}

const STATIC_GEMINI_LIVE = {
  id: 'gemini-4-live',
  provider: 'google',
  apiModel: 'gemini-4-live',
  displayName: 'Gemini 4 Live',
  shortDisplayName: 'Gemini Live',
  tier: 'standard',
  family: 'gemini',
  generation: 'current',
  kind: 'live',
  billingModel: 'gemini-4-live',
  maxOutputTokens: 0,
  livePricing: { audioInPerMillion: 3, audioOutPerMillion: 12, textInPerMillion: 0.75, textOutPerMillion: 4.5 },
}

const STATIC_GPT_LIVE_11 = {
  ...STATIC_GPT_LIVE,
  id: 'gpt-live-1.1',
  apiModel: 'gpt-live-1.1',
  displayName: 'GPT-Live 1.1',
  shortDisplayName: 'GPT-Live 1.1',
  billingModel: 'gpt-live-1.1',
  usdPerMinuteStandby: 0.02,
}

const ENTRIES: Record<string, any> = {
  'gpt-live-1': STATIC_GPT_LIVE,
  'gpt-live-1.1': STATIC_GPT_LIVE_11,
  'gemini-4-live': STATIC_GEMINI_LIVE,
}

let VISIBLE: Array<{ id: string; provider: string; kind: string }> = []

mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) => ENTRIES[id],
  getMergedCatalogSync: () => Object.values(ENTRIES),
}))

mock.module('../../services/visible-models.service', () => ({
  isModelProviderConfigured: () => true,
  resolveVisibleModelsForWorkspace: async () => ({ catalogModels: VISIBLE, openrouterModels: [] }),
}))

mock.module('../../services/workspace-models.service', () => ({
  isModelVisibleForWorkspace: async () => true,
  getAllowedModelIds: async () => null,
}))

mock.module('../../services/provider-credentials.service', () => ({
  getNativeProviderApiKeySync: (provider: string) => (provider === 'google' ? 'google-key' : 'openai-key'),
}))

mock.module('../../services/billing.service', () => ({
  checkUsageBalance: async () => ({ ok: true }),
}))

mock.module('../cloud-urls', () => ({ getShogoCloudUrl: () => 'https://cloud.example' }))

mock.module('../../services/access-policy.service', () => ({
  checkModelAccess: async () => ({ allowed: true }),
}))

const meterCalls = {
  ensured: [] as any[],
  geminiEvents: [] as any[],
  finalized: [] as any[],
  openaiEvents: [] as any[],
}
mock.module('../live-session-meter', () => ({
  ensureLiveSessionMeter: async (context: any) => {
    meterCalls.ensured.push(context)
  },
  observeLiveEvent: async (context: any, raw: unknown) => {
    meterCalls.openaiEvents.push({ context, raw })
  },
  observeGeminiEvent: async (context: any, raw: unknown) => {
    meterCalls.geminiEvents.push({ context, raw })
  },
  finalizeLiveSessionMeter: async (context: any, options: any) => {
    meterCalls.finalized.push({ context, options })
  },
  geminiTokensFromUsage: () => ({}),
  logLiveMeterFailure: () => {},
}))

let meterRow: any = null
mock.module('../prisma', () => ({
  prisma: {
    liveSessionMeter: {
      findUnique: async () => meterRow,
      updateMany: async () => ({ count: 0 }),
      upsert: async () => ({}),
    },
  },
}))

class FakeSocket {
  static instances: FakeSocket[] = []
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  constructor(
    readonly url: string,
    readonly init?: { headers?: Record<string, string> },
  ) {
    FakeSocket.instances.push(this)
  }
  send(data: unknown) {
    this.sent.push(String(data))
  }
  close() {
    this.onclose?.({ code: 1000 })
  }
  open() {
    this.onopen?.()
  }
  receive(frame: Record<string, unknown>) {
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(frame)) })
  }
  parsed() {
    return this.sent.map((frame) => JSON.parse(frame))
  }
}

const { liveRelayOpen, liveRelayMessage, liveRelayClose } = await import('../live-session-relay')
const { GEMINI_LIVE_WS_URL } = await import('../live-gemini-upstream')

function relayData(extra: Record<string, unknown> = {}) {
  return {
    kind: 'live-relay' as const,
    tokenPayload: {
      projectId: 'proj_1',
      workspaceId: 'ws_1',
      userId: 'user_1',
      type: 'ai-proxy' as const,
      authKind: 'session' as const,
      iat: 0,
      exp: 0,
    },
    ...extra,
  }
}

function fakeClient(extra: Record<string, unknown> = {}) {
  const frames: string[] = []
  return {
    data: relayData(extra),
    frames,
    sent: () => frames.map((frame) => JSON.parse(frame)),
    send(data: unknown) {
      frames.push(String(data))
    },
    close() {
      frames.push(JSON.stringify({ closed: true }))
    },
  }
}

async function flush(times = 4) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const originalWebSocket = (globalThis as any).WebSocket
const originalLocalMode = process.env.SHOGO_LOCAL_MODE
const originalApiKey = process.env.SHOGO_API_KEY

beforeEach(() => {
  FakeSocket.instances = []
  VISIBLE = [
    { id: 'gpt-live-1', provider: 'openai', kind: 'live' },
    { id: 'gpt-live-1.1', provider: 'openai', kind: 'live' },
    { id: 'gemini-4-live', provider: 'google', kind: 'live' },
  ]
  meterCalls.ensured = []
  meterCalls.geminiEvents = []
  meterCalls.finalized = []
  meterCalls.openaiEvents = []
  meterRow = null
  delete process.env.SHOGO_LOCAL_MODE
  delete process.env.SHOGO_API_KEY
  ;(globalThis as any).WebSocket = FakeSocket
})

afterEach(() => {
  ;(globalThis as any).WebSocket = originalWebSocket
  if (originalLocalMode === undefined) delete process.env.SHOGO_LOCAL_MODE
  else process.env.SHOGO_LOCAL_MODE = originalLocalMode
  if (originalApiKey === undefined) delete process.env.SHOGO_API_KEY
  else process.env.SHOGO_API_KEY = originalApiKey
})

describe('live relay provider branch', () => {
  test('a Gemini setup opens Google with the key in a header, not the URL', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({
      setup: { model: 'gemini-4-live', generationConfig: { responseModalities: ['AUDIO'] } },
    }))
    await flush()

    const upstream = FakeSocket.instances[0]
    expect(upstream.url).toBe(GEMINI_LIVE_WS_URL)
    expect(upstream.url).not.toContain('google-key')
    expect(upstream.init?.headers?.['x-goog-api-key']).toBe('google-key')

    upstream.open()
    const setup = upstream.parsed()[0].setup
    expect(setup.model).toBe('models/gemini-4-live')
    expect(setup.sessionResumption).toEqual({})
    expect(setup.contextWindowCompression).toEqual({ slidingWindow: {} })
    expect(setup.generationConfig).toEqual({ responseModalities: ['AUDIO'] })
  })

  test('setupComplete announces the minted id first and starts the meter on the caller’s model id', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({ setup: { model: 'gemini-4-live' } }))
    await flush()
    const upstream = FakeSocket.instances[0]
    upstream.open()
    upstream.receive({ setupComplete: {} })
    await flush()

    const sent = client.sent()
    expect(sent[0].shogo.sessionId).toMatch(/^glive_/)
    expect(sent[1]).toEqual({ setupComplete: {} })
    expect(meterCalls.ensured).toHaveLength(1)
    expect(meterCalls.ensured[0].model).toBe('gemini-4-live')
    expect(meterCalls.ensured[0].transport).toBe('websocket')
  })

  test('usage frames reach the Gemini meter, not the OpenAI one', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({ setup: { model: 'gemini-4-live' } }))
    await flush()
    const upstream = FakeSocket.instances[0]
    upstream.open()
    upstream.receive({ setupComplete: {} })
    await flush()
    upstream.receive({ usageMetadata: { promptTokenCount: 12, responseTokenCount: 4 } })
    await flush()

    // setupComplete also reaches the meter hook; it carries no usage and is ignored there.
    const usageEvents = meterCalls.geminiEvents.filter((call: any) => JSON.parse(String(call.raw)).usageMetadata)
    expect(usageEvents).toHaveLength(1)
    expect(JSON.parse(String(usageEvents[0].raw)).usageMetadata.promptTokenCount).toBe(12)
    expect(client.sent().at(-1).usageMetadata.promptTokenCount).toBe(12)
  })

  test('client audio is forwarded once the session is live and finalized once on hang-up', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({ setup: { model: 'gemini-4-live' } }))
    await flush()
    const upstream = FakeSocket.instances[0]
    upstream.open()
    upstream.receive({ setupComplete: {} })
    await flush()

    liveRelayMessage(client, JSON.stringify({ realtimeInput: { audio: { data: 'pcm' } } }))
    expect(upstream.parsed().filter((frame) => frame.realtimeInput)).toHaveLength(1)

    liveRelayClose(client)
    expect(meterCalls.finalized).toHaveLength(1)
    expect(meterCalls.finalized[0].options.confirmed).toBe(false)
  })

  test('a Gemini model opened with session.start is told to use the setup frame', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({ type: 'session.start', session: { model: 'gemini-4-live' } }))
    await flush()

    const error = client.sent().find((frame: any) => frame.type === 'error')
    expect(error.error.code).toBe('gemini_setup_required')
    expect(FakeSocket.instances).toHaveLength(0)
  })

  test('a first frame that is neither shape is refused', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({ hello: 'there' }))
    await flush()

    const error = client.sent().find((frame: any) => frame.type === 'error')
    expect(error.error.code).toBe('session_start_required')
  })

  test('GPT-Live still opens the OpenAI live socket with its own session.start', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({
      type: 'session.start',
      session: { model: 'gpt-live-1', instructions: 'hi' },
    }))
    await flush()

    const upstream = FakeSocket.instances[0]
    expect(upstream.url).toBe('wss://api.openai.com/v1/live/sessions')
    expect(upstream.init?.headers?.Authorization).toBe('Bearer openai-key')
    upstream.open()
    const first = upstream.parsed()[0]
    expect(first.type).toBe('session.start')
    expect(first.session.model).toBe('gpt-live-1')
    expect(meterCalls.ensured).toHaveLength(0)
  })

  test('a session.start for gpt-live-1.1 reaches the OpenAI socket as gpt-live-1.1 and the meter records it', async () => {
    const client = fakeClient()
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({
      type: 'session.start',
      session: { model: 'gpt-live-1.1', instructions: 'hi' },
    }))
    await flush()

    const upstream = FakeSocket.instances[0]
    expect(upstream.url).toBe('wss://api.openai.com/v1/live/sessions')
    upstream.open()
    expect(upstream.parsed()[0].session.model).toBe('gpt-live-1.1')

    // The meter is minted from the provider's `session.started`, priced by the
    // caller's model id — never a hardcoded 1.0 fallback.
    upstream.receive({ type: 'session.started', session: { id: 'sess_live_11' } })
    await flush()
    expect(meterCalls.openaiEvents.at(-1)?.context.model).toBe('gpt-live-1.1')
  })

  test('a sideband attach is refused for a Gemini session', async () => {
    meterRow = {
      sessionId: 'glive_1',
      workspaceId: 'ws_1',
      model: 'gemini-4-live',
      backendModel: null,
    }
    const client = fakeClient({ sessionId: 'glive_1', attach: true })
    liveRelayOpen(client)
    await flush()

    const error = client.sent().find((frame: any) => frame.type === 'error')
    expect(error.error.code).toBe('attach_not_supported')
    expect(FakeSocket.instances).toHaveLength(0)
  })
})
