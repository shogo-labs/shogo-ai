// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-692 QA — the 7-day trial is the server's default on every seat-plan
 * checkout.
 *
 * Before this card a checkout was a trial only when the client sent
 * `trial: true`, so New workspace, `?checkout=` links and every older build
 * opened a paid session for an account that was still eligible. This boots the
 * real cloud `server.ts` on a real SQLite database and calls `server.fetch`,
 * so the thing under test is the route wiring itself: the body is parsed into
 * the three-state mode, the mode reaches the builder, and the seat gate refuses
 * only an *explicit* request above the cap.
 *
 * The trial tables are Postgres-only (`trial_redemptions`,
 * `signup_risk_assessments` are not in the desktop schema this harness
 * replays), so those two delegates are replaced on the live client and every
 * other read — membership, subscription, attribution, the workspace row — is
 * the real database. The trial branches themselves (default/requested/declined,
 * the cap, the metadata) are the real `trial.service` code.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho692-trial-by-default.acceptance.test.ts
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (Stripe, billing).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

process.env.STRIPE_SECRET_KEY = 'sk_test_sho692'
process.env.BETTER_AUTH_SECRET = 'sho692-acceptance-secret-0123456789abcdef'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3984'
process.env.APP_URL = 'http://127.0.0.1:3984'
delete process.env.SHOGO_AFFILIATES_NATIVE

const db = prisma as any

// ============================================================================
// Stripe stub — every `checkout.sessions.create` is captured
// ============================================================================

type StripeCall = { method: string; args: any[] }
const stripeCalls: StripeCall[] = []

/** The last session the routes created, replayed by `verify-checkout`. */
let createdSession: any = null

class StripeStub {
  checkout = {
    sessions: {
      create: async (params: any) => {
        stripeCalls.push({ method: 'checkout.sessions.create', args: [params] })
        createdSession = { id: 'cs_sho692', payment_status: 'paid', ...params }
        return { id: 'cs_sho692', url: 'https://checkout.stripe.com/c/pay/cs_sho692' }
      },
      retrieve: async (id: string) => ({ ...createdSession, id }),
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

// `createPaidWorkspace` stamps `homeRegion`, which is Postgres-only: the same
// workspace and owner rows, without the column this suite is not about.
const realWorkspaceService = await import('../services/workspace.service')
mock.module('../services/workspace.service', () => ({
  ...realWorkspaceService,
  createPaidWorkspace: async (userId: string, workspaceName: string) => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const workspace = await db.workspace.create({
      data: { name: workspaceName, slug: `paid-${suffix}`, kind: 'team' },
    })
    const member = await db.member.create({
      data: { userId, workspaceId: workspace.id, role: 'owner', isBillingAdmin: true, projectId: null },
    })
    return {
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      member: { id: member.id, userId: member.userId, role: member.role, workspaceId: member.workspaceId },
    }
  },
}))

// ============================================================================
// The two Postgres-only trial tables, on the live client
// ============================================================================

/** Every redemption that exists for the buyer (none by default). */
const redemptions: Array<{ userId: string; workspaceId: string; status: string }> = []
/** The signup risk band the eligibility check reads. */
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
  findUnique: async () => (
    signupRiskBand ? { band: signupRiskBand, ipPrefix: null, deviceId: null, signals: null } : null
  ),
  findFirst: async () => null,
  findMany: async () => [],
  count: async () => 0,
}

// The checkout re-score counts `User.emailCanonical`, a Postgres-only column:
// on this schema the count is a validation error, and a trial refusal is not
// what this suite is testing. Every other `user` call is the real delegate.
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
const { TRIAL_MAX_SEATS } = await import('../config/usage-plans')

// ============================================================================
// Fixtures
// ============================================================================

const BASE = 'http://127.0.0.1:3984'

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

function asUser(userId: string, path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-test-user': userId,
      ...(init.headers ?? {}),
    },
  })
}

async function post(userId: string, path: string, body: unknown) {
  const res = await server.fetch(asUser(userId, path, { method: 'POST', body: JSON.stringify(body) }))
  const json = await res.json().catch(() => ({}))
  return { res, json }
}

async function get(userId: string, path: string) {
  const res = await server.fetch(asUser(userId, path))
  const json = await res.json().catch(() => ({}))
  return { res, json }
}

/** The params of the last checkout session the routes created. */
function lastSession(): any {
  const calls = stripeCalls.filter((call) => call.method === 'checkout.sessions.create')
  expect(calls.length).toBeGreaterThan(0)
  return calls[calls.length - 1]!.args[0]
}

function sessionsCreated(): number {
  return stripeCalls.filter((call) => call.method === 'checkout.sessions.create').length
}

beforeEach(() => {
  stripeCalls.length = 0
  redemptions.length = 0
  signupRiskBand = null
  createdSession = null
})

afterAll(async () => {
  await db.$disconnect?.()
})

