// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-727 acceptance — an Indian visitor is shown (and sold) the ₹99 UPI
 * checkout instead of the card-only trial, and every session records where the
 * buyer was and which CTA sent them.
 *
 * This boots the real cloud `server.ts` on a real SQLite database and calls
 * `server.fetch`, so what is under test is the route wiring: the country header
 * reaching `trialReplacementOffer`, the eligibility check decorating
 * `GET /api/billing/workspace-plan`, and `country` / `entry` landing in the
 * Checkout session's metadata on the intro and the trial branches alike.
 *
 * The trial tables are Postgres-only (`trial_redemptions`,
 * `signup_risk_assessments`), so those two delegates are replaced on the live
 * client; everything else — membership, subscriptions, attribution — is the
 * real database and the real service code.
 *
 * Run: bun test apps/api/src/__tests__/sho727-india-intro-routing.acceptance.test.ts
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (Stripe, billing, intro offers).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

process.env.STRIPE_SECRET_KEY = 'sk_test_sho727'
process.env.BETTER_AUTH_SECRET = 'sho727-acceptance-secret-0123456789abcdef'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3987'
process.env.APP_URL = 'http://127.0.0.1:3987'
delete process.env.SHOGO_AFFILIATES_NATIVE

const db = prisma as any

// ============================================================================
// Stripe stub — every `checkout.sessions.create` is captured
// ============================================================================

type StripeCall = { method: string; args: any[] }
const stripeCalls: StripeCall[] = []

class StripeStub {
  checkout = {
    sessions: {
      create: async (params: any) => {
        stripeCalls.push({ method: 'checkout.sessions.create', args: [params] })
        return { id: 'cs_sho727', url: 'https://checkout.stripe.com/c/pay/cs_sho727', ...params }
      },
      retrieve: async (id: string) => ({ id, payment_status: 'paid' }),
    },
  }
  prices = {
    list: async (params: any) => {
      stripeCalls.push({ method: 'prices.list', args: [params] })
      return { data: [{ id: `price_${params.lookup_keys?.[0] ?? 'unknown'}` }] }
    },
    retrieve: async (id: string) => ({ id, unit_amount: 1600, currency: 'usd' }),
  }
  coupons = { retrieve: async (id: string) => ({ id, valid: true }) }
  customers = {
    retrieve: async (id: string) => ({ id, object: 'customer', invoice_settings: { default_payment_method: null } }),
  }
}

mock.module('stripe', () => ({ default: StripeStub }))

// Only Better Auth's session lookup is stubbed: `x-test-user` names the
// signed-in user, so the real middleware resolves a session principal and every
// membership check runs against the real database.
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

// ============================================================================
// The two Postgres-only trial tables, on the live client
// ============================================================================

const redemptions: Array<{ userId: string; workspaceId: string; status: string }> = []
let signupRiskBand: 'low' | 'high' | null = null

db.trialRedemption = {
  findFirst: async ({ where }: any) =>
    redemptions.find((row) =>
      (where.OR as any[]).some((clause) =>
        clause.workspaceId ? row.workspaceId === clause.workspaceId : row.userId === clause.userId,
      ) && where.status?.not !== row.status,
    ) ?? null,
  findMany: async () => [],
}
db.signupRiskAssessment = {
  findUnique: async () => (signupRiskBand ? { band: signupRiskBand, decision: 'ok', detail: null } : null),
  findFirst: async () => null,
  findMany: async () => [],
  count: async () => 0,
}

// The checkout re-score counts `User.emailCanonical`, a Postgres-only column.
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

// ============================================================================
// Fixtures
// ============================================================================

const BASE = 'http://127.0.0.1:3987'

async function buyer() {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: { name: `buyer-${suffix}`, email: `buyer-${suffix}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: `Buyer ${suffix}`, slug: `buyer-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner', projectId: null } })
  return { user, workspace }
}

function request(userId: string, path: string, init: RequestInit & { country?: string | null } = {}) {
  const { country, ...rest } = init
  return new Request(`${BASE}${path}`, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      'x-test-user': userId,
      ...(country ? { 'cf-ipcountry': country } : {}),
      ...(init.headers ?? {}),
    },
  })
}

async function get(userId: string, path: string, country?: string | null) {
  const res = await server.fetch(request(userId, path, { country }))
  return { res, json: await res.json().catch(() => ({})) }
}

async function post(userId: string, path: string, body: unknown, country?: string | null) {
  const res = await server.fetch(
    request(userId, path, { method: 'POST', body: JSON.stringify(body), country }),
  )
  return { res, json: await res.json().catch(() => ({})) }
}

function lastSession(): any {
  const calls = stripeCalls.filter((call) => call.method === 'checkout.sessions.create')
  expect(calls.length).toBeGreaterThan(0)
  return calls[calls.length - 1]!.args[0]
}

beforeEach(() => {
  stripeCalls.length = 0
  redemptions.length = 0
  signupRiskBand = null
})

afterAll(async () => {
  await db.$disconnect?.()
})

// ============================================================================
// AC — workspace-plan publishes the trial's replacement, and only in India
// ============================================================================

