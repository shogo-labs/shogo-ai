// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The India intro offer's Stripe objects, provisioned idempotently.
 *
 * Every Stripe call is a fake in this file: the tests prove the script's
 * decisions (dry run writes nothing, `--apply` creates once, a second run
 * changes nothing, a stale price is replaced rather than duplicated) without a
 * network call, an account or a charge.
 *
 *   bun test apps/api/src/__tests__/intro-offer-provisioning.test.ts
 */

import { beforeEach, describe, expect, test } from 'bun:test'
import { provisionIntroOffer, type ProvisioningStripe } from '../services/intro-offer-provisioning'
import { INTRO_OFFER_KEYS, introOfferCouponParams } from '../config/intro-offers'

interface FakePrice {
  id: string
  unit_amount: number | null
  currency: string
  type: string
  recurring?: { interval?: string } | null
  lookup_key?: string | null
  active: boolean
}

interface FakeCoupon {
  id: string
  amount_off: number | null
  currency: string
  duration: string
  duration_in_months?: number | null
  valid: boolean
}

let products: Map<string, { id: string; active: boolean; name?: string }>
let prices: FakePrice[]
let coupons: Map<string, FakeCoupon>
let creates: string[]

function missing(): Error {
  return Object.assign(new Error('No such resource'), { code: 'resource_missing' })
}

function fakeStripe(): ProvisioningStripe {
  let priceSeq = 0
  return {
    products: {
      retrieve: async (id: string) => {
        const product = products.get(id)
        if (!product) throw missing()
        return { id: product.id, active: product.active }
      },
      create: async (params: any) => {
        creates.push('product')
        products.set(params.id, { id: params.id, active: true, name: params.name })
        return { id: params.id }
      },
      update: async (id: string, params: any) => {
        creates.push('product.update')
        const product = products.get(id)
        if (product) product.active = params.active ?? product.active
        return { id }
      },
    },
    prices: {
      list: async (params: any) => ({
        data: prices.filter(
          (p) => p.active && params.lookup_keys.includes(p.lookup_key as string),
        ),
      }),
      create: async (params: any) => {
        creates.push('price')
        const price: FakePrice = {
          id: `price_fake_${++priceSeq}`,
          unit_amount: params.unit_amount ?? null,
          currency: params.currency,
          type: 'recurring',
          recurring: params.recurring ?? null,
          lookup_key: params.lookup_key ?? null,
          active: true,
        }
        prices.push(price)
        return { id: price.id }
      },
      update: async (id: string, params: any) => {
        creates.push('price.update')
        const price = prices.find((p) => p.id === id)
        if (price) price.active = params.active ?? price.active
        return { id }
      },
    },
    coupons: {
      retrieve: async (id: string) => {
        const coupon = coupons.get(id)
        if (!coupon) throw missing()
        return coupon
      },
      create: async (params: any) => {
        creates.push('coupon')
        const coupon: FakeCoupon = {
          id: params.id,
          amount_off: params.amount_off ?? null,
          currency: params.currency,
          duration: params.duration,
          duration_in_months: params.duration_in_months ?? null,
          valid: true,
        }
        coupons.set(coupon.id, coupon)
        return { id: coupon.id }
      },
    },
  }
}

beforeEach(() => {
  products = new Map()
  prices = []
  coupons = new Map()
  creates = []
})

describe('dry run', () => {
  test('reports what it would create and writes nothing', async () => {
    const report = await provisionIntroOffer(fakeStripe(), { offer: 'india_intro', apply: false })

    expect(report.applied).toBe(false)
    expect(report.product).toEqual({ id: 'shogo_basic_india', action: 'would_create' })
    expect(report.prices).toEqual([
      {
        plan: 'basic',
        lookupKey: 'india_basic_monthly_v1',
        priceId: null,
        amountMinor: 69_900,
        currency: 'inr',
        action: 'would_create',
      },
    ])
    expect(report.coupon).toEqual({ id: 'india-intro-600-off-1mo', action: 'would_create' })
    expect(creates).toEqual([])
  })
})

