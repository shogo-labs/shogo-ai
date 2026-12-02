// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-663, driven through the real `AgentGateway` and the
 * real budget constant — no scaled-down fixture, because the whole point is the
 * number the provider enforces.
 *
 * Production (samsara, Windows 2.7.x, thread 48efbf6e): a chat whose history
 * held ~30 MB of screenshots failed *every* turn with
 *
 *   `500 custom API error (413): Downloaded image content cannot exceed 30MB`
 *
 * and never recovered. Two things have to hold:
 *
 *   1. the pre-call wire scrub keeps the request under the budget, so the 413
 *      never happens at all (first test below), and
 *   2. if a provider is stricter than the budget, the exact samsara text starts
 *      the image ladder and the retry completes (second test).
 */
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AssistantMessage, ImageContent, Message, ToolResultMessage } from '@mariozechner/pi-ai'
import { createAssistantMessageEventStream } from '@mariozechner/pi-ai'
import { AgentGateway } from '../gateway'
import { runAgentLoop } from '../agent-loop'
import { MAX_REQUEST_MEDIA_BASE64_BYTES, scrubInvalidImages } from '../image-size-guard'
import { pngBase64 } from './helpers/synthetic-png'

const TEST_DIR = '/tmp/qa-sho663-acceptance'

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** Verbatim production text (samsara, thread 48efbf6e). */
const SAMSARA_413 = '500 custom API error (413): Downloaded image content cannot exceed 30MB'

/**
 * A decode-valid baseline JPEG carrying `payloadBytes` of data after its scan
 * header. `decodeJpeg` walks the marker chain to SOF and then only needs an EOI,
 * so this builds a genuinely large block (the size is the point) without an
 * image codec — and a real 3 MB PNG per block would be far too slow to encode.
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

/** 4 MiB of base64 each — under the 5 MiB per-image cap, over the total one in bulk. */
const BLOCK = bigJpegBase64(3200, 1800, 3 * 1024 * 1024)
const SCREENSHOTS = 7 // 28 MiB of media: over the 24 MiB budget, over the provider's 30 MB ceiling
const SMALL_PNG = pngBase64(1280, 720)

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

