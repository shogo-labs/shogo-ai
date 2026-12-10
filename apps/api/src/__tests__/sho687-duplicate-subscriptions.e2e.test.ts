// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-687 — one workspace never pays for two plans.
 *
 * The bug: a second completed Checkout used to overwrite the workspace's
 * `stripeSubscriptionId` while the first subscription kept charging the card
 * (`9873c02d`: Basic annual + Business monthly, 15 hours apart, different
 * customers, both live). SHO-451 stopped a *new session* being created, but a
 * session opened before the first one was paid — two tabs, a slow webhook, or
 * Stripe's own abandoned-checkout recovery link — still completed a second one.
 *
 * This suite boots the real cloud `server.ts` on a real SQLite database and
 * delivers genuinely signed Stripe events at `/api/webhooks/stripe`; only the
 * Stripe API itself is stubbed, and it records every call so "exactly one
 * refund" is provable rather than inferred.
 *
 * Covered:
 *  - AC1 complete A, then B for one workspace: the row ends on B, A is
 *    cancelled, exactly one refund equal to the unused share of A's invoice,
 *    one owner email, and replaying both events changes nothing;
 *  - AC2 a late `customer.subscription.updated` for A (still live in Stripe)
 *    leaves the row on B;
 *  - AC4 checkout reuses the workspace's existing customer (`customer: cus_X`,
 *    no `customer_email`/`customer_creation`) for the seat plan and the Solo
 *    Founder offer, and a workspace with no prior sub still sends the email;
 *  - AC5 the 409 guard fires for `paused`, `unpaid` and `incomplete`, which the
 *    row cannot hold, by asking Stripe.
 *
 * Run: bun test apps/api/src/__tests__/sho687-duplicate-subscriptions.e2e.test.ts
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (Stripe, billing).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

const WEBHOOK_SECRET = 'whsec_sho687_e2e'
process.env.STRIPE_SECRET_KEY = 'sk_test_sho687'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.BETTER_AUTH_SECRET = 'sho687-e2e-secret-0123456789abcdef0123'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3997'
process.env.APP_URL = 'http://127.0.0.1:3997'
delete process.env.SHOGO_AFFILIATES_NATIVE
delete process.env.META_CAPI_ACCESS_TOKEN
delete process.env.COMETLY_API_KEY

// ============================================================================
// Email capture — the owner notice is part of AC1 ("sent once")
// ============================================================================

const realEmail = await import('../services/email.service')
const sentEmails: Array<Record<string, any>> = []

mock.module('../services/email.service', () => ({
  ...realEmail,
  sendDuplicateSubscriptionRefundEmail: async (params: Record<string, any>) => {
    sentEmails.push(params)
    return { success: true }
  },
}))

// The Solo Founder eligibility check reads `signupRiskAssessment` — a model the
// cloud (Postgres) schema has and the SQLite track these tests run on does not.
// Eligibility is not what this suite is about, so it is pinned eligible; the
// offer's session params are asserted in solo-founder-checkout.test.ts.
const realSoloFounder = await import('../services/solo-founder.service')

mock.module('../services/solo-founder.service', () => ({
  ...realSoloFounder,
  checkEligibility: async () => ({ eligible: true }),
}))

// The seat-plan checkout builds its trial fields first, and that reads the
// cloud track's `TrialRedemption`, `SignupRiskAssessment` and
// `AccountNetworkSighting` — none of which exist on the SQLite client this
// suite runs against (they are in the schema-parity allow-list), so the real
// builder throws and the route answers 500. A trial is not what this suite is
// about: every case here is a paid session, so the builder is doubled with a
// paid, trial-free answer that still carries the session metadata the route
// passes in (workspaceId, planId, seats) and the `trialOffer` marker.
const realTrialService = await import('../services/trial.service')

/**
 * What a paid, trial-free checkout returns, keeping the parts the real builder
 * derives without a database: the session metadata the route passed in, the
 * affiliate block, and the `trialOffer` marker.
 */
