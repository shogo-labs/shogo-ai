// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-683 QA — every checkout route names the funnel, end to end.
 *
 * The unit suites prove the helpers; this suite proves the thing the source
 * note got wrong, and the reason the note's 15-line fix would not have worked:
 * which routes actually reach the builder. A seat-plan checkout, a
 * workspace checkout and the Solo Founder branch all build their own session,
 * and any one of them that forgets the merge stamps nothing — silently, with a
 * green build.
 *
 * So this boots the real cloud `server.ts` on a real SQLite database (replaying
 * the desktop migration history, which contains this card's migration), signs
 * in through the real auth middleware, and asserts the params that the routes
 * hand to `stripe.checkout.sessions.create`.
 *
 * The attribution row is written by the real `recordSignupAttribution` from the
 * same cookies a marketing link leaves (`__shogo_intent`, `__shogo_utm`), so the
 * chain under test is sign-up → row → checkout, not a hand-built object.
 *
 * Doubled, both because they are unrelated to this card and because they read
 * Postgres-only models that do not exist on the SQLite harness (a pre-existing
 * local-mode gap): `soloFounderService.checkEligibility` (SignupRiskAssessment)
 * and Stripe itself. Everything the card adds — the write at sign-up, the
 * metadata builder, both trial/paid routes and the Solo Founder branch — is the
 * real code.
 *
 * Not covered here, deliberately: the trial path (`trialEligibility` reads
 * TrialRedemption, also Postgres-only). Its metadata is covered by
 * `services/__tests__/trial.service.test.ts`, and the route spreads the same
 * `buildCheckoutTrialFields` result either way.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho683-checkout-attribution.e2e.test.ts
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (Stripe, billing, onboarding).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

process.env.STRIPE_SECRET_KEY = 'sk_test_sho683'
process.env.BETTER_AUTH_SECRET = 'sho683-acceptance-secret-0123456789abcdef'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3983'
process.env.APP_URL = 'http://127.0.0.1:3983'
// The affiliate tag is a separate feature (SHO-611); leaving it off keeps the
// metadata this suite asserts free of `affiliateId`/`source`.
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
        return { id: 'cs_sho683', url: 'https://checkout.stripe.com/c/pay/cs_sho683' }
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
  coupons = {
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'coupons.retrieve', args: [id] })
      return { id, valid: true }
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
// not carry. The Solo Founder *builder* stays real — the offer metadata is what
// this card changes.
const realSoloFounder = await import('../services/solo-founder.service')
mock.module('../services/solo-founder.service', () => ({
  ...realSoloFounder,
  checkEligibility: async () => ({ eligible: true }),
}))

// `createPaidWorkspace` stamps `homeRegion`, which is Postgres-only: the harness
// runs the cloud branches (`SHOGO_LOCAL_MODE` cleared) against the SQLite
// schema, so the real call refuses the write. Same workspace and owner rows,
// without the column this suite is not about.
const realWorkspaceService = await import('../services/workspace.service')
mock.module('../services/workspace.service', () => ({
  ...realWorkspaceService,
  createPaidWorkspace: async (userId: string, workspaceName: string) => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const workspace = await prisma.workspace.create({
      data: { name: workspaceName, slug: `paid-${suffix}`, kind: 'team' },
    })
    const member = await prisma.member.create({
      data: { userId, workspaceId: workspace.id, role: 'owner', isBillingAdmin: true, projectId: null },
    })
    return {
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      member: {
        id: member.id,
        userId: member.userId,
        role: member.role,
        workspaceId: workspace.id,
      },
    }
  },
}))

const server = (await import('../server')).default as any
const { recordSignupAttribution } = await import('../lib/signup-attribution')
const db = prisma as any

// ============================================================================
// Fixtures
// ============================================================================

const BASE = 'http://127.0.0.1:3983'

const intentCookie = (intent: string) =>
  `__shogo_intent=${encodeURIComponent(JSON.stringify({ intent }))}`

const utmCookie = (utm: Record<string, string>) =>
  `__shogo_utm=${encodeURIComponent(JSON.stringify(utm))}`

/**
 * A workspace with an owner, and — when `attribution` is set — the row the real
 * sign-up path writes from the marketing link's cookies.
 */