// ============================================================================
// AC1 / AC3 — the seat-plan checkout defaults to a trial, quietly, when eligible
// ============================================================================

describe('SHO-692 /api/billing/checkout starts a trial when the flag is omitted', () => {
  test('an eligible account with no `trial` field lands on a $0 trial that still collects a payment method', async () => {
    const { user, workspace } = await buyer()

    const { res } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
    })

    expect(res.status).toBe(200)
    const params = lastSession()
    expect(params.subscription_data).toMatchObject({ trial_period_days: 7 })
    expect(params.subscription_data.trial_settings).toEqual({
      end_behavior: { missing_payment_method: 'cancel' },
    })
    expect(params.payment_method_collection).toBe('always')
    // SHO-709 §A (Russell approved in #shogo-dev): a trial still collects a
    // payment method and a billing address, but now takes a card or Link and
    // asks for 3DS risk-based instead of forcing it on every card holder.
    expect(params.payment_method_types).toEqual(['card', 'link'])
    expect(params.payment_method_options).toEqual({ card: { request_three_d_secure: 'automatic' } })
    expect(params.billing_address_collection).toBe('required')
    // AC8: the session says the trial came from the default, not a button.
    expect(params.metadata.trialOffer).toBe('default')
  })

  test('an ineligible account gets the paid checkout with 200, not an error', async () => {
    const { user, workspace } = await buyer()
    signupRiskBand = 'high'

    const { res, json } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
    })

    expect(res.status).toBe(200)
    expect(json.error).toBeUndefined()
    const params = lastSession()
    expect(params.subscription_data?.trial_period_days).toBeUndefined()
    expect(params.payment_method_types).toBeUndefined()
    expect(params.metadata.trialOffer).toBe('default')
  })

  test('an explicit `trial: true` still asks for one, and `trial: false` still declines', async () => {
    const asked = await buyer()
    await post(asked.user.id, '/api/billing/checkout', {
      workspaceId: asked.workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
      trial: true,
    })
    expect(lastSession().subscription_data).toMatchObject({ trial_period_days: 7 })
    expect(lastSession().metadata.trialOffer).toBe('requested')

    stripeCalls.length = 0
    const declined = await buyer()
    await post(declined.user.id, '/api/billing/checkout', {
      workspaceId: declined.workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
      trial: false,
    })
    expect(lastSession().subscription_data?.trial_period_days).toBeUndefined()
    expect(lastSession().metadata.trialOffer).toBe('declined')
  })

  test('over the trial seat cap the default is a paid checkout, an explicit request is still a 400', async () => {
    const overCap = TRIAL_MAX_SEATS + 1
    const { user, workspace } = await buyer()

    const paid = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: overCap,
    })
    expect(paid.res.status).toBe(200)
    expect(lastSession().subscription_data?.trial_period_days).toBeUndefined()
    expect(lastSession().line_items[0].quantity).toBe(overCap)
    expect(sessionsCreated()).toBe(1)

    const refused = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: overCap,
      trial: true,
    })
    expect(refused.res.status).toBe(400)
    expect(refused.json.error.code).toBe('trial_seat_limit')
    expect(refused.json.error.maxSeats).toBe(TRIAL_MAX_SEATS)
    // The refusal never reached Stripe.
    expect(sessionsCreated()).toBe(1)
  })
})

// ============================================================================
// AC1 / AC3 — New workspace, same defaults
// ============================================================================

describe('SHO-692 /api/billing/workspace-checkout starts a trial when the flag is omitted', () => {
  test('a new workspace with no `trial` field starts on the 7-day trial', async () => {
    const { user } = await buyer()

    const { res, json } = await post(user.id, '/api/billing/workspace-checkout', {
      workspaceName: `Trial Workspace ${crypto.randomUUID().slice(0, 6)}`,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 3,
    })

    expect(res.status).toBe(200)
    expect(json.workspaceId).toBeTruthy()
    expect(lastSession().subscription_data).toMatchObject({ trial_period_days: 7 })
    // SHO-709 §A: same trial payment rules on the workspace route.
    expect(lastSession().payment_method_types).toEqual(['card', 'link'])
    expect(lastSession().payment_method_options).toEqual({
      card: { request_three_d_secure: 'automatic' },
    })
    expect(lastSession().metadata.trialOffer).toBe('default')
  })

  test('over the cap the default is a paid checkout that still creates the workspace', async () => {
    const { user } = await buyer()

    const { res, json } = await post(user.id, '/api/billing/workspace-checkout', {
      workspaceName: `Paid Workspace ${crypto.randomUUID().slice(0, 6)}`,
      planId: 'business',
      billingInterval: 'monthly',
      seats: TRIAL_MAX_SEATS + 1,
    })

    expect(res.status).toBe(200)
    expect(json.workspaceId).toBeTruthy()
    expect(lastSession().subscription_data?.trial_period_days).toBeUndefined()
  })

  test('an explicit request over the cap is refused before the workspace exists', async () => {
    const { user } = await buyer()
    const before = await db.workspace.count()

    const { res, json } = await post(user.id, '/api/billing/workspace-checkout', {
      workspaceName: `Refused Workspace ${crypto.randomUUID().slice(0, 6)}`,
      planId: 'business',
      billingInterval: 'monthly',
      seats: TRIAL_MAX_SEATS + 1,
      trial: true,
    })

    expect(res.status).toBe(400)
    expect(json.error.code).toBe('trial_seat_limit')
    // No orphan workspace, no Stripe session.
    expect(await db.workspace.count()).toBe(before)
    expect(sessionsCreated()).toBe(0)
  })
})

