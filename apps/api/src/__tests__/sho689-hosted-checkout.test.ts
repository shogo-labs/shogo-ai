// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 §E — a plan bought from inside a hosted workspace is charged to the
 * workspace that actually pays, and it applies to the one that was bought from.
 *
 * A hosted workspace's entitlements already came from
 * `resolveBillingWorkspaceId` — the host owner's paying workspace — but
 * `/api/billing/checkout` created the Checkout under the hosted workspace's own
 * id. So the card was charged and the subscription written to a workspace the
 * entitlement resolver never reads: the customer paid for Business and his
 * desktop's workspace stayed on Free. He deleted the workspace.
 *
 * This boots the real cloud `server.ts` on the real SQLite schema with a Stripe
 * stub that captures `checkout.sessions.create` — no network, no real Stripe.
 *
 * Run: bun test apps/api/src/__tests__/sho689-hosted-checkout.test.ts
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

process.env.STRIPE_SECRET_KEY = 'sk_test_sho689'
process.env.BETTER_AUTH_SECRET = 'sho689-hosted-checkout-0123456789abcdef'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3984'
process.env.APP_URL = 'http://127.0.0.1:3984'
delete process.env.SHOGO_AFFILIATES_NATIVE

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
        return { id: 'cs_sho689', url: 'https://checkout.stripe.com/c/pay/cs_sho689' }
      },
    },
  }
  prices = {
    list: async (params: any) => {
      stripeCalls.push({ method: 'prices.list', args: [params] })
      return { data: [{ id: `price_${params.lookup_keys?.[0] ?? 'unknown'}` }] }
    },
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'prices.retrieve', args: [id] })
      return { id, unit_amount: 1600, currency: 'usd' }
    },
  }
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

// `checkEligibility` reads SignupRiskAssessment, which the SQLite schema does
// not carry. The Solo Founder *builder* stays real.
const realSoloFounder = await import('../services/solo-founder.service')
mock.module('../services/solo-founder.service', () => ({
  ...realSoloFounder,
  checkEligibility: async () => ({ eligible: true }),
}))

const server = (await import('../server')).default as any
const { resolveBillingWorkspaceId, getEffectivePlanId } = await import('../services/billing.service')
const db = prisma as any

// `SignupRiskAssessment` is Postgres-only, so the SQLite client has no delegate
// for it — and `/api/billing/workspace-plan` reads it to decorate the plan with
// signup-promo state (a pre-existing local-mode gap, which is why the SHO-683
// suite skips this route too). The promo decoration is not what this card
// changes; the empty delegate lets the route answer so the payload can be read.
;(db as any).signupRiskAssessment = { findUnique: async () => null }
;(db as any).trialRedemption = { findFirst: async () => null }

// ============================================================================
// Fixtures
// ============================================================================

const BASE = 'http://127.0.0.1:3984'

/**
 * An owner with a paying cloud workspace, and a second workspace whose compute
 * is a desktop they paired (`hostInstanceId`) — the shape DrPathak had.
 */
