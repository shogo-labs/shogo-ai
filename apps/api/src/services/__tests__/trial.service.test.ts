// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Free trial: checkout parameters, eligibility rules, and one-trial-per-card.
 * Prisma and Stripe are in-memory doubles.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { TRIAL_MAX_SEATS } from '../../config/usage-plans'

type Row = Record<string, any>
const redemptions: Row[] = []
const subscriptions: Row[] = []
const assessments = new Map<string, Row>()
const members: Row[] = []
const users: Row[] = []
/** SHO-693: every network an account has been seen on. */
const sightings: Row[] = []
const cancelled: string[] = []
/** `signupAttributions` rows by userId (SHO-683). */
const attributions = new Map<string, Row>()
let attributionReadFails = false
/** How many times eligibility read `trial_redemptions` (SHO-692: 0 when declined). */
let redemptionReads = 0
let cardOf: Record<string, string | null> = {}
let fundingOf: Record<string, string> = {}
let failNextUpsertWithUniqueViolation = false

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Row[]).some((clause) => matches(row, clause))
    if (k === 'NOT') return !matches(row, v as Row)
    const actual = row[k] ?? null
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      const cond = v as Row
      let ok = true
      if ('not' in cond) ok = ok && actual !== cond.not
      if ('in' in cond) ok = ok && (cond.in as unknown[]).includes(actual)
      if ('gte' in cond) ok = ok && actual != null && new Date(actual) >= new Date(cond.gte)
      if ('lte' in cond) ok = ok && actual != null && new Date(actual) <= new Date(cond.lte)
      return ok
    }
    return actual === v
  })
}

const assessmentRows = () => [...assessments.entries()].map(([userId, row]) => ({ userId, ...row }))

const prismaDouble = {
  trialRedemption: {
    findFirst: async ({ where }: { where: Row }) => {
      redemptionReads++
      return redemptions.find((r) => matches(r, where)) ?? null
    },
    findUnique: async ({ where }: { where: Row }) => redemptions.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: { where: Row }) => redemptions.filter((r) => matches(r, where)),
    upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      if (failNextUpsertWithUniqueViolation) {
        failNextUpsertWithUniqueViolation = false
        throw Object.assign(new Error('Unique constraint failed on cardFingerprint'), { code: 'P2002' })
      }
      const existing = redemptions.find((r) => matches(r, where))
      if (existing) {
        Object.assign(existing, update)
        return existing
      }
      const row = { createdAt: new Date(), ...create }
      redemptions.push(row)
      return row
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = redemptions.filter((r) => matches(r, where))
      rows.forEach((r) => Object.assign(r, data))
      return { count: rows.length }
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = redemptions.find((r) => matches(r, where))
      if (row) Object.assign(row, data)
      return row
    },
  },
  subscription: {
    findFirst: async ({ where }: { where: Row }) => subscriptions.find((s) => matches(s, where)) ?? null,
  },
  signupRiskAssessment: {
    findMany: async ({ where }: { where: Row }) => assessmentRows().filter((r) => matches(r, where)),
    findUnique: async ({ where }: { where: Row }) => assessments.get(where.userId) ?? null,
    findFirst: async ({ where }: { where: Row }) => assessmentRows().find((r) => matches(r, where)) ?? null,
    count: async ({ where }: { where: Row }) => assessmentRows().filter((r) => matches(r, where)).length,
  },
  member: {
    findFirst: async ({ where }: { where: Row }) => members.find((m) => matches(m, where)) ?? null,
    findMany: async ({ where }: { where: Row }) => members.filter((m) => matches(m, where)),
  },
  user: {
    findUnique: async ({ where }: { where: Row }) => users.find((u) => matches(u, where)) ?? null,
    findMany: async ({ where }: { where: Row }) => users.filter((u) => matches(u, where)),
    count: async ({ where }: { where: Row }) => users.filter((u) => matches(u, where)).length,
  },
  accountNetworkSighting: {
    findFirst: async ({ where }: { where: Row }) => sightings.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: { where: Row }) => sightings.filter((r) => matches(r, where)),
    create: async ({ data }: { data: Row }) => {
      const row = { id: `sight_${sightings.length + 1}`, ...data }
      sightings.push(row)
      return row
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = sightings.find((r) => matches(r, where))
      if (row) Object.assign(row, data)
      return row
    },
  },
  signupAttribution: {
    findUnique: async ({ where }: { where: Row }) => {
      if (attributionReadFails) throw new Error('attribution read failed')
      return attributions.get(where.userId) ?? null
    },
  },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaDouble }))

let billingOf: Record<string, { name?: string | null; country?: string | null; postal?: string | null }> = {}
/** A whole PaymentMethod, when a test needs a shape `cardOf` cannot build (SHO-709). */
let pmOf: Record<string, any> = {}

const stripe: any = {
  subscriptions: {
    retrieve: async (id: string) => ({
      id,
      default_payment_method: pmOf[id] ?? (cardOf[id]
        ? {
            id: `pm_${id}`,
            type: 'card',
            card: { fingerprint: cardOf[id], funding: fundingOf[id] ?? 'credit' },
            billing_details: {
              name: billingOf[id]?.name ?? null,
              address: { country: billingOf[id]?.country ?? null, postal_code: billingOf[id]?.postal ?? null },
            },
          }
        : null),
    }),
    cancel: async (id: string) => {
      cancelled.push(id)
      return { id, status: 'canceled' }
    },
  },
}

const trial = await import('../trial.service')

beforeEach(() => {
  redemptions.length = 0
  subscriptions.length = 0
  assessments.clear()
  members.length = 0
  users.length = 0
  sightings.length = 0
  cancelled.length = 0
  attributions.clear()
  attributionReadFails = false
  redemptionReads = 0
  cardOf = {}
  fundingOf = {}
  billingOf = {}
  pmOf = {}
  failNextUpsertWithUniqueViolation = false
  members.push({ userId: 'u-1', workspaceId: 'ws-1', role: 'owner', projectId: null, createdAt: new Date(0) })
})

describe('checkoutTrialMode', () => {
  // The `trial` body field is three-state (SHO-692). An old client that sends
  // nothing, or a field of the wrong type, must land on the server default.
  test('true is a request, false is declined, anything else is the default', () => {
    expect(trial.checkoutTrialMode(true)).toBe('requested')
    expect(trial.checkoutTrialMode(false)).toBe('declined')
    expect(trial.checkoutTrialMode(undefined)).toBe('default')
    expect(trial.checkoutTrialMode(null)).toBe('default')
    expect(trial.checkoutTrialMode('true')).toBe('default')
    expect(trial.checkoutTrialMode(1)).toBe('default')
  })
})

describe('trialCheckoutParams', () => {
  test('zero days produces no parameters (normal paid checkout)', () => {
    expect(trial.trialCheckoutParams(0, { workspaceId: 'ws-1' })).toEqual({})
  })

  // G10 (SHO-615): a paid checkout must leave `payment_method_types` unset so
  // Stripe's dynamic payment methods — Link, Apple Pay, Google Pay — stay on.
  // Setting it would quietly reduce paid checkout to the listed methods.
  test('a paid checkout sets no payment_method_types (dynamic methods, Link included, stay on)', () => {
    const p = trial.trialCheckoutParams(0, { workspaceId: 'ws-1' })
    expect('payment_method_types' in p).toBe(false)
    expect(p.payment_method_types).toBeUndefined()
    expect(p.payment_method_collection).toBeUndefined()
  })

  test('7 days takes a card or Link, cancels if the trial ends without one, and tags the subscription', () => {
    const p = trial.trialCheckoutParams(7, { workspaceId: 'ws-1', planId: 'business' })
    expect(p.payment_method_collection).toBe('always')
    // Card plus Link (SHO-709). Bank debits stay out: they carry no identity.
    expect(p.payment_method_types).toEqual(['card', 'link'])
    expect(p.subscription_data).toMatchObject({
      trial_period_days: 7,
      trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      metadata: { workspaceId: 'ws-1', planId: 'business', trial: 'true' },
    })
  })

  // `automatic` is risk-based (SHO-709): forcing a challenge on every card
  // (`any`, SHO-409) cost 14 of the 16 buyers who reached the card form.
  test('7 days asks Stripe to decide on 3D Secure (SHO-709)', () => {
    const p = trial.trialCheckoutParams(7, { workspaceId: 'ws-1' })
    expect(p.payment_method_options).toEqual({ card: { request_three_d_secure: 'automatic' } })
  })
})