function paidTrialFields(params: any) {
  const affiliate = params.affiliate ?? {}
  const affiliateData = affiliate.subscription_data
  return {
    metadata: { ...params.metadata, ...(affiliate.metadata ?? {}), trialOffer: params.trialMode },
    ...(affiliateData
      ? {
          subscription_data: {
            ...affiliateData,
            metadata: { ...params.metadata, ...(affiliateData.metadata ?? {}) },
          },
        }
      : {}),
  }
}

mock.module('../services/trial.service', () => ({
  ...realTrialService,
  buildCheckoutTrialFields: async (params: any) => paidTrialFields(params),
}))

// ============================================================================
// Stripe stub — the real SDK for signatures, a recording fake for the API
// ============================================================================

const RealStripe = (await import('stripe')).default as any
const realStripe = new RealStripe('sk_test_sho687')

interface SubFixture {
  id: string
  customer: string
  created: number
  status: string
  planId: string
  interval: 'monthly' | 'annual'
  priceId: string
  seats: number
  periodStart: number
  periodEnd: number
  workspaceId: string | null
}

const subscriptionsById = new Map<string, SubFixture>()
/** Paid invoices keyed by subscription id. */
const paidInvoices = new Map<string, any[]>()
const createdSessions: any[] = []
const cancels: Array<{ id: string; params: any }> = []
const refundCalls: Array<{ params: any; idempotencyKey: string | null }> = []
/** `customers.update` calls — an affiliate tag has to land on the reused customer. */
const customerUpdates: Array<{ id: string; params: any }> = []
/** Stripe dedupes on the idempotency key; so does this. */
const refundsByKey = new Map<string, { id: string }>()

function stripeShape(fixture: SubFixture) {
  return {
    id: fixture.id,
    object: 'subscription',
    status: fixture.status,
    created: fixture.created,
    customer: fixture.customer,
    cancel_at_period_end: false,
    current_period_start: fixture.periodStart,
    current_period_end: fixture.periodEnd,
    metadata: {
      ...(fixture.workspaceId ? { workspaceId: fixture.workspaceId } : {}),
      planId: fixture.planId,
      billingInterval: fixture.interval,
      seats: String(fixture.seats),
    },
    items: {
      data: [
        {
          id: `si_${fixture.id}`,
          quantity: fixture.seats,
          price: { id: fixture.priceId, recurring: { usage_type: 'licensed' } },
        },
      ],
    },
  }
}

class StripeStub {
  webhooks = realStripe.webhooks

  subscriptions = {
    retrieve: async (id: string) => {
      const fixture = subscriptionsById.get(id)
      if (!fixture) throw Object.assign(new Error(`No such subscription: ${id}`), { code: 'resource_missing' })
      return stripeShape(fixture)
    },
    cancel: async (id: string, params: any) => {
      cancels.push({ id, params })
      const fixture = subscriptionsById.get(id)
      if (fixture) fixture.status = 'canceled'
      return fixture ? stripeShape(fixture) : { id, status: 'canceled' }
    },
    list: async (params: any) => ({
      data: [...subscriptionsById.values()]
        .filter((s) => !params?.customer || s.customer === params.customer)
        .map(stripeShape),
    }),
  }

  invoices = {
    list: async (params: any) => ({
      data: paidInvoices.get(params?.subscription) ?? [],
    }),
  }

  invoicePayments = {
    list: async (params: any) => ({
      data: [
        {
          id: `inpay_${params?.invoice}`,
          object: 'invoice_payment',
          payment: { type: 'payment_intent', payment_intent: `pi_${params?.invoice}` },
          status: 'paid',
        },
      ],
    }),
  }

  refunds = {
    create: async (params: any, options?: any) => {
      const key = options?.idempotencyKey ?? null
      refundCalls.push({ params, idempotencyKey: key })
      if (key && refundsByKey.has(key)) return refundsByKey.get(key)
      const refund = { id: `re_${refundsByKey.size + 1}` }
      if (key) refundsByKey.set(key, refund)
      return refund
    },
  }

