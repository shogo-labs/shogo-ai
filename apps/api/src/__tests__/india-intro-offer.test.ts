// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The India-only intro offer: ₹99 for the first month, then ₹699/mo, INR, no
 * trial.
 *
 * Proves, without Stripe or a database, that:
 *  - the offer is priced and worded as sold (₹99/₹699, charge today, no trial),
 *  - it is only advertised and sold in India,
 *  - its price resolves through the INR lookup key, never the USD plan price,
 *  - its coupon is ₹600 off once in INR, tagged `offer = india_intro`, and is
 *    created idempotently,
 *  - the Checkout session it produces has the offer's metadata and currency, no
 *    trial and the disclosure, and the caller cannot overwrite any of it.
 *
 *   bun test apps/api/src/__tests__/india-intro-offer.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'
import { __resetPriceLookupCacheForTesting } from '../services/stripe-price-lookup.service'

let subscriptions: Array<{ id: string; workspaceId: string }> = []
let members: Array<{ userId: string; workspaceId: string; role: string; projectId: string | null }> = []
let risk = new Map<string, { band: string }>()

const prismaStub = {
  subscription: {
    findFirst: async (args: any) => {
      const where = args?.where ?? {}
      const ids: string[] | null = where.workspaceId?.in ?? null
      return subscriptions.find((s) => (ids ? ids.includes(s.workspaceId) : s.workspaceId === where.workspaceId)) ?? null
    },
  },
  member: {
    findMany: async (args: any) =>
      members
        .filter((m) => m.userId === args.where.userId && m.role === args.where.role && m.projectId === args.where.projectId)
        .map((m) => ({ workspaceId: m.workspaceId })),
  },
  signupRiskAssessment: {
    findUnique: async (args: any) => risk.get(args.where.userId) ?? null,
  },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: prismaStub as any }))

const offer = await import('../services/basic-intro-offer.service')
const config = await import('../config/intro-offers')

beforeEach(() => {
  // The price lookup remembers a miss as well as a hit for the life of the
  // process, so each test starts from an empty cache.
  __resetPriceLookupCacheForTesting()
  subscriptions = []
  members = [{ userId: 'u1', workspaceId: 'ws1', role: 'owner', projectId: null }]
  risk = new Map()
})

describe('pricing', () => {
  test('₹99 for the first month, then ₹699, in INR', () => {
    expect(offer.introOfferPrices('india_intro')).toEqual({
      currency: 'INR',
      months: 1,
      discount: 600,
      plans: { basic: { intro: 99, renewal: 699 } },
    })
  })

  test('the disclosure says the price, the renewal and that there is no trial', () => {
    const copy = offer.introOfferDisclosure('india_intro', 'basic')
    expect(copy).toContain('₹99/mo for your first month, then ₹699/mo.')
    expect(copy).toContain('You are charged ₹99 today; there is no free trial.')
    expect(copy).toContain('Cancel anytime in Billing.')
  })

  test('Basic only: the offer is not sold on Business', () => {
    expect(offer.introOfferPlan('india_intro', undefined)).toBe('basic')
    expect(offer.introOfferPlan('india_intro', 'basic')).toBe('basic')
    expect(offer.introOfferPlan('india_intro', 'business')).toBeNull()
    expect(offer.introOfferPlan('india_intro', 'pro')).toBeNull()
  })

  test('the USD offer is untouched: $3/$8 for 3 months, Business included', () => {
    expect(offer.introOfferPrices('basic_intro').plans).toEqual({
      basic: { intro: 3, renewal: 8 },
      business: { intro: 11, renewal: 16 },
    })
    expect(offer.introOfferDisclosure('basic_intro', 'basic')).toContain('$3/mo for your first 3 months, then $8/mo.')
  })
})