describe('apply', () => {
  test('creates the product, the ₹699 INR monthly price and the ₹600 coupon', async () => {
    const stripe = fakeStripe()
    const report = await provisionIntroOffer(stripe, { offer: 'india_intro', apply: true })

    expect(report.product?.action).toBe('created')
    expect(report.prices[0].action).toBe('created')
    expect(report.prices[0].priceId).toBeString()
    expect(report.coupon?.action).toBe('created')

    // The price is the plan's list price in INR, monthly, on the offer's key.
    const price = prices[0]
    expect(price.unit_amount).toBe(69_900)
    expect(price.currency).toBe('inr')
    expect(price.recurring).toEqual({ interval: 'month' })
    expect(price.lookup_key).toBe('india_basic_monthly_v1')

    // The coupon is what makes the first month ₹99: ₹600 off, once, INR.
    const coupon = coupons.get('india-intro-600-off-1mo')!
    expect(coupon.amount_off).toBe(60_000)
    expect(coupon.currency).toBe('inr')
    expect(coupon.duration).toBe('once')
  })

  test('a second run is a no-op: everything already exists', async () => {
    const stripe = fakeStripe()
    await provisionIntroOffer(stripe, { offer: 'india_intro', apply: true })
    creates = []

    const second = await provisionIntroOffer(stripe, { offer: 'india_intro', apply: true })

    expect(creates).toEqual([])
    expect(second.product?.action).toBe('exists')
    expect(second.prices.map((p) => p.action)).toEqual(['exists'])
    expect(second.coupon?.action).toBe('exists')
    expect(prices).toHaveLength(1)
  })

  test('a dry run between two applies still changes nothing', async () => {
    const stripe = fakeStripe()
    await provisionIntroOffer(stripe, { offer: 'india_intro', apply: true })
    creates = []

    const dry = await provisionIntroOffer(stripe, { offer: 'india_intro', apply: false })

    expect(creates).toEqual([])
    expect(dry.coupon?.action).toBe('exists')
  })
})

describe('drift', () => {
  test('a price with the right key but the wrong amount is deactivated and replaced', async () => {
    prices.push({
      id: 'price_stale',
      unit_amount: 49_900,
      currency: 'inr',
      type: 'recurring',
      recurring: { interval: 'month' },
      lookup_key: 'india_basic_monthly_v1',
      active: true,
    })
    const stripe = fakeStripe()
    const report = await provisionIntroOffer(stripe, { offer: 'india_intro', apply: true })

    expect(prices.find((p) => p.id === 'price_stale')?.active).toBe(false)
    expect(report.prices[0].action).toBe('created')
    expect(report.prices[0].priceId).not.toBe('price_stale')
  })

  test('a USD price on the INR lookup key is not "the" price', async () => {
    prices.push({
      id: 'price_usd',
      unit_amount: 69_900,
      currency: 'usd',
      type: 'recurring',
      recurring: { interval: 'month' },
      lookup_key: 'india_basic_monthly_v1',
      active: true,
    })
    const report = await provisionIntroOffer(fakeStripe(), { offer: 'india_intro', apply: true })
    expect(report.prices[0].action).toBe('created')
    expect(report.prices[0].currency).toBe('inr')
  })

  test('a coupon whose amount disagrees is reported, never rewritten', async () => {
    coupons.set('india-intro-600-off-1mo', {
      id: 'india-intro-600-off-1mo',
      amount_off: 40_000,
      currency: 'inr',
      duration: 'once',
      valid: true,
    })
    const report = await provisionIntroOffer(fakeStripe(), { offer: 'india_intro', apply: true })

    expect(report.coupon?.action).toBe('mismatch')
    expect(creates).not.toContain('coupon')
    // The operator is told what to do, because Stripe cannot edit a coupon.
    expect(report.log.join('\n')).toContain('Delete it in Stripe and re-run')
  })

  test('an inactive product is reactivated, not recreated', async () => {
    products.set('shogo_basic_india', { id: 'shogo_basic_india', active: false })
    const report = await provisionIntroOffer(fakeStripe(), { offer: 'india_intro', apply: true })

    expect(report.product).toEqual({ id: 'shogo_basic_india', action: 'reactivated' })
    expect(creates).not.toContain('product')
  })
})

describe('stripe limits', () => {
  // Stripe rejects a coupon name over 40 characters; the live India run failed
  // on exactly that after creating the product and price.
  test.each([...INTRO_OFFER_KEYS])('%s coupon name fits Stripe\'s 40-character limit', (key) => {
    expect(introOfferCouponParams(key).name.length).toBeLessThanOrEqual(40)
  })
})
