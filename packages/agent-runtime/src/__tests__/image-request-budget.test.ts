// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-663: a session whose *history* holds more than the provider's total media
 * limit fails every turn with
 *
 *   `500 custom API error (413): Downloaded image content cannot exceed 30MB`
 *
 * — a 413 the repair ladder never recognised and nothing summed, so the turn
 * died as `failed_non_transient` and the saved transcript re-poisoned every
 * later turn in that session.
 *
 * These are the unit-level halves: the total-media budget (oldest-first trim,
 * video included, byte-identical when under budget, cutoff held across calls)
 * and the 413 wording that puts the request on the image ladder instead of the
 * non-retryable path. The gateway's pre-call wire scrub is covered end-to-end
 * in `image-request-budget.acceptance.test.ts`.
 */
import { describe, test, expect, spyOn } from 'bun:test'
import type { AssistantMessage, ImageContent, Message, ToolResultMessage } from '@mariozechner/pi-ai'
import { createAssistantMessageEventStream } from '@mariozechner/pi-ai'
import { runAgentLoop, classifyRetryability } from '../agent-loop'
import {
  MAX_REQUEST_MEDIA_BASE64_BYTES,
  buildMediaBudgetPlaceholder,
  scrubInvalidImages,
} from '../image-size-guard'
import { pngBase64 } from './helpers/synthetic-png'

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** Verbatim production text (samsara, Windows 2.7.x, thread 48efbf6e). */
const SAMSARA_413 =
  '500 custom API error (413): Downloaded image content cannot exceed 30MB'

/** Same proxy wrapper, no image wording: this must stay with overflow handling. */
const BARE_413 = '500 custom API error (413): Failed to buffer the request body: length limit exceeded'

const PNG = pngBase64(64, 64)

function screenshotRound(imageBase64: string, mimeType: string, run: string): Message[] {
  return [
    { role: 'user', content: `Step ${run}.`, timestamp: 0 } as Message,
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

function mediaBlocks(messages: ReadonlyArray<Message>): ImageContent[] {
  const out: ImageContent[] = []
  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'toolResult') continue
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content) if (block.type === 'image') out.push(block)
  }
  return out
}

