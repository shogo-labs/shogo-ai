// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
// test-clock: format-only — the seeded billing period dates are asserted as ISO
// strings; nothing here compares them against the current time.
/**
 * SHO-688 QA — `customer.subscription.deleted` after the workspace is gone is a
 * clean no-op.
 *
 * The card's acceptance criterion is about the **webhook**, not about the four
 * steps it happens to run today: canceling a plan during a delete makes Stripe
 * send this event, and it arrives either just before or just after the cascade
 * has removed the `subscriptions` / `instance_subscriptions` /
 * `course_enrollments` rows. If the handler threw on the missing row, Stripe
 * would redeliver it for days against a 500.
 *
 * So this boots the real cloud `server.ts` on a real SQLite database and POSTs
 * a **genuinely signed** `customer.subscription.deleted` for a subscription
 * whose workspace was deleted a moment earlier. Only the Stripe *API* calls are
 * stubbed; signature verification is the real SDK. Row counts are captured
 * before and after, so "writes nothing" is proven across every table the branch
 * touches, not just `subscriptions`.
 *
 * The sibling acceptance file (`sho-688-workspace-delete-billing.acceptance.test.ts`)
 * covers the delete paths themselves; this one covers the webhook that races
 * them.
 *
 * Run: bun test ./src/__tests__/qa-sho688-webhook-after-delete.e2e.test.ts
 */
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (billing, trial, affiliates).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

const WEBHOOK_SECRET = 'whsec_sho688_e2e'
process.env.STRIPE_SECRET_KEY = 'sk_test_sho688'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET
process.env.BETTER_AUTH_SECRET = 'sho688-e2e-secret-0123456789abcdef0123'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3997'
process.env.APP_URL = 'http://127.0.0.1:3997'
// No vendor/affiliate fan-out: this event must not reach the network at all.
delete process.env.META_CAPI_ACCESS_TOKEN
delete process.env.COMETLY_API_KEY
delete process.env.SHOGO_AFFILIATES_NATIVE

// The real SDK, captured before the module is replaced, so the signature check
// in the route is genuine.
const RealStripe = (await import('stripe')).default as any
const realStripe = new RealStripe('sk_test_sho688')

/** Stripe API state: the subscription is already canceled in Stripe. */
const stripeState = {
  subscriptionId: 'sub_unset',
  subscriptionRetrieved: 0,
}

class StripeStub {
  webhooks = realStripe.webhooks
  subscriptions = {
    // The cancellation already happened (that is why the webhook fired); any
    // lookup the handler makes must come back canceled, never throw.
    retrieve: async (id: string) => {
      stripeState.subscriptionRetrieved += 1
      return {
        id,
        object: 'subscription',
        status: 'canceled',
        current_period_start: 1_800_000_000,
        current_period_end: 1_800_000_000 + 30 * 24 * 3600,
        cancel_at_period_end: false,
        metadata: {},
        items: { data: [] },
      }
    },
    update: async (id: string) => ({ id, object: 'subscription', status: 'canceled' }),
    cancel: async (id: string) => ({ id, object: 'subscription', status: 'canceled' }),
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

const db = prisma as any

/** Stripe's signature header: `t=<unix>,v1=<hex HMAC-SHA256 of "t.payload">`. */
function signedEvent(event: Record<string, unknown>) {
  const payload = JSON.stringify(event)
  const timestamp = Math.floor(Date.now() / 1000)
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${payload}`).digest('hex')
  return new Request('http://127.0.0.1:3997/api/webhooks/stripe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': `t=${timestamp},v1=${v1}`,
    },
    body: payload,
  })
}

function subscriptionDeletedEvent(subscriptionId: string) {
  return {
    id: `evt_${crypto.randomUUID()}`,
    object: 'event',
    api_version: '2025-01-27.acacia',
    created: Math.floor(Date.now() / 1000),
    type: 'customer.subscription.deleted',
    data: {
      object: {
        id: subscriptionId,
        object: 'subscription',
        status: 'canceled',
        customer: 'cus_sho688',
        metadata: {},
        items: { data: [] },
        current_period_start: 1_800_000_000,
        current_period_end: 1_800_000_000 + 30 * 24 * 3600,
        cancel_at_period_end: false,
        canceled_at: Math.floor(Date.now() / 1000),
      },
    },
  }
}

/** Every table this webhook branch can write to. */
async function rowCounts() {
  const [subscriptions, instances, enrollments, installs, trials, workspaces] = await Promise.all([
    db.subscription.count(),
    db.instanceSubscription.count(),
    db.courseEnrollment.count(),
    db.marketplaceInstall.count(),
    // `trialRedemption` is cloud-only (Postgres). The SQLite client has no
    // delegate; the handler's call throws inside its own try/catch, which is
    // part of what this test proves is survivable.
    Promise.resolve(null),
    db.workspace.count(),
  ])
  return { subscriptions, instances, enrollments, installs, trials, workspaces }
}

const suffix = crypto.randomUUID().slice(0, 8)

async function billedWorkspaceWithSubscription() {
  const user = await db.user.create({
    data: { name: `sho688-wh-${suffix}`, email: `sho688-wh-${crypto.randomUUID().slice(0, 8)}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: `Webhook ${suffix}`, slug: `webhook-${crypto.randomUUID().slice(0, 10)}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner' } })
  const subscription = await db.subscription.create({
    data: {
      workspaceId: workspace.id,
      stripeSubscriptionId: `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      stripeCustomerId: 'cus_sho688',
      planId: 'business',
      seats: 3,
      status: 'active',
      billingInterval: 'annual',
      currentPeriodStart: new Date('2026-12-03T00:00:00Z'),
      currentPeriodEnd: new Date('2027-12-03T00:00:00Z'),
    },
  })
  return { user, workspace, subscription }
}

