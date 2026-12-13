// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
// test-clock: format-only — every date here is an argument to `introOfferReport`
// (`from` / `to`) or an expected `istDay` bucket. The service takes the window as
// two instants and never reads `Date.now()`, so nothing below drifts with the
// wall clock.
/**
 * The India ₹99 readout (SHO-727), against a stubbed Stripe.
 *
 * Proves the numbers the two-week decision is made from:
 *  - opens and distinct openers per IST day,
 *  - paid sessions split into UPI / card / other from the paying charge,
 *  - per entry point (which CTA converts),
 *  - the card-trial baseline over the same length of time before the window,
 *    joined to the signup's country and followed to its first paid invoice.
 *
 * No network: every Stripe call is a stub, and `prisma` is a two-column lookup.
 *
 * Run: bun test apps/api/src/__tests__/intro-offer-report.test.ts
 */
import { describe, expect, test } from 'bun:test'
import {
  introOfferReport,
  istDay,
  istDayStart,
  istDayWindow,
  type IntroOfferReportStripe,
} from '../services/intro-offer-report.service'

const DAY = 86_400
/** 2026-12-01T00:00:00Z, a round instant to count from. */
const T0 = Date.UTC(2026, 11, 1) / 1000

type Session = Record<string, any>

function stripeWith(params: {
  sessions: Session[]
  intents?: Record<string, any>
  invoices?: Record<string, any>
  invoiceList?: Record<string, any[]>
}): { stripe: IntroOfferReportStripe; calls: string[] } {
  const calls: string[] = []
  const stripe: IntroOfferReportStripe = {
    checkout: {
      sessions: {
        list: async (p: any) => {
          calls.push('sessions.list')
          const created = p.created as { gte: number; lt: number }
          const after = p.starting_after as string | undefined
          let rows = params.sessions.filter((s) => s.created >= created.gte && s.created < created.lt)
          if (after) rows = rows.slice(rows.findIndex((s) => s.id === after) + 1)
          const limit = p.limit as number
          const data = rows.slice(0, limit)
          return { data, has_more: rows.length > data.length }
        },
      },
    },
    paymentIntents: {
      retrieve: async (id: string) => {
        calls.push(`paymentIntents.retrieve:${id}`)
        return params.intents?.[id] ?? null
      },
    },
    invoices: {
      retrieve: async (id: string) => {
        calls.push(`invoices.retrieve:${id}`)
        return params.invoices?.[id] ?? null
      },
      list: async (p: any) => {
        calls.push(`invoices.list:${p.subscription}`)
        return { data: params.invoiceList?.[p.subscription] ?? [] }
      },
    },
    subscriptions: {
      retrieve: async (id: string) => {
        calls.push(`subscriptions.retrieve:${id}`)
        return null
      },
    },
  }
  return { stripe, calls }
}

const attribution = (rows: Array<{ userId: string; country: string | null }>) => ({
  signupAttribution: {
    findMany: async (args: any) =>
      rows.filter((row) => args.where.userId.in.includes(row.userId)),
  },
})

const window = { from: new Date((T0 + 10 * DAY) * 1000), to: new Date((T0 + 12 * DAY) * 1000) }

describe('IST day bucketing', () => {
  test('a day starts at 00:00 IST, which is 18:30 UTC the day before', () => {
    expect(istDayStart('2026-12-15').toISOString()).toBe('2026-12-14T18:30:00.000Z')
  })

  test('a session at 22:00 UTC is still "today" in IST', () => {
    // 2026-12-14T22:00Z = 2026-12-15T03:30 IST.
    expect(istDay(Date.UTC(2026, 11, 14, 22) / 1000)).toBe('2026-12-15')
  })

  test('the window covers both named days, inclusive', () => {
    const { from, to } = istDayWindow('2026-12-13', '2026-12-14')
    expect(from.toISOString()).toBe('2026-12-12T18:30:00.000Z')
    expect(to.toISOString()).toBe('2026-12-14T18:30:00.000Z')
  })

  test('a backwards window is an error, not an empty report', () => {
    expect(() => istDayWindow('2026-12-14', '2026-12-13')).toThrow()
    expect(() => istDayStart('nope')).toThrow()
  })
})

