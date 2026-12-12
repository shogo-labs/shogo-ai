// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Basic intro offer: $3/mo for 3 months ($5 off), then $8/mo.
 *
 * Proves without Stripe or a database: who may buy it, the coupon (and that it
 * is created once, idempotently), and the Checkout session the route sends —
 * no trial, the discount, 3DS, wallets left on, and `offer` on both the
 * session and the subscription so every report can split it from the trial.
 *
 *   bun test apps/api/src/__tests__/basic-intro-offer.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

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

beforeEach(() => {
  subscriptions = []
  members = [{ userId: 'u1', workspaceId: 'ws1', role: 'owner', projectId: null }]
  risk = new Map()
})

describe('pricing', () => {
  test('$5 off for 3 months: Basic $3 then $8, Business $11 then $16', () => {
    expect(offer.BASIC_INTRO_PRICING.basic).toEqual({ introUsd: 3, renewalUsd: 8 })
    expect(offer.BASIC_INTRO_PRICING.business).toEqual({ introUsd: 11, renewalUsd: 16 })
    expect(offer.introDisclosure('basic')).toContain('$3/mo for your first 3 months, then $8/mo')
  })

  test('Basic by default, Business on request, nothing else', () => {
    expect(offer.basicIntroPlan(undefined)).toBe('basic')
    expect(offer.basicIntroPlan('basic')).toBe('basic')
    expect(offer.basicIntroPlan('business')).toBe('business')
    expect(offer.basicIntroPlan('pro')).toBeNull()
    expect(offer.basicIntroPlan('enterprise')).toBeNull()
  })
})

describe('eligibility', () => {
  test('a first-time buyer is eligible', async () => {
    expect(await offer.checkEligibility({ userId: 'u1', workspaceId: 'ws1' })).toEqual({ eligible: true })
  })

  test('signed out is a 401', async () => {
    const r = await offer.checkEligibility({ userId: null, workspaceId: 'ws1' })
    expect(r).toMatchObject({ eligible: false, reason: 'not_signed_in' })
    expect(offer.BASIC_INTRO_ERROR_STATUS.not_signed_in).toBe(401)
  })

  test('a workspace that ever had a subscription or trial is refused', async () => {
    subscriptions = [{ id: 's1', workspaceId: 'ws1' }]
    const r = await offer.checkEligibility({ userId: 'u1', workspaceId: 'ws1' })
    expect(r).toMatchObject({ eligible: false, reason: 'existing_subscription' })
  })

  test('a new workspace does not buy a second intro period', async () => {
    members.push({ userId: 'u1', workspaceId: 'ws-old', role: 'owner', projectId: null })
    subscriptions = [{ id: 's-old', workspaceId: 'ws-old' }]
    const r = await offer.checkEligibility({ userId: 'u1', workspaceId: 'ws1' })
    expect(r).toMatchObject({ eligible: false, reason: 'already_customer' })
  })

  test('a high-risk signup is a 403', async () => {
    risk.set('u1', { band: 'high' })
    const r = await offer.checkEligibility({ userId: 'u1', workspaceId: 'ws1' })
    expect(r).toMatchObject({ eligible: false, code: 'risk_review' })
    expect(offer.BASIC_INTRO_ERROR_STATUS.risk_review).toBe(403)
  })
})