async function hostedOwner() {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: { name: `owner-${suffix}`, email: `owner-${suffix}@example.com` },
  })
  const payer = await db.workspace.create({
    data: { name: `Payer ${suffix}`, slug: `payer-${suffix}`, kind: 'personal' },
  })
  await db.member.create({
    data: { userId: user.id, workspaceId: payer.id, role: 'owner', isBillingAdmin: true, projectId: null },
  })
  const hosted = await db.workspace.create({
    data: { name: `Desktop ${suffix}`, slug: `desktop-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: hosted.id, role: 'owner', projectId: null } })
  const instance = await db.instance.create({
    data: {
      workspaceId: payer.id,
      userId: user.id,
      name: 'DrPathak',
      hostname: `drpathak-${suffix}`,
      kind: 'desktop',
      status: 'offline',
      lastSeenAt: new Date(Date.now() - 60 * 60 * 1000),
    },
  })
  await db.workspace.update({ where: { id: hosted.id }, data: { hostInstanceId: instance.id } })
  return { user, payer, hosted, instance }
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

/**
 * A checkout that declines the free trial, for the reason
 * `qa-sho683-checkout-attribution.e2e.test.ts` gives: trial eligibility reads
 * `SignupRiskAssessment` and `User.emailCanonical`, both Postgres-only and in
 * the schema-parity allow list, so this SQLite fixture cannot serve them (the
 * trial path has its own suite). Which workspace the Checkout targets — the
 * thing this card changed — is decided before the trial fields are built.
 */
const PAID_CHECKOUT = { trial: false } as const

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

beforeEach(() => {
  stripeCalls.length = 0
})

afterAll(async () => {
  await db.$disconnect?.()
})

// ============================================================================
// AC6 — the checkout targets the paying workspace
// ============================================================================

describe('SHO-689 a checkout from a hosted workspace targets the paying workspace', () => {
  test('the session, its metadata and the return URL all name the workspace that pays', async () => {
    const { user, payer, hosted } = await hostedOwner()

    const { res } = await post(user.id, '/api/billing/checkout', {
      ...PAID_CHECKOUT,
      workspaceId: hosted.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
    })

    expect(res.status).toBe(200)
    const params = lastSession()
    // The webhook upserts the subscription from the session metadata.
    expect(params.metadata.workspaceId).toBe(payer.id)
    expect(params.success_url).toContain(`workspace=${payer.id}`)
    expect(params.cancel_url).toContain(`workspace=${payer.id}`)
    // Charged to the payer, not to the workspace whose desktop runs it.
    expect(params.success_url).not.toContain(hosted.id)
  })

  test('the plan the subscription is written under applies to the hosted workspace', async () => {
    const { user, payer, hosted } = await hostedOwner()

    await post(user.id, '/api/billing/checkout', {
      ...PAID_CHECKOUT,
      workspaceId: hosted.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 1,
    })

    // The webhook upserts the subscription by the session's `metadata.workspaceId`
    // — exactly what this card changed — so write it there and read the
    // entitlement through the hosted workspace.
    const chargedTo = lastSession().metadata.workspaceId
    await db.subscription.create({
      data: {
        workspaceId: chargedTo,
        stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
        stripeCustomerId: `cus_${crypto.randomUUID()}`,
        planId: 'business',
        status: 'active',
        billingInterval: 'monthly',
        seats: 1,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600 * 1000),
      },
    })

    expect(await resolveBillingWorkspaceId(hosted.id)).toBe(payer.id)
    expect(await getEffectivePlanId(hosted.id)).toBe('business')
  })

  test('a cloud workspace still pays for itself', async () => {
    const { user, payer } = await hostedOwner()

    const { res } = await post(user.id, '/api/billing/checkout', {
      ...PAID_CHECKOUT,
      workspaceId: payer.id,
      planId: 'business',
      billingInterval: 'annual',
      seats: 1,
    })

    expect(res.status).toBe(200)
    const params = lastSession()
    expect(params.metadata.workspaceId).toBe(payer.id)
    expect(params.success_url).toContain(`workspace=${payer.id}`)
  })

  test('the billing page is told which workspace pays for a hosted one', async () => {
    const { user, payer, hosted } = await hostedOwner()

    const { res, json } = await get(
      user.id,
      `/api/billing/workspace-plan?workspaceId=${encodeURIComponent(hosted.id)}`,
    )

    expect(res.status).toBe(200)
    expect(json.billingWorkspace).toEqual({ id: payer.id, name: payer.name })
  })

  test('a cloud workspace reports no second payer', async () => {
    const { user, payer } = await hostedOwner()

    const { json } = await get(
      user.id,
      `/api/billing/workspace-plan?workspaceId=${encodeURIComponent(payer.id)}`,
    )

    expect(json.billingWorkspace).toBeNull()
  })
})
