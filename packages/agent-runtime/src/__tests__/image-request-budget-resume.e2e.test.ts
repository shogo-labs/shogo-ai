// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-663 QA e2e — the production shape of the bug: a **restored** session.
 *
 * samsara (Windows 2.7.x) was not a live turn drifting over the ceiling: the
 * transcript on disk held ~30 MB of screenshots, so *every* new turn in that
 * chat re-sent it and 413'd (`Downloaded image content cannot exceed 30MB`),
 * recoveredBy: none, until the app was effectively dead for that session and a
 * restart changed nothing — a fresh runtime has no remembered budget cut.
 *
 * The unit and gateway acceptance tests in `image-request-budget*.test.ts`
 * cover the trim and the ladder on a live session. This adds the two things
 * they cannot:
 *
 *   1. the first turn of a runtime whose history came back from
 *      `.shogo/sessions.db`, with no per-session state — the restart case, and
 *   2. the stored transcript is not the wire: trimming for the request leaves
 *      the user's screenshots readable in the chat, so the next turn (and the
 *      next process) starts from the same history instead of a
 *      placeholder-filled one.
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AssistantMessage, ImageContent, Message, ToolResultMessage } from '@mariozechner/pi-ai'
import { createAssistantMessageEventStream } from '@mariozechner/pi-ai'
import { AgentGateway } from '../gateway'
import { MAX_REQUEST_MEDIA_BASE64_BYTES } from '../image-size-guard'
import { pngBase64 } from './helpers/synthetic-png'

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** Verbatim production text (samsara, Windows 2.7.x, thread 48efbf6e). */
const SAMSARA_413 = '500 custom API error (413): Downloaded image content cannot exceed 30MB'

/**
 * A decode-valid JPEG with `payloadBytes` of scan data — big enough to fill a
 * real transcript without an image codec in the test (see the unit file).
 */
function bigJpegBase64(width: number, height: number, payloadBytes: number): string {
  const frame = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ])
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    frame,
    sos,
    Buffer.alloc(payloadBytes, 0),
    Buffer.from([0xff, 0xd9]),
  ]).toString('base64')
}

/** 4 MiB of base64 each, 7 of them: 28 MiB, over both budgets. */
const BLOCK = bigJpegBase64(3200, 1800, 3 * 1024 * 1024)
const SCREENSHOTS = 7

function screenshotRound(imageBase64: string, mimeType: string, run: string): Message[] {
  return [
    { role: 'user', content: `Screenshot step ${run}.`, timestamp: 0 } as Message,
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: `call_${run}`, name: 'browser', arguments: { action: 'screenshot' } }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      usage: ZERO_USAGE,
      stopReason: 'toolUse',
      timestamp: 0,
    } as AssistantMessage,
    {
      role: 'toolResult',
      toolCallId: `call_${run}`,
      toolName: 'browser',
      content: [
        { type: 'image', data: imageBase64, mimeType },
        { type: 'text', text: JSON.stringify({ ok: true, path: `.shogo/screenshots/${run}/step-01.png` }) },
      ],
      isError: false,
      timestamp: 0,
    } as ToolResultMessage,
  ]
}

const poisonedHistory = (): Message[] => {
  const messages: Message[] = []
  for (let i = 0; i < SCREENSHOTS; i++) messages.push(...screenshotRound(BLOCK, 'image/jpeg', `run-${i}`))
  return messages
}

function mediaBlocks(messages: ReadonlyArray<Message>): ImageContent[] {
  const out: ImageContent[] = []
  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'toolResult') continue
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content) if (block.type === 'image') out.push(block)
  }
  return out
}

const totalMedia = (messages: ReadonlyArray<Message>): number =>
  mediaBlocks(messages).reduce((sum, block) => sum + block.data.length, 0)

function textIn(messages: ReadonlyArray<Message>): string {
  const out: string[] = []
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content as Array<{ type: string; text?: string }>) {
      if (block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out.join('\n')
}

function answer(text: string) {
  const msg = {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    usage: { ...ZERO_USAGE, output: 5, totalTokens: 5 },
    stopReason: 'stop',
    timestamp: Date.now(),
  } as AssistantMessage
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: msg } as any)
    stream.push({ type: 'done', reason: 'stop', message: msg } as any)
    stream.end(msg)
  })
  return stream as any
}

function providerError(errorMessage: string) {
  const msg = {
    role: 'assistant',
    content: [],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    usage: ZERO_USAGE,
    stopReason: 'error',
    errorMessage,
    timestamp: Date.now(),
  } as AssistantMessage
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => {
    stream.push({ type: 'start', partial: msg } as any)
    stream.push({ type: 'error', reason: 'error', error: msg } as any)
    stream.end()
  })
  return stream as any
}