describe('buildCheckoutTrialFields', () => {
  const metadata = { workspaceId: 'ws-1', planId: 'business', billingInterval: 'monthly', seats: '1' }
  const affiliate = {
    subscription_data: { metadata: { affiliateId: 'aff-1' } },
    metadata: { affiliateId: 'aff-1' },
  }

  test('eligible trial: merges affiliate and trial subscription data, card + Link', async () => {
    const f = await trial.buildCheckoutTrialFields({
      trialMode: 'requested', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
    })
    expect(f.metadata).toMatchObject({ ...metadata, affiliateId: 'aff-1', trial: 'true' })
    expect(f.subscription_data).toMatchObject({
      trial_period_days: 7,
      metadata: { ...metadata, affiliateId: 'aff-1', trial: 'true' },
    })
    expect(f.payment_method_types).toEqual(['card', 'link'])
  })

  test('ineligible or not requested: a normal checkout that keeps the affiliate tag', async () => {
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-old', status: 'converted' })
    for (const trialMode of ['requested', 'declined'] as const) {
      const f = await trial.buildCheckoutTrialFields({
        trialMode, userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })
      expect(f.metadata).toEqual({ ...metadata, affiliateId: 'aff-1', trialOffer: trialMode })
      expect(f.subscription_data).toEqual({ metadata: { affiliateId: 'aff-1' } })
      expect(f.payment_method_collection).toBeUndefined()
      expect(f.payment_method_types).toBeUndefined()
    }
  })

  // The second check behind the routes' own gate (SHO-422 AC1): a caller that
  // forgets to gate still cannot open an over-cap trial.
  test('an eligible trial over the seat cap throws instead of opening the session', async () => {
    const err = await trial.buildCheckoutTrialFields({
      trialMode: 'requested', userId: 'u-1', workspaceId: 'ws-1', planId: 'business',
      metadata: { ...metadata, seats: String(TRIAL_MAX_SEATS + 1) }, affiliate,
    }).then(() => null, (e: any) => e)
    expect(err).toBeInstanceOf(trial.TrialSeatLimitError)
    expect(err.code).toBe('trial_seat_limit')
    expect(err.seats).toBe(TRIAL_MAX_SEATS + 1)
    expect(err.message).toContain(`up to ${TRIAL_MAX_SEATS} seats`)
  })

  test('an eligible trial exactly at the seat cap is allowed', async () => {
    const f = await trial.buildCheckoutTrialFields({
      trialMode: 'requested', userId: 'u-1', workspaceId: 'ws-1', planId: 'business',
      metadata: { ...metadata, seats: String(TRIAL_MAX_SEATS) }, affiliate,
    })
    expect(f.subscription_data).toMatchObject({ trial_period_days: 7 })
  })

  test('a paid checkout keeps any seat count', async () => {
    const f = await trial.buildCheckoutTrialFields({
      trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business',
      metadata: { ...metadata, seats: '50' }, affiliate,
    })
    expect(f.subscription_data).toEqual({ metadata: { affiliateId: 'aff-1' } })
  })

  /**
   * The trial is the server's default (SHO-692): a client that sends no `trial`
   * field at all — an old build, the `?checkout=` link, New workspace — gets a
   * $0 trial when the account is eligible, and a quiet paid checkout when it is
   * not.
   */
  describe('trial by default', () => {
    test('the omitted flag starts a trial for an eligible account', async () => {
      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'default', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })
      expect(f.subscription_data).toMatchObject({
        trial_period_days: 7,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      })
      expect(f.payment_method_collection).toBe('always')
      expect(f.payment_method_types).toEqual(['card', 'link'])
      expect(f.metadata.trialOffer).toBe('default')
    })

    test('an ineligible account gets the paid checkout, not an error', async () => {
      redemptions.push({ userId: 'u-1', workspaceId: 'ws-old', status: 'converted' })
      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'default', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })
      expect(f.subscription_data).toEqual({ metadata: { affiliateId: 'aff-1' } })
      expect(f.payment_method_collection).toBeUndefined()
      expect(f.metadata.trialOffer).toBe('default')
    })

    test('over the seat cap the default is a paid checkout, while an explicit request still throws', async () => {
      const overCap = { ...metadata, seats: String(TRIAL_MAX_SEATS + 1) }
      const paid = await trial.buildCheckoutTrialFields({
        trialMode: 'default', userId: 'u-1', workspaceId: 'ws-1', planId: 'business',
        metadata: overCap, affiliate,
      })
      expect(paid.subscription_data).toEqual({ metadata: { affiliateId: 'aff-1' } })
      expect(paid.payment_method_types).toBeUndefined()

      const err = await trial.buildCheckoutTrialFields({
        trialMode: 'requested', userId: 'u-1', workspaceId: 'ws-1', planId: 'business',
        metadata: overCap, affiliate,
      }).then(() => null, (e: any) => e)
      expect(err).toBeInstanceOf(trial.TrialSeatLimitError)
    })

    test('a declined checkout never asks eligibility, so it can never become a trial', async () => {
      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })
      expect(redemptionReads).toBe(0)
      expect(f.subscription_data).toEqual({ metadata: { affiliateId: 'aff-1' } })
      expect(f.metadata.trialOffer).toBe('declined')
    })

    test('the metadata says requested when a button asked, default when the server decided', async () => {
      const asked = await trial.buildCheckoutTrialFields({
        trialMode: 'requested', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })
      expect(asked.metadata.trialOffer).toBe('requested')
      expect(asked.metadata.trial).toBe('true')
    })
  })

  /**
   * Where the account came from (SHO-683). Stripe itself has to name the funnel
   * arm, on the session and on the subscription, for a trial, an affiliate
   * checkout and a plain paid one.
   */
  describe('signup attribution', () => {
    const attributionRow = {
      signupIntentTag: 'funnel_b',
      posthogDistinctId: 'ph_did_1',
      utmSource: 'meta',
      utmCampaign: 'fun-b',
      sourceTag: 'facebook-ads',
    }
    const expected = {
      funnel: 'B',
      intentTag: 'funnel_b',
      phDid: 'ph_did_1',
      utmSource: 'meta',
      utmCampaign: 'fun-b',
      sourceTag: 'facebook-ads',
    }

    test('a trial carries the funnel on the session and the subscription', async () => {
      attributions.set('u-1', attributionRow)

      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'requested', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })

      expect(f.metadata).toMatchObject({ ...metadata, affiliateId: 'aff-1', trial: 'true', ...expected })
      expect(f.subscription_data).toMatchObject({
        trial_period_days: 7,
        metadata: { ...metadata, affiliateId: 'aff-1', trial: 'true', ...expected },
      })
    })

    test('an affiliate paid checkout carries it on both', async () => {
      attributions.set('u-1', attributionRow)

      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })

      expect(f.metadata).toEqual({ ...metadata, affiliateId: 'aff-1', ...expected, trialOffer: 'declined' })
      expect(f.subscription_data).toEqual({ metadata: { ...metadata, ...expected, affiliateId: 'aff-1' } })
    })

    test('a plain paid checkout gets subscription metadata that today only exists with a trial or an affiliate', async () => {
      attributions.set('u-1', attributionRow)

      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate: {},
      })

      expect(f.metadata).toEqual({ ...metadata, ...expected, trialOffer: 'declined' })
      // Named on the subscription too, so a webhook can still resolve the
      // workspace from it.
      expect(f.subscription_data).toEqual({ metadata: { ...metadata, ...expected } })
    })

    test('attribution never overwrites a key the route or the affiliate set', async () => {
      attributions.set('u-1', attributionRow)

      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business',
        metadata: { ...metadata, sourceTag: 'route-set' },
        affiliate: {},
      })

      expect(f.metadata!.sourceTag).toBe('route-set')
      expect((f.subscription_data as any).metadata.sourceTag).toBe('route-set')
      expect(f.metadata!.workspaceId).toBe('ws-1')
      expect(f.metadata!.planId).toBe('business')
    })

    test('with no attribution row the result is exactly what it was before', async () => {
      const baseline = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })
      expect(baseline).toEqual({
        metadata: { ...metadata, affiliateId: 'aff-1', trialOffer: 'declined' },
        subscription_data: { metadata: { affiliateId: 'aff-1' } },
      })

      const plain = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate: {},
      })
      expect(plain.metadata).toEqual({ ...metadata, trialOffer: 'declined' })
      expect(plain.subscription_data).toBeUndefined()
    })

    test('a failed attribution read changes nothing and never fails the checkout', async () => {
      attributionReadFails = true

      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: 'u-1', workspaceId: 'ws-1', planId: 'business', metadata, affiliate,
      })

      expect(f.metadata).toEqual({ ...metadata, affiliateId: 'aff-1', trialOffer: 'declined' })
      expect(f.subscription_data).toEqual({ metadata: { affiliateId: 'aff-1' } })
    })

    test('an anonymous checkout (no userId) reads nothing and adds nothing', async () => {
      attributionReadFails = true

      const f = await trial.buildCheckoutTrialFields({
        trialMode: 'declined', userId: undefined, workspaceId: 'ws-1', planId: 'business', metadata, affiliate: {},
      })

      expect(f.metadata).toEqual({ ...metadata, trialOffer: 'declined' })
      expect(f.subscription_data).toBeUndefined()
    })
  })
})

