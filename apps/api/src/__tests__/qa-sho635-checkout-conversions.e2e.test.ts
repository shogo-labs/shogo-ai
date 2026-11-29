// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-635 QA — what a checkout actually reports to Meta, through the real
 * `checkout.session.completed` branch of `server.ts`.
 *
 * The dev's suite pins this join by reading the source file, and the unit tests
 * cover the two builders. Neither can see the thing that silently breaks in
 * production: which branch of the webhook runs for a given Stripe session, and
 * what it sends when the buyer's country says "ask first". Every failure mode
 * here is invisible — no event, or a second one, looks like normal traffic.
 *
 * So this boots the real cloud `server.ts` on a real SQLite database (replaying
 * the desktop migration history, which includes this card's migration) and
 * POSTs **genuinely signed** `checkout.session.completed` events at
 * `/api/webhooks/stripe`. Only Stripe's API and the trial-fraud bookkeeping are
 * doubled; signature verification, the conversion builders and the consent gate
 * are the real ones, and the two vendor calls are captured at the `fetch`
 * boundary — that is where they leave the process.
 *
 * Covered:
 *  - AC1 a paid checkout reports exactly one `Purchase`, keyed by the checkout
 *    session id (the id the success page's pixel event also uses), with the
 *    money on it and no `Subscribe` beside it;
 *  - AC2 a $0 trial checkout reports exactly one `StartTrial` keyed
 *    `trial_<session>`, `value: 0`, and no `Purchase` at all — the bug this
 *    card exists for was a trial that reported nothing;
 *  - AC5 an EEA/UK buyer with no banner answer gets no Meta event (and keeps
 *    getting none on a redelivery), and one who accepted does — the same
 *    session, so the gate is the only difference.
 *
 * Run: bun test ./src/__tests__/qa-sho635-checkout-conversions.e2e.test.ts
 */
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (Stripe, billing, affiliates).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

const WEBHOOK_SECRET = 'whsec_sho635_e2e'
process.env.STRIPE_SECRET_KEY = 'sk_test_sho635'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.BETTER_AUTH_SECRET = 'sho635-e2e-secret-0123456789abcdef0123'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3997'
process.env.APP_URL = 'http://127.0.0.1:3997'
// Both vendors configured: the conversion path is what is under test here.
process.env.META_CAPI_ACCESS_TOKEN = 'meta-sho635-token'
process.env.FB_PIXEL_ID = '1020304050607081'
process.env.COMETLY_API_KEY = 'cometly-sho635-key'
delete process.env.META_CAPI_TEST_EVENT_CODE
delete process.env.SHOGO_AFFILIATES_NATIVE

/**
 * Trial bookkeeping is doubled: `TrialRedemption` exists only on the Postgres
 * track, so the real service throws on the SQLite harness this suite runs on
 * (a pre-existing local-mode gap, not this card's). Everything the card adds —
 * the conversion branch, the ids, the consent gate — stays real.
 */
const realTrialService = await import('../services/trial.service')
mock.module('../services/trial.service', () => ({
  ...realTrialService,
  recordTrialStart: async () => 'recorded',
  enforceTrialSeatCap: async () => ({ action: 'none' }),
}))

// The real SDK, captured before the module is replaced, so the webhook's
// signature check is genuine.
const RealStripe = (await import('stripe')).default as any
const realStripe = new RealStripe('sk_test_sho635')

/** What the stubbed Stripe API answers for the next event. */
const stripeState: {
  subscription: {
    id: string
    status: string
    trial_end: number | null
    metadata: Record<string, string>
    items: { data: unknown[] }
  }
} = {
  subscription: { id: 'sub_unset', status: 'active', trial_end: null, metadata: {}, items: { data: [] } },
}

const PLAN_ITEM = [{ id: 'si_sho635_plan', quantity: 1, price: { id: 'price_business_monthly', object: 'price' } }]

class StripeStub {
  webhooks = realStripe.webhooks
  subscriptions = {
    retrieve: async (id: string) => ({
      object: 'subscription',
      current_period_start: stripeState.subscription.trial_end ?? Math.floor(Date.now() / 1000),
      current_period_end: (stripeState.subscription.trial_end ?? Math.floor(Date.now() / 1000)) + 30 * 24 * 3600,
      cancel_at_period_end: false,
      default_payment_method: null,
      ...stripeState.subscription,
      id,
    }),
  }
  customers = {
    retrieve: async (id: string) => ({ id, object: 'customer', metadata: {} }),
  }
  invoices = {
    retrieve: async (id: string) => ({ id, object: 'invoice', lines: { data: [] } }),
  }
}

mock.module('stripe', () => ({ default: StripeStub }))
const server = (await import('../server')).default as any
const { sha256 } = await import('../lib/meta-capi')

const db = prisma as any

/** Every outbound request the process makes, from the moment this file loads. */
interface Outbound {
  url: string
  body: any
}
const outbound: Outbound[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input))
  let body: any = null
  try {
    body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
  } catch {
    body = init?.body ?? null
  }
  outbound.push({ url, body })
  return new Response('{"events_received":1,"ok":true}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}) as any

/**
 * Meta sends at most one POST per batch and Cometly one per event, and both are
 * fire-and-forget off the webhook, so wait for the in-flight promises to land
 * before asserting. Polls until the captured set stops growing.
 */
async function settle(): Promise<void> {
  let last = -1
  for (let i = 0; i < 200; i++) {
    if (outbound.length === last) return
    last = outbound.length
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const metaCalls = () => outbound.filter((call) => call.url.includes('graph.facebook.com'))
const cometlyCalls = () => outbound.filter((call) => call.url.includes('app.cometly.com'))
/** Meta's events for the next assertion: the batch payloads concatenated. */
const metaEvents = () => metaCalls().flatMap((call) => (call.body?.data ?? []) as any[])

function resetOutbound(): void {
  outbound.length = 0
}

/** Stripe's signature header: `t=<unix>,v1=<hex HMAC-SHA256 of "t.payload">`. */
function stripeSignature(payload: string, secret: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')
  return `t=${timestamp},v1=${v1}`
}

function signedEvent(event: Record<string, unknown>) {
  const payload = JSON.stringify(event)
  return new Request('http://127.0.0.1:3997/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': stripeSignature(payload, WEBHOOK_SECRET) },
    body: payload,
  })
}

interface BuyerOptions {
  /** `null` = never asked (an EEA visitor who has not answered the banner). */
  adConsent?: boolean | null
  country?: string | null
}

/**
 * A workspace with an owner, the owner's attribution row, and the Stripe
 * subscription facts the webhook resolves the workspace from.
 */
async function buyer(options: BuyerOptions = {}) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({ data: { name: `buyer-${suffix}`, email: `buyer-${suffix}@example.com` } })
  const workspace = await db.workspace.create({
    data: { name: `Buyer ${suffix}`, slug: `buyer-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner' } })
  await db.signupAttribution.create({
    data: {
      userId: user.id,
      fbclid: 'IwARsho635click',
      fbp: 'fb.1.1800000000000.sho635',
      landingPage: '/pricing',
      sourceTag: 'qa-sho635',
      country: options.country ?? 'US',
      adConsent: options.adConsent ?? null,
    },
  })
  return { user, workspace }
}

interface CheckoutOptions {
  workspaceId: string
  planId?: string
  /** Cents. `0` makes it a free trial. */
  amountTotal?: number
  trialing?: boolean
  sessionId?: string
  email?: string
  currency?: string
  eventId?: string
}

/** A `checkout.session.completed` event with Stripe's real field names. */
function checkoutEvent(options: CheckoutOptions) {
  const sessionId = options.sessionId ?? `cs_test_sho635_${crypto.randomUUID().slice(0, 8)}`
  const subscriptionId = `sub_test_sho635_${sessionId.slice(-8)}`
  stripeState.subscription = {
    id: subscriptionId,
    status: options.trialing ? 'trialing' : 'active',
    trial_end: options.trialing ? Math.floor(Date.now() / 1000) + 14 * 24 * 3600 : null,
    metadata: { workspaceId: options.workspaceId, planId: options.planId ?? 'business' },
    items: { data: PLAN_ITEM },
  }
  const session = {
    id: sessionId,
    object: 'checkout.session',
    mode: 'subscription',
    amount_total: options.amountTotal ?? 4800,
    currency: options.currency ?? 'usd',
    created: Math.floor(Date.now() / 1000),
    customer: 'cus_sho635',
    subscription: subscriptionId,
    customer_details: { email: options.email ?? 'ada@example.com' },
    metadata: {
      workspaceId: options.workspaceId,
      planId: options.planId ?? 'business',
      billingInterval: 'monthly',
      seats: '1',
    },
  }
  return {
    id: options.eventId ?? `evt_sho635_${crypto.randomUUID().slice(0, 8)}`,
    object: 'event',
    type: 'checkout.session.completed',
    data: { object: session },
  }
}

/** POST the event and let the fire-and-forget vendor calls finish. */
async function deliver(event: Record<string, unknown>) {
  resetOutbound()
  const response = await server.fetch(signedEvent(event))
  expect(response.status).toBe(200)
  await settle()
  return response
}

afterAll(async () => {
  globalThis.fetch = realFetch
  await db.$disconnect?.()
})

describe('SHO-635 a paid checkout reports one Purchase and nothing else (AC1)', () => {
  test('one Purchase keyed on the checkout session, with the money on it', async () => {
    const { user, workspace } = await buyer()
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 4800 })

    await deliver(event)

    const events = metaEvents()
    expect(events.map((e) => e.event_name)).toEqual(['Purchase'])
    expect(events[0]!.event_id).toBe((event.data.object as any).id)
    expect(events[0]!.custom_data).toMatchObject({ value: 48, currency: 'USD' })
    expect(events[0]!.user_data.external_id).toEqual([sha256(user.id)])
    // One batch, so a retried webhook cannot report the purchase twice.
    expect(metaCalls()).toHaveLength(1)
  })

  test('a redelivery keeps the same event id, so Meta holds one conversion', async () => {
    const { workspace } = await buyer()
    const event = checkoutEvent({ workspaceId: workspace.id })

    await deliver(event)
    const first = metaEvents().map((e) => e.event_id)
    await deliver(event)

    expect(first).toHaveLength(1)
    expect(metaEvents().map((e) => e.event_id)).toEqual(first)
  })
})

describe('SHO-635 a $0 trial checkout reports one StartTrial (AC2)', () => {
  test('one StartTrial keyed trial_<session>, value 0, and no Purchase', async () => {
    const { workspace } = await buyer()
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 0, trialing: true })
    const sessionId = (event.data.object as any).id

    await deliver(event)

    const events = metaEvents()
    expect(events.map((e) => e.event_name)).toEqual(['StartTrial'])
    expect(events[0]!.event_id).toBe(`trial_${sessionId}`)
    expect(events[0]!.custom_data).toMatchObject({ value: 0, currency: 'USD', content_name: 'business' })
    // Nothing else may ride along: a trial is not money.
    expect(events.some((e) => e.event_name === 'Purchase')).toBe(false)
    expect(events.some((e) => e.event_name === 'Subscribe')).toBe(false)
    expect(metaCalls()).toHaveLength(1)
    // Cometly reports purchases, and nothing was purchased yet.
    expect(cometlyCalls()).toHaveLength(0)
  })

  test('a redelivered trial keeps the same event id', async () => {
    const { workspace } = await buyer()
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 0, trialing: true })

    await deliver(event)
    const first = metaEvents().map((e) => e.event_id)
    await deliver(event)

    expect(first).toEqual([`trial_${(event.data.object as any).id}`])
    expect(metaEvents().map((e) => e.event_id)).toEqual(first)
  })
})

describe('SHO-635 an EEA/UK buyer needs consent before either event (AC5)', () => {
  test('a German trial with no answer sends nothing — even when redelivered', async () => {
    const { workspace } = await buyer({ country: 'DE', adConsent: null })
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 0, trialing: true })

    await deliver(event)
    await deliver(event)

    expect(metaCalls()).toHaveLength(0)
  })

  test('a British paid checkout with no answer sends no Purchase, but Cometly still gets it', async () => {
    const { workspace } = await buyer({ country: 'GB', adConsent: null })
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 4800 })

    await deliver(event)

    expect(metaCalls()).toHaveLength(0)
    // Cometly is a separate vendor and is not gated by the Meta consent rule.
    expect(cometlyCalls()).toHaveLength(1)
    expect(cometlyCalls()[0]!.body.event_name).toBe('purchase')
  })

  test('a German trial whose buyer accepted the banner is reported', async () => {
    const { workspace } = await buyer({ country: 'DE', adConsent: true })
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 0, trialing: true })

    await deliver(event)

    expect(metaEvents().map((e) => e.event_name)).toEqual(['StartTrial'])
  })

  test('the same German session starts reporting once the buyer accepts', async () => {
    const { user, workspace } = await buyer({ country: 'DE', adConsent: null })
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 0, trialing: true })

    await deliver(event)
    expect(metaCalls()).toHaveLength(0)

    await db.signupAttribution.updateMany({ where: { userId: user.id }, data: { adConsent: true } })
    await deliver(event)

    expect(metaEvents().map((e) => e.event_name)).toEqual(['StartTrial'])
  })

  test('a US buyer is unaffected: no banner, no gate', async () => {
    const { workspace } = await buyer({ country: 'US', adConsent: null })
    const event = checkoutEvent({ workspaceId: workspace.id, amountTotal: 4800 })

    await deliver(event)

    expect(metaEvents().map((e) => e.event_name)).toEqual(['Purchase'])
  })
})