describe('coupon', () => {
  test('repeating $5 off for 3 months, USD, tagged, with no product restriction', () => {
    const p = offer.introCouponParams()
    expect(p).toMatchObject({
      id: offer.BASIC_INTRO_COUPON_ID,
      amount_off: 500,
      currency: 'usd',
      duration: 'repeating',
      duration_in_months: 3,
      metadata: { offer: 'basic_intro' },
    })
    // Must follow a Basic → Business change, so it cannot be product-scoped.
    expect(p).not.toHaveProperty('applies_to')
  })

  // The name is rendered as the discount line at checkout. It has to say the price
  // goes back up, otherwise the page only shows the regular price as a separate
  // line and the step-up reads as fine print.
  test('coupon name states the price returns to list after the intro months', () => {
    const p = offer.introCouponParams()
    expect(p.name).toBe('Intro: $5 off for 3 months, then regular price')
  })

  test('reuses an existing coupon without creating one', async () => {
    const create = mock(async () => ({ id: 'x' }))
    const id = await offer.ensureIntroCouponId({ coupons: {
      retrieve: async () => ({ id: offer.BASIC_INTRO_COUPON_ID, valid: true }),
      create,
    } } as any)
    expect(id).toBe(offer.BASIC_INTRO_COUPON_ID)
    expect(create).not.toHaveBeenCalled()
  })

  test('creates it once when missing', async () => {
    const create = mock(async (p: any) => ({ id: p.id }))
    const id = await offer.ensureIntroCouponId({ coupons: {
      retrieve: async () => { throw Object.assign(new Error('No such coupon'), { code: 'resource_missing' }) },
      create,
    } } as any)
    expect(id).toBe(offer.BASIC_INTRO_COUPON_ID)
    expect(create).toHaveBeenCalledTimes(1)
  })

  test('a racing pod that loses the create adopts the winner', async () => {
    let calls = 0
    const id = await offer.ensureIntroCouponId({ coupons: {
      retrieve: async () => {
        calls++
        if (calls === 1) throw Object.assign(new Error('missing'), { code: 'resource_missing' })
        return { id: offer.BASIC_INTRO_COUPON_ID, valid: true }
      },
      create: async () => { throw Object.assign(new Error('exists'), { code: 'resource_already_exists' }) },
    } } as any)
    expect(id).toBe(offer.BASIC_INTRO_COUPON_ID)
  })

  test('an invalidated coupon is null, so the route refuses instead of selling at full price', async () => {
    const id = await offer.ensureIntroCouponId({ coupons: {
      retrieve: async () => ({ id: offer.BASIC_INTRO_COUPON_ID, valid: false }),
      create: async () => ({ id: 'never' }),
    } } as any)
    expect(id).toBeNull()
  })

  test('any other Stripe error surfaces', async () => {
    await expect(
      offer.ensureIntroCouponId({ coupons: {
        retrieve: async () => { throw Object.assign(new Error('rate limited'), { code: 'rate_limit' }) },
        create: async () => ({ id: 'never' }),
      } } as any),
    ).rejects.toThrow('rate limited')
  })
})

describe('checkout session params', () => {
  const build = (overrides: Record<string, unknown> = {}) =>
    offer.buildBasicIntroCheckoutParams({
      plan: 'basic',
      priceId: 'price_basic_monthly',
      couponId: offer.BASIC_INTRO_COUPON_ID,
      successUrl: 'https://studio.shogo.ai/?checkout=success',
      cancelUrl: 'https://studio.shogo.ai/?checkout=canceled',
      metadata: {
        workspaceId: 'ws1',
        planId: 'basic',
        billingInterval: 'monthly',
        seats: '1',
        utmCampaign: 'W51_offer',
        utmTerm: 'offer',
      },
      userEmail: 'buyer@example.com',
      ...overrides,
    } as any)

  test('one seat of the monthly price, with the coupon as the only discount', () => {
    const p = build()
    expect(p.mode).toBe('subscription')
    expect(p.line_items).toEqual([{ price: 'price_basic_monthly', quantity: 1 }])
    expect(p.discounts).toEqual([{ coupon: offer.BASIC_INTRO_COUPON_ID }])
    expect(p).not.toHaveProperty('allow_promotion_codes')
  })

  test('never a trial', () => {
    const p = build()
    expect((p.subscription_data as any)?.trial_period_days).toBeUndefined()
    expect(p.payment_method_collection).toBeUndefined()
  })

  test('3DS on every card, wallets left on', () => {
    const p = build()
    expect(p.payment_method_options).toEqual({ card: { request_three_d_secure: 'automatic' } })
    expect(p.payment_method_types).toBeUndefined()
  })

  test('offer + attribution on the session and the subscription', () => {
    const p = build()
    expect(p.metadata).toMatchObject({ offer: 'basic_intro', utmCampaign: 'W51_offer', utmTerm: 'offer', planId: 'basic' })
    expect((p.subscription_data as any).metadata).toEqual(p.metadata)
  })

  test('a caller cannot overwrite the offer tag', () => {
    const p = build({ metadata: { workspaceId: 'ws1', planId: 'basic', offer: 'something_else' } })
    expect(p.metadata?.offer).toBe('basic_intro')
  })

  test('reuses the workspace customer instead of the email', () => {
    const p = build({ customerId: 'cus_1' })
    expect(p.customer).toBe('cus_1')
    expect(p.customer_email).toBeUndefined()
  })

  test('says what happens after the intro months, and keeps the recovery link', () => {
    const p = build({ plan: 'business', priceId: 'price_business_monthly' })
    expect(p.custom_text?.submit?.message).toContain('$11/mo for your first 3 months, then $16/mo')
    expect(p.after_expiration).toEqual({ recovery: { enabled: true } })
  })
})