describe('trialEligibility', () => {
  test('a fresh user upgrading a workspace is eligible', async () => {
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'business' })).toEqual({ eligible: true })
  })

  test('free and enterprise plans are not trial-eligible', async () => {
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'free' })).toEqual({
      eligible: false,
      reason: 'plan_not_eligible',
    })
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'enterprise' })).toEqual({
      eligible: false,
      reason: 'plan_not_eligible',
    })
  })

  test('retired Pro is not trial-eligible (SHO-397)', async () => {
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'pro' })).toEqual({
      eligible: false,
      reason: 'plan_not_eligible',
    })
  })

  test('a user who already redeemed a trial on any workspace is not eligible again', async () => {
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-old', status: 'converted' })
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-new', planId: 'basic' })).toEqual({
      eligible: false,
      reason: 'already_used',
    })
  })

  test('a workspace that ever had a subscription is not eligible', async () => {
    subscriptions.push({ workspaceId: 'ws-1', status: 'canceled' })
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'business' })).toEqual({
      eligible: false,
      reason: 'existing_subscription',
    })
  })

  /**
   * The New workspace checkout has no workspace yet (SHO-692): the user-level
   * rules still apply, and the rules that need a workspace are skipped because
   * there is nothing to look up.
   */
  describe('without a workspace (a workspace being created)', () => {
    test('a user who already trialed anywhere is not eligible', async () => {
      redemptions.push({ userId: 'u-1', workspaceId: 'ws-old', status: 'converted' })
      expect(await trial.trialEligibility({ userId: 'u-1', planId: 'business' })).toEqual({
        eligible: false,
        reason: 'already_used',
      })
    })

    test('an existing workspace subscription does not block a new one', async () => {
      subscriptions.push({ workspaceId: 'ws-1', status: 'active' })
      expect(await trial.trialEligibility({ userId: 'u-1', planId: 'business' })).toEqual({ eligible: true })
    })

    test('a high-risk signup is still refused', async () => {
      assessments.set('u-1', { band: 'high', ipPrefix: '203.0.113.7', deviceId: 'dev-1', signals: {} })
      expect(await trial.trialEligibility({ userId: 'u-1', planId: 'business' })).toEqual({
        eligible: false,
        reason: 'risk_review',
      })
    })
  })

  // A seat-limit block is not a trial that was used. The owner is told to
  // "start the trial again with 5 seats or fewer", so the row must not lock
  // them out of the retry it asks for (SHO-422, QA round 1).
  test('a blocked_seat_limit row does not burn the trial', async () => {
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-1', status: 'blocked_seat_limit' })
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'business' })).toEqual({
      eligible: true,
    })
  })

  test('the other block reasons still burn the trial', async () => {
    for (const status of ['blocked_duplicate_card', 'blocked_duplicate_user', 'blocked_prepaid_card']) {
      redemptions.length = 0
      redemptions.push({ userId: 'u-1', workspaceId: 'ws-1', status })
      expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'business' })).toEqual({
        eligible: false,
        reason: 'already_used',
      })
    }
  })

  test('a high-risk signup goes to review and gets no trial', async () => {
    assessments.set('u-1', { band: 'high' })
    expect(await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1', planId: 'business' })).toEqual({
      eligible: false,
      reason: 'risk_review',
    })
  })

  test('plan-agnostic check (no planId) is used to show the trial CTA at all', async () => {
    expect((await trial.trialEligibility({ userId: 'u-1', workspaceId: 'ws-1' })).eligible).toBe(true)
  })
})

describe('recordTrialStart (one trial per card)', () => {
  test('first trial on a card is recorded with its fingerprint', async () => {
    cardOf['sub_1'] = 'fp_A'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_1', stripeCustomerId: 'cus_1',
    })
    expect(outcome).toBe('recorded')
    expect(cancelled).toHaveLength(0)
    expect(redemptions[0]).toMatchObject({ workspaceId: 'ws-1', cardFingerprint: 'fp_A', status: 'trialing' })
  })

  test('a prepaid card cannot start a trial: cancelled and blocked (SHO-409)', async () => {
    cardOf['sub_pre'] = 'fp_pre'
    fundingOf['sub_pre'] = 'prepaid'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_pre', stripeCustomerId: 'cus_pre',
    })
    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_pre'])
    expect(redemptions.find((r) => r.workspaceId === 'ws-1')!.status).toBe('blocked_prepaid_card')
  })

  test('a debit card is recorded as today (only prepaid is refused)', async () => {
    cardOf['sub_deb'] = 'fp_deb'
    fundingOf['sub_deb'] = 'debit'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_deb', stripeCustomerId: 'cus_deb',
    })
    expect(outcome).toBe('recorded')
    expect(cancelled).toHaveLength(0)
  })

  test('a card already used for a trial on another workspace is cancelled and blocked', async () => {
    redemptions.push({ userId: 'u-0', workspaceId: 'ws-other', cardFingerprint: 'fp_A', status: 'converted' })
    cardOf['sub_2'] = 'fp_A'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_2', stripeCustomerId: 'cus_2',
    })
    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_2'])
    expect(redemptions.find((r) => r.workspaceId === 'ws-1')!.status).toBe('blocked_duplicate_card')
  })

  test('a re-delivered webhook for a blocked trial stays blocked (does not un-block)', async () => {
    redemptions.push({ userId: 'u-0', workspaceId: 'ws-other', cardFingerprint: 'fp_A', status: 'converted' })
    cardOf['sub_2'] = 'fp_A'
    await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_2', stripeCustomerId: 'cus_2',
    })
    const again = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_2', stripeCustomerId: 'cus_2',
    })
    expect(again).toBe('already_blocked')
    expect(cancelled).toEqual(['sub_2'])
  })

  test('the same owner starting a second trial on another workspace is blocked', async () => {
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-other', cardFingerprint: 'fp_A', status: 'trialing' })
    cardOf['sub_4'] = 'fp_B'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_4', stripeCustomerId: 'cus_4',
    })
    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_4'])
    expect(redemptions.find((r) => r.workspaceId === 'ws-1')!.status).toBe('blocked_duplicate_user')
  })

  test('losing the race for a card fingerprint is treated as a duplicate card', async () => {
    cardOf['sub_5'] = 'fp_C'
    failNextUpsertWithUniqueViolation = true
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_5', stripeCustomerId: 'cus_5',
    })
    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_5'])
    expect(redemptions.find((r) => r.workspaceId === 'ws-1')!.status).toBe('blocked_duplicate_card')
  })

  test('a re-delivered webhook for a recorded trial is a no-op', async () => {
    cardOf['sub_1'] = 'fp_A'
    await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_1', stripeCustomerId: 'cus_1',
    })
    const again = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_1', stripeCustomerId: 'cus_1',
    })
    expect(again).toBe('already_recorded')
  })

  test('the same card on the same workspace is not treated as a duplicate', async () => {
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-1', cardFingerprint: null, status: 'converted' })
    cardOf['sub_3'] = 'fp_B'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_3', stripeCustomerId: 'cus_3',
    })
    expect(outcome).toBe('recorded')
    expect(cancelled).toHaveLength(0)
  })
})

