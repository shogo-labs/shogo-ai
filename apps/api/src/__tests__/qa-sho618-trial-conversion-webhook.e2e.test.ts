// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-618 QA — a trial→paid conversion reaches Meta and Cometly exactly once,
 * through the real Stripe webhook.
 *
 * The dev's unit suite proves `buildInvoiceConversionEvents` on its own. What it
 * cannot see is whether the `invoice.payment_succeeded` branch of `server.ts`
 * ever calls it, with the subscription's `trial_end` and the buyer's attribution
 * row — and every failure here is silent: a conversion that is not sent looks
 * exactly like a customer who did not convert.
 *
 * So this boots the real cloud `server.ts` on a real SQLite database and POSTs
 * **genuinely signed** `invoice.payment_succeeded` events at
 * `/api/webhooks/stripe`. Only the Stripe API calls are stubbed; signature
 * verification is the real SDK, and the two vendor calls are captured at the
 * `fetch` boundary (that is where they leave the process).
 *
 * Covered:
 *  - AC1 a trial's first paid invoice reports exactly one `Purchase` (plus one
 *    Cometly `purchase`), keyed on the subscription, with `value`/`currency`
 *    from the invoice and the buyer's attribution joined in. `Subscribe` was
 *    dropped in SHO-635 — it reported the same money twice;
 *  - AC3 a redelivery of that invoice sends the same `event_id`s, so Meta keeps
 *    one conversion;
 *  - AC2 a non-trial subscription's renewal, a converted trial's later renewal
 *    and the trial's own $0 invoice all report nothing;
 *  - AC4 with no vendor secret there is no request and no log line.
 *
 * Run: bun test ./src/__tests__/qa-sho618-trial-conversion-webhook.e2e.test.ts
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

const WEBHOOK_SECRET = 'whsec_sho618_e2e'
process.env.STRIPE_SECRET_KEY = 'sk_test_sho618'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.BETTER_AUTH_SECRET = 'sho618-e2e-secret-0123456789abcdef0123'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3998'
process.env.APP_URL = 'http://127.0.0.1:3998'
// Both vendors configured: the conversion path is what is under test here.
process.env.META_CAPI_ACCESS_TOKEN = 'meta-sho618-token'
process.env.FB_PIXEL_ID = '1020304050607080'
process.env.COMETLY_API_KEY = 'cometly-sho618-key'
delete process.env.META_CAPI_TEST_EVENT_CODE
delete process.env.SHOGO_AFFILIATES_NATIVE

// The real SDK, captured before the module is replaced, so the webhook's
// signature check is genuine.
const RealStripe = (await import('stripe')).default as any
const realStripe = new RealStripe('sk_test_sho618')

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

