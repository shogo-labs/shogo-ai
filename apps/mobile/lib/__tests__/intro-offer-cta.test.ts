// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What a "Start trial" CTA becomes for this visitor (SHO-727).
 *
 * The server decides whether a country-scoped offer replaces the trial
 * (`introOffer` on `/api/billing/workspace-plan`); this helper is the only
 * place that decision becomes a label and a destination. Proved here without a
 * renderer:
 *
 *  - an eligible Indian visitor gets the ₹99 offer, priced from the payload,
 *  - an ineligible one, a non-Indian one, and iOS get today's trial,
 *  - a subscribed workspace gets the plain upgrade, never an offer,
 *  - no intro copy ever says "free trial".
 *
 * Run: bun test apps/mobile/lib/__tests__/intro-offer-cta.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { trialCta } from '../intro-offer-cta'
import type { IntroOffer } from '@shogo/shared-app/intro-offer'

const INDIA: IntroOffer = {
  key: 'india_intro',
  plan: 'basic',
  currency: 'INR',
  amount: 99,
  renewalAmount: 699,
  months: 1,
  disclosure: '₹99/mo for your first month, then ₹699/mo. You are charged ₹99 today; there is no free trial.',
  eligible: true,
  ineligibleReason: null,
}

const base = {
  introOffer: null as IntroOffer | null,
  trialEligible: true,
  hasStripeSubscription: false,
  platform: 'android',
}

describe('trialCta', () => {
  test('an eligible Indian visitor is sold the ₹99 offer, priced from the API', () => {
    const cta = trialCta({ ...base, introOffer: INDIA })
    expect(cta).toMatchObject({
      kind: 'intro',
      offer: 'india_intro',
      label: 'Get Basic for ₹99',
      sub: '₹99 first month, then ₹699/mo. Pay with UPI or card. Cancel anytime.',
    })
    if (cta.kind !== 'intro') throw new Error('expected intro')
    expect(cta.keepGoing).toBe(
      'Get Basic for ₹99 for your first month (then ₹699/mo), pay with UPI or card, to keep going now.',
    )
    expect(cta.renewalNote).toBe('then ₹699/mo · pay with UPI')
    // Never a trial promise: the first invoice is a charge.
    expect(`${cta.label} ${cta.sub} ${cta.keepGoing}`).not.toMatch(/free trial/i)
  })

  test('a different price in the payload moves the copy, not the code', () => {
    const cta = trialCta({
      ...base,
      introOffer: { ...INDIA, amount: 149, renewalAmount: 999 },
    })
    expect(cta).toMatchObject({ kind: 'intro', label: 'Get Basic for ₹149' })
    if (cta.kind !== 'intro') throw new Error('expected intro')
    expect(cta.sub).toContain('then ₹999/mo')
  })

  test('a multi-month offer says how many months the price covers', () => {
    const cta = trialCta({ ...base, introOffer: { ...INDIA, months: 3, currency: 'USD', amount: 3, renewalAmount: 8 } })
    if (cta.kind !== 'intro') throw new Error('expected intro')
    expect(cta.sub).toBe('$3 first 3 months, then $8/mo. Pay with UPI or card. Cancel anytime.')
  })

  test('an ineligible Indian visitor keeps today’s trial', () => {
    const cta = trialCta({
      ...base,
      introOffer: { ...INDIA, eligible: false, ineligibleReason: 'already_customer' },
    })
    expect(cta).toEqual({ kind: 'trial' })
  })

  test('a visitor outside the offer’s country (no introOffer) keeps today’s trial', () => {
    expect(trialCta({ ...base })).toEqual({ kind: 'trial' })
    expect(trialCta({ ...base, introOffer: null })).toEqual({ kind: 'trial' })
  })

  test('an account with no trial left gets the plain upgrade, not the offer', () => {
    expect(trialCta({ ...base, trialEligible: false })).toEqual({ kind: 'upgrade' })
  })

  test('iOS keeps IAP: no intro checkout there', () => {
    expect(trialCta({ ...base, introOffer: INDIA, platform: 'ios' })).toEqual({ kind: 'trial' })
    expect(trialCta({ ...base, introOffer: INDIA, platform: 'ios', trialEligible: false })).toEqual({
      kind: 'upgrade',
    })
  })

  test('a workspace that already pays is never sold an intro offer', () => {
    expect(trialCta({ ...base, introOffer: INDIA, hasStripeSubscription: true })).toEqual({ kind: 'upgrade' })
  })
})