describe('trial status transitions', () => {
  test('converted only moves an active trial (a blocked row keeps its status)', async () => {
    redemptions.push({ workspaceId: 'ws-1', status: 'trialing' })
    redemptions.push({ workspaceId: 'ws-2', status: 'blocked_duplicate_card' })
    await trial.markTrialConverted('ws-1')
    await trial.markTrialConverted('ws-2')
    expect(redemptions[0].status).toBe('converted')
    expect(redemptions[1].status).toBe('blocked_duplicate_card')
  })

  test('a subscription deleted while trialing ends the trial; a converted one is untouched', async () => {
    redemptions.push({ workspaceId: 'ws-1', stripeSubscriptionId: 'sub_1', status: 'trialing' })
    redemptions.push({ workspaceId: 'ws-2', stripeSubscriptionId: 'sub_2', status: 'converted' })
    await trial.markTrialEndedForSubscription('sub_1')
    await trial.markTrialEndedForSubscription('sub_2')
    expect(redemptions[0].status).toBe('ended')
    expect(redemptions[1].status).toBe('converted')
  })
})

describe('endTrialNow', () => {
  function stripeDouble(update: (id: string, params: any) => any) {
    const calls: Array<{ id: string; params: any }> = []
    return {
      calls,
      stripe: {
        subscriptions: {
          update: async (id: string, params: any) => {
            calls.push({ id, params })
            return update(id, params)
          },
        },
      } as any,
    }
  }

  test('ends the trial now and reports the invoice status', async () => {
    const { calls, stripe: s } = stripeDouble(() => ({
      id: 'sub_1',
      status: 'active',
      latest_invoice: { id: 'in_1', status: 'paid' },
    }))
    const result = await trial.endTrialNow({ stripe: s, stripeSubscriptionId: 'sub_1' })
    expect(result).toEqual({ status: 'active', latestInvoiceStatus: 'paid' })
    expect(calls).toHaveLength(1)
    expect(calls[0].id).toBe('sub_1')
    expect(calls[0].params.trial_end).toBe('now')
    expect(calls[0].params.proration_behavior).toBe('none')
    expect(calls[0].params.expand).toEqual(['latest_invoice'])
  })

  test('reports an open invoice instead of claiming the charge went through', async () => {
    const { stripe: s } = stripeDouble(() => ({
      id: 'sub_1',
      status: 'past_due',
      latest_invoice: { id: 'in_1', status: 'open' },
    }))
    const result = await trial.endTrialNow({ stripe: s, stripeSubscriptionId: 'sub_1' })
    expect(result).toEqual({ status: 'past_due', latestInvoiceStatus: 'open' })
  })

  test('reports a null invoice status when Stripe returns an unexpanded id', async () => {
    const { stripe: s } = stripeDouble(() => ({
      id: 'sub_1',
      status: 'active',
      latest_invoice: 'in_1',
    }))
    const result = await trial.endTrialNow({ stripe: s, stripeSubscriptionId: 'sub_1' })
    expect(result.latestInvoiceStatus).toBeNull()
  })
})

/**
 * The two webhook shapes the seat cap has to survive (SHO-422 AC4). Both go
 * through `enforceTrialSeatCap`, so these are the tests for the webhook branches
 * without standing up the webhook itself.
 */
describe('enforceTrialSeatCap', () => {
  const seatItemUpdates: Array<{ id: string; params: any }> = []

  beforeEach(() => {
    seatItemUpdates.length = 0
  })

  function webhookStripe(opts: { cancelThrows?: boolean } = {}) {
    return {
      subscriptions: {
        cancel: async (id: string) => {
          if (opts.cancelThrows) throw new Error('No such subscription')
          cancelled.push(id)
          return { id, status: 'canceled' }
        },
      },
      subscriptionItems: {
        update: async (id: string, params: any) => {
          seatItemUpdates.push({ id, params })
          return { id, quantity: params.quantity }
        },
      },
    } as any
  }

  const created = {
    event: 'created' as const,
    workspaceId: 'ws-1',
    planId: 'business',
    subscriptionId: 'sub_big',
    stripeCustomerId: 'cus_big',
    seats: 123,
    seatItemId: null,
  }

  test('a subscription created over the cap is blocked, not clamped', async () => {
    const outcome = await trial.enforceTrialSeatCap({ ...created, stripe: webhookStripe() })
    expect(outcome).toEqual({ action: 'blocked' })
    // Cancelled with no invoice and no proration — `cancel`, never an update.
    expect(cancelled).toEqual(['sub_big'])
    expect(seatItemUpdates).toHaveLength(0)
    expect(redemptions[0].status).toBe('blocked_seat_limit')
    expect(redemptions[0].stripeSubscriptionId).toBe('sub_big')
    expect(redemptions[0].userId).toBe('u-1')
    expect(await trial.getTrialBlockStatus('ws-1')).toBe('blocked_seat_limit')
  })

  test('a re-delivered created event does not block or cancel twice', async () => {
    redemptions.push({ workspaceId: 'ws-1', stripeSubscriptionId: 'sub_big', status: 'blocked_seat_limit' })
    const outcome = await trial.enforceTrialSeatCap({ ...created, stripe: webhookStripe() })
    expect(outcome).toEqual({ action: 'already_blocked' })
    expect(cancelled).toHaveLength(0)
  })

  test('an already-cancelled subscription still records the block', async () => {
    const outcome = await trial.enforceTrialSeatCap({
      ...created,
      stripe: webhookStripe({ cancelThrows: true }),
    })
    expect(outcome).toEqual({ action: 'blocked' })
    expect(redemptions[0].status).toBe('blocked_seat_limit')
  })

  test('a subscription updated over the cap has its seat item reset to the cap', async () => {
    const outcome = await trial.enforceTrialSeatCap({
      ...created,
      event: 'updated',
      seats: 40,
      seatItemId: 'si_seat',
      stripe: webhookStripe(),
    })
    expect(outcome).toEqual({ action: 'clamped', seats: TRIAL_MAX_SEATS })
    expect(seatItemUpdates).toHaveLength(1)
    expect(seatItemUpdates[0].id).toBe('si_seat')
    expect(seatItemUpdates[0].params).toEqual({
      quantity: TRIAL_MAX_SEATS,
      proration_behavior: 'none',
    })
    // An update is not a block: the trial keeps running at the cap.
    expect(cancelled).toHaveLength(0)
    expect(redemptions).toHaveLength(0)
  })

  test('a subscription at the cap is left alone', async () => {
    const outcome = await trial.enforceTrialSeatCap({
      ...created,
      seats: TRIAL_MAX_SEATS,
      stripe: webhookStripe(),
    })
    expect(outcome).toEqual({ action: 'none' })
    expect(cancelled).toHaveLength(0)
    expect(seatItemUpdates).toHaveLength(0)
  })
})

// ===========================================================================
// SHO-440: trial farming on one network
// ===========================================================================

const FARM_IP = '118.99.73.148'

function request(over: Partial<{ ip: string; ipPrefix: string; deviceId: string | null }> = {}) {
  return {
    ip: FARM_IP,
    ipPrefix: FARM_IP,
    country: 'HK',
    deviceId: null,
    e2eAllowlisted: false,
    ...over,
  }
}

/** The four Nov 18 accounts: three Google sign-ups and one credential. */
function seedNov18Farm() {
  const accounts = [
    { id: 'u-google-1', email: 'pasipalapasi9@gmail.com', band: 'low', deviceId: null, provider: 'social' },
    { id: 'u-google-2', email: 'burhannudinaps@gmail.com', band: 'low', deviceId: null, provider: 'social' },
    { id: 'u-google-3', email: 'wicakwicak39@students.unnes.ac.id', band: 'low', deviceId: null, provider: 'social' },
    { id: 'u-cred', email: 'cioganteng@my.id', band: 'high', deviceId: 'dev-shared-0001', provider: 'credential' },
  ]
  for (const a of accounts) {
    users.push({ id: a.id, email: a.email, emailVerified: true, emailCanonical: a.email })
    assessments.set(a.id, {
      band: a.band,
      ipPrefix: FARM_IP,
      deviceId: a.deviceId,
      signals: { provider: a.provider },
      reviewDecision: null,
      // An hour ago: inside the 30-day window, outside the 10-minute burst, so
      // the IP cluster is the only signal and trial 1 stays eligible.
      createdAt: new Date(Date.now() - 60 * 60 * 1000),
    })
  }
  // One workspace per account, and the high-risk credential account is a
  // member of burhannudinaps's workspace — exactly the Nov 18 shape.
  for (const [i, a] of accounts.entries()) {
    members.push({ userId: a.id, workspaceId: `ws-${i + 1}`, role: 'owner', projectId: null, createdAt: new Date(0) })
  }
  members.push({ userId: 'u-cred', workspaceId: 'ws-2', role: 'member', projectId: null, createdAt: new Date(0) })
}

