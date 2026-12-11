// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-339 — the webhook must not depend on Stripe metadata.
 *
 * A `customer.subscription.updated` with no metadata whatsoever, whose price
 * flipped legacy $40 → $16, has to resolve the workspace through the DB row and
 * the plan through the price, so the DB plan, seats, `stripePriceId` and
 * included USD all follow the renewal.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { LEGACY_PLAN_PRICES, OVERAGE_PRICE_STAGING, planFromPriceId } from '../../config/stripe-prices'
import {
  billingIntervalOf,
  planItemSeats,
  resolveSubscriptionContext,
  selectPlanItem,
  subscriptionPeriodOf,
  warnIfUnresolvedSubscription,
  type StripeSubscriptionLike,
} from '../stripe-subscription-sync.service'
import { getMonthlyIncludedForPlanAndPrice, getPlanAllowance } from '../../config/usage-plans'
import cloverEvent from '../../__tests__/fixtures/stripe/customer.subscription.updated.clover.json'

const originalNodeEnv = process.env.NODE_ENV

beforeEach(() => {
  process.env.NODE_ENV = 'test'
})

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalNodeEnv
})

const legacyBusinessMonthly = LEGACY_PLAN_PRICES.staging.business.monthly
const NEW_BUSINESS_MONTHLY = 'price_new_business_monthly_v2'

function subscription(overrides: Partial<StripeSubscriptionLike> & Record<string, unknown> = {}) {
  return {
    id: 'sub_123',
    status: 'active',
    metadata: {},
    items: {
      data: [{ id: 'si_plan', quantity: 3, price: { id: legacyBusinessMonthly } }],
    },
    ...overrides,
  } as StripeSubscriptionLike
}

describe('selectPlanItem', () => {
  it('never returns the metered overage item as the plan item', () => {
    const sub = subscription({
      items: {
        data: [
          { id: 'si_overage', quantity: 1, price: { id: OVERAGE_PRICE_STAGING.priceId } },
          { id: 'si_plan', quantity: 2, price: { id: legacyBusinessMonthly } },
        ],
      },
    })
    const item = selectPlanItem(sub as any)
    expect(item?.id).toBe('si_plan')
    expect(planItemSeats(sub as any)).toBe(2)
  })

  it('returns null when every item is the overage item', () => {
    const sub = subscription({
      items: { data: [{ id: 'si_overage', quantity: 1, price: { id: OVERAGE_PRICE_STAGING.priceId } }] },
    })
    expect(selectPlanItem(sub as any)).toBeNull()
  })
})

