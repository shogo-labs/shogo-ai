// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import {
  getGoogleThinkingEfforts,
  getPiThinkingLevelForEffort,
  getPiThinkingLevelMap,
  getSupportedReasoningEfforts,
  isReasoningEffort,
} from '../index'

describe('model reasoning effort metadata', () => {
  test('keeps Google model-specific supported levels', () => {
    expect(getGoogleThinkingEfforts('gemini-3.5-flash-lite')).toEqual(['minimal', 'low', 'medium', 'high'])
    expect(getGoogleThinkingEfforts('gemini-3.8-flash')).toEqual(['low', 'medium', 'high'])
    expect(getGoogleThinkingEfforts('gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(getGoogleThinkingEfforts('unknown-gemini-model')).toEqual([])
    expect(getSupportedReasoningEfforts({ provider: 'google', apiModel: 'gemini-4-carbon' } as any))
      .toEqual(['low', 'medium', 'high'])
  })

  test('keeps each documented model set exact and provider-scoped', () => {
    const documented: Array<[string, string, string[]]> = [
      ['openai', 'gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['openai', 'gpt-6-sol', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['openai', 'gpt-6-luna', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['openai', 'gpt-5.6-terra', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['openai', 'gpt-5.6-sol', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['openai', 'gpt-5.6-luna', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['openai', 'gpt-5.5', ['none', 'low', 'medium', 'high', 'xhigh']],
      ['openai', 'gpt-5.4-mini', ['none', 'low', 'medium', 'high', 'xhigh']],
      ['openai', 'gpt-5.4-nano', ['none', 'low', 'medium', 'high', 'xhigh']],
      ['anthropic', 'claude-opus-5-5', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['anthropic', 'claude-sonnet-5', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['anthropic', 'claude-fable-5-1', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['anthropic', 'claude-haiku-5-5', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['anthropic', 'claude-opus-5', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['anthropic', 'claude-opus-4-7', ['low', 'medium', 'high', 'xhigh', 'max']],
      ['anthropic', 'claude-opus-4-6', ['low', 'medium', 'high', 'max']],
      ['anthropic', 'claude-sonnet-4-6', ['low', 'medium', 'high', 'max']],
      ['google', 'gemini-4-carbon', ['low', 'medium', 'high']],
      ['google', 'gemini-4-argon', ['low', 'medium', 'high']],
      ['google', 'gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
      ['google', 'gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
      ['google', 'gemini-3.1-pro-preview', ['low', 'medium', 'high']],
      ['google', 'gemini-3.8-flash', ['low', 'medium', 'high']],
      ['google', 'gemini-3.5-flash-lite', ['minimal', 'low', 'medium', 'high']],
    ]
    for (const [provider, apiModel, efforts] of documented) {
      expect(getSupportedReasoningEfforts({ provider, apiModel } as any), `${provider}/${apiModel}`).toEqual(efforts)
    }
    expect(getSupportedReasoningEfforts({ provider: 'anthropic', apiModel: 'claude-sonnet-4-5-20250929' } as any))
      .toEqual([])
    expect(getSupportedReasoningEfforts({ provider: 'custom', apiModel: 'gpt-5.5' } as any))
      .toEqual([])
  })

  test('exposes known native provider capabilities', () => {
    expect(getSupportedReasoningEfforts({
      provider: 'anthropic', apiModel: 'claude-sonnet-5', thinkingApi: 'adaptive',
    } as any)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(getSupportedReasoningEfforts({
      provider: 'openai', apiModel: 'gpt-6-astra',
    } as any)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(getSupportedReasoningEfforts({ provider: 'openai', apiModel: 'gpt-6-luna' } as any))
      .toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(getSupportedReasoningEfforts({ provider: 'openai', apiModel: 'gpt-5.5' } as any))
      .toEqual(['none', 'low', 'medium', 'high', 'xhigh'])
    expect(getSupportedReasoningEfforts({ provider: 'anthropic', apiModel: 'claude-opus-4-6', thinkingApi: 'adaptive' } as any))
      .toEqual(['low', 'medium', 'high', 'max'])
  })

  test('requires explicit capabilities for unknown/custom routes and filters malformed metadata', () => {
    expect(getSupportedReasoningEfforts({ provider: 'custom', apiModel: 'reasoner' } as any)).toEqual([])
    expect(getSupportedReasoningEfforts({
      provider: 'custom',
      apiModel: 'reasoner',
      capabilities: { reasoningEfforts: ['none', 'low', 'turbo', 'high', 'max', 'low'] },
    } as any)).toEqual(['none', 'low', 'high', 'max'])
    expect(getSupportedReasoningEfforts({
      provider: 'custom', apiModel: 'reasoner', capabilities: { reasoningEfforts: [] },
    } as any)).toEqual([])
  })

  test('validates only the supported effort vocabulary', () => {
    expect(isReasoningEffort('xhigh')).toBe(true)
    expect(isReasoningEffort('max')).toBe(true)
    expect(isReasoningEffort('none')).toBe(true)
    expect(isReasoningEffort('turbo')).toBe(false)
  })

  test('keeps provider xhigh and max distinct through Pi level mapping', () => {
    const efforts = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
    const map = getPiThinkingLevelMap(efforts)
    expect(map.off).toBe('none')
    expect(map.low).toBe('low')
    expect(map.minimal).toBe('max')
    expect(getPiThinkingLevelForEffort('xhigh', efforts)).toBe('xhigh')
    expect(getPiThinkingLevelForEffort('max', efforts)).toBe('minimal')
    expect(getPiThinkingLevelForEffort('none', efforts)).toBe('off')
    expect(getPiThinkingLevelForEffort('minimal', efforts)).toBeUndefined()
  })
})