describe('trialEligibility: one trial per network (SHO-440)', () => {
  test('the Nov 18 farm: trial 1 is eligible, trials 2-4 are refused', async () => {
    seedNov18Farm()

    // Trial 1: the first Google account on the IP.
    expect(await trial.trialEligibility({
      userId: 'u-google-1', workspaceId: 'ws-1', planId: 'business', request: request(),
    })).toEqual({ eligible: true, checkoutRiskScore: 40 })
    redemptions.push({ userId: 'u-google-1', workspaceId: 'ws-1', status: 'trialing', createdAt: new Date() })

    // Trial 2: burhannudinaps's workspace holds the high-risk credential account.
    expect(await trial.trialEligibility({
      userId: 'u-google-2', workspaceId: 'ws-2', planId: 'business', request: request(),
    })).toEqual({ eligible: false, reason: 'risk_review', detail: 'member_high_risk' })

    // Trial 3: no high-risk member, but the network already has a trial.
    expect(await trial.trialEligibility({
      userId: 'u-google-3', workspaceId: 'ws-3', planId: 'business', request: request(),
    })).toEqual({
      eligible: false,
      reason: 'risk_review',
      detail: 'network_trial_used',
      checkoutRiskScore: 40,
    })

    // Trial 4: the credential account is high risk on its own signup score.
    expect(await trial.trialEligibility({
      userId: 'u-cred', workspaceId: 'ws-4', planId: 'business', request: request(),
    })).toEqual({ eligible: false, reason: 'risk_review' })
  })

  test('a clean Google sign-up on a new network still gets a trial', async () => {
    users.push({ id: 'u-clean', email: 'clean@gmail.com', emailVerified: true, emailCanonical: 'clean@gmail.com' })
    assessments.set('u-clean', {
      band: 'low', ipPrefix: '203.0.113.9', deviceId: 'dev-clean-0001',
      signals: { provider: 'social' }, reviewDecision: null, createdAt: new Date(),
    })
    members.push({ userId: 'u-clean', workspaceId: 'ws-clean', role: 'owner', projectId: null, createdAt: new Date(0) })

    const result = await trial.trialEligibility({
      userId: 'u-clean',
      workspaceId: 'ws-clean',
      planId: 'business',
      request: request({ ip: '203.0.113.9', ipPrefix: '203.0.113.9', deviceId: 'dev-clean-0001' }),
    })
    expect(result.eligible).toBe(true)
    expect(result.checkoutRiskScore).toBe(0)
  })

  test('a trial on the same device is refused even from a different IP', async () => {
    users.push({ id: 'u-a', email: 'a@example.com', emailVerified: true, emailCanonical: 'a@example.com' })
    users.push({ id: 'u-b', email: 'b@example.com', emailVerified: true, emailCanonical: 'b@example.com' })
    assessments.set('u-a', {
      band: 'low', ipPrefix: '198.51.100.1', deviceId: 'dev-shared-0002',
      signals: { provider: 'credential' }, reviewDecision: null, createdAt: new Date(),
    })
    assessments.set('u-b', {
      band: 'low', ipPrefix: '198.51.100.2', deviceId: 'dev-shared-0002',
      signals: { provider: 'credential' }, reviewDecision: null, createdAt: new Date(),
    })
    members.push({ userId: 'u-b', workspaceId: 'ws-b', role: 'owner', projectId: null, createdAt: new Date(0) })
    redemptions.push({ userId: 'u-a', workspaceId: 'ws-a', status: 'ended', createdAt: new Date() })

    // No checkout request: the buyer's own signup device is what matches.
    expect(await trial.trialEligibility({
      userId: 'u-b',
      workspaceId: 'ws-b',
      planId: 'business',
    })).toMatchObject({ eligible: false, reason: 'risk_review', detail: 'network_trial_used' })
  })

  // SHO-693 widened the link window from 30 days (SIGNUP_RISK_WINDOW_DAYS) to
  // 90 (TRIAL_LINK_WINDOW_DAYS): the ring re-used its logins months after each
  // signup. A trial from 31 days ago therefore now blocks, and one from 91
  // days ago does not.
  test('a trial older than the link window does not block the network', async () => {
    users.push({ id: 'u-old', email: 'old@example.com', emailVerified: true, emailCanonical: 'old@example.com' })
    users.push({ id: 'u-new', email: 'new@example.com', emailVerified: true, emailCanonical: 'new@example.com' })
    assessments.set('u-old', {
      band: 'low', ipPrefix: '198.51.100.7', deviceId: null,
      signals: { provider: 'credential' }, reviewDecision: null, createdAt: new Date(),
    })
    assessments.set('u-new', {
      band: 'low', ipPrefix: '198.51.100.7', deviceId: null,
      signals: { provider: 'credential' }, reviewDecision: null, createdAt: new Date(),
    })
    members.push({ userId: 'u-new', workspaceId: 'ws-new', role: 'owner', projectId: null, createdAt: new Date(0) })
    redemptions.push({
      userId: 'u-old',
      workspaceId: 'ws-old',
      status: 'ended',
      createdAt: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000),
    })

    expect((await trial.trialEligibility({
      userId: 'u-new',
      workspaceId: 'ws-new',
      planId: 'business',
      request: request({ ip: '198.51.100.7', ipPrefix: '198.51.100.7' }),
    })).eligible).toBe(true)
  })

  test('a high-risk member cleared by an admin review does not block the trial', async () => {
    users.push({ id: 'u-owner', email: 'owner@example.com', emailVerified: true, emailCanonical: 'owner@example.com' })
    users.push({ id: 'u-reviewed', email: 'reviewed@example.com', emailVerified: true, emailCanonical: 'reviewed@example.com' })
    assessments.set('u-owner', {
      band: 'low', ipPrefix: '192.0.2.5', deviceId: null,
      signals: { provider: 'credential' }, reviewDecision: null, createdAt: new Date(),
    })
    assessments.set('u-reviewed', {
      band: 'high', ipPrefix: '192.0.2.6', deviceId: null,
      signals: { provider: 'credential' }, reviewDecision: 'approved', createdAt: new Date(),
    })
    members.push({ userId: 'u-owner', workspaceId: 'ws-owner', role: 'owner', projectId: null, createdAt: new Date(0) })
    members.push({ userId: 'u-reviewed', workspaceId: 'ws-owner', role: 'member', projectId: null, createdAt: new Date(0) })

    expect((await trial.trialEligibility({
      userId: 'u-owner',
      workspaceId: 'ws-owner',
      planId: 'business',
      request: request({ ip: '192.0.2.5', ipPrefix: '192.0.2.5' }),
    })).eligible).toBe(true)
  })

  test('the checkout re-score refuses a high-risk checkout even when the signup score was low', async () => {
    users.push({ id: 'u-sneaky', email: 'sneaky@example.com', emailVerified: true, emailCanonical: 'sneaky@example.com' })
    assessments.set('u-sneaky', {
      band: 'low', ipPrefix: '203.0.113.50', deviceId: null,
      signals: { provider: 'social' }, reviewDecision: null, createdAt: new Date(),
    })
    members.push({ userId: 'u-sneaky', workspaceId: 'ws-sneaky', role: 'owner', projectId: null, createdAt: new Date(0) })
    // Four other accounts already signed up from the checkout IP, just now:
    // ip_cluster_4plus (40) + signup_burst_10m (20) = 60, high.
    for (let i = 0; i < 4; i++) {
      assessments.set(`u-other-${i}`, {
        band: 'low', ipPrefix: '203.0.113.99', deviceId: null,
        signals: { provider: 'credential' }, reviewDecision: null, createdAt: new Date(),
      })
    }

    expect(await trial.trialEligibility({
      userId: 'u-sneaky',
      workspaceId: 'ws-sneaky',
      planId: 'business',
      request: request({ ip: '203.0.113.99', ipPrefix: '203.0.113.99' }),
    })).toMatchObject({ eligible: false, reason: 'risk_review', detail: 'checkout_high_risk' })
  })

  test('the checkout re-score never writes the signup assessment', async () => {
    users.push({ id: 'u-keep', email: 'keep@example.com', emailVerified: true, emailCanonical: 'keep@example.com' })
    assessments.set('u-keep', {
      band: 'low', ipPrefix: '203.0.113.60', deviceId: null,
      signals: { provider: 'social' }, reviewDecision: null, createdAt: new Date(),
    })
    members.push({ userId: 'u-keep', workspaceId: 'ws-keep', role: 'owner', projectId: null, createdAt: new Date(0) })
    const before = { ...assessments.get('u-keep')! }

    await trial.trialEligibility({
      userId: 'u-keep',
      workspaceId: 'ws-keep',
      planId: 'business',
      request: request({ ip: '203.0.113.60', ipPrefix: '203.0.113.60' }),
    })
    expect(assessments.get('u-keep')).toEqual(before)
  })
})

