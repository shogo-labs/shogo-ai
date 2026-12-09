// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-694 QA — a defaulted overage invoice keeps overage paused.
 *
 * §B of the card is a *removal*: the `invoice.voided` / `invoice.marked_
 * uncollectible` webhook must stop calling `releaseOverageInvoice`. The dev's
 * unit suite covers `reconcileOutstandingOverage` and `markOverageInvoicePaid`
 * directly, but nothing exercised the webhook itself — and putting that one call
 * back is a one-line revert no test would catch. A voided block that silently
 * releases its hold lets the workspace run up another one, which is the bug this
 * card exists to close.
 *
 * So this boots the real cloud `server.ts` on a real SQLite database and POSTs
 * **genuinely signed** Stripe events at `/api/webhooks/stripe`. Only the Stripe
 * API objects are stubbed; signature verification is the real SDK.
 *
 * Covered:
 *  - AC4 `invoice.voided` keeps the hold and the next request is still refused
 *    `overage_payment_pending`, with nothing new invoiced;
 *  - AC4 `invoice.marked_uncollectible` keeps the hold the same way;
 *  - AC4 an uncollectible invoice paid later clears the hold and overage resumes;
 *  - AC14 `reconcileOutstandingOverage` sees a void invoice in Stripe and keeps
 *    the hold (the pre-SHO-694 code released it from there too);
 *  - AC10 a retried prepay from the same wallet state reuses the same Stripe
 *    idempotency key, so the customer is never charged for two first blocks.
 *
 * Run: bun test ./src/__tests__/qa-sho694-overage-hold-webhook.e2e.test.ts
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

const WEBHOOK_SECRET = 'whsec_sho694_e2e'
process.env.STRIPE_SECRET_KEY = 'sk_test_sho694'
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.BETTER_AUTH_SECRET = 'sho694-e2e-secret-0123456789abcdef0123'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3994'
process.env.APP_URL = 'http://127.0.0.1:3994'
delete process.env.META_CAPI_ACCESS_TOKEN
delete process.env.FB_PIXEL_ID
delete process.env.COMETLY_API_KEY
// `markOverageInvoicePaid` notifies the billing admins; `bun test` preloads
// `src/__tests__/preload-sdk-mocks.ts`, which replaces the email module with a
// recorder, so nothing leaves the process.

// The real SDK, captured before the module is replaced, so the webhook's
// signature check is genuine.
const RealStripe = (await import('stripe')).default as any
const realStripe = new RealStripe('sk_test_sho694')

interface StripeCall {
  method: string
  args: any[]
}

const stripeCalls: StripeCall[] = []
/** What `invoices.retrieve` answers (reconcile reads this). */
let invoiceStatus = 'void'
/** What `finalizeInvoice` reports as the total; a mismatch aborts the claim. */
let finalizeTotal = 2500

class StripeStub {
  webhooks = realStripe.webhooks
  subscriptions = {
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'subscriptions.retrieve', args: [id] })
      return {
        id,
        object: 'subscription',
        status: 'active',
        default_payment_method: 'pm_sho694',
        metadata: {},
        items: { data: [] },
      }
    },
  }
  customers = {
    retrieve: async (id: string) => ({ id, object: 'customer', metadata: {} }),
  }
  invoices = {
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'invoices.retrieve', args: [id] })
      return { id, object: 'invoice', status: invoiceStatus, hosted_invoice_url: 'https://invoice.stripe.com/i/sho694' }
    },
    create: async (params: any, opts?: any) => {
      stripeCalls.push({ method: 'invoices.create', args: [params, opts] })
      return { id: `in_sho694_${stripeCalls.length}`, object: 'invoice', status: 'open', total: finalizeTotal }
    },
    finalizeInvoice: async (id: string) => {
      stripeCalls.push({ method: 'invoices.finalizeInvoice', args: [id] })
      return { id, object: 'invoice', status: 'open', total: finalizeTotal, hosted_invoice_url: 'https://invoice.stripe.com/i/sho694' }
    },
    pay: async (id: string) => {
      stripeCalls.push({ method: 'invoices.pay', args: [id] })
      // Declined: the prepay test wants a deterministic, unpaid invoice.
      throw new Error('card_declined')
    },
  }
  invoiceItems = {
    create: async (params: any, opts?: any) => {
      stripeCalls.push({ method: 'invoiceItems.create', args: [params, opts] })
      return { id: 'ii_sho694', object: 'invoiceitem' }
    },
  }
}

mock.module('stripe', () => ({ default: StripeStub }))

const server = (await import('../server')).default as any
const billing = await import('../services/billing.service')

const db = prisma as any