afterAll(() => {
  delete process.env.STRIPE_SECRET_KEY
  delete process.env.STRIPE_WEBHOOK_SECRET
})

describe('customer.subscription.deleted for a subscription whose workspace is gone', () => {
  test('answers 200 and writes nothing', async () => {
    const { workspace, subscription } = await billedWorkspaceWithSubscription()
    // The delete already canceled the plan in Stripe and dropped the rows; this
    // event is what arrives afterwards.
    await db.workspace.delete({ where: { id: workspace.id } })

    const before = await rowCounts()
    const response = await server.fetch(signedEvent(subscriptionDeletedEvent(subscription.stripeSubscriptionId)))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ received: true })

    expect(await rowCounts()).toEqual(before)
    // Nothing was resurrected, and nothing tried to re-cancel in Stripe.
    expect(await db.subscription.findFirst({ where: { stripeSubscriptionId: subscription.stripeSubscriptionId } })).toBeNull()
    expect(stripeState.subscriptionRetrieved).toBe(0)
  })

  test('a redelivery of the same event is still 200 and still writes nothing', async () => {
    const { workspace, subscription } = await billedWorkspaceWithSubscription()
    await db.workspace.delete({ where: { id: workspace.id } })

    const event = subscriptionDeletedEvent(subscription.stripeSubscriptionId)
    const before = await rowCounts()
    for (let i = 0; i < 2; i++) {
      const response = await server.fetch(signedEvent(event as unknown as Record<string, unknown>))
      expect(response.status).toBe(200)
    }
    expect(await rowCounts()).toEqual(before)
  })

  test('the live plan row is marked canceled when the workspace still exists', async () => {
    // The same event on a workspace that was not deleted through the new path
    // (a plan canceled from the Billing portal) must still sync the row — the
    // no-op above must not be "the handler does nothing any more".
    const { workspace, subscription } = await billedWorkspaceWithSubscription()
    const response = await server.fetch(signedEvent(subscriptionDeletedEvent(subscription.stripeSubscriptionId)))
    expect(response.status).toBe(200)

    const row = await db.subscription.findFirst({ where: { stripeSubscriptionId: subscription.stripeSubscriptionId } })
    expect(row?.status).toBe('canceled')
    expect(row?.cancelAtPeriodEnd).toBe(false)
    expect(row?.workspaceId).toBe(workspace.id)
  })
})