describe('recordTrialStart: network backstop (SHO-440)', () => {
  test('two workspaces whose owners share an IP: the second is blocked_duplicate_network', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true, emailCanonical: 'one@example.com' })
    users.push({ id: 'u-2', email: 'two@example.com', emailVerified: true, emailCanonical: 'two@example.com' })
    assessments.set('u-1', { band: 'low', ipPrefix: FARM_IP, deviceId: null, signals: {}, reviewDecision: null })
    assessments.set('u-2', { band: 'low', ipPrefix: FARM_IP, deviceId: null, signals: {}, reviewDecision: null })
    members.push({ userId: 'u-2', workspaceId: 'ws-2', role: 'owner', projectId: null, createdAt: new Date(0) })

    // The first checkout completed and recorded its trial.
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-1', status: 'trialing', createdAt: new Date() })

    cardOf['sub_2'] = 'fp_network'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-2', userId: 'u-2', planId: 'business',
      subscriptionId: 'sub_2', stripeCustomerId: 'cus_2',
    })
    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_2'])
    expect(redemptions.find((r) => r.workspaceId === 'ws-2')!.status).toBe('blocked_duplicate_network')
    expect(await trial.getTrialBlockStatus('ws-2')).toBe('blocked_duplicate_network')
  })

  test('a different network is recorded normally', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true, emailCanonical: 'one@example.com' })
    users.push({ id: 'u-2', email: 'two@example.com', emailVerified: true, emailCanonical: 'two@example.com' })
    assessments.set('u-1', { band: 'low', ipPrefix: FARM_IP, deviceId: null, signals: {}, reviewDecision: null })
    assessments.set('u-2', { band: 'low', ipPrefix: '203.0.113.200', deviceId: null, signals: {}, reviewDecision: null })
    members.push({ userId: 'u-2', workspaceId: 'ws-2', role: 'owner', projectId: null, createdAt: new Date(0) })
    redemptions.push({ userId: 'u-1', workspaceId: 'ws-1', status: 'trialing', createdAt: new Date() })

    cardOf['sub_2'] = 'fp_other'
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-2', userId: 'u-2', planId: 'business',
      subscriptionId: 'sub_2', stripeCustomerId: 'cus_2',
    })
    expect(outcome).toBe('recorded')
    expect(cancelled).toHaveLength(0)
  })
})

// ===========================================================================
// SHO-693: one trial per person
// ===========================================================================

/**
 * The ring's shape: every account signed up from a fresh VPS and the card was
 * new for each one, but the *later logins* shared an address. Only a sighting
 * written at sign-in can catch that — the signup assessment never will.
 */
describe('trialEligibility: linked identity (SHO-693)', () => {
  const LOGIN_IP = '37.215.33.97'
  const SIGNUP_IP = '203.0.113.21'

  function seedRedeemer(over: Partial<Row> = {}) {
    users.push({ id: 'u-redeemer', email: 'first@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    assessments.set('u-redeemer', {
      band: 'low',
      ipPrefix: SIGNUP_IP,
      deviceId: null,
      signals: { provider: 'social' },
      reviewDecision: null,
      createdAt: new Date(),
    })
    members.push({ userId: 'u-redeemer', workspaceId: 'ws-redeemer', role: 'owner', projectId: null, createdAt: new Date(0) })
    redemptions.push({
      userId: 'u-redeemer',
      workspaceId: 'ws-redeemer',
      status: 'trialing',
      createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      ...over,
    })
  }

  function seedBuyer(over: { name?: string; email?: string } = {}) {
    users.push({
      id: 'u-buyer',
      email: over.email ?? 'second@example.com',
      name: over.name ?? 'Second Person',
      emailVerified: true,
    })
    assessments.set('u-buyer', {
      band: 'low',
      ipPrefix: '192.0.2.44',
      deviceId: null,
      signals: { provider: 'credential' },
      reviewDecision: null,
      createdAt: new Date(),
    })
    members.push({ userId: 'u-buyer', workspaceId: 'ws-buyer', role: 'owner', projectId: null, createdAt: new Date(0) })
  }

  test('a later login on a redeemer’s address refuses the trial (AC1)', async () => {
    seedRedeemer()
    seedBuyer()
    // Written at sign-in, not at signup: neither account signed up from this IP.
    sightings.push({ userId: 'u-redeemer', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })
    sightings.push({ userId: 'u-buyer', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })

    const result = await trial.trialEligibility({
      userId: 'u-buyer',
      workspaceId: 'ws-buyer',
      planId: 'business',
      request: request({ ip: '192.0.2.44', ipPrefix: '192.0.2.44' }),
    })
    expect(result).toMatchObject({ eligible: false, reason: 'risk_review', detail: 'network_trial_used' })
  })

  test('a checkout with a trial that cannot start has no trial_period_days (AC1)', async () => {
    seedRedeemer()
    seedBuyer()
    sightings.push({ userId: 'u-redeemer', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })
    sightings.push({ userId: 'u-buyer', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })

    const fields = await trial.buildCheckoutTrialFields({
      trialMode: 'requested',
      userId: 'u-buyer',
      workspaceId: 'ws-buyer',
      planId: 'business',
      metadata: { workspaceId: 'ws-buyer', planId: 'business', billingInterval: 'monthly', seats: '1' },
      request: request({ ip: '192.0.2.44', ipPrefix: '192.0.2.44' }),
      affiliate: {},
    })
    expect(fields.subscription_data?.trial_period_days).toBeUndefined()
    expect(fields.payment_method_types).toBeUndefined()
  })

  test('same display name plus a hosting signup address is refused (2 weak kinds, AC2)', async () => {
    seedRedeemer()
    seedBuyer({ name: 'Vadim Chudin' })
    // A rented server, no shared address or device with the redeemer.
    const hostingIp = '137.184.0.1'
    const result = await trial.trialEligibility({
      userId: 'u-buyer',
      workspaceId: 'ws-buyer',
      planId: 'business',
      request: request({ ip: hostingIp, ipPrefix: hostingIp }),
    })
    expect(result).toMatchObject({ eligible: false, reason: 'risk_review', detail: 'linked_identity' })
  })

  test('the same display name alone is allowed (AC2)', async () => {
    seedRedeemer()
    seedBuyer({ name: 'Vadim Chudin' })
    const result = await trial.trialEligibility({
      userId: 'u-buyer',
      workspaceId: 'ws-buyer',
      planId: 'business',
      request: request({ ip: '198.51.100.60', ipPrefix: '198.51.100.60' }),
    })
    expect(result.eligible).toBe(true)
  })

  test('a Gmail dot/plus variant of the redeemer’s address is refused (AC3)', async () => {
    seedRedeemer()
    // Same mailbox, different string.
    seedBuyer({ email: 'f.i.r.s.t+trial@gmail.com' })
    const result = await trial.trialEligibility({
      userId: 'u-buyer',
      workspaceId: 'ws-buyer',
      planId: 'business',
      request: request({ ip: '198.51.100.61', ipPrefix: '198.51.100.61' }),
    })
    expect(result).toMatchObject({ eligible: false, reason: 'risk_review', detail: 'linked_identity' })
  })

  test('a different address with the same stem and display name is refused (AC3)', async () => {
    seedRedeemer()
    users.find((u) => u.id === 'u-redeemer')!.email = 'vadim.chudin91@example.com'
    seedBuyer({ email: 'vadimchudin2000@example.org', name: 'Vadim Chudin' })
    const result = await trial.trialEligibility({
      userId: 'u-buyer',
      workspaceId: 'ws-buyer',
      planId: 'business',
      request: request({ ip: '198.51.100.62', ipPrefix: '198.51.100.62' }),
    })
    expect(result).toMatchObject({ eligible: false, reason: 'risk_review', detail: 'linked_identity' })
  })
})

