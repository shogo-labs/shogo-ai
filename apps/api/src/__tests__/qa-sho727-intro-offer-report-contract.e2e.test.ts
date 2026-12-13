// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA e2e (SHO-727) — the readout agrees with what the checkout route wrote.
 *
 * `intro-offer-report.test.ts` proves the maths against hand-built sessions, and
 * the acceptance test proves the route stamps `country` / `entry` / `offer` /
 * `userId`. Neither proves they agree on the same key names and values, which is
 * exactly how a report silently reads zero: the writer stamps `entry`, the
 * reader looks for `entryPoint`. So this test does the whole loop —
 *
 *   real `server.ts` checkout for an Indian visitor  →  the session objects
 *   Stripe would have held  →  the real `introOfferReport`
 *
 * — for both the ₹99 intro and the card trial the report uses as its baseline,
 * and asserts opens, the UPI split, per-entry totals and the baseline land on
 * the same numbers the funnel intends.
 *
 * Boot is the same shape as `sho727-india-intro-routing.acceptance.test.ts`:
 * real SQLite, real route wiring, Stripe and Better Auth stubbed, and only the
 * two Postgres-only trial tables patched onto the live client.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho727-intro-offer-report-contract.e2e.test.ts
 */
import { afterAll, beforeEach, describe, expect, test, mock } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

process.env.STRIPE_SECRET_KEY = 'sk_test_qa727'
process.env.BETTER_AUTH_SECRET = 'qa727-report-contract-secret-0123456789ab'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3988'
process.env.APP_URL = 'http://127.0.0.1:3988'
delete process.env.SHOGO_AFFILIATES_NATIVE

const db = prisma as any

// ============================================================================
// Stripe stub — sessions created by the real route, kept in list order
// ============================================================================

/** Every session the route asked Stripe to create, as Stripe would hand it back. */
const created: any[] = []
const intents = new Map<string, any>()

class StripeStub {
  checkout = {
    sessions: {
      create: async (params: any) => {
        const session = {
          id: `cs_qa727_${created.length + 1}`,
          url: `https://checkout.stripe.com/c/pay/cs_qa727_${created.length + 1}`,
          created: Math.floor(Date.now() / 1000),
          status: 'open',
          payment_status: 'unpaid',
          ...params,
        }
        created.push(session)
        return session
      },
      retrieve: async (id: string) => ({ id, payment_status: 'paid' }),
      // The report's only read: what Stripe holds for the window.
      list: async (params: { created?: { gte?: number; lt?: number } }) => ({
        data: created.filter((session) => {
          const gte = params.created?.gte ?? 0
          const lt = params.created?.lt ?? Number.MAX_SAFE_INTEGER
          return session.created >= gte && session.created < lt
        }),
        has_more: false,
      }),
    },
  }
  prices = {
    list: async (params: any) => ({ data: [{ id: `price_${params.lookup_keys?.[0] ?? 'unknown'}` }] }),
    retrieve: async (id: string) => ({ id, unit_amount: 1600, currency: 'usd' }),
  }
  coupons = { retrieve: async (id: string) => ({ id, valid: true }) }
  customers = {
    retrieve: async (id: string) => ({ id, object: 'customer', invoice_settings: { default_payment_method: null } }),
  }
  paymentIntents = {
    // `latest_charge.payment_method_details.type` is where Stripe names the
    // method; the report reads it two hops from the session.
    retrieve: async (id: string) => intents.get(id) ?? { id, latest_charge: null },
  }
}

mock.module('stripe', () => ({ default: StripeStub }))

mock.module('../auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get('x-test-user')
        if (!id) return null
        return { user: { id, email: `${id}@example.com`, name: id }, session: { id: `s-${id}` } }
      },
    },
    handler: () => new Response('not found', { status: 404 }),
  },
  parseCookieHeader: (header: string, name: string) => {
    if (!header) return null
    for (const part of header.split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0) continue
      if (part.slice(0, eq).trim() !== name) continue
      return decodeURIComponent(part.slice(eq + 1).trim())
    }
    return null
  },
}))

db.trialRedemption = {
  findFirst: async () => null,
  findMany: async () => [],
}
db.signupRiskAssessment = {
  findUnique: async () => null,
  findFirst: async () => null,
  findMany: async () => [],
  count: async () => 0,
}

const userDelegate = db.user
Object.defineProperty(db, 'user', {
  configurable: true,
  value: new Proxy(userDelegate, {
    get(target: any, prop: string | symbol) {
      const value = target[prop]
      if (prop === 'count') return async () => 0
      return typeof value === 'function' ? value.bind(target) : value
    },
  }),
})

const server = (await import('../server')).default as any
const { introOfferReport } = await import('../services/intro-offer-report.service')

// ============================================================================
// Fixtures
// ============================================================================

const BASE = 'http://127.0.0.1:3988'