class StripeStub {
  webhooks = realStripe.webhooks
  subscriptions = {
    retrieve: async (id: string) => ({
      object: 'subscription',
      current_period_start: stripeState.subscription.trial_end,
      current_period_end: (stripeState.subscription.trial_end ?? 0) + 30 * 24 * 3600,
      cancel_at_period_end: false,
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
  return new Request('http://127.0.0.1:3998/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': stripeSignature(payload, WEBHOOK_SECRET) },
    body: payload,
  })
}

/** A trial that ends at this instant; the first invoice starts exactly here. */
const TRIAL_END = 1_800_000_000
const MONTH = 30 * 24 * 3600

interface BuyerOptions {
  subscriptionId: string
  planId?: string
  /** `null` for a subscription that never trialed. */
  trialEnd?: number | null
  status?: string
  fbclid?: string | null
  fbp?: string | null
  fbc?: string | null
}

/**
 * A workspace with an owner, the owner's ad attribution row, and the Stripe
 * subscription facts the webhook resolves the workspace from. The row is what
 * makes the conversion matchable: without it the Purchase carries only a
 * hashed user id.
 */
async function buyer(options: BuyerOptions) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({ data: { name: `buyer-${suffix}`, email: `buyer-${suffix}@example.com` } })
  const workspace = await db.workspace.create({
    data: { name: `Buyer ${suffix}`, slug: `buyer-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner' } })
  await db.signupAttribution.create({
    data: {
      userId: user.id,
      fbclid: options.fbclid ?? 'IwARsho618click',
      fbc: options.fbc ?? null,
      fbp: options.fbp ?? `fb.1.${TRIAL_END}000.sho618`,
      landingPage: '/pricing',
      sourceTag: 'qa-sho618',
    },
  })
  stripeState.subscription = {
    id: options.subscriptionId,
    status: options.status ?? 'active',
    trial_end: options.trialEnd === undefined ? TRIAL_END : options.trialEnd,
    metadata: { workspaceId: workspace.id, planId: options.planId ?? 'business', billingInterval: 'monthly' },
    items: { data: [] },
  }
  return { user, workspace }
}

interface InvoiceOptions {
  subscriptionId: string
  invoiceId?: string
  eventId?: string
  amountPaid?: number
  currency?: string
  periodStart?: number
  /** `parent.subscription_details` is the 2025+ shape; `subscription` is legacy. */
  shape?: 'parent' | 'legacy'
  email?: string | null
}

/** An `invoice.payment_succeeded` event with Stripe's real field names. */
function invoiceEvent(options: InvoiceOptions) {
  const invoice: Record<string, unknown> = {
    id: options.invoiceId ?? 'in_sho618_first',
    object: 'invoice',
    customer: 'cus_sho618',
    amount_paid: options.amountPaid ?? 4800,
    currency: options.currency ?? 'usd',
    billing_reason: 'subscription_cycle',
    period_start: options.periodStart ?? TRIAL_END,
    period_end: (options.periodStart ?? TRIAL_END) + MONTH,
    created: (options.periodStart ?? TRIAL_END) + 2,
    hosted_invoice_url: 'https://invoice.stripe.com/i/sho618',
    ...(options.shape === 'legacy'
      ? { subscription: options.subscriptionId }
      : { parent: { type: 'subscription_details', subscription_details: { subscription: options.subscriptionId } } }),
  }
  if (options.email !== null) invoice.customer_email = options.email ?? 'ada@example.com'
  return {
    id: options.eventId ?? `evt_sho618_${crypto.randomUUID().slice(0, 8)}`,
    object: 'event',
    type: 'invoice.payment_succeeded',
    data: { object: invoice },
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

describe('SHO-618 a trial→paid conversion is reported from invoice.payment_succeeded', () => {
  test('AC1: exactly one Purchase, keyed on the subscription, and no Subscribe (SHO-635)', async () => {
    const { user } = await buyer({ subscriptionId: 'sub_sho618_trial_convert' })

    await deliver(invoiceEvent({ subscriptionId: 'sub_sho618_trial_convert' }))

    const events = metaEvents()
    expect(events.map((event) => event.event_name)).toEqual(['Purchase'])
    // The id is the subscription, not the invoice: a re-sent invoice dedupes.
    expect(events.map((event) => event.event_id)).toEqual(['inv_sub_sho618_trial_convert'])
    for (const event of events) {
      expect(event.custom_data?.value).toBe(48)
      expect(event.custom_data?.currency).toBe('USD')
      expect(event.custom_data?.content_ids).toEqual(['business'])
      // The money moved when the trial ended, which is when the invoice starts.
      expect(event.event_time).toBe(TRIAL_END)
      // The buyer join: the owner resolved from the workspace, hashed, and the
      // `_fbp` cookie from their attribution row.
      expect(event.user_data.external_id).toEqual([sha256(user.id)])
      expect(event.user_data.fbp).toBe(`fb.1.${TRIAL_END}000.sho618`)
    }
    // One batch, so a single Meta call cannot report the purchase twice.
    expect(metaCalls()).toHaveLength(1)

    const cometly = cometlyCalls()
    expect(cometly).toHaveLength(1)
    expect(cometly[0]!.body.event_name).toBe('purchase')
    expect(cometly[0]!.body.email).toBe('ada@example.com')
    expect(cometly[0]!.body.idempotency_key).toBe('inv_sub_sho618_trial_convert')
  })

  test('AC3: a redelivered invoice keeps the same event ids', async () => {
    await buyer({ subscriptionId: 'sub_sho618_retry' })

    await deliver(invoiceEvent({ subscriptionId: 'sub_sho618_retry' }))
    const first = metaEvents().map((event) => event.event_id)
    const firstCometly = cometlyCalls()[0]?.body.idempotency_key

    await deliver(invoiceEvent({ subscriptionId: 'sub_sho618_retry' }))
    const second = metaEvents().map((event) => event.event_id)

    // One event since SHO-635: the money moving is a Purchase, and the old
    // Subscribe twin is gone.
    expect(first).toEqual(['inv_sub_sho618_retry'])
    expect(second).toEqual(first)
    expect(cometlyCalls()[0]?.body.idempotency_key).toBe(firstCometly)
  })

  test('AC2: a direct (non-trial) subscription renewal reports nothing', async () => {
    await buyer({ subscriptionId: 'sub_sho618_direct', trialEnd: null })

    await deliver(invoiceEvent({ subscriptionId: 'sub_sho618_direct' }))

    expect(metaCalls()).toHaveLength(0)
    expect(cometlyCalls()).toHaveLength(0)
  })

  test('AC2: a converted trial’s later renewal reports nothing', async () => {
    await buyer({ subscriptionId: 'sub_sho618_second_month' })

    await deliver(
      invoiceEvent({
        subscriptionId: 'sub_sho618_second_month',
        invoiceId: 'in_sho618_renewal',
        amountPaid: 4800,
        periodStart: TRIAL_END + MONTH,
      }),
    )

    expect(metaCalls()).toHaveLength(0)
    expect(cometlyCalls()).toHaveLength(0)
  })

  test('AC2: the $0 invoice that starts the trial reports nothing', async () => {
    await buyer({ subscriptionId: 'sub_sho618_trial_start', status: 'trialing' })

    await deliver(
      invoiceEvent({
        subscriptionId: 'sub_sho618_trial_start',
        invoiceId: 'in_sho618_trial_start',
        amountPaid: 0,
        periodStart: TRIAL_END - 14 * 24 * 3600,
      }),
    )

    expect(metaCalls()).toHaveLength(0)
    expect(cometlyCalls()).toHaveLength(0)
  })

  test('the legacy `invoice.subscription` shape is the same conversion', async () => {
    await buyer({ subscriptionId: 'sub_sho618_legacy' })

    await deliver(invoiceEvent({ subscriptionId: 'sub_sho618_legacy', shape: 'legacy' }))

    // Both invoice shapes resolve to the same subscription, so the purchase is
    // reported once — and only once, now that Subscribe is gone (SHO-635).
    expect(metaEvents().map((event) => event.event_id)).toEqual(['inv_sub_sho618_legacy'])
  })

  test('AC4: with no vendor secret there is no request and no log', async () => {
    const token = process.env.META_CAPI_ACCESS_TOKEN
    const pixel = process.env.FB_PIXEL_ID
    const cometly = process.env.COMETLY_API_KEY
    delete process.env.META_CAPI_ACCESS_TOKEN
    delete process.env.FB_PIXEL_ID
    delete process.env.COMETLY_API_KEY

    const logged: string[] = []
    const realWarn = console.warn
    const realLog = console.log
    const realError = console.error
    const capture = (...args: unknown[]) => {
      logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
    }
    console.warn = capture as any
    console.log = capture as any
    console.error = capture as any

    try {
      await buyer({ subscriptionId: 'sub_sho618_no_secrets' })
      await deliver(invoiceEvent({ subscriptionId: 'sub_sho618_no_secrets' }))
    } finally {
      console.warn = realWarn
      console.log = realLog
      console.error = realError
      process.env.META_CAPI_ACCESS_TOKEN = token
      process.env.FB_PIXEL_ID = pixel
      process.env.COMETLY_API_KEY = cometly
    }

    expect(outbound).toHaveLength(0)
    // Nothing about a conversion — no vendor, no lookup failure: a stack
    // without the secrets is a configuration fact, not an error.
    expect(logged.filter((line) => /conversion|MetaCAPI|Cometly/i.test(line))).toEqual([])
  })
})