describe('SHO-663 e2e: a poisoned transcript on disk stops failing after a restart', () => {
  let dir: string
  let gateway: AgentGateway | undefined
  const prevRetryBase = process.env.SHOGO_INFERENCE_RETRY_BASE_MS
  const prevProviderRetry = process.env.SHOGO_PROVIDER_RETRY

  function bootWorkspace(): string {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(join(dir, 'memory'), { recursive: true })
    mkdirSync(join(dir, 'skills'), { recursive: true })
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        heartbeatInterval: 1800,
        heartbeatEnabled: false,
        quietHours: { start: '23:00', end: '07:00', timezone: 'UTC' },
        channels: [],
        model: { provider: 'anthropic', name: 'claude-sonnet-4-5' },
      }),
    )
    writeFileSync(join(dir, 'AGENTS.md'), '# Agent\nYou are a test agent.')
    return dir
  }

  /** First process: the chat already holds 28 MiB of screenshots and is saved. */
  async function seedAndRestart(sessionId: string, providerCeiling: number, requests: Message[][]) {
    const first = new AgentGateway(dir, 'qa-sho663-resume')
    await first.start()
    first.getSessionManager().addMessages(sessionId, ...poisonedHistory())
    await first.getSessionManager().flushPendingSaves()
    await first.stop()

    gateway = new AgentGateway(dir, 'qa-sho663-resume')
    gateway.setStreamFn(((_model: any, context: any) => {
      requests.push(context.messages)
      if (totalMedia(context.messages) > providerCeiling) return providerError(SAMSARA_413)
      return answer('Recovered: the chat answers again after the restart.')
    }) as any)
    await gateway.start()
    return gateway
  }

  beforeEach(() => {
    dir = '/tmp/qa-sho663-resume'
    bootWorkspace()
    process.env.SHOGO_INFERENCE_RETRY_BASE_MS = '1'
    process.env.SHOGO_PROVIDER_RETRY = 'off'
  })

  afterEach(async () => {
    if (prevRetryBase === undefined) delete process.env.SHOGO_INFERENCE_RETRY_BASE_MS
    else process.env.SHOGO_INFERENCE_RETRY_BASE_MS = prevRetryBase
    if (prevProviderRetry === undefined) delete process.env.SHOGO_PROVIDER_RETRY
    else process.env.SHOGO_PROVIDER_RETRY = prevProviderRetry
    if (gateway) await gateway.stop()
    gateway = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  test('the first turn of a restarted runtime is under budget, and the stored transcript keeps its screenshots', async () => {
    const requests: Message[][] = []
    const sessionId = 'poisoned-on-disk'
    const g = await seedAndRestart(sessionId, 30 * 1024 * 1024, requests)

    // The restart really did hydrate the poisoned history: no per-session state
    // survived, only the 28 MiB of screenshots.
    const hydrated = g.getSessionManager().buildHistory(sessionId)
    expect(mediaBlocks(hydrated).length).toBe(SCREENSHOTS)
    expect(totalMedia(hydrated)).toBeGreaterThan(MAX_REQUEST_MEDIA_BASE64_BYTES)

    await g.processChatMessageStream('What changed on the page?', { write: () => {} } as any, {
      chatSessionId: sessionId,
    } as any)

    // Answered on the first request: nothing over the provider's ceiling was sent.
    expect(requests.length).toBe(1)
    expect(totalMedia(requests[0])).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES)
    expect(mediaBlocks(requests[0]).length).toBeGreaterThan(0)
    expect(textIn(requests[0])).toContain('total media limit')

    const assistant = g.getSessionManager()
      .buildHistory(sessionId)
      .filter((msg) => msg.role === 'assistant')
      .map((msg) => textIn([msg]))
      .join('\n')
    expect(assistant).toContain('Recovered: the chat answers again after the restart.')

    // The trim is wire-only: the user's screenshots stay readable in the chat.
    const stored = g.getSessionManager().buildHistory(sessionId)
    expect(mediaBlocks(stored).length).toBe(SCREENSHOTS)

    // And the turn after it, in the same session, is a single clean request too.
    await g.processChatMessageStream('And now?', { write: () => {} } as any, { chatSessionId: sessionId } as any)
    expect(requests.length).toBe(2)
    expect(totalMedia(requests[1])).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES)
  }, { timeout: 60_000 })

  test('a provider stricter than our budget still answers every turn of a restored session', async () => {
    const requests: Message[][] = []
    const sessionId = 'stricter-provider'
    // 8 MiB ceiling — below the budget's 12 MiB low-water mark, which is where
    // the pre-call scrub leaves a 28 MiB history. So the scrub cannot fix this
    // on its own and the turn has to go through the repair ladder, the path
    // samsara needed.
    const g = await seedAndRestart(sessionId, 8 * 1024 * 1024, requests)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await g.processChatMessageStream('What changed?', { write: () => {} } as any, {
        chatSessionId: sessionId,
      } as any)
    } finally {
      warn.mockRestore()
    }

    // Rejected, repaired, retried, answered.
    expect(requests.length).toBeGreaterThanOrEqual(2)
    expect(totalMedia(requests[0])).toBeGreaterThan(8 * 1024 * 1024)
    expect(totalMedia(requests[requests.length - 1])).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(requests.length).toBeLessThanOrEqual(4)

    const assistant = g.getSessionManager()
      .buildHistory(sessionId)
      .filter((msg) => msg.role === 'assistant')
      .map((msg) => textIn([msg]))
      .join('\n')
    expect(assistant).toContain('Recovered: the chat answers again after the restart.')

    // The repair is the turn's own (SHO-41 keeps it in memory, the stored
    // transcript is untouched), so the next turn is repaired the same way —
    // what must not happen is a turn that dies: every request the session makes
    // ends up under the ceiling and answered.
    const before = requests.length
    await g.processChatMessageStream('And now?', { write: () => {} } as any, { chatSessionId: sessionId } as any)
    expect(requests.length).toBeGreaterThan(before)
    expect(totalMedia(requests[requests.length - 1])).toBeLessThanOrEqual(8 * 1024 * 1024)
  }, { timeout: 60_000 })
})