  checkout = {
    sessions: {
      create: async (params: any) => {
        createdSessions.push(params)
        return { id: `cs_${createdSessions.length}`, url: 'https://checkout.stripe.com/c/pay/x' }
      },
    },
  }

  prices = {
    list: async (params: any) => ({ data: [{ id: `price_${(params?.lookup_keys?.[0] ?? 'x').replace(/[^a-z0-9]+/gi, '_')}` }] }),
    retrieve: async (id: string) => ({ id, unit_amount: 1600 }),
  }

  coupons = {
    retrieve: async (id: string) => ({ id, valid: true }),
  }

  customers = {
    update: async (id: string, params: any) => {
      customerUpdates.push({ id, params })
      return { id, ...params }
    },
    retrieve: async (id: string) => ({ id, invoice_settings: { default_payment_method: null } }),
  }
}

mock.module('stripe', () => ({ default: StripeStub }))

// Only Better Auth's session lookup is stubbed: `x-test-user` names the
// signed-in user, so every membership check runs against the real database.
mock.module('../auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get('x-test-user')
        if (!id) return null
        return { user: { id, email: `${id}@example.com`, name: id }, session: { id: `s-${id}` } }
      },
      handler: () => new Response('not found', { status: 404 }),
    },
    handler: () => new Response('not found', { status: 404 }),
  },
  parseCookieHeader: () => null,
}))

const server = (await import('../server')).default as any
const db = prisma as any

// ============================================================================
// Fixtures and helpers
// ============================================================================

const BASE = 'http://127.0.0.1:3997'
const DAY = 24 * 60 * 60
const nowSeconds = () => Math.floor(Date.now() / 1000)
/** Unique per test: the SQLite DB outlives a single `test()`. */
const uid = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`

async function makeWorkspace(over: { subscription?: { status: string; customer: string; subscriptionId: string } } = {}) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const owner = await db.user.create({
    data: { name: `owner-${suffix}`, email: `owner-${suffix}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: `Billing ${suffix}`, slug: `billing-${suffix}`, kind: 'team' },
  })
  await db.member.create({
    data: { userId: owner.id, workspaceId: workspace.id, role: 'owner', projectId: null },
  })
  if (over.subscription) {
    await db.subscription.create({
      data: {
        workspaceId: workspace.id,
        stripeSubscriptionId: over.subscription.subscriptionId,
        stripeCustomerId: over.subscription.customer,
        planId: 'basic',
        seats: 1,
        status: over.subscription.status,
        billingInterval: 'annual',
        currentPeriodStart: new Date((nowSeconds() - DAY) * 1000),
        currentPeriodEnd: new Date((nowSeconds() + 300 * DAY) * 1000),
        cancelAtPeriodEnd: false,
      },
    })
  }
  return { owner, workspace }
}

/** A live subscription in Stripe, optionally with a paid invoice behind it. */
function addSubscription(over: Partial<SubFixture> & { id: string; customer: string; created: number }) {
  const fixture: SubFixture = {
    status: 'active',
    planId: 'business',
    interval: 'monthly',
    priceId: 'price_business_monthly',
    seats: 1,
    periodStart: over.created,
    periodEnd: over.created + 30 * DAY,
    workspaceId: null,
    ...over,
  }
  subscriptionsById.set(fixture.id, fixture)
  return fixture
}

/** A paid invoice for a subscription: `amountPaid` cents over its whole period. */
function addPaidInvoice(subscriptionId: string, amountPaid: number, periodStart: number, periodEnd: number) {
  paidInvoices.set(subscriptionId, [
    {
      id: `in_${subscriptionId}`,
      object: 'invoice',
      amount_paid: amountPaid,
      period_start: periodStart,
      period_end: periodEnd,
      customer: subscriptionsById.get(subscriptionId)?.customer ?? null,
    },
  ])
}

function stripeSignature(payload: string, secret: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')
  return `t=${timestamp},v1=${v1}`
}