async function buyer() {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: { name: `qa-buyer-${suffix}`, email: `qa-buyer-${suffix}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: `QA Buyer ${suffix}`, slug: `qa-buyer-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner', projectId: null } })
  return { user, workspace }
}

async function checkout(userId: string, body: Record<string, unknown>, country: string | null) {
  const res = await server.fetch(
    new Request(`${BASE}/api/billing/checkout`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        'x-test-user': userId,
        ...(country ? { 'cf-ipcountry': country } : {}),
      },
    }),
  )
  const json = await res.json().catch(() => ({}))
  return { res, json }
}

/** The window the report is asked for: a day either side of "now". */
function surroundingWindow() {
  const now = Date.now()
  return { from: new Date(now - 24 * 60 * 60 * 1000), to: new Date(now + 24 * 60 * 60 * 1000) }
}

beforeEach(() => {
  created.length = 0
  intents.clear()
})

afterAll(async () => {
  await db.$disconnect?.()
})

// ============================================================================
// AC — opens, paid, UPI share, per-entry totals and the baseline all read back
// ============================================================================

describe('SHO-727 report reads what the checkout route wrote', () => {
  test('an Indian intro funnel: two opens, one UPI payment, counted by entry point', async () => {
    const { user, workspace } = await buyer()

    // Open 1 — the chat usage notice's button.
    const first = await checkout(
      user.id,
      { workspaceId: workspace.id, planId: 'basic', billingInterval: 'monthly', seats: 1, offer: 'india_intro', entry: 'chat_usage_notice' },
      'IN',
    )
    expect(first.res.status).toBe(200)

    // Open 2 — the sidebar tile. Stood up by the same route, then completed the
    // way Stripe completes it: the session paid, via UPI.
    const second = await checkout(
      user.id,
      { workspaceId: workspace.id, planId: 'basic', billingInterval: 'monthly', seats: 1, offer: 'india_intro', entry: 'sidebar' },
      'IN',
    )
    expect(second.res.status).toBe(200)
    const paidSession = created[created.length - 1]
    intents.set('pi_qa727_upi', {
      id: 'pi_qa727_upi',
      latest_charge: { payment_method_details: { type: 'upi' } },
    })
    paidSession.status = 'complete'
    paidSession.payment_status = 'paid'
    paidSession.payment_intent = 'pi_qa727_upi'

    const report = await introOfferReport({
      stripe: new StripeStub() as any,
      prisma: db,
      offer: 'india_intro',
      country: 'IN',
      ...surroundingWindow(),
    })

    expect(report.totals).toEqual({ opened: 2, openedUsers: 1, paid: 1, paidBy: { upi: 1, card: 0, other: 0 } })
    expect(report.byEntry.chat_usage_notice).toEqual({ opened: 1, paid: 0 })
    expect(report.byEntry.sidebar).toEqual({ opened: 1, paid: 1 })
    // The writer's `currency` and the buyer's country are on the session too, so
    // the readout can tell an INR sale from a dollar one.
    expect(paidSession.metadata).toMatchObject({ offer: 'india_intro', currency: 'inr', country: 'IN', entry: 'sidebar' })
    expect(report.daily.reduce((sum, row) => sum + row.opened, 0)).toBe(2)
  })

  test('the card trial before the window is the baseline, joined by the country the route stamped', async () => {
    const { user, workspace } = await buyer()

    const trial = await checkout(
      user.id,
      { workspaceId: workspace.id, planId: 'basic', billingInterval: 'monthly', seats: 1, trial: true, entry: 'billing_basic' },
      'IN',
    )
    expect(trial.res.status).toBe(200)
    // It started the trial, and no free trial can be a paid session.
    const trialSession = created[created.length - 1]
    expect(trialSession.metadata).toMatchObject({ trial: 'true', country: 'IN', entry: 'billing_basic' })
    trialSession.status = 'complete'

    // The baseline window sits immediately before the report's, so ask for a
    // window that starts after the trial: the trial then counts as baseline,
    // never as an open of the offer.
    const now = Date.now()
    const window = {
      from: new Date(now + 60_000),
      to: new Date(now + 60_000 + 24 * 60 * 60 * 1000),
    }

    const report = await introOfferReport({
      stripe: new StripeStub() as any,
      prisma: db,
      offer: 'india_intro',
      country: 'IN',
      ...window,
    })

    expect(report.totals.opened).toBe(0)
    expect(report.baseline).toMatchObject({ opened: 1, trialStarted: 1, paidAfterTrial: 0 })
  })

  test('a US trial is not in the Indian baseline: the readout compares like with like', async () => {
    const { user, workspace } = await buyer()

    await checkout(
      user.id,
      { workspaceId: workspace.id, planId: 'basic', billingInterval: 'monthly', seats: 1, trial: true, entry: 'billing_basic' },
      'US',
    )
    created[created.length - 1].status = 'complete'

    const now = Date.now()
    const report = await introOfferReport({
      stripe: new StripeStub() as any,
      prisma: db,
      offer: 'india_intro',
      country: 'IN',
      from: new Date(now + 60_000),
      to: new Date(now + 60_000 + 24 * 60 * 60 * 1000),
    })

    expect(report.baseline).toMatchObject({ opened: 0, trialStarted: 0, paidAfterTrial: 0 })
  })
})