describe('SHO-727 /api/billing/workspace-plan publishes introOffer', () => {
  test('an Indian visitor is told the ₹99 offer, priced by the server', async () => {
    const { user, workspace } = await buyer()

    const { res, json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`, 'IN')

    expect(res.status).toBe(200)
    expect(json.introOffer).toMatchObject({
      key: 'india_intro',
      plan: 'basic',
      currency: 'INR',
      amount: 99,
      renewalAmount: 699,
      months: 1,
      eligible: true,
      ineligibleReason: null,
    })
    expect(json.introOffer.disclosure).toContain('₹99')
    expect(json.introOffer.disclosure).toContain('no free trial')
  })

  test('a US visitor gets no offer — the trial stays what the CTAs read', async () => {
    const { user, workspace } = await buyer()

    const { json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`, 'US')

    expect(json.introOffer).toBeNull()
    expect(typeof json.trialEligible).toBe('boolean')
  })

  test('no country header (desktop, a stripping proxy) is not enough to route a buyer', async () => {
    const { user, workspace } = await buyer()

    const { json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`)

    expect(json.introOffer).toBeNull()
  })

  test('a carried India offer survives a missing country header', async () => {
    const { user, workspace } = await buyer()
    await db.user.update({
      where: { id: user.id },
      data: { signupIntent: JSON.stringify({ plan: 'basic', offer: 'india_intro' }) },
    })

    const { json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`)

    expect(json.introOffer).toMatchObject({
      key: 'india_intro',
      currency: 'INR',
      amount: 99,
      renewalAmount: 699,
    })
  })

  test('an Indian buyer who already subscribed is told why, not sold it', async () => {
    const { user, workspace } = await buyer()
    await db.subscription.create({
      data: {
        workspaceId: workspace.id,
        stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
        stripeCustomerId: 'cus_sho727',
        planId: 'basic',
        status: 'active',
        billingInterval: 'monthly',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600_000),
      },
    })

    const { json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`, 'IN')

    expect(json.introOffer).toMatchObject({
      key: 'india_intro',
      eligible: false,
      ineligibleReason: 'existing_subscription',
    })
  })

  test('a high-risk Indian signup is refused the offer (the same rule trials use)', async () => {
    const { user, workspace } = await buyer()
    signupRiskBand = 'high'

    const { json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`, 'IN')

    expect(json.introOffer).toMatchObject({ eligible: false, ineligibleReason: 'risk_review' })
  })
})

// ============================================================================
// AC — the session records the country and the CTA that opened it
// ============================================================================

describe('SHO-727 /api/billing/checkout records country + entry', () => {
  test('the intro checkout carries country, entry and the offer', async () => {
    const { user, workspace } = await buyer()

    const { res } = await post(
      user.id,
      '/api/billing/checkout',
      {
        workspaceId: workspace.id,
        planId: 'basic',
        billingInterval: 'monthly',
        seats: 1,
        offer: 'india_intro',
        entry: 'chat_usage_notice',
      },
      'IN',
    )

    expect(res.status).toBe(200)
    const params = lastSession()
    expect(params.metadata).toMatchObject({
      offer: 'india_intro',
      currency: 'inr',
      country: 'IN',
      entry: 'chat_usage_notice',
    })
    // The subscription carries the same attribution, so the report can join it.
    expect(params.subscription_data.metadata).toMatchObject({ country: 'IN', entry: 'chat_usage_notice' })
  })

  test('a trial checkout records them too — the baseline is counted the same way', async () => {
    const { user, workspace } = await buyer()

    const { res } = await post(
      user.id,
      '/api/billing/checkout',
      {
        workspaceId: workspace.id,
        planId: 'basic',
        billingInterval: 'monthly',
        seats: 1,
        trial: true,
        entry: 'billing_basic',
      },
      'IN',
    )

    expect(res.status).toBe(200)
    const params = lastSession()
    expect(params.metadata).toMatchObject({ country: 'IN', entry: 'billing_basic' })
    expect(params.metadata.offer).toBeUndefined()
  })

  test('an entry point this server does not know is dropped, not trusted', async () => {
    const { user, workspace } = await buyer()

    const { res } = await post(
      user.id,
      '/api/billing/checkout',
      {
        workspaceId: workspace.id,
        planId: 'basic',
        billingInterval: 'monthly',
        seats: 1,
        trial: true,
        entry: 'made_up_cta',
      },
      'IN',
    )

    expect(res.status).toBe(200)
    expect(lastSession().metadata.entry).toBeUndefined()
  })

  test('no country header leaves country off the session rather than guessing one', async () => {
    const { user, workspace } = await buyer()

    const { res } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'basic',
      billingInterval: 'monthly',
      seats: 1,
      trial: true,
      entry: 'billing_basic',
    })

    expect(res.status).toBe(200)
    const params = lastSession()
    expect(params.metadata.country).toBeUndefined()
    expect(params.metadata.entry).toBe('billing_basic')
  })

  test('a carried India offer prevents a missing country header from falling back to the USD trial', async () => {
    const { user, workspace } = await buyer()
    await db.user.update({
      where: { id: user.id },
      data: { signupIntent: JSON.stringify({ plan: 'basic', offer: 'india_intro' }) },
    })

    const { res, json } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'basic',
      billingInterval: 'monthly',
      seats: 1,
      trial: true,
      entry: 'billing_basic',
    })

    expect(res.status).toBe(200)
    expect(json.offer).toBe('india_intro')
    const params = lastSession()
    expect(params.metadata).toMatchObject({ offer: 'india_intro', currency: 'inr' })
    expect(params.subscription_data.trial_period_days).toBeUndefined()
  })

  test('the India offer is refused outside India rather than sold at the wrong price', async () => {
    const { user, workspace } = await buyer()

    const { res, json } = await post(
      user.id,
      '/api/billing/checkout',
      { workspaceId: workspace.id, planId: 'basic', billingInterval: 'monthly', seats: 1, offer: 'india_intro' },
      'US',
    )

    expect(res.status).toBe(403)
    expect(json.error.code).toBe('offer_not_available_in_country')
    expect(stripeCalls.filter((call) => call.method === 'checkout.sessions.create')).toHaveLength(0)
  })
})