/** Stripe's signature header: `t=<unix>,v1=<hex HMAC-SHA256 of "t.payload">`. */
function stripeSignature(payload: string, secret: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')
  return `t=${timestamp},v1=${v1}`
}

function signedEvent(event: Record<string, unknown>) {
  const payload = JSON.stringify(event)
  return new Request('http://127.0.0.1:3994/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': stripeSignature(payload, WEBHOOK_SECRET) },
    body: payload,
  })
}

async function deliver(event: Record<string, unknown>) {
  const response = await server.fetch(signedEvent(event))
  expect(response.status).toBe(200)
  return response
}

/** An `overage_block` invoice event with the metadata the webhook reads. */
function overageInvoiceEvent(type: string, workspaceId: string, invoiceId: string, amountPaid = 2500) {
  return {
    id: `evt_sho694_${crypto.randomUUID().slice(0, 8)}`,
    object: 'event',
    type,
    data: {
      object: {
        id: invoiceId,
        object: 'invoice',
        customer: 'cus_sho694',
        amount_paid: amountPaid,
        currency: 'usd',
        hosted_invoice_url: 'https://invoice.stripe.com/i/sho694',
        metadata: { kind: 'overage_block', workspaceId, reason: 'block' },
      },
    },
  }
}

/**
 * A card-backed workspace with an exhausted window, one paid block and an
 * outstanding $25 block — i.e. exactly the state a defaulted invoice leaves.
 */