// ============================================================================
// AC5 — the New workspace label has an answer to follow
// ============================================================================

describe('SHO-692 workspace-plan reports whether a new workspace would trial', () => {
  test('an eligible buyer is told yes, a high-risk one no', async () => {
    const { user, workspace } = await buyer()

    const eligible = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`)
    expect(eligible.res.status).toBe(200)
    expect(eligible.json.newWorkspaceTrialEligible).toBe(true)

    signupRiskBand = 'high'
    const refused = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`)
    expect(refused.res.status).toBe(200)
    expect(refused.json.newWorkspaceTrialEligible).toBe(false)
  })

  test('a trial already used on the account closes a new workspace too', async () => {
    const { user, workspace } = await buyer()
    redemptions.push({ userId: user.id, workspaceId: 'ws-old', status: 'converted' })

    const { json } = await get(user.id, `/api/billing/workspace-plan?workspaceId=${workspace.id}`)
    expect(json.newWorkspaceTrialEligible).toBe(false)
  })
})

// ============================================================================
// AC7 — a default trial is reported as trialing, so the client sends StartTrial
// ============================================================================

describe('SHO-692 a default trial verifies as trialing', () => {
  test('verify-checkout says `trialing: true` once the webhook wrote the subscription', async () => {
    const { user, workspace } = await buyer()

    await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
    })
    expect(lastSession().subscription_data).toMatchObject({ trial_period_days: 7 })

    // The webhook provisions the trial subscription from the same session.
    const now = new Date()
    await db.subscription.create({
      data: {
        workspaceId: workspace.id,
        stripeSubscriptionId: 'sub_trial_692',
        stripeCustomerId: 'cus_692',
        planId: 'business',
        seats: 2,
        status: 'trialing',
        billingInterval: 'monthly',
        currentPeriodStart: now,
        currentPeriodEnd: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
      },
    })
    createdSession.subscription = 'sub_trial_692'
    createdSession.customer = 'cus_692'
    createdSession.amount_total = 0
    createdSession.currency = 'usd'
    createdSession.metadata = lastSession().metadata

    const { res, json } = await post(user.id, '/api/billing/verify-checkout', { sessionId: 'cs_sho692' })

    expect(res.status).toBe(200)
    // `trialing` is what makes the app send StartTrial instead of Purchase.
    expect(json.trialing).toBe(true)
    expect(json.amountPaid).toBe(0)
  })
})

// ============================================================================
// AC2 — a guard that refuses the trial is a quiet paid checkout, never an error
// ============================================================================

describe('SHO-692 a guard that refuses the trial falls back to a paid checkout', () => {
  test('a buyer who already redeemed a trial gets a paid session with 200 and no error', async () => {
    const { user, workspace } = await buyer()
    // The one-trial-per-user guard, which the default now runs on every
    // seat-plan checkout: refusal is a sale, not a 4xx the buyer has to decode.
    redemptions.push({ userId: user.id, workspaceId: 'ws-prior', status: 'converted' })

    const { res, json } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
    })

    expect(res.status).toBe(200)
    expect(json.error).toBeUndefined()
    const params = lastSession()
    expect(params.subscription_data?.trial_period_days).toBeUndefined()
    expect(params.payment_method_collection).toBeUndefined()
    // Still traceable as a default-mode checkout that the guard turned into a sale.
    expect(params.metadata.trialOffer).toBe('default')
  })
})

// ============================================================================
// AC4 — "or pay now" on New workspace is a paid checkout that still creates it
// ============================================================================

describe('SHO-692 workspace-checkout `trial: false` still creates the workspace', () => {
  test('declined trial creates the workspace on a paid session', async () => {
    const { user } = await buyer()

    const { res, json } = await post(user.id, '/api/billing/workspace-checkout', {
      workspaceName: `Pay Now ${crypto.randomUUID().slice(0, 6)}`,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
      trial: false,
    })

    expect(res.status).toBe(200)
    expect(json.workspaceId).toBeTruthy()
    expect(lastSession().subscription_data?.trial_period_days).toBeUndefined()
    expect(lastSession().metadata.trialOffer).toBe('declined')
  })
})