describe('country', () => {
  test('India only', () => {
    expect(config.isIntroOfferAvailableIn('india_intro', 'IN')).toBe(true)
    expect(config.isIntroOfferAvailableIn('india_intro', 'in')).toBe(true)
    expect(config.isIntroOfferAvailableIn('india_intro', 'US')).toBe(false)
    expect(config.isIntroOfferAvailableIn('india_intro', 'GB')).toBe(false)
  })

  test('no country header is not a reason to refuse a sale the offer page made', () => {
    expect(config.isIntroOfferAvailableIn('india_intro', null)).toBe(true)
    expect(config.isIntroOfferAvailableIn('india_intro', '')).toBe(true)
  })

  test('an unscoped offer is sold everywhere', () => {
    expect(config.isIntroOfferAvailableIn('basic_intro', 'IN')).toBe(true)
    expect(config.isIntroOfferAvailableIn('basic_intro', 'US')).toBe(true)
  })

  test('only country-scoped offers are published by the pricing endpoint', () => {
    const india = config.regionalOffers('IN')
    expect(india).toHaveLength(1)
    expect(india[0]).toMatchObject({
      key: 'india_intro',
      plan: 'basic',
      currency: 'INR',
      amount: 99,
      renewalAmount: 699,
      months: 1,
      noTrial: true,
    })
    expect(india[0].disclosure).toContain('₹99')
    expect(config.regionalOffers('US')).toEqual([])
    expect(config.regionalOffers(null)).toEqual([])
  })
})

describe('coupon', () => {
  test('₹600 off once, INR, tagged, and never product-restricted', () => {
    const params = offer.introCouponParams('india_intro') as any
    expect(params).toMatchObject({
      id: offer.INDIA_INTRO_COUPON_ID,
      amount_off: 60_000,
      currency: 'inr',
      duration: 'once',
      metadata: { offer: 'india_intro' },
    })
    // A `once` coupon has no month count, and no `applies_to` so it follows a
    // plan change like every other offer coupon.
    expect(params.duration_in_months).toBeUndefined()
    expect(params).not.toHaveProperty('applies_to')
    expect(params.name).toBe('Intro: ₹600 off first month, then ₹699')
  })

  test('reuses the provisioned coupon without creating one', async () => {
    const create = mock(async () => ({ id: 'x' }))
    const id = await offer.ensureIntroCouponId(
      {
        coupons: {
          retrieve: async () => ({ id: offer.INDIA_INTRO_COUPON_ID, valid: true }),
          create,
        },
      } as any,
      'india_intro',
    )
    expect(id).toBe(offer.INDIA_INTRO_COUPON_ID)
    expect(create).not.toHaveBeenCalled()
  })

  test('creates the INR coupon when it is missing', async () => {
    const create = mock(async (p: any) => ({ id: p.id }))
    const id = await offer.ensureIntroCouponId(
      {
        coupons: {
          retrieve: async () => {
            throw Object.assign(new Error('No such coupon'), { code: 'resource_missing' })
          },
          create,
        },
      } as any,
      'india_intro',
    )
    expect(id).toBe(offer.INDIA_INTRO_COUPON_ID)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0]).toMatchObject({ amount_off: 60_000, currency: 'inr', duration: 'once' })
  })

  test('an invalidated coupon is null, so the route refuses rather than selling at full price', async () => {
    const id = await offer.ensureIntroCouponId(
      {
        coupons: {
          retrieve: async () => ({ id: offer.INDIA_INTRO_COUPON_ID, valid: false }),
          create: async () => ({ id: 'never' }),
        },
      } as any,
      'india_intro',
    )
    expect(id).toBeNull()
  })
})

describe('price', () => {
  test('the India offer resolves its own INR price by lookup key', async () => {
    const lookups: string[] = []
    const stripe = {
      prices: {
        list: async (params: any) => {
          lookups.push(params.lookup_keys[0])
          return { data: [{ id: 'price_inr_699' }] }
        },
      },
    }
    const id = await offer.resolveIntroOfferPriceId(stripe as any, 'india_intro', 'basic')
    expect(id).toBe('price_inr_699')
    expect(lookups).toEqual(['india_basic_monthly_v1'])
  })

  test('an unprovisioned INR price is null, so the route answers 503', async () => {
    const id = await offer.resolveIntroOfferPriceId({ prices: { list: async () => ({ data: [] }) } } as any, 'india_intro', 'basic')
    expect(id).toBeNull()
  })

  test('the USD offer still bills the plan’s own monthly price', async () => {
    let lookedUp = false
    const id = await offer.resolveIntroOfferPriceId(
      {
        prices: {
          list: async () => {
            lookedUp = true
            return { data: [] }
          },
        },
      } as any,
      'basic_intro',
      'basic',
    )
    expect(id).toBeTruthy()
    // The static plan price answered, so Stripe was not asked.
    expect(lookedUp).toBe(false)
  })
})