describe('resolveSubscriptionContext — the price is the source of truth', () => {
  it('resolves the workspace from the DB row when metadata is missing', async () => {
    const resolved = await resolveSubscriptionContext(subscription({ metadata: {} }) as any, async (id) =>
      id === 'sub_123' ? { workspaceId: 'ws-1', planId: 'business' } : null,
    )
    expect(resolved).toEqual({
      workspaceId: 'ws-1',
      planId: 'business',
      priceId: legacyBusinessMonthly,
      lookupKey: null,
      seats: 3,
    })
  })

  it('prefers the price over a stale metadata planId', async () => {
    const resolved = await resolveSubscriptionContext(
      subscription({ metadata: { workspaceId: 'ws-1', planId: 'pro' } }) as any,
      async () => null,
    )
    expect(resolved?.planId).toBe('business')
  })

  it('follows a scheduled flip legacy → new price to the same workspace', async () => {
    const before = await resolveSubscriptionContext(subscription({ metadata: {} }) as any, async () => ({
      workspaceId: 'ws-1',
      planId: 'business',
    }))
    const after = await resolveSubscriptionContext(
      subscription({
        metadata: {},
        items: { data: [{ id: 'si_plan', quantity: 3, price: { id: NEW_BUSINESS_MONTHLY } }] },
      }) as any,
      async () => ({ workspaceId: 'ws-1', planId: 'business' }),
    )

    expect(before?.priceId).toBe(legacyBusinessMonthly)
    expect(after?.priceId).toBe(NEW_BUSINESS_MONTHLY)
    expect(after?.workspaceId).toBe('ws-1')

    // …and the allowance that comes with each price.
    expect(getPlanAllowance(after!.planId, after!.priceId).windowLimits?.weeklyUsd).toBe(4.6)
    expect(getPlanAllowance(before!.planId, before!.priceId).windowLimits?.weeklyUsd).toBe(9.9)
  })

  it('computes the included USD the webhook writes, per price', () => {
    expect(getMonthlyIncludedForPlanAndPrice('business', 3, legacyBusinessMonthly)).toBe(120)
    expect(getMonthlyIncludedForPlanAndPrice('business', 3, NEW_BUSINESS_MONTHLY)).toBe(60)
  })

  it('falls back to metadata when the price is not one of ours', async () => {
    const resolved = await resolveSubscriptionContext(
      subscription({
        metadata: { workspaceId: 'ws-9', planId: 'business' },
        items: { data: [{ id: 'si_plan', quantity: 2, price: { id: 'price_instance_addon' } }] },
      }) as any,
      async () => null,
    )
    expect(resolved?.workspaceId).toBe('ws-9')
    expect(resolved?.planId).toBe('business')
    expect(resolved?.priceId).toBe('price_instance_addon')
  })

  it('ignores an instance/capacity subscription', async () => {
    const resolved = await resolveSubscriptionContext(
      subscription({ metadata: { workspaceId: 'ws-1', planId: 'instance' }, items: { data: [] } }) as any,
      async () => null,
    )
    expect(resolved).toBeNull()
  })

  it('returns null when neither metadata nor a DB row names a workspace', async () => {
    const resolved = await resolveSubscriptionContext(subscription({ metadata: {} }) as any, async () => null)
    expect(resolved).toBeNull()
  })
})

// ─── SHO-686: the period and the interval live on the plan item ───────────

/** The `customer.subscription.updated` object from a real `2026-01-28.clover` event. */
const cloverSub = cloverEvent.data.object as unknown as StripeSubscriptionLike & {
  items: { data: Array<{ id: string; current_period_start: number; current_period_end: number }> }
}

const msOf = (iso: string) => new Date(iso).getTime()

describe('subscriptionPeriodOf', () => {
  it('reads the period off the plan item (clover: no top-level period at all)', () => {
    expect(cloverSub).not.toHaveProperty('current_period_end')
    const period = subscriptionPeriodOf(cloverSub as any)
    expect(period.source).toBe('plan_item')
    expect(period.start).toBe(msOf('2026-12-03T02:40:00.000Z'))
    expect(period.end).toBe(msOf('2027-12-03T02:40:00.000Z'))
  })

  it('still reads a top-level period from an older API version', () => {
    const period = subscriptionPeriodOf({
      id: 'sub_old',
      current_period_start: 1_790_000_000,
      current_period_end: 1_792_600_000,
      items: { data: [] },
    } as any)
    expect(period).toEqual({
      start: 1_790_000_000_000,
      end: 1_792_600_000_000,
      source: 'subscription',
    })
  })

  it('takes the licensed item even when the metered overage item is listed first', () => {
    const period = subscriptionPeriodOf({
      id: 'sub_metered_first',
      items: {
        data: [
          {
            id: 'si_overage',
            current_period_end: 1_700_000_000,
            price: { id: 'price_overage', recurring: { usage_type: 'metered', interval: 'month' } },
          },
          {
            id: 'si_plan',
            quantity: 2,
            current_period_end: 1_792_600_000,
            price: { id: 'price_plan', recurring: { usage_type: 'licensed', interval: 'year' } },
          },
        ],
      },
    } as any)
    expect(period.end).toBe(1_792_600_000_000)
    expect(period.source).toBe('plan_item')
  })

  it('derives the period from the anchor and the interval when Stripe sends none, and warns', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const period = subscriptionPeriodOf({
        id: 'sub_no_period',
        billing_cycle_anchor: 1_796_265_600,
        items: {
          data: [{ quantity: 1, price: { id: 'price_annual', recurring: { interval: 'year' } } }],
        },
      } as any)
      expect(period.source).toBe('derived')
      expect(period.start).toBe(1_796_265_600_000)
      // An annual subscription must not become a 30-day period.
      expect(period.end).toBe(msOf('2027-12-03T02:40:00.000Z'))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls[0])).toContain('sub_no_period')
    } finally {
      warn.mockRestore()
    }
  })
})