function textOf(messages: ReadonlyArray<Message>): string {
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

/** A transcript of `count` identical screenshots, oldest first. */
function transcripts(count: number, mimeType = 'image/png', data = PNG): Message[] {
  const messages: Message[] = []
  for (let i = 0; i < count; i++) messages.push(...screenshotRound(data, mimeType, `run-${i}`))
  return messages
}

/**
 * A decode-valid baseline JPEG with an arbitrary payload before its EOI, so a
 * fixture can be *large* while staying cheap to build: `decodeJpeg` walks the
 * marker chain to SOF and then only needs an EOI after the scan header.
 */
function largeJpegBase64(width: number, height: number, payloadBytes: number): string {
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

describe('whole-request media budget (SHO-663)', () => {
  const COUNT = 6
  const history = transcripts(COUNT)
  const perBlock = mediaBlocks(history)[0].data.length
  // 60% of the transcript: over budget, low-water mark is 30% of it.
  const maxTotalBytes = Math.floor(perBlock * COUNT * 0.6)

  test('a history over budget is trimmed oldest first, down to the low-water mark', () => {
    const keep = mediaBlocks(history).length
    let trim: { totalBefore: number; totalAfter: number; replacedBlocks: number } | undefined

    const out = scrubInvalidImages(history, {
      maxTotalBytes,
      onMediaBudgetTrim: (info) => { trim = info },
    })

    expect(out).not.toBe(history)
    const kept = mediaBlocks(out)
    // Whole blocks only: the newest ones survive, by reference.
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(keep)
    const original = mediaBlocks(history)
    expect(kept.map((block) => block.data)).toEqual(original.slice(keep - kept.length).map((block) => block.data))
    for (let i = 0; i < kept.length; i++) expect(kept[i]).toBe(original[keep - kept.length + i])

    // Everything that was dropped became an actionable placeholder in place.
    const dropped = keep - kept.length
    expect(dropped).toBe(trim!.replacedBlocks)
    const text = textOf(out)
    expect(text).toContain('[Image omitted — tool:browser]')
    expect(text).toContain('total media limit')
    expect(text).toContain(String(maxTotalBytes))
    expect(text).toContain('Re-read')
    // Trimmed to the low-water mark, not to the limit.
    const totalAfter = totalMedia(out)
    expect(totalAfter).toBe(trim!.totalAfter)
    expect(trim!.totalBefore).toBe(perBlock * COUNT)
    expect(totalAfter).toBeLessThanOrEqual(Math.floor(maxTotalBytes / 2))
    expect(totalAfter).toBe(kept.length * perBlock)
  })

  test('video blocks count toward the total and are trimmed like images', () => {
    // `allowVideo: true` is what a video-capable model gets; without it the
    // video would already be a placeholder and never reach the budget.
    const CLIP = Buffer.alloc(4096, 0).toString('base64')
    const mixed: Message[] = [
      ...screenshotRound(CLIP, 'video/mp4', 'clip-old'),
      ...screenshotRound(PNG, 'image/png', 'shot-a'),
      ...screenshotRound(PNG, 'image/png', 'shot-b'),
      ...screenshotRound(PNG, 'image/png', 'shot-c'),
    ]
    // Budget = 2× the images: the low-water mark lands exactly on them, so
    // dropping the oldest clip alone brings the request back under.
    const budget = 2 * (3 * PNG.length)
    expect(CLIP.length + 3 * PNG.length).toBeGreaterThan(budget)

    const out = scrubInvalidImages(mixed, { maxTotalBytes: budget, allowVideo: true })

    const kept = mediaBlocks(out)
    expect(kept.map((block) => block.mimeType)).toEqual(['image/png', 'image/png', 'image/png'])
    expect(totalMedia(out)).toBe(3 * PNG.length)
    const text = textOf(out)
    expect(text).toContain('[Video omitted — tool:browser]')
    expect(text).toContain('video/mp4')
    expect(text).toContain('total media limit')
    // The images that were under budget never became placeholders.
    expect(text).not.toContain('[Image omitted')
  })

  test('a video is kept when it is the newest media and the images before it go', () => {
    const CLIP = Buffer.alloc(4096, 0).toString('base64')
    const BIG = largeJpegBase64(1200, 800, 2400)
    const mixed: Message[] = [
      ...screenshotRound(BIG, 'image/jpeg', 'shot-a'),
      ...screenshotRound(BIG, 'image/jpeg', 'shot-b'),
      ...screenshotRound(CLIP, 'video/mp4', 'clip-new'),
    ]
    // Low-water mark is exactly the clip: both JPEGs go, the newest media stays.
    const budget = 2 * CLIP.length
    expect(2 * BIG.length + CLIP.length).toBeGreaterThan(budget)

    const out = scrubInvalidImages(mixed, { maxTotalBytes: budget, allowVideo: true })

    expect(mediaBlocks(out).map((block) => block.mimeType)).toEqual(['video/mp4'])
    expect(mediaBlocks(out)[0].data).toBe(CLIP)
    expect(textOf(out)).toContain('[Image omitted — tool:browser]')
  })

  test('a request under budget is unchanged, byte for byte, and keeps its references', () => {
    const budget = totalMedia(history) + 1024
    let called = false

    const out = scrubInvalidImages(history, {
      maxTotalBytes: budget,
      onMediaBudgetTrim: () => { called = true },
    })

    expect(out).toBe(history)
    expect(called).toBe(false)
    for (let i = 0; i < history.length; i++) expect(out[i]).toBe(history[i])
  })

  test('the cutoff holds: one more small screenshot does not move the replaced prefix', () => {
    const first = scrubInvalidImages(history, { maxTotalBytes })
    const cut = mediaBlocks(history).length - mediaBlocks(first).length
    expect(cut).toBeGreaterThan(0)

    const extraRound = screenshotRound(PNG, 'image/png', 'extra')
    const extraBlock = mediaBlocks(extraRound)[0]
    const grown = [...history, ...extraRound]
    let second: { replacedBlocks: number } | undefined
    const out = scrubInvalidImages(grown, {
      maxTotalBytes,
      minReplacedMediaBlocks: cut,
      onMediaBudgetTrim: (info) => { second = info },
    })

    // Same cut as last time: the cached prompt prefix does not shift.
    expect(second!.replacedBlocks).toBe(cut)
    const keptFirst = mediaBlocks(first)
    const keptSecond = mediaBlocks(out)
    expect(keptSecond.length).toBe(keptFirst.length + 1)
    for (let i = 0; i < keptFirst.length; i++) expect(keptSecond[i]).toBe(keptFirst[i])
    // This turn's newest screenshot is untouched.
    expect(keptSecond[keptSecond.length - 1]).toBe(extraBlock)
  })

  test('the newest media block survives even when it alone is over the low-water mark', () => {
    // QA round 1, defect 1b: two 15 MiB clips (the per-video cap) with a 24 MiB
    // budget. Replacing the older one leaves 15 MiB — over the 12 MiB low-water
    // mark — so the loop used to replace the newest as well and the model got
    // neither. Keeping the newest alone is a legal 15 MiB request.
    const clip = (fill: number) => Buffer.alloc((15 * 1024 * 1024 * 3) / 4, fill).toString('base64')
    const older = clip(0)
    const newer = clip(1)
    expect(older.length).toBe(15 * 1024 * 1024)

    const clips: Message[] = [
      ...screenshotRound(older, 'video/mp4', 'clip-old'),
      ...screenshotRound(newer, 'video/mp4', 'clip-new'),
    ]

    const out = scrubInvalidImages(clips, {
      maxTotalBytes: MAX_REQUEST_MEDIA_BASE64_BYTES,
      allowVideo: true,
    })

    const kept = mediaBlocks(out)
    expect(kept.length).toBe(1)
    expect(kept[0].data).toBe(newer)
    expect(totalMedia(out)).toBe(15 * 1024 * 1024)
    expect(totalMedia(out)).toBeLessThanOrEqual(MAX_REQUEST_MEDIA_BASE64_BYTES)
    expect(textOf(out)).toContain('[Video omitted — tool:browser]')
  })

  test('a remembered cut larger than the media left never replaces the newest block', () => {
    // QA round 1, defect 1a in its worst form: a cut of 5 recorded against a
    // history that has since lost media. Clamping is the floor — the current
    // turn always keeps at least this turn's own media.
    const three = transcripts(3)
    const newest = mediaBlocks(three)[2]

    const out = scrubInvalidImages(three, {
      maxTotalBytes: MAX_REQUEST_MEDIA_BASE64_BYTES,
      minReplacedMediaBlocks: 5,
      mediaBlocksAtCut: 3,
    })

    const kept = mediaBlocks(out)
    expect(kept.length).toBe(1)
    expect(kept[0]).toBe(newest)
  })

  test('a cut recorded against a longer history is ignored once media was dropped', () => {
    // A checkpoint / microcompact / snip empties tool results and their images.
    // The remembered cut then describes a prefix this request no longer has:
    // applying it would trim media it never counted, even when the request now
    // fits comfortably.
    const three = transcripts(3)

    const stale = scrubInvalidImages(three, {
      maxTotalBytes: MAX_REQUEST_MEDIA_BASE64_BYTES,
      minReplacedMediaBlocks: 2,
      mediaBlocksAtCut: 7,
    })
    expect(stale).toBe(three)
    expect(mediaBlocks(stale).length).toBe(3)

    // The same cut against the history it was counted on still holds, so the
    // cache-stability rule survives the invalidation.
    const fresh = scrubInvalidImages(three, {
      maxTotalBytes: MAX_REQUEST_MEDIA_BASE64_BYTES,
      minReplacedMediaBlocks: 2,
      mediaBlocksAtCut: 3,
    })
    expect(mediaBlocks(fresh).length).toBe(1)
    expect(mediaBlocks(fresh)[0]).toBe(mediaBlocks(three)[2])
  })

  test('the budget leaves headroom under the 30 MB provider ceiling', () => {
    expect(MAX_REQUEST_MEDIA_BASE64_BYTES).toBeGreaterThan(20 * 1024 * 1024)
    expect(MAX_REQUEST_MEDIA_BASE64_BYTES).toBeLessThan(30 * 1024 * 1024)
  })

  test('the placeholder names the block, its size and how to get it back', () => {
    const block = buildMediaBudgetPlaceholder({
      label: 'tool:browser',
      base64Length: 3 * 1024 * 1024,
      mimeType: 'image/png',
      budgetBytes: 1024 * 1024,
    })
    expect(block.type).toBe('text')
    expect(block.text).toContain('[Image omitted — tool:browser]')
    expect(block.text).toContain('3.00 MB')
    expect(block.text).toContain(String(1024 * 1024))
    expect(block.text).toContain('Older media is dropped first')
  })
})

describe('the total-media 413 starts the image ladder (SHO-663)', () => {
  function providerErrorStream(errorMessage: string) {
    const output: AssistantMessage = {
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
      stream.push({ type: 'start', partial: output } as any)
      stream.push({ type: 'error', reason: 'error', error: output } as any)
      stream.end()
    })
    return stream as any
  }

  function okStream(text: string) {
    const msg: AssistantMessage = {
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

  const COUNT = 6
  const history = transcripts(COUNT)
  const perBlock = mediaBlocks(history)[0].data.length
  const budget = Math.floor(perBlock * COUNT * 0.6)

  test('an over-budget transcript is repaired with budget notes and the turn completes', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const seen: Message[][] = []
    // The provider enforces the same ceiling the guard does: anything over the
    // budget 413s with the exact samsara wording.
    const streamFn = (_model: any, context: any) => {
      seen.push(context.messages)
      if (totalMedia(context.messages) > budget) return providerErrorStream(SAMSARA_413)
      return okStream('Recovered: the oldest screenshots were dropped.')
    }

    const result = await runAgentLoop({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      system: 'test',
      history,
      prompt: 'What changed on the page?',
      tools: [],
      streamFn: streamFn as any,
      maxIterations: 3,
      scrubInvalidImages: (msgs, opts) => scrubInvalidImages(msgs, { ...opts, maxTotalBytes: budget }),
    })

    expect(result.error).toBeUndefined()
    expect(result.text).toContain('Recovered: the oldest screenshots were dropped.')
    expect(seen.length).toBe(2)
    // First call carried everything and was rejected; the retry came in under
    // budget, oldest media replaced, and the turn finished.
    expect(totalMedia(seen[0])).toBeGreaterThan(budget)
    expect(totalMedia(seen[1])).toBeLessThanOrEqual(budget)
    expect(mediaBlocks(seen[1]).length).toBeLessThan(mediaBlocks(seen[0]).length)
    expect(textOf(seen[1])).toContain('total media limit')
    expect(warn.mock.calls.some((call) => String(call[0]).includes('IMAGE_RECOVERY stage=1'))).toBe(true)
    warn.mockRestore()
  })

  test('a bare 413 with no image wording keeps the old path (no image ladder)', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const seen: Message[][] = []
    const streamFn = (_model: any, context: any) => {
      seen.push(context.messages)
      return providerErrorStream(BARE_413)
    }

    const result = await runAgentLoop({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      system: 'test',
      history,
      prompt: 'What changed?',
      tools: [],
      streamFn: streamFn as any,
      maxIterations: 3,
      scrubInvalidImages: (msgs, opts) => scrubInvalidImages(msgs, { ...opts, maxTotalBytes: budget }),
    })

    // One request, no repair attempt, and no images were touched.
    expect(seen.length).toBe(1)
    expect(mediaBlocks(seen[0]).length).toBe(COUNT)
    expect(warn.mock.calls.some((call) => String(call[0]).includes('IMAGE_RECOVERY'))).toBe(false)
    expect(result.text).not.toContain('Recovered')
    warn.mockRestore()
  })

  test('the classifier verdict for both 413s is unchanged (non-retryable)', () => {
    expect(classifyRetryability({ message: SAMSARA_413, aborted: false }).retryable).toBe(false)
    expect(classifyRetryability({ message: BARE_413, aborted: false }).retryable).toBe(false)
  })
})