describe('recordTrialStart: card identity (SHO-693)', () => {
  test('the same cardholder name at the same postal code blocks a different card (AC4)', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    users.push({ id: 'u-redeemer', email: 'vadim@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    // An earlier trial, paid with a different card in the same name/address.
    redemptions.push({
      userId: 'u-redeemer',
      workspaceId: 'ws-redeemer',
      cardFingerprint: 'fp_old',
      cardholderName: 'vadim chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      status: 'converted',
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    })
    cardOf['sub_new'] = 'fp_new'
    billingOf['sub_new'] = { name: 'Vadim  CHUDIN', country: 'by', postal: '220000' }

    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_new', stripeCustomerId: 'cus_new',
    })
    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_new'])
    const row = redemptions.find((r) => r.workspaceId === 'ws-1')!
    expect(row.status).toBe('blocked_linked_identity')
    expect(row.linkEvidence).toMatchObject({ strong: ['same_cardholder_postal'] })
    expect(row.linkEvidence.matches[0]).toMatchObject({ userId: 'u-redeemer', workspaceId: 'ws-redeemer' })
  })

  test('a re-delivered webhook for a linked-identity block stays already_blocked (AC4)', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    users.push({ id: 'u-redeemer', email: 'vadim@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    redemptions.push({
      userId: 'u-redeemer',
      workspaceId: 'ws-redeemer',
      cardFingerprint: 'fp_old',
      cardholderName: 'vadim chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      status: 'converted',
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    })
    cardOf['sub_new'] = 'fp_new'
    billingOf['sub_new'] = { name: 'Vadim Chudin', country: 'BY', postal: '220000' }

    await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_new', stripeCustomerId: 'cus_new',
    })
    const again = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_new', stripeCustomerId: 'cus_new',
    })
    expect(again).toBe('already_blocked')
    expect(cancelled).toEqual(['sub_new'])
  })

  test('a card in the same name at a different postal code is recorded (AC4)', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    users.push({ id: 'u-redeemer', email: 'vadim@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    redemptions.push({
      userId: 'u-redeemer',
      workspaceId: 'ws-redeemer',
      cardFingerprint: 'fp_old',
      cardholderName: 'vadim chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      status: 'converted',
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    })
    cardOf['sub_new'] = 'fp_new'
    billingOf['sub_new'] = { name: 'Vadim Chudin', country: 'BY', postal: '101000' }

    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_new', stripeCustomerId: 'cus_new',
    })
    expect(outcome).toBe('recorded')
    const row = redemptions.find((r) => r.workspaceId === 'ws-1')!
    expect(row).toMatchObject({ cardholderName: 'vadim chudin', billingCountry: 'BY', billingPostal: '101000' })
  })
})

describe('readSubscriptionCard: any payment method type (SHO-709)', () => {
  test('a card exposes its fingerprint, funding and billing details', async () => {
    cardOf['sub_card'] = 'fp_card'
    fundingOf['sub_card'] = 'debit'
    billingOf['sub_card'] = { name: 'Vadim Chudin', country: 'BY', postal: '220000' }

    const pm = await trial.readSubscriptionCard(stripe, 'sub_card')
    expect(pm).toMatchObject({
      paymentMethodType: 'card',
      fingerprint: 'fp_card',
      funding: 'debit',
      cardholderName: 'Vadim Chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      linkEmail: null,
    })
  })

  // Apple Pay and Google Pay are `card` payment methods with a wallet marker,
  // so a trial paid with one keeps a fingerprint and the one-trial rule works
  // exactly as before.
  test('a wallet card (Apple Pay) still exposes the card identity', async () => {
    pmOf['sub_wallet'] = {
      id: 'pm_wallet',
      type: 'card',
      card: { fingerprint: 'fp_wallet', funding: 'credit', wallet: { type: 'apple_pay' } },
      billing_details: { name: 'Vadim Chudin', email: 'vadim@icloud.com', address: { country: 'BY', postal_code: '220000' } },
    }

    const pm = await trial.readSubscriptionCard(stripe, 'sub_wallet')
    expect(pm).toMatchObject({ paymentMethodType: 'card', fingerprint: 'fp_wallet', funding: 'credit', linkEmail: null })
  })

  // Link can settle a trial with no card behind it: a bare `link` payment
  // method. It has no fingerprint and no funding, so the billing details and
  // the Link account email are what recognise the buyer.
  test('a Link payment method returns billing details and the Link email, and no card identity', async () => {
    pmOf['sub_link'] = {
      id: 'pm_link',
      type: 'link',
      link: { email: 'vadim@gmail.com' },
      billing_details: { name: 'Vadim Chudin', email: 'vadim@gmail.com', address: { country: 'BY', postal_code: '220000' } },
    }

    const pm = await trial.readSubscriptionCard(stripe, 'sub_link')
    expect(pm).toMatchObject({
      paymentMethodType: 'link',
      fingerprint: null,
      funding: null,
      brand: null,
      last4: null,
      cardholderName: 'Vadim Chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      linkEmail: 'vadim@gmail.com',
    })
  })

  test('a card that came through Link keeps the card identity and borrows the Link email', async () => {
    pmOf['sub_link_card'] = {
      id: 'pm_link_card',
      type: 'card',
      card: { fingerprint: 'fp_link_card', funding: 'credit', wallet: { type: 'link' } },
      billing_details: { name: 'Vadim Chudin', email: 'vadim@gmail.com', address: { country: 'BY', postal_code: '220000' } },
    }

    const pm = await trial.readSubscriptionCard(stripe, 'sub_link_card')
    expect(pm).toMatchObject({ fingerprint: 'fp_link_card', funding: 'credit', linkEmail: 'vadim@gmail.com' })
  })

  test('a subscription with no payment method at all is null', async () => {
    expect(await trial.readSubscriptionCard(stripe, 'sub_none')).toBeNull()
  })
})