describe('introOfferReport', () => {
  test('opens, distinct openers, paid and the UPI/card split per IST day', async () => {
    const { stripe } = stripeWith({
      sessions: [
        // Two sessions, one person, same IST day, one paid with UPI.
        { id: 'cs_1', created: T0 + 10 * DAY, status: 'complete', payment_status: 'paid', payment_intent: 'pi_upi', subscription: 'sub_1', metadata: { offer: 'india_intro', userId: 'u1', entry: 'billing_basic' } },
        { id: 'cs_2', created: T0 + 10 * DAY + 600, status: 'open', payment_status: 'unpaid', subscription: 'sub_2', metadata: { offer: 'india_intro', userId: 'u1', entry: 'sidebar' } },
        // Next IST day: one paid with a card, one abandoned.
        { id: 'cs_3', created: T0 + 11 * DAY, status: 'complete', payment_status: 'paid', payment_intent: 'pi_card', subscription: 'sub_3', metadata: { offer: 'india_intro', userId: 'u2', entry: 'chat_usage_notice' } },
        { id: 'cs_4', created: T0 + 11 * DAY + 60, status: 'expired', payment_status: 'unpaid', subscription: 'sub_4', metadata: { offer: 'india_intro', userId: 'u3' } },
        // A different offer's session is not ours.
        { id: 'cs_5', created: T0 + 10 * DAY, status: 'complete', payment_status: 'paid', metadata: { offer: 'basic_intro', userId: 'u4' } },
      ],
      intents: {
        pi_upi: { latest_charge: { payment_method_details: { type: 'upi' } } },
        pi_card: { latest_charge: { payment_method_details: { type: 'card' } } },
      },
    })

    const report = await introOfferReport({
      stripe,
      prisma: attribution([]),
      offer: 'india_intro',
      country: 'IN',
      ...window,
    })

    expect(report.totals).toEqual({ opened: 4, openedUsers: 3, paid: 2, paidBy: { upi: 1, card: 1, other: 0 } })
    expect(report.daily).toHaveLength(2)
    expect(report.daily[0]).toMatchObject({ day: '2026-12-11', opened: 2, openedUsers: 1, paid: 1 })
    expect(report.daily[0].paidBy).toEqual({ upi: 1, card: 0, other: 0 })
    expect(report.daily[1]).toMatchObject({ day: '2026-12-12', opened: 2, openedUsers: 2, paid: 1 })
    expect(report.daily[1].paidBy).toEqual({ upi: 0, card: 1, other: 0 })
    // Which CTA converts: the sidebar opened one and paid none.
    expect(report.byEntry).toEqual({
      billing_basic: { opened: 1, paid: 1 },
      sidebar: { opened: 1, paid: 0 },
      chat_usage_notice: { opened: 1, paid: 1 },
      unknown: { opened: 1, paid: 0 },
    })
  })

  test('a subscription session with no payment_intent is read through its invoice', async () => {
    const { stripe, calls } = stripeWith({
      sessions: [
        { id: 'cs_1', created: T0 + 10 * DAY, status: 'complete', payment_status: 'paid', invoice: 'in_1', subscription: 'sub_1', metadata: { offer: 'india_intro', userId: 'u1', entry: 'billing_basic' } },
      ],
      invoices: {
        in_1: { payments: { data: [{ payment: { payment_intent: 'pi_upi_2' } }] } },
      },
      intents: { pi_upi_2: { latest_charge: { payment_method_details: { type: 'upi' } } } },
    })

    const report = await introOfferReport({ stripe, prisma: attribution([]), offer: 'india_intro', country: 'IN', ...window })

    expect(report.totals.paidBy).toEqual({ upi: 1, card: 0, other: 0 })
    expect(calls).toContain('invoices.retrieve:in_1')
  })

  test('a payment whose method cannot be resolved counts as other, never as a guess', async () => {
    const { stripe } = stripeWith({
      sessions: [
        { id: 'cs_1', created: T0 + 10 * DAY, status: 'complete', payment_status: 'paid', metadata: { offer: 'india_intro', userId: 'u1' } },
      ],
    })

    const report = await introOfferReport({ stripe, prisma: attribution([]), offer: 'india_intro', country: 'IN', ...window })

    expect(report.totals.paidBy).toEqual({ upi: 0, card: 0, other: 1 })
  })

  test('an unpaid-but-complete session is not counted as paid', async () => {
    const { stripe } = stripeWith({
      sessions: [
        // A subscription whose first invoice is $0 still reads `no_payment_required`.
        { id: 'cs_1', created: T0 + 10 * DAY, status: 'complete', payment_status: 'no_payment_required', metadata: { offer: 'india_intro', userId: 'u1' } },
      ],
    })

    const report = await introOfferReport({ stripe, prisma: attribution([]), offer: 'india_intro', country: 'IN', ...window })

    expect(report.totals).toMatchObject({ opened: 1, paid: 0 })
  })

  test('the baseline is the card trial before the window, joined to the signup country and followed to its first paid invoice', async () => {
    const { stripe } = stripeWith({
      sessions: [
        // Baseline window is the same two days immediately before `from`.
        // An Indian trial that completed and has since paid.
        { id: 't_1', created: T0 + 8 * DAY, status: 'complete', subscription: 'sub_in_paid', metadata: { trial: 'true', userId: 'u_in_1', country: 'IN' } },
        // An Indian trial that completed and has not paid.
        { id: 't_2', created: T0 + 8 * DAY, status: 'complete', subscription: 'sub_in_open', metadata: { trial: 'true', userId: 'u_in_2' } },
        // An Indian trial that never completed.
        { id: 't_3', created: T0 + 9 * DAY, status: 'expired', metadata: { trial: 'true', userId: 'u_in_1' } },
        // A US trial: not the funnel this offer replaced.
        { id: 't_4', created: T0 + 8 * DAY, status: 'complete', subscription: 'sub_us_paid', metadata: { trial: 'true', userId: 'u_us', country: 'US' } },
        // No country on the session: falls back to the signup attribution row.
        { id: 't_5', created: T0 + 9 * DAY, status: 'complete', subscription: 'sub_in_paid', metadata: { trial: 'true', userId: 'u_in_1' } },
        // Older than the baseline window.
        { id: 't_6', created: T0 + 1 * DAY, status: 'complete', metadata: { trial: 'true', userId: 'u_in_1', country: 'IN' } },
        // In the report window, not the baseline.
        { id: 'o_1', created: T0 + 10 * DAY, status: 'complete', payment_status: 'paid', metadata: { offer: 'india_intro', userId: 'u_in_1' } },
      ],
      invoiceList: {
        // Trial started T0+8d, first real charge three days later — inside the
        // report window, so it is known by `to`.
        sub_in_paid: [
          { amount_paid: 0, created: T0 + 8 * DAY },
          { amount_paid: 69_900, created: T0 + 11 * DAY, status_transitions: { paid_at: T0 + 11 * DAY } },
        ],
        sub_in_open: [{ amount_paid: 0, created: T0 + 8 * DAY }],
        // Paid only after the window ended: not known by `to`.
        sub_us_paid: [{ amount_paid: 800, created: T0 + 40 * DAY, status_transitions: { paid_at: T0 + 40 * DAY } }],
      },
    })

    const report = await introOfferReport({
      stripe,
      prisma: attribution([
        { userId: 'u_in_1', country: 'IN' },
        { userId: 'u_in_2', country: 'in' },
        { userId: 'u_us', country: 'US' },
      ]),
      offer: 'india_intro',
      country: 'in',
      ...window,
    })

    // Four Indian trials opened in the baseline window (t_1, t_2, t_3, t_5);
    // t_3 never completed so it is not a started trial, t_4 is a US trial and
    // t_6 is outside the window. t_1 and t_5 share one subscription, which has
    // paid since, so they count as one conversion.
    expect(report.baseline).toMatchObject({ opened: 4, trialStarted: 3, paidAfterTrial: 1 })
    expect(report.baseline.from.toISOString()).toBe(new Date((T0 + 8 * DAY) * 1000).toISOString())
    expect(report.window.country).toBe('IN')
  })

  test('with no attribution rows at all, sessions without a country are not counted', async () => {
    const { stripe } = stripeWith({
      sessions: [
        { id: 't_1', created: T0 + 8 * DAY, status: 'complete', metadata: { trial: 'true', userId: 'u_unknown' } },
      ],
    })

    const report = await introOfferReport({ stripe, prisma: attribution([]), offer: 'india_intro', country: 'IN', ...window })

    expect(report.baseline).toMatchObject({ opened: 0, trialStarted: 0, paidAfterTrial: 0 })
  })

  test('an empty window is a report of zeros, not a failure', async () => {
    const { stripe } = stripeWith({ sessions: [] })

    const report = await introOfferReport({ stripe, prisma: attribution([]), offer: 'india_intro', country: 'IN', ...window })

    expect(report.totals).toEqual({ opened: 0, openedUsers: 0, paid: 0, paidBy: { upi: 0, card: 0, other: 0 } })
    expect(report.daily).toEqual([])
    expect(report.byEntry).toEqual({})
    expect(report.baseline).toMatchObject({ opened: 0, trialStarted: 0, paidAfterTrial: 0 })
  })
})