function signedEvent(event: Record<string, unknown>) {
  const payload = JSON.stringify(event)
  return new Request(`${BASE}/api/webhooks/stripe`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': stripeSignature(payload, WEBHOOK_SECRET),
    },
    body: payload,
  })
}

async function deliver(event: Record<string, unknown>) {
  const response = await server.fetch(signedEvent(event))
  expect(response.status).toBe(200)
  return response
}

/** A `checkout.session.completed` for `subscriptionId` on a workspace. */
function checkoutCompleted(options: {
  sessionId: string
  subscriptionId: string
  workspaceId: string
  planId?: string
  interval?: 'monthly' | 'annual'
  seats?: number
  /** Reuse a previous event id to replay the same delivery. */
  eventId?: string
}) {
  return {
    id: options.eventId ?? `evt_${options.sessionId}_${crypto.randomUUID().slice(0, 8)}`,
    object: 'event',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: options.sessionId,
        object: 'checkout.session',
        mode: 'subscription',
        created: nowSeconds() - 60,
        subscription: options.subscriptionId,
        customer: subscriptionsById.get(options.subscriptionId)?.customer,
        metadata: {
          workspaceId: options.workspaceId,
          planId: options.planId ?? 'business',
          billingInterval: options.interval ?? 'monthly',
          seats: String(options.seats ?? 1),
        },
      },
    },
  }
}

/**
 * A `customer.subscription.updated` for an existing subscription fixture.
 * `over` overrides the payload only — Stripe's own state is not touched, which
 * is how a redelivered event can describe a subscription that has since been
 * cancelled.
 */