describe('recordTrialStart: a Link-funded trial (SHO-709)', () => {
  const linkPm = (name: string, postal: string, email: string) => ({
    id: 'pm_link',
    type: 'link',
    link: { email },
    billing_details: { name, email, address: { country: 'BY', postal_code: postal } },
  })

  test('records a trial with no fingerprint, keeping the name, postal and Link email', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    pmOf['sub_link'] = linkPm('Vadim Chudin', '220000', 'vadim@gmail.com')

    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_link', stripeCustomerId: 'cus_link',
    })

    expect(outcome).toBe('recorded')
    const row = redemptions.find((r) => r.workspaceId === 'ws-1')!
    expect(row).toMatchObject({
      cardFingerprint: null,
      cardholderName: 'vadim chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      status: 'trialing',
    })
    // The one identity a Link trial leaves behind, read back by the next check.
    expect(row.linkEvidence).toEqual({ linkEmail: 'vadim@gmail.com' })
  })

  test('a second Link trial in the same name at the same postal code is blocked', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    users.push({ id: 'u-2', email: 'two@example.com', emailVerified: true })
    pmOf['sub_first'] = linkPm('Vadim Chudin', '220000', 'vadim@gmail.com')
    await trial.recordTrialStart({
      stripe, workspaceId: 'ws-first', userId: 'u-2', planId: 'business',
      subscriptionId: 'sub_first', stripeCustomerId: 'cus_first',
    })

    members.push({ userId: 'u-1', workspaceId: 'ws-1', role: 'owner', projectId: null, createdAt: new Date(0) })
    pmOf['sub_second'] = linkPm('VADIM  CHUDIN', '220000', 'other@gmail.com')
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_second', stripeCustomerId: 'cus_second',
    })

    expect(outcome).toBe('blocked')
    expect(cancelled).toEqual(['sub_second'])
    const row = redemptions.find((r) => r.workspaceId === 'ws-1')!
    expect(row.status).toBe('blocked_linked_identity')
    expect(row.linkEvidence).toMatchObject({ strong: ['same_cardholder_postal'] })
  })

  // The blocked-trial evidence describes the *matching* attempt, so writing it
  // over the column would drop the Link email this workspace's own trial left
  // there — the one weak key the next attempt is judged by (QA round 1).
  test('blocking a workspace that already ran a Link trial keeps its Link email', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    users.push({ id: 'u-redeemer', email: 'vadim@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    redemptions.push({
      userId: 'u-1',
      workspaceId: 'ws-1',
      cardFingerprint: null,
      cardholderName: 'vadim chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      stripeSubscriptionId: 'sub_old',
      status: 'trialing',
      linkEvidence: { linkEmail: 'vadim@gmail.com' },
      createdAt: new Date(),
    })
    redemptions.push({
      userId: 'u-redeemer',
      workspaceId: 'ws-redeemer',
      cardFingerprint: 'fp_old',
      cardholderName: 'vadim chudin',
      billingCountry: 'BY',
      billingPostal: '220000',
      status: 'converted',
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    })
    pmOf['sub_new'] = linkPm('Vadim Chudin', '220000', 'vadim@gmail.com')

    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_new', stripeCustomerId: 'cus_new',
    })

    expect(outcome).toBe('blocked')
    const row = redemptions.find((r) => r.workspaceId === 'ws-1')!
    expect(row.status).toBe('blocked_linked_identity')
    expect(row.linkEvidence.linkEmail).toBe('vadim@gmail.com')
    expect(row.linkEvidence.strong).toContain('same_cardholder_postal')
  })

  // A shared Link email is a weak key (like the account email's stem), so it
  // never blocks on its own — it counts with one more weak match, exactly as
  // the plan's §A3 asks. The same address as another account's *account* email
  // is a strong `same_email` match and is covered below.
  test('the same Link email plus the same display name blocks, and records the Link email', async () => {
    users.push({ id: 'u-1', email: 'one@example.com', name: 'Vadim Chudin', emailVerified: true })
    users.push({ id: 'u-2', email: 'two@example.com', name: 'Vadim Chudin', emailVerified: true })
    pmOf['sub_first'] = linkPm('Somebody Else', '220000', 'vadim@gmail.com')
    await trial.recordTrialStart({
      stripe, workspaceId: 'ws-first', userId: 'u-2', planId: 'business',
      subscriptionId: 'sub_first', stripeCustomerId: 'cus_first',
    })

    members.push({ userId: 'u-1', workspaceId: 'ws-1', role: 'owner', projectId: null, createdAt: new Date(0) })
    pmOf['sub_second'] = linkPm('Other Person', '101000', 'Vadim@Gmail.com')
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_second', stripeCustomerId: 'cus_second',
    })

    expect(outcome).toBe('blocked')
    expect(redemptions.find((r) => r.workspaceId === 'ws-1')!.linkEvidence).toMatchObject({
      weak: ['shared_link_email', 'shared_display_name'],
    })
  })

  test('a Link trial whose email is another account' + "\'s account email is blocked", async () => {
    users.push({ id: 'u-1', email: 'one@example.com', emailVerified: true })
    // An account whose own email is the address the new Link trial pays with.
    users.push({ id: 'u-2', email: 'vadim@gmail.com', emailVerified: true })
    redemptions.push({
      userId: 'u-2', workspaceId: 'ws-redeemer', cardFingerprint: null,
      cardholderName: null, billingCountry: null, billingPostal: null,
      status: 'converted', createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    })

    pmOf['sub_link'] = linkPm('Somebody Else', '101000', 'vadim@gmail.com')
    const outcome = await trial.recordTrialStart({
      stripe, workspaceId: 'ws-1', userId: 'u-1', planId: 'business',
      subscriptionId: 'sub_link', stripeCustomerId: 'cus_link',
    })

    expect(outcome).toBe('blocked')
    expect(redemptions.find((r) => r.workspaceId === 'ws-1')!.linkEvidence).toMatchObject({
      strong: ['same_email'],
    })
  })
})

describe('trialCheckoutParams: billing address (SHO-693)', () => {
  test('a trial checkout requires a billing address (AC5)', () => {
    expect(trial.trialCheckoutParams(7, { workspaceId: 'ws-1' }).billing_address_collection).toBe('required')
  })

  test('a paid checkout still sets no billing-address requirement (AC5)', () => {
    const p = trial.trialCheckoutParams(0, { workspaceId: 'ws-1' })
    expect(p.billing_address_collection).toBeUndefined()
    expect(p.payment_method_types).toBeUndefined()
  })
})

describe('endLinkedTrials: the daily re-link (SHO-693 §C)', () => {
  const LOGIN_IP = '172.236.195.172'
  test('ends a running trial that became linked, and leaves an unlinked one alone (AC8)', async () => {
    users.push({ id: 'u-linked', email: 'a@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    users.push({ id: 'u-redeemer', email: 'b@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    users.push({ id: 'u-clean', email: 'clean@example.com', name: 'Someone Else', emailVerified: true })
    redemptions.push({
      userId: 'u-linked', workspaceId: 'ws-linked', status: 'trialing', planId: 'business',
      stripeSubscriptionId: 'sub_linked', createdAt: new Date(Date.now() - 60 * 60 * 1000),
    })
    redemptions.push({
      userId: 'u-clean', workspaceId: 'ws-clean', status: 'trialing', planId: 'business',
      stripeSubscriptionId: 'sub_clean', createdAt: new Date(Date.now() - 60 * 60 * 1000),
    })
    // The redeemer's completed trial is what the running one turns out to link to.
    redemptions.push({
      userId: 'u-redeemer', workspaceId: 'ws-redeemer', status: 'converted',
      cardFingerprint: 'fp_shared', createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    })
    // Both accounts logged in from the same address after signing up.
    sightings.push({ userId: 'u-linked', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })
    sightings.push({ userId: 'u-redeemer', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })

    const notified: string[] = []
    const sweep = await trial.endLinkedTrials({
      stripe,
      dryRun: false,
      notify: ({ workspaceId }) => { notified.push(workspaceId) },
    })

    expect(sweep.scanned).toBe(2)
    expect(sweep.ended).toBe(1)
    expect(cancelled).toEqual(['sub_linked'])
    expect(redemptions.find((r) => r.workspaceId === 'ws-linked')!.status).toBe('blocked_linked_identity')
    expect(redemptions.find((r) => r.workspaceId === 'ws-linked')!.linkEvidence).toMatchObject({ strong: ['shared_ip'] })
    expect(redemptions.find((r) => r.workspaceId === 'ws-clean')!.status).toBe('trialing')
    expect(notified).toEqual(['ws-linked'])
  })

  test('a dry run writes nothing (AC8)', async () => {
    users.push({ id: 'u-linked', email: 'a@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    users.push({ id: 'u-redeemer', email: 'b@gmail.com', name: 'Vadim Chudin', emailVerified: true })
    redemptions.push({
      userId: 'u-linked', workspaceId: 'ws-linked', status: 'trialing', planId: 'business',
      stripeSubscriptionId: 'sub_linked', createdAt: new Date(Date.now() - 60 * 60 * 1000),
    })
    redemptions.push({
      userId: 'u-redeemer', workspaceId: 'ws-redeemer', status: 'converted',
      createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    })
    sightings.push({ userId: 'u-linked', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })
    sightings.push({ userId: 'u-redeemer', ipPrefix: LOGIN_IP, deviceId: null, source: 'session', firstSeenAt: new Date() })

    const sweep = await trial.endLinkedTrials({ stripe, dryRun: true })

    expect(sweep.ended).toBe(1)
    expect(cancelled).toEqual([])
    expect(redemptions.find((r) => r.workspaceId === 'ws-linked')!.status).toBe('trialing')
  })
})