function history(): Message[] {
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

function totalMedia(messages: ReadonlyArray<Message>): number {
  return mediaBlocks(messages).reduce((sum, block) => sum + block.data.length, 0)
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

describe('SHO-663 acceptance: a >30 MB image history no longer poisons the session', () => {
  let gateway: AgentGateway | undefined
  const prevRetryBase = process.env.SHOGO_INFERENCE_RETRY_BASE_MS
  const prevProviderRetry = process.env.SHOGO_PROVIDER_RETRY
  const requests: Message[][] = []

  beforeEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true })
    mkdirSync(join(TEST_DIR, 'memory'), { recursive: true })
    mkdirSync(join(TEST_DIR, 'skills'), { recursive: true })
    writeFileSync(
      join(TEST_DIR, 'config.json'),
      JSON.stringify({
        heartbeatInterval: 1800,
        heartbeatEnabled: false,
        quietHours: { start: '23:00', end: '07:00', timezone: 'UTC' },
        channels: [],
        model: { provider: 'anthropic', name: 'claude-sonnet-4-5' },
      }),
    )
    writeFileSync(join(TEST_DIR, 'AGENTS.md'), '# Agent\nYou are a test agent.')
    process.env.SHOGO_INFERENCE_RETRY_BASE_MS = '1'
    process.env.SHOGO_PROVIDER_RETRY = 'off'
    requests.length = 0
  })

  afterEach(async () => {
    if (prevRetryBase === undefined) delete process.env.SHOGO_INFERENCE_RETRY_BASE_MS
    else process.env.SHOGO_INFERENCE_RETRY_BASE_MS = prevRetryBase
    if (prevProviderRetry === undefined) delete process.env.SHOGO_PROVIDER_RETRY
    else process.env.SHOGO_PROVIDER_RETRY = prevProviderRetry
    if (gateway) await gateway.stop()
    gateway = undefined
    rmSync(TEST_DIR, { recursive: true, force: true })
  })

  /** Production-shaped provider: anything over the provider's 30 MB ceiling 413s. */
  function startGateway() {
    gateway = new AgentGateway(TEST_DIR, 'qa-sho663')
    gateway.setStreamFn(((_model: any, context: any) => {
      requests.push(context.messages)
      if (totalMedia(context.messages) > 30 * 1024 * 1024) return providerError(SAMSARA_413)
      return answer('Recovered: the oldest screenshots were dropped, the newest are here.')
    }) as any)
    return gateway
  }

  test('the pre-call scrub trims the request oldest-first so the 413 never happens', async () => {
    const sessionId = 'over-budget-history'
    const g = startGateway()
    await g.start()
    g.getSessionManager().addMessages(sessionId, ...history())

    await g.processChatMessageStream('What changed on the page?', { write: () => {} } as any, {
      chatSessionId: sessionId,
    } as any)

    // One request, answered: nothing was rejected because nothing over budget
    // was ever sent.
    expect(requests.length).toBe(1)
    const sent = requests[0]
    expect(totalMedia(sent)).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES)
    // Trimmed to the low-water mark (half the budget), not just to the limit.
    expect(totalMedia(sent)).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES / 2)
    expect(mediaBlocks(sent).length).toBeGreaterThan(0)
    // The newest screenshots survived; the oldest became budget notes.
    const kept = mediaBlocks(sent)
    for (const block of kept) expect(block.data).toBe(BLOCK)
    const sentText = textIn(sent)
    expect(sentText).toContain('total media limit')
    expect(sentText).toContain(String(MAX_REQUEST_MEDIA_BASE64_BYTES))
    expect(sentText).toContain('Re-read the file')

    // The answer is a real model answer, not the failure fallback.
    const saved = g.getSessionManager().buildHistory(sessionId)
    const assistantText = saved
      .filter((msg) => msg.role === 'assistant')
      .map((msg) => textIn([msg]))
      .join('\n')
    expect(assistantText).toContain('Recovered: the oldest screenshots were dropped')
    expect(assistantText).not.toContain('did not produce a final answer')
  }, { timeout: 30_000 })

  test('the next turn sends the same replaced prefix, plus this turn\'s screenshot', async () => {
    const sessionId = 'cutoff-holds'
    const g = startGateway()
    await g.start()
    g.getSessionManager().addMessages(sessionId, ...history())

    await g.processChatMessageStream('What changed?', { write: () => {} } as any, { chatSessionId: sessionId } as any)
    expect(requests.length).toBe(1)
    const firstKept = mediaBlocks(requests[0])

    g.getSessionManager().addMessages(sessionId, ...screenshotRound(SMALL_PNG, 'image/png', 'later'))
    await g.processChatMessageStream('And now?', { write: () => {} } as any, { chatSessionId: sessionId } as any)
    expect(requests.length).toBe(2)

    const secondKept = mediaBlocks(requests[1])
    // Same prefix as the first turn (same block objects), plus the new one: the
    // cut did not move, so the cached prompt prefix still matches.
    expect(secondKept.length).toBe(firstKept.length + 1)
    for (let i = 0; i < firstKept.length; i++) expect(secondKept[i]).toBe(firstKept[i])
    expect(secondKept[secondKept.length - 1].data).toBe(SMALL_PNG)
    expect(totalMedia(requests[1])).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES)
  }, { timeout: 30_000 })

  test('an in-loop checkpoint that drops media never takes this turn\'s screenshot with it', async () => {
    // QA round 1, defect 1a — the samsara-shaped session. Turn 1 trims 7
    // screenshots and remembers a cut of 5. The next turn runs with a small
    // in-loop context budget, so the checkpoint empties the older tool results
    // (and their images) before the scrub runs. The remembered cut now points
    // past the media that is left: applied as-is it would replace every
    // remaining image, this turn's screenshot included, and the model would go
    // blind for the rest of the session.
    const sessionId = 'checkpoint-drops-media'
    const g = startGateway()
    await g.start()
    g.getSessionManager().addMessages(sessionId, ...history())

    await g.processChatMessageStream('What changed?', { write: () => {} } as any, { chatSessionId: sessionId } as any)
    expect(requests.length).toBe(1)
    expect(mediaBlocks(requests[0]).length).toBeLessThan(SCREENSHOTS)

    // 7 images estimate ~1.6k tokens each; a 5k budget clears the oldest
    // results outside the protected window on the next call.
    const previous = process.env.AGENT_INLOOP_CONTEXT_BUDGET_TOKENS
    const logs: string[] = []
    const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    try {
      process.env.AGENT_INLOOP_CONTEXT_BUDGET_TOKENS = '5000'
      g.getSessionManager().addMessages(sessionId, ...screenshotRound(SMALL_PNG, 'image/png', 'later'))
      await g.processChatMessageStream('And now?', { write: () => {} } as any, { chatSessionId: sessionId } as any)
    } finally {
      if (previous === undefined) delete process.env.AGENT_INLOOP_CONTEXT_BUDGET_TOKENS
      else process.env.AGENT_INLOOP_CONTEXT_BUDGET_TOKENS = previous
      log.mockRestore()
    }

    // The precondition, or the rest proves nothing: the checkpoint really did
    // clear media-bearing results this call.
    expect(logs.some((line) => line.includes('In-loop checkpoint: cleared'))).toBe(true)

    expect(requests.length).toBe(2)
    const sent = requests[1]
    const kept = mediaBlocks(sent)
    expect(kept.length).toBeGreaterThan(0)
    // This turn's screenshot is the newest media and it survived.
    expect(kept[kept.length - 1].data).toBe(SMALL_PNG)
    // The request is under budget on its own, so nothing was replaced by the
    // stale cut either: no budget notes at all.
    expect(textIn(sent)).not.toContain('total media limit')
    expect(totalMedia(sent)).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES)
  }, { timeout: 30_000 })

  test('a provider stricter than the budget: the samsara 413 starts the ladder and the retry completes', async () => {
    const seen: Message[][] = []
    // The budget is the real one; this provider's ceiling is deliberately lower
    // (12 MiB), so the first call is rejected with the exact samsara text and
    // the repair has to come from the loop's ladder, not the pre-call scrub.
    const providerCeiling = 12 * 1024 * 1024
    const streamFn = (_model: any, context: any) => {
      seen.push(context.messages)
      if (totalMedia(context.messages) > providerCeiling) return providerError(SAMSARA_413)
      return answer('Recovered after the ladder dropped older media.')
    }

    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    let warnings: string[] = []
    let result
    try {
      result = await runAgentLoop({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        system: 'test',
        history: history(),
        prompt: 'What changed on the page?',
        tools: [],
        streamFn: streamFn as any,
        maxIterations: 3,
        scrubInvalidImages: (msgs, opts) =>
          scrubInvalidImages(msgs, { ...opts, maxTotalBytes: MAX_REQUEST_MEDIA_BASE64_BYTES }),
      })
    } finally {
      // `mockRestore` also clears recorded calls, so read them first.
      warnings = warn.mock.calls.map((call) => String(call[0]))
      warn.mockRestore()
    }

    expect(result!.error).toBeUndefined()
    expect(result!.text).toContain('Recovered after the ladder dropped older media.')
    expect(seen.length).toBe(2)
    expect(totalMedia(seen[0])).toBeGreaterThan(providerCeiling)
    expect(totalMedia(seen[1])).toBeLessThanOrEqual(providerCeiling)
    expect(textIn(seen[1])).toContain('total media limit')
    expect(warnings.some((line) => line.includes('IMAGE_RECOVERY stage=1'))).toBe(true)
  })
})