function subscriptionUpdated(subscriptionId: string, over: Record<string, unknown> = {}) {
  const fixture = subscriptionsById.get(subscriptionId)!
  return {
    id: `evt_upd_${subscriptionId}_${crypto.randomUUID().slice(0, 6)}`,
    object: 'event',
    type: 'customer.subscription.updated',
    data: { object: { ...stripeShape(fixture), ...over } },
  }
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

function post(userId: string, path: string, body: unknown) {
  return asUser(userId, path, { method: 'POST', body: JSON.stringify(body) })
}

const rowFor = (workspaceId: string) =>
  db.subscription.findUnique({ where: { workspaceId } })

beforeEach(() => {
  subscriptionsById.clear()
  paidInvoices.clear()
  createdSessions.length = 0
  cancels.length = 0
  refundCalls.length = 0
  customerUpdates.length = 0
  refundsByKey.clear()
  sentEmails.length = 0
})

afterAll(async () => {
  await db.$disconnect?.()
})

// ============================================================================
// AC1 — two completed checkouts: newest wins, older is cancelled + refunded
// ============================================================================

describe('SHO-687 a second completed checkout supersedes the first', () => {
  test('the row ends on the newer sub, the older is cancelled and refunded once, the owner is told once', async () => {
    const { workspace } = await makeWorkspace()
    const now = nowSeconds()
    const olderId = uid('sub_older')
    const newerId = uid('sub_newer')
    // A: Basic annual, three days ago — the older purchase.
    const a = addSubscription({
      id: olderId,
      customer: uid('cus_alpha'),
      created: now - 3 * DAY,
      planId: 'basic',
      interval: 'annual',
      priceId: 'price_basic_annual',
      periodStart: now - 3 * DAY,
      periodEnd: now - 3 * DAY + 365 * DAY,
      workspaceId: workspace.id,
    })
    const invoiceStart = now - 3 * DAY
    const invoiceEnd = invoiceStart + 365 * DAY
    const invoiceAmount = 7800 // $78.00
    addPaidInvoice(a.id, invoiceAmount, invoiceStart, invoiceEnd)
    // B: Business monthly, an hour ago — the person's latest purchase.
    const b = addSubscription({
      id: newerId,
      customer: uid('cus_beta'),
      created: now - 3600,
      planId: 'business',
      interval: 'monthly',
      priceId: 'price_business_monthly',
      periodStart: now - 3600,
      periodEnd: now - 3600 + 30 * DAY,
      workspaceId: workspace.id,
    })

    const eventA = checkoutCompleted({ sessionId: uid('cs_older'), subscriptionId: a.id, workspaceId: workspace.id, planId: 'basic', interval: 'annual' })
    const eventB = checkoutCompleted({ sessionId: uid('cs_newer'), subscriptionId: b.id, workspaceId: workspace.id })

    await deliver(eventA)
    expect((await rowFor(workspace.id)).stripeSubscriptionId).toBe(olderId)

    await deliver(eventB)

    const row = await rowFor(workspace.id)
    expect(row.stripeSubscriptionId).toBe(newerId)
    expect(row.planId).toBe('business')

    // A is cancelled in Stripe, with no proration credit of Stripe's own.
    expect(cancels.map((c) => c.id)).toEqual([olderId])
    expect(cancels[0].params).toEqual({ prorate: false })
    expect(subscriptionsById.get(olderId)!.status).toBe('canceled')

    // Exactly one refund, of the unused share of A's invoice, to its payment.
    expect(refundCalls).toHaveLength(1)
    const refund = refundCalls[0]
    expect(refund.idempotencyKey).toBe(`supersede:${olderId}`)
    expect(refund.params).toMatchObject({ payment_intent: `pi_in_${olderId}`, reason: 'duplicate' })
    const expected = Math.floor((invoiceAmount * (invoiceEnd - nowSeconds())) / (invoiceEnd - invoiceStart))
    // A second of drift between the server and this assertion moves the floor by
    // less than a cent; anything more is the wrong share.
    expect(Math.abs(refund.params.amount - expected)).toBeLessThanOrEqual(1)

    // The owner is told which plan went, exactly once.
    expect(sentEmails).toHaveLength(1)
    expect(sentEmails[0].cancelledPlanName).toBe('Basic')
    expect(sentEmails[0].refundedAmount).toMatch(/^\$\d+\.\d{2}$/)

    // ---- Replaying both events changes nothing ---------------------------
    await deliver({ ...eventA })
    await deliver({ ...eventB })

    expect((await rowFor(workspace.id)).stripeSubscriptionId).toBe(newerId)
    expect(refundsByKey.size).toBe(1)
    expect(sentEmails).toHaveLength(1)
  })

  // AC2 — a late renewal for the loser must not flip the row back, and a stale
  // *redelivery* of an event for the loser must not retire it twice.
  test('a late subscription.updated for the superseded sub leaves the row on the winner', async () => {
    const { workspace } = await makeWorkspace()
    const now = nowSeconds()
    const olderId = uid('sub_older')
    const newerId = uid('sub_newer')
    const a = addSubscription({
      id: olderId,
      customer: uid('cus_alpha'),
      created: now - 3 * DAY,
      planId: 'basic',
      interval: 'annual',
      priceId: 'price_basic_annual',
      periodStart: now - 3 * DAY,
      periodEnd: now + 362 * DAY,
      workspaceId: workspace.id,
    })
    addPaidInvoice(a.id, 7800, now - 3 * DAY, now + 362 * DAY)
    const b = addSubscription({
      id: newerId,
      customer: uid('cus_beta'),
      created: now - 3600,
      periodStart: now - 3600,
      periodEnd: now + 30 * DAY,
      workspaceId: workspace.id,
    })

    await deliver(checkoutCompleted({ sessionId: uid('cs_older'), subscriptionId: a.id, workspaceId: workspace.id, planId: 'basic', interval: 'annual' }))
    await deliver(checkoutCompleted({ sessionId: uid('cs_newer'), subscriptionId: b.id, workspaceId: workspace.id }))
    expect((await rowFor(workspace.id)).stripeSubscriptionId).toBe(newerId)

    // A stale redelivery: Stripe cancelled A when B arrived, but this event was
    // generated before that, so its payload still says `active`. The row must
    // not follow the older subscription, and the retirement must not happen a
    // second time — no second cancel, no second refund attempt (the idempotency
    // key only lives 24 h), and no second "we cancelled your plan" email
    // (QA round 1, F2).
    await deliver(subscriptionUpdated(olderId, { status: 'active' }))

    expect((await rowFor(workspace.id)).stripeSubscriptionId).toBe(newerId)
    expect((await rowFor(workspace.id)).planId).toBe('business')
    expect(cancels.map((c) => c.id)).toEqual([olderId])
    expect(refundCalls).toHaveLength(1)
    expect(refundsByKey.size).toBe(1)
    expect(sentEmails).toHaveLength(1)

    // The same delivery for a sub Stripe has genuinely let die is a no-op too.
    subscriptionsById.get(olderId)!.status = 'canceled'
    await deliver(subscriptionUpdated(olderId, { status: 'active' }))
    expect((await rowFor(workspace.id)).stripeSubscriptionId).toBe(newerId)
    expect(cancels).toHaveLength(1)
    expect(refundCalls).toHaveLength(1)
    expect(sentEmails).toHaveLength(1)
  })
})

// ============================================================================
// AC4 — checkout reuses the workspace's Stripe customer
// ============================================================================

describe('SHO-687 checkout reuses the customer we already bill', () => {
  test('the seat plan passes `customer` and no email/creation fields', async () => {
    const customerId = uid('cus_reuse')
    const subscriptionId = uid('sub_canceled')
    const { owner, workspace } = await makeWorkspace({
      subscription: { status: 'canceled', customer: customerId, subscriptionId },
    })
    // The canceled sub is what Stripe knows this customer for; it must not 409.
    addSubscription({
      id: subscriptionId,
      customer: customerId,
      created: nowSeconds() - 90 * DAY,
      status: 'canceled',
      workspaceId: workspace.id,
    })

    const res = await server.fetch(
      post(owner.id, '/api/billing/checkout', {
        workspaceId: workspace.id,
        planId: 'business',
        billingInterval: 'monthly',
        seats: 2,
        userEmail: owner.email,
      }),
    )

    expect(res.status).toBe(200)
    expect(createdSessions).toHaveLength(1)
    const params = createdSessions[0]
    expect(params.customer).toBe(customerId)
    expect(params).not.toHaveProperty('customer_email')
    expect(params).not.toHaveProperty('customer_creation')
  })

  test('the Solo Founder offer reuses it too', async () => {
    const customerId = uid('cus_reuse')
    const subscriptionId = uid('sub_canceled')
    const { owner, workspace } = await makeWorkspace({
      subscription: { status: 'canceled', customer: customerId, subscriptionId },
    })
    addSubscription({
      id: subscriptionId,
      customer: customerId,
      created: nowSeconds() - 90 * DAY,
      status: 'canceled',
      workspaceId: workspace.id,
    })

    const res = await server.fetch(
      post(owner.id, '/api/billing/checkout', {
        workspaceId: workspace.id,
        offer: 'solo_founder',
        userEmail: owner.email,
      }),
    )

    expect(res.status).toBe(200)
    expect(createdSessions).toHaveLength(1)
    expect(createdSessions[0].customer).toBe(customerId)
    expect(createdSessions[0]).not.toHaveProperty('customer_email')
    expect(createdSessions[0]).not.toHaveProperty('customer_creation')
  })

  test('a workspace that has never been billed still sends `customer_email`', async () => {
    const { owner, workspace } = await makeWorkspace()

    const res = await server.fetch(
      post(owner.id, '/api/billing/checkout', {
        workspaceId: workspace.id,
        planId: 'business',
        billingInterval: 'monthly',
        seats: 1,
        userEmail: owner.email,
      }),
    )

    expect(res.status).toBe(200)
    const params = createdSessions[0]
    expect(params.customer_email).toBe(owner.email)
    expect(params).not.toHaveProperty('customer')
  })
})

// ============================================================================
// AC5 — the 409 guard covers the statuses the row cannot store
// ============================================================================

describe('SHO-687 the checkout guard sees every live status', () => {
  for (const status of ['paused', 'unpaid', 'incomplete'] as const) {
    test(`a workspace whose only subscription is ${status} is sent to Change plan`, async () => {
      const customerId = uid('cus_live_check')
      const { owner, workspace } = await makeWorkspace({
        subscription: { status: 'canceled', customer: customerId, subscriptionId: uid('sub_old') },
      })
      // Stripe holds the live sub; the row cannot (no enum value for unpaid /
      // incomplete), which is exactly the gap this closes.
      addSubscription({
        id: uid('sub_live_check'),
        customer: customerId,
        created: nowSeconds() - DAY,
        status,
        workspaceId: workspace.id,
      })

      const res = await server.fetch(
        post(owner.id, '/api/billing/checkout', {
          workspaceId: workspace.id,
          planId: 'business',
          billingInterval: 'monthly',
          seats: 1,
        }),
      )

      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe('already_subscribed')
      expect(createdSessions).toHaveLength(0)
    })
  }

  test('a canceled subscription alone still allows a fresh checkout', async () => {
    const customerId = uid('cus_gone')
    const subscriptionId = uid('sub_gone')
    const { owner, workspace } = await makeWorkspace({
      subscription: { status: 'canceled', customer: customerId, subscriptionId },
    })
    addSubscription({
      id: subscriptionId,
      customer: customerId,
      created: nowSeconds() - 90 * DAY,
      status: 'canceled',
      workspaceId: workspace.id,
    })

    const res = await server.fetch(
      post(owner.id, '/api/billing/checkout', {
        workspaceId: workspace.id,
        planId: 'business',
        billingInterval: 'monthly',
        seats: 1,
      }),
    )

    expect(res.status).toBe(200)
    expect(createdSessions).toHaveLength(1)
  })
})

// ============================================================================
// QA — an affiliate tag lands on the customer we reuse (§B)
// ============================================================================

describe('SHO-687 an affiliate tag is written onto the reused customer', () => {
  test('the session reuses `cus_X` and the tag goes on that customer, not a new one', async () => {
    const customerId = uid('cus_affiliate')
    const subscriptionId = uid('sub_canceled')
    const { owner, workspace } = await makeWorkspace({
      subscription: { status: 'canceled', customer: customerId, subscriptionId },
    })
    addSubscription({
      id: subscriptionId,
      customer: customerId,
      created: nowSeconds() - 90 * DAY,
      status: 'canceled',
      workspaceId: workspace.id,
    })

    // Native affiliate attribution for the buyer. Checkout cannot create or tag
    // a customer it did not make, and Stripe rejects `customer` together with
    // `customer_creation`, so the tag has to be written with `customers.update`.
    const affiliateUser = await db.user.create({
      data: { name: `aff-${uid('u')}`, email: `${uid('aff')}@example.com` },
    })
    const affiliate = await db.affiliate.create({
      data: { userId: affiliateUser.id, code: uid('code') },
    })
    await db.affiliateAttribution.create({
      data: { userId: owner.id, affiliateId: affiliate.id },
    })

    process.env.SHOGO_AFFILIATES_NATIVE = 'true'
    try {
      const res = await server.fetch(
        post(owner.id, '/api/billing/checkout', {
          workspaceId: workspace.id,
          planId: 'business',
          billingInterval: 'monthly',
          seats: 1,
          userEmail: owner.email,
        }),
      )

      expect(res.status).toBe(200)
      const params = createdSessions[0]
      expect(params.customer).toBe(customerId)
      expect(params).not.toHaveProperty('customer_creation')
      expect(params).not.toHaveProperty('customer_email')

      expect(customerUpdates).toHaveLength(1)
      expect(customerUpdates[0].id).toBe(customerId)
      expect(customerUpdates[0].params.metadata).toEqual({
        affiliateId: affiliate.id,
        source: 'web_stripe',
      })
      // The attribution still rides on the subscription the session creates.
      expect(params.subscription_data.metadata).toMatchObject({ affiliateId: affiliate.id })
    } finally {
      delete process.env.SHOGO_AFFILIATES_NATIVE
    }
  })
})
