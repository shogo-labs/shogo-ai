// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { resolveEnablePricing } from '../model-pricing-catalog.service'

const rate = (input: number, cached: number, output: number) => ({
  input_cost_per_token: input / 1e6,
  cache_read_input_token_cost: cached / 1e6,
  output_cost_per_token: output / 1e6,
})

const originalFetch = globalThis.fetch

beforeAll(() => {
  globalThis.fetch = (async () =>
    Response.json({
      'lyceum/deepseek/deepseek-v4.1-flash-1017': rate(0.33, 0.033, 1.3),
      'reseller/deepseek-flash': rate(9, 9, 9),
      'deepseek/deepseek-flash': rate(0.3, 0.006, 1.2),
      'gemini/gemini-test-1': rate(1, 0.1, 5),
    })) as unknown as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
})

describe('resolveEnablePricing', () => {
  test("does not suggest a reseller's rate for another provider's model", async () => {
    const pricing = await resolveEnablePricing('deepseek/deepseek-v4.1-flash-1017')
    expect(pricing.source).toBe('bucket')
    expect(pricing.cachedInputPerMillion).not.toBeCloseTo(0.033, 6)
  })

  test("uses the model maker's rate even when a reseller is listed first", async () => {
    const pricing = await resolveEnablePricing('deepseek-flash')
    expect(pricing.source).toBe('litellm')
    expect(pricing.inputPerMillion).toBeCloseTo(0.3, 6)
    expect(pricing.cachedInputPerMillion).toBeCloseTo(0.006, 6)
  })

  test('still matches a bare id to its first-party prefixed entry', async () => {
    const pricing = await resolveEnablePricing('gemini-test-1')
    expect(pricing.source).toBe('litellm')
    expect(pricing.outputPerMillion).toBeCloseTo(5, 6)
  })

  test('still matches an exact reseller key', async () => {
    const pricing = await resolveEnablePricing('lyceum/deepseek/deepseek-v4.1-flash-1017')
    expect(pricing.source).toBe('litellm')
    expect(pricing.cachedInputPerMillion).toBeCloseTo(0.033, 6)
  })
})
