// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from 'bun:test'
import {
  THINKING_BINDING_BETA,
  countPrefixMismatchDrops,
  tolerateThinkingPrefixMismatch,
} from '../anthropic-thinking-binding'

const MODEL = 'claude-opus-5-5'
const thinking = { type: 'thinking', thinking: 'hmm', signature: 'sig' }
const redacted = { type: 'redacted_thinking', data: 'opaque' }
const text = { type: 'text', text: 'hello' }
const user = { role: 'user', content: 'hi' }
const DROP = { prefix_mismatch_behavior: 'drop_block' }

function run(parsed: any, headers: Record<string, string> = {}, model = MODEL) {
  tolerateThinkingPrefixMismatch(parsed, headers, model)
  return { parsed, headers }
}

describe('tolerateThinkingPrefixMismatch', () => {
  test('sets drop_block and the beta header when thinking is replayed', () => {
    const { parsed, headers } = run({
      thinking: { type: 'adaptive', display: 'summarized' },
      messages: [user, { role: 'assistant', content: [thinking, text] }, user],
    })
    expect(parsed.thinking).toEqual({ type: 'adaptive', display: 'summarized', block_binding: DROP })
    expect(headers).toEqual({ 'anthropic-beta': THINKING_BINDING_BETA })
  })

  test('keeps the betas the caller sent, without duplicating ours', () => {
    const body = () => ({ thinking: { type: 'adaptive' }, messages: [{ role: 'assistant', content: [redacted] }] })
    expect(run(body(), { 'anthropic-beta': 'a-1, b-2' }).headers).toEqual({
      'anthropic-beta': `a-1,b-2,${THINKING_BINDING_BETA}`,
    })
    expect(run(body(), { 'Anthropic-Beta': THINKING_BINDING_BETA }).headers).toEqual({
      'Anthropic-Beta': THINKING_BINDING_BETA,
    })
  })

  test('respects a behavior the caller chose', () => {
    const { parsed } = run({
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } },
      messages: [{ role: 'assistant', content: [thinking] }],
    })
    expect(parsed.thinking.block_binding).toEqual({ prefix_mismatch_behavior: 'error' })
  })

  test('names the adaptive default when the request has no thinking config', () => {
    const { parsed } = run({ messages: [{ role: 'assistant', content: [thinking] }] })
    expect(parsed.thinking).toEqual({ type: 'adaptive', block_binding: DROP })
  })

  test('strips thinking, and a message left empty by it, when thinking is off', () => {
    const { parsed, headers } = run({
      thinking: { type: 'disabled' },
      messages: [
        user,
        { role: 'assistant', content: [thinking, redacted, text] },
        user,
        { role: 'assistant', content: [thinking] },
        user,
      ],
    })
    expect(parsed.thinking).toEqual({ type: 'disabled' })
    expect(parsed.messages).toEqual([user, { role: 'assistant', content: [text] }, user, user])
    expect(headers).toEqual({})
  })

  test.each([
    ['no thinking in history', MODEL, [user, { role: 'assistant', content: 'hello' }, user]],
    ['a model without preserved thinking', 'claude-opus-5', [{ role: 'assistant', content: [thinking] }]],
  ])('does nothing for %s', (_label, model, messages) => {
    const parsed = { thinking: { type: 'adaptive' }, messages }
    const before = structuredClone(parsed)
    const { headers } = run(parsed, {}, model)
    expect(parsed).toEqual(before)
    expect(headers).toEqual({})
  })
})

describe('countPrefixMismatchDrops', () => {
  test('counts only blocks dropped by the prefix check', () => {
    expect(
      countPrefixMismatchDrops({
        input_transformations: [
          { type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'prefix_binding_mismatch' },
          { type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'model_binding_mismatch' },
          { type: 'thinking_mismatch_allowed', path: 'messages.5.content.0', reason: 'prefix_binding_mismatch' },
        ],
      }),
    ).toBe(1)
  })

  test('is zero without the field', () => {
    expect(countPrefixMismatchDrops({})).toBe(0)
    expect(countPrefixMismatchDrops(undefined)).toBe(0)
  })
})