async function buyer(
  attribution: { intent?: string; utm?: Record<string, string> } | null = { intent: 'funnel_b', utm: { utmSource: 'meta', utmCampaign: 'fun-b', phDid: 'ph_did_1' } },
) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: { name: `buyer-${suffix}`, email: `buyer-${suffix}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: `Buyer ${suffix}`, slug: `buyer-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner', projectId: null } })

  if (attribution) {
    const cookieHeader = [attribution.intent ? intentCookie(attribution.intent) : null, attribution.utm ? utmCookie(attribution.utm) : null]
      .filter(Boolean)
      .join('; ')
    await recordSignupAttribution({
      userId: user.id,
      cookieHeader,
      method: 'credential',
      email: user.email,
    })
  }

  const row = await db.signupAttribution.findUnique({ where: { userId: user.id } })
  return { user, workspace, row }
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
// AC3 — the funnel reaches Stripe on every checkout route
// ============================================================================

describe('SHO-683 the seat-plan checkout names its funnel', () => {
  test('session and subscription metadata both carry the funnel, ph_did and the UTMs', async () => {
    const { user, workspace, row } = await buyer()

    const { res, json } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 2,
      // Declined explicitly: since SHO-692 an omitted `trial` starts one for an
      // eligible account, and this suite asserts the paid/affiliate shape.
      trial: false,
    })

    expect(res.status).toBe(200)
    expect(json.sessionId).toBe('cs_sho683')

    const expected = {
      funnel: 'B',
      intentTag: 'funnel_b',
      phDid: 'ph_did_1',
      utmSource: 'meta',
      utmCampaign: 'fun-b',
      sourceTag: row.sourceTag,
    }
    const params = lastSession()
    expect(params.metadata).toMatchObject(expected)
    expect(params.subscription_data?.metadata).toMatchObject(expected)
  })

  test('the funnel is spread first, so the route keeps its own keys', async () => {
    const { user, workspace } = await buyer()

    await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'annual',
      seats: 3,
      trial: false,
    })

    const metadata = lastSession().metadata
    expect(metadata).toMatchObject({
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'annual',
      seats: '3',
      userId: user.id,
    })
  })
})

describe('SHO-683 the workspace checkout names its funnel', () => {
  test('the new workspace checkout carries the same attribution', async () => {
    const { user, row } = await buyer()

    const { res, json } = await post(user.id, '/api/billing/workspace-checkout', {
      workspaceName: `Funnel Workspace ${crypto.randomUUID().slice(0, 6)}`,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 1,
      trial: false,
    })

    expect(res.status).toBe(200)
    expect(json.workspaceId).toBeTruthy()

    const params = lastSession()
    const expected = {
      funnel: 'B',
      intentTag: 'funnel_b',
      phDid: 'ph_did_1',
      utmSource: 'meta',
      utmCampaign: 'fun-b',
      sourceTag: row.sourceTag,
    }
    expect(params.metadata).toMatchObject(expected)
    expect(params.subscription_data?.metadata).toMatchObject(expected)
    // The route's own keys survive: the stamp is for the workspace it created.
    expect(params.metadata.workspaceId).toBe(json.workspaceId)
    expect(params.metadata.userId).toBe(user.id)
  })
})

describe('SHO-683 the Solo Founder checkout names its funnel', () => {
  test('the offer metadata and the attribution share both metadata maps', async () => {
    const { user, workspace, row } = await buyer()

    const { res, json } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      offer: 'solo_founder',
    })

    expect(res.status).toBe(200)
    expect(json.offer).toBe('solo_founder')

    const params = lastSession()
    const expected = {
      funnel: 'B',
      intentTag: 'funnel_b',
      phDid: 'ph_did_1',
      utmSource: 'meta',
      utmCampaign: 'fun-b',
      sourceTag: row.sourceTag,
    }
    expect(params.metadata).toMatchObject(expected)
    expect(params.subscription_data?.metadata).toMatchObject(expected)
    // The offer's own keys are never overwritten by the attribution.
    expect(params.metadata.offer).toBe('solo_founder')
    expect(params.metadata.planId).toBe('business')
    expect(params.subscription_data?.metadata?.offer).toBe('solo_founder')
    expect(params.subscription_data?.metadata?.workspaceId).toBe(workspace.id)
  })
})

// ============================================================================
// AC4 — no attribution row changes nothing
// ============================================================================

describe('SHO-683 an account with no attribution is exactly what shipped before', () => {
  test('a seat-plan checkout adds no attribution keys and no subscription metadata', async () => {
    const { user, workspace } = await buyer(null)

    const { res } = await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 1,
      trial: false,
    })

    expect(res.status).toBe(200)
    const params = lastSession()
    expect(params.metadata).not.toHaveProperty('funnel')
    expect(params.metadata).not.toHaveProperty('intentTag')
    expect(params.metadata).not.toHaveProperty('phDid')
    expect(params.metadata).not.toHaveProperty('utmSource')
    // Declined trial, no affiliate, no attribution: the paid checkout had no
    // `subscription_data` before this card and still has none.
    expect(params.subscription_data).toBeUndefined()
  })

  test('a non-funnel intent tag is stored but never invents a funnel letter', async () => {
    const { user, workspace } = await buyer({ intent: 'hero_prompt', utm: { utmSource: 'meta' } })

    await post(user.id, '/api/billing/checkout', {
      workspaceId: workspace.id,
      planId: 'business',
      billingInterval: 'monthly',
      seats: 1,
      trial: false,
    })

    const metadata = lastSession().metadata
    expect(metadata.intentTag).toBe('hero_prompt')
    expect(metadata).not.toHaveProperty('funnel')
    expect(metadata.utmSource).toBe('meta')
  })
})
