// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-709 §B — the hook decides whether a page is "in a local currency".
 *
 * The response is fetched for every country so one price formatter can serve
 * all four plan surfaces. The "Prices shown in <currency>" badge (and anything
 * else that exists only because the price was converted) therefore has to read
 * `isLocalCurrency`, not "did the response arrive" — a USD visitor's page must
 * stay exactly as it was (QA round 1 regression: the badge appeared for USD).
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { mock } from 'bun:test'

const http = {}
mock.module('../../contexts/domain', () => ({ useDomainHttp: () => http }))

type Response = Record<string, unknown>
let nextResponse: Response | null = null
const calls: string[] = []

mock.module('../api', () => ({
  api: {
    getRegionalPricing: async () => {
      calls.push('getRegionalPricing')
      return nextResponse
    },
  },
}))

const mod = await import('../regional-pricing')

const currency = (code: string, name: string, symbol: string, decimalPlaces: number) => ({
  code,
  name,
  symbol,
  symbolPosition: 'prefix',
  decimalPlaces,
})

const response = (code: string, rate: number, warning: string | null = null): Response => ({
  country: code === 'USD' ? 'US' : code,
  currency: currency(code, code === 'USD' ? 'US Dollar' : 'Indian Rupee', code === 'USD' ? '$' : '₹', code === 'USD' ? 2 : 0),
  rate,
  plans: { basic: { monthly: 8, annual: 78 } },
  notices: { recurringCardWarning: warning },
})

describe('useRegionalPricing', () => {
  beforeEach(() => {
    cleanup()
    mod._resetRegionalPricingCacheForTests()
    nextResponse = null
    calls.length = 0
  })

  test('a USD buyer is not "in a local currency", so no converted-price chrome', async () => {
    nextResponse = response('USD', 1)
    const { result } = renderHook(() => mod.useRegionalPricing())

    await waitFor(() => expect(result.current.pricing?.currency.code).toBe('USD'))
    expect(result.current.isLocalCurrency).toBe(false)
    expect(result.current.formatPrice(8)).toBe('$8')
    expect(result.current.recurringCardWarning).toBeNull()
  })

  test('an Indian buyer is, and gets the recurring-card warning', async () => {
    const warning =
      'Auto-renewing plans need a credit card or a card enabled for international recurring payments. Many Indian debit cards are declined.'
    nextResponse = response('INR', 94.96, warning)
    const { result } = renderHook(() => mod.useRegionalPricing())

    await waitFor(() => expect(result.current.isLocalCurrency).toBe(true))
    expect(result.current.formatPrice(8)).toBe('~₹760')
    expect(result.current.recurringCardWarning).toBe(warning)
  })

  test('before the response lands nothing claims a local currency', async () => {
    const { result } = renderHook(() => mod.useRegionalPricing())
    expect(result.current.isLocalCurrency).toBe(false)
    expect(result.current.formatPrice(8)).toBe('$8')
  })

  test('the response is fetched once for every surface that mounts', async () => {
    nextResponse = response('INR', 94.96)
    renderHook(() => mod.useRegionalPricing())
    renderHook(() => mod.useRegionalPricing())
    renderHook(() => mod.useRegionalPricing())

    await waitFor(() => expect(calls.length).toBe(1))
  })
})