async function defaultedWorkspace(invoiceId: string) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({ data: { name: `qa-${suffix}`, email: `qa-${suffix}@example.com` } })
  const workspace = await db.workspace.create({
    data: { name: `QA ${suffix}`, slug: `qa-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner' } })
  const now = new Date()
  await db.subscription.create({
    data: {
      workspaceId: workspace.id,
      stripeSubscriptionId: `sub_sho694_${suffix}`,
      stripeCustomerId: `cus_sho694_${suffix}`,
      planId: 'pro',
      seats: 1,
      status: 'active',
      billingInterval: 'monthly',
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 3600 * 1000),
      firstPaidAt: now,
    },
  })
  const wallet = await db.usageWallet.create({
    data: {
      workspaceId: workspace.id,
      monthlyIncludedUsd: 0,
      dailyIncludedUsd: 0,
      overageEnabled: true,
      overageHardLimitUsd: null,
      overageAccumulatedUsd: 0,
      overageBilledUsd: 25,
      overagePaidBlocks: 1,
      overageOutstandingInvoiceId: invoiceId,
      overageOutstandingUsd: 25,
      overageOutstandingInvoiceUrl: 'https://invoice.stripe.com/i/sho694',
      anniversaryDay: now.getDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
      fiveHourWindowStart: now,
      fiveHourUsedUsd: 999,
      weeklyWindowStart: now,
      weeklyUsedUsd: 999,
    },
  })
  return { workspace, wallet }
}

/** A card-backed workspace that has never paid an overage block. */
async function freshPrepayWorkspace() {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({ data: { name: `pre-${suffix}`, email: `pre-${suffix}@example.com` } })
  const workspace = await db.workspace.create({
    data: { name: `Prepay ${suffix}`, slug: `prepay-${suffix}`, kind: 'team' },
  })
  await db.member.create({ data: { userId: user.id, workspaceId: workspace.id, role: 'owner' } })
  const now = new Date()
  await db.subscription.create({
    data: {
      workspaceId: workspace.id,
      stripeSubscriptionId: `sub_pre_${suffix}`,
      stripeCustomerId: `cus_pre_${suffix}`,
      planId: 'pro',
      seats: 1,
      status: 'active',
      billingInterval: 'monthly',
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 3600 * 1000),
      firstPaidAt: now,
    },
  })
  await db.usageWallet.create({
    data: {
      workspaceId: workspace.id,
      monthlyIncludedUsd: 0,
      dailyIncludedUsd: 0,
      overageEnabled: true,
      overageHardLimitUsd: null,
      overageAccumulatedUsd: 0,
      overageBilledUsd: 0,
      overagePaidBlocks: 0,
      anniversaryDay: now.getDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
    },
  })
  return workspace
}

beforeEach(() => {
  stripeCalls.length = 0
  invoiceStatus = 'void'
  finalizeTotal = 2500
  billing.clearOverageEligibilityCache()
})

afterAll(async () => {
  await db.$disconnect?.()
})

describe('SHO-694 AC4: a defaulted overage invoice keeps the hold', () => {
  test('invoice.voided does not release the hold, and the request is still refused', async () => {
    const invoiceId = 'in_sho694_void'
    const { workspace } = await defaultedWorkspace(invoiceId)

    await deliver(overageInvoiceEvent('invoice.voided', workspace.id, invoiceId))

    const wallet = await db.usageWallet.findUnique({ where: { workspaceId: workspace.id } })
    // The bug this card closes: a voided block used to clear these three.
    expect(wallet.overageOutstandingInvoiceId).toBe(invoiceId)
    expect(wallet.overageOutstandingUsd).toBe(25)
    expect(wallet.overageOutstandingInvoiceUrl).toBe('https://invoice.stripe.com/i/sho694')

    expect(await billing.checkUsageBalance(workspace.id, 1)).toEqual({
      ok: false,
      reason: 'overage_payment_pending',
    })
    // Nothing new is invoiced while the hold stands.
    stripeCalls.length = 0
    expect(await billing.chargeOverageBlocks(workspace.id)).toBe(0)
    expect(stripeCalls.some((call) => call.method === 'invoices.create')).toBe(false)
  })

  test('invoice.marked_uncollectible does not release the hold either', async () => {
    const invoiceId = 'in_sho694_uncollectible'
    const { workspace } = await defaultedWorkspace(invoiceId)

    await deliver(overageInvoiceEvent('invoice.marked_uncollectible', workspace.id, invoiceId))

    const wallet = await db.usageWallet.findUnique({ where: { workspaceId: workspace.id } })
    expect(wallet.overageOutstandingInvoiceId).toBe(invoiceId)
    expect(await billing.checkUsageBalance(workspace.id, 1)).toEqual({
      ok: false,
      reason: 'overage_payment_pending',
    })
  })

  test('paying the uncollectible invoice later clears the hold and overage resumes', async () => {
    const invoiceId = 'in_sho694_paid_later'
    const { workspace } = await defaultedWorkspace(invoiceId)

    await deliver(overageInvoiceEvent('invoice.marked_uncollectible', workspace.id, invoiceId))
    await deliver(overageInvoiceEvent('invoice.payment_succeeded', workspace.id, invoiceId))

    const wallet = await db.usageWallet.findUnique({ where: { workspaceId: workspace.id } })
    expect(wallet.overageOutstandingInvoiceId).toBeNull()
    expect(wallet.overageOutstandingUsd).toBe(0)
    // A paid full block advances the trust ladder, exactly as before SHO-694.
    expect(wallet.overagePaidBlocks).toBe(2)
    expect(await billing.checkUsageBalance(workspace.id, 1)).toEqual({ ok: true })
  })

  test('reconcileOutstandingOverage keeps a void invoice held', async () => {
    const invoiceId = 'in_sho694_reconcile_void'
    const { workspace } = await defaultedWorkspace(invoiceId)

    invoiceStatus = 'void'
    expect(await billing.reconcileOutstandingOverage(workspace.id, invoiceId)).toBe(false)

    const wallet = await db.usageWallet.findUnique({ where: { workspaceId: workspace.id } })
    expect(wallet.overageOutstandingInvoiceId).toBe(invoiceId)
  })
})

describe('SHO-694 AC10: a retried prepay reuses the same Stripe invoice', () => {
  test('the idempotency key is derived from the wallet state, not the clock', async () => {
    const workspace = await freshPrepayWorkspace()

    // First attempt never records the charge (the invoice total it got back is
    // not the amount it asked for), so the wallet keeps its original state.
    finalizeTotal = 9999
    expect(await billing.chargeOverageBlocks(workspace.id, { reason: 'prepay' })).toBe(0)
    const firstCreate = stripeCalls.find((call) => call.method === 'invoices.create')
    expect(firstCreate).toBeTruthy()
    const firstKey = (firstCreate!.args[1] as any)?.idempotencyKey

    // The retry runs from the same wallet state and must ask Stripe for the
    // same invoice, so the customer is charged for one first block, not two.
    finalizeTotal = 2500
    expect(await billing.chargeOverageBlocks(workspace.id, { reason: 'prepay' })).toBe(1)

    const creates = stripeCalls.filter((call) => call.method === 'invoices.create')
    expect(creates).toHaveLength(2)
    expect((creates[1]!.args[1] as any)?.idempotencyKey).toBe(firstKey)
    expect(firstKey).toContain(`overage:${workspace.id}:0:0`)
    // Both are the first block, billed ahead of use.
    for (const call of creates) {
      expect(call.args[0].metadata).toMatchObject({ kind: 'overage_block', reason: 'prepay' })
      expect(call.args[0].metadata.blockUsd).toBe('25')
    }
    const item = stripeCalls.find((call) => call.method === 'invoiceItems.create')
    expect(item?.args[0].amount).toBe(2500)
  })
})