describe('eligibility', () => {
  test('the India offer is first-time buyers only, like the USD one', async () => {
    subscriptions = [{ id: 's1', workspaceId: 'ws1' }]
    const r = await offer.checkEligibility({ userId: 'u1', workspaceId: 'ws1' })
    expect(r).toMatchObject({ eligible: false, reason: 'existing_subscription' })
    expect(offer.BASIC_INTRO_ERROR_STATUS.existing_subscription).toBe(409)
  })

  test('a high-risk signup is refused with a 403', async () => {
    risk.set('u1', { band: 'high' })
    const r = await offer.checkEligibility({ userId: 'u1', workspaceId: 'ws1' })
    expect(r).toMatchObject({ eligible: false, code: 'risk_review' })
  })
})

describe('checkout session params', () => {
  const build = (overrides: Record<string, unknown> = {}) =>
    offer.buildIntroCheckoutParams({
      offer: 'india_intro',
      plan: 'basic',
      priceId: 'price_inr_699',
      couponId: offer.INDIA_INTRO_COUPON_ID,
      successUrl: 'https://studio.shogo.ai/?checkout=success',
      cancelUrl: 'https://studio.shogo.ai/?checkout=canceled',
      metadata: {
        workspaceId: 'ws1',
        planId: 'basic',
        billingInterval: 'monthly',
        seats: '1',
        utmCampaign: 'IN_offer',
      },
      userEmail: 'buyer@example.com',
      ...overrides,
    } as any)

  test('one seat of the INR price, with the ₹600 coupon as the only discount', () => {
    const p = build()
    expect(p.mode).toBe('subscription')
    expect(p.line_items).toEqual([{ price: 'price_inr_699', quantity: 1 }])
    expect(p.discounts).toEqual([{ coupon: offer.INDIA_INTRO_COUPON_ID }])
    expect(p).not.toHaveProperty('allow_promotion_codes')
  })

  test('never a trial', () => {
    const p = build()
    expect((p.subscription_data as any)?.trial_period_days).toBeUndefined()
    expect(p).not.toHaveProperty('trial_period_days')
    expect(p.payment_method_collection).toBeUndefined()
  })

  test('the offer and its currency are on the session and the subscription', () => {
    const p = build()
    expect(p.metadata).toMatchObject({
      offer: 'india_intro',
      currency: 'inr',
      planId: 'basic',
      utmCampaign: 'IN_offer',
    })
    expect((p.subscription_data as any).metadata).toEqual(p.metadata)
  })

  test('a caller cannot overwrite the offer tag or the currency', () => {
    const p = build({ metadata: { workspaceId: 'ws1', planId: 'basic', offer: 'basic_intro', currency: 'usd' } })
    expect(p.metadata?.offer).toBe('india_intro')
    expect(p.metadata?.currency).toBe('inr')
  })

  test('3DS stays on for the cards that need it, wallets left on', () => {
    const p = build()
    expect(p.payment_method_options).toEqual({ card: { request_three_d_secure: 'automatic' } })
    expect(p.payment_method_types).toBeUndefined()
    expect(p.after_expiration).toEqual({ recovery: { enabled: true } })
  })

  test('Checkout prints the ₹99 → ₹699 disclosure under the pay button', () => {
    const message = build().custom_text?.submit?.message ?? ''
    expect(message).toContain('₹99/mo for your first month, then ₹699/mo')
    expect(message).toContain('no free trial')
  })

  test('reuses the workspace customer instead of the email', () => {
    const p = build({ customerId: 'cus_1' })
    expect(p.customer).toBe('cus_1')
    expect(p.customer_email).toBeUndefined()
  })
})