describe('billingIntervalOf', () => {
  it('reads `year` off the plan item price without any metadata', () => {
    expect(billingIntervalOf(cloverSub as any, 'monthly')).toBe('annual')
  })

  it('reads `month` off the plan item price', () => {
    expect(
      billingIntervalOf(
        {
          id: 'sub_monthly',
          items: { data: [{ quantity: 1, price: { id: 'price_m', recurring: { interval: 'month' } } }] },
        } as any,
        'annual',
      ),
    ).toBe('monthly')
  })

  it('falls back to metadata.billingInterval when the price is not expanded', () => {
    expect(
      billingIntervalOf(
        { id: 'sub_meta', metadata: { billingInterval: 'annual' }, items: { data: [{ price: 'price_x' }] } } as any,
        'monthly',
      ),
    ).toBe('annual')
  })

  it('falls back to the caller’s value when there is no price and no metadata', () => {
    expect(billingIntervalOf({ id: 'sub_bare', items: { data: [] } } as any, 'annual')).toBe('annual')
    expect(billingIntervalOf({ id: 'sub_bare', items: { data: [] } } as any)).toBe('monthly')
  })
})

describe('resolveSubscriptionContext — the price lookup_key is a plan signal', () => {
  it('resolves a v2 price by lookup_key when the id map misses, with no planId and no DB row', async () => {
    let dbReads = 0
    const sub = {
      ...cloverSub,
      metadata: { workspaceId: 'ws_01HQ8Z9r4mB2c7Yd6tKpVnXe' },
    } as any
    const resolved = await resolveSubscriptionContext(sub, async () => {
      dbReads++
      return null
    })

    // The premise: this v2 price id is not in the static map (k8s does not set
    // `STRIPE_PRICE_BUSINESS_ANNUAL_V2`), so the key is the only plan signal.
    expect(planFromPriceId('price_1UiTWlAp5PDuxitpZx9yVq3W')).toBeNull()

    expect(resolved?.planId).toBe('business')
    expect(resolved?.lookupKey).toBe('business_seat_annual_v2')
    expect(resolved?.priceId).toBe('price_1UiTWlAp5PDuxitpZx9yVq3W')
    expect(resolved?.seats).toBe(3)
    // The workspace came from metadata and the plan from the key, so no DB read.
    expect(dbReads).toBe(0)
  })
})

describe('warnIfUnresolvedSubscription', () => {
  it('warns for an unresolvable subscription that is not an add-on', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const warned = await warnIfUnresolvedSubscription(
        { id: 'sub_unknown', metadata: {}, items: { data: [{ price: { id: 'price_x', lookup_key: 'other_key' } }] } } as any,
        { hadDbRow: false, findInstanceSubscription: async () => null },
      )
      expect(warned).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)
      const [line, detail] = warn.mock.calls[0] as [string, any]
      expect(line).toBe('[Webhook] Subscription not resolved to a plan')
      expect(detail).toMatchObject({
        id: 'sub_unknown',
        priceId: 'price_x',
        lookupKey: 'other_key',
        metadataKeys: [],
        hadDbRow: false,
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('stays quiet for an instance/capacity add-on and for a known instance row', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(
        await warnIfUnresolvedSubscription(
          { id: 'sub_instance', metadata: { planId: 'instance' } } as any,
          { hadDbRow: false, findInstanceSubscription: async () => ({ id: 'isub_1' }) },
        ),
      ).toBe(false)
      expect(
        await warnIfUnresolvedSubscription(
          { id: 'sub_instance', metadata: {}, items: { data: [] } } as any,
          { hadDbRow: false, findInstanceSubscription: async () => ({ id: 'isub_1' }) },
        ),
      ).toBe(false)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
