// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Reconcile DB subscriptions still marked active/trialing/past_due against
 * Stripe.
 *
 * Two desyncs this fixes:
 *
 *   1. **Status** — `customer.subscription.deleted` used to skip seat-plan
 *      subscriptions, so subscriptions canceled in Stripe stayed `active` in the
 *      DB and kept their paid tier (and overage) indefinitely.
 *   2. **Billing period and interval (SHO-686)** — every period read used the
 *      subscription-level `current_period_*`, which Stripe moved onto the
 *      subscription *items* in `2025-03-31.basil`, so each sync wrote
 *      `now + 30 days`. Annual rows therefore read as one-month periods and a
 *      mid-cycle seat change moved a monthly row's renewal date. The read now
 *      goes through `subscriptionPeriodOf` / `billingIntervalOf`, and this run
 *      backfills the rows written before that fix.
 *
 * `subscriptions` is replicated across regions, so run it once against the
 * primary:
 *
 *   STRIPE_SECRET_KEY=sk_live_... DATABASE_URL=<us primary> bun apps/api/scripts/reconcile-subscription-status.ts
 *   ... --apply   # write the changes
 *
 * Dry run is the default: it prints what changed and writes nothing.
 */
import Stripe from 'stripe'
import { prisma } from '../src/lib/prisma'
import { STRIPE_API_VERSION } from '../src/lib/stripe-helpers'
import {
  billingIntervalOf,
  subscriptionPeriodOf,
} from '../src/services/stripe-subscription-sync.service'

/** The row shape this script reads; a subset of `Subscription` / `InstanceSubscription`. */
export interface ReconcileRow {
  id: string
  workspaceId: string
  planId: string | null
  status: string
  billingInterval: string | null
  currentPeriodStart: Date
  currentPeriodEnd: Date
}

export interface StatusChange {
  id: string
  workspaceId: string
  table: 'subscription' | 'instance_subscription'
  planId: string | null
  from: string
  to: string
}

export interface BillingChange {
  id: string
  workspaceId: string
  table: 'subscription' | 'instance_subscription'
  planId: string | null
  intervalFrom: string
  intervalTo: string
  periodEndFrom: string
  periodEndTo: string
}

export interface ReconcileSummary {
  checked: number
  statusChanges: StatusChange[]
  billingChanges: BillingChange[]
}

/** A Stripe subscription reduced to what this script reads. */
type StripeSubLike = Parameters<typeof subscriptionPeriodOf>[0]

/** Map a Stripe status onto the statuses our rows use. */
export function normalizeStripeStatus(stripeStatus: string): string {
  if (stripeStatus === 'incomplete_expired') return 'canceled'
  if (stripeStatus === 'unpaid') return 'past_due'
  return stripeStatus
}

const WRITABLE_STATUSES = ['canceled', 'past_due', 'active', 'trialing', 'paused']

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString()
}

/** One row's status + billing drift against the live Stripe subscription. */
export function planRowReconcile(
  row: ReconcileRow,
  table: StatusChange['table'],
  stripeSub: StripeSubLike,
): { status: StatusChange | null; billing: BillingChange | null } {
  const to = normalizeStripeStatus(String(stripeSub.status ?? 'canceled'))
  const status =
    to !== row.status && WRITABLE_STATUSES.includes(to)
      ? {
          id: row.id,
          workspaceId: row.workspaceId,
          table,
          planId: row.planId,
          from: row.status,
          to,
        }
      : null

  const period = subscriptionPeriodOf(stripeSub)
  // `derived` means Stripe sent no period at all; the stored value is the best
  // thing we have, so never overwrite it with a guess.
  if (period.source === 'derived') return { status, billing: null }

  const interval = billingIntervalOf(stripeSub, row.billingInterval)
  const storedEnd = Math.floor(row.currentPeriodEnd.getTime() / 1000)
  const storedStart = Math.floor(row.currentPeriodStart.getTime() / 1000)
  const periodMoved = storedEnd !== Math.floor(period.end / 1000) || storedStart !== Math.floor(period.start / 1000)
  const intervalMoved = interval !== (row.billingInterval ?? 'monthly')
  if (!periodMoved && !intervalMoved) return { status, billing: null }

  return {
    status,
    billing: {
      id: row.id,
      workspaceId: row.workspaceId,
      table,
      planId: row.planId,
      intervalFrom: row.billingInterval ?? 'unknown',
      intervalTo: interval,
      periodEndFrom: isoSeconds(row.currentPeriodEnd.getTime()),
      periodEndTo: isoSeconds(period.end),
    },
  }
}

const SUBSCRIPTION_SELECT = {
  id: true,
  workspaceId: true,
  planId: true,
  status: true,
  billingInterval: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  stripeSubscriptionId: true,
} as const

const INSTANCE_SELECT = {
  id: true,
  workspaceId: true,
  instanceSize: true,
  status: true,
  billingInterval: true,
  currentPeriodStart: true,
  currentPeriodEnd: true,
  stripeSubscriptionId: true,
} as const

export async function reconcileSubscriptions(opts: {
  stripe: { subscriptions: { retrieve: (id: string) => Promise<any> } }
  db?: {
    subscription: { findMany: (args: any) => Promise<any[]>; update: (args: any) => Promise<any> }
    instanceSubscription: { findMany: (args: any) => Promise<any[]>; update: (args: any) => Promise<any> }
  }
  apply?: boolean
  log?: (line: string) => void
}): Promise<ReconcileSummary> {
  const db = opts.db ?? (prisma as any)
  const log = opts.log ?? ((line: string) => console.log(line))
  const apply = opts.apply === true

  const rows = await db.subscription.findMany({
    where: { status: { in: ['active', 'trialing', 'past_due'] }, stripeSubscriptionId: { not: null } },
    select: SUBSCRIPTION_SELECT,
  })
  const instanceRows = await db.instanceSubscription.findMany({
    where: {
      status: { in: ['active', 'trialing', 'past_due'] },
      stripeSubscriptionId: { not: null },
    },
    select: INSTANCE_SELECT,
  })

  const statusChanges: StatusChange[] = []
  const billingChanges: BillingChange[] = []
  const billingWrites: Array<{ table: StatusChange['table']; id: string; stripeSub: StripeSubLike }> = []

  const plan = async (
    row: ReconcileRow,
    table: StatusChange['table'],
    stripeSubscriptionId: string,
  ) => {
    let stripeSub: StripeSubLike
    try {
      stripeSub = await opts.stripe.subscriptions.retrieve(stripeSubscriptionId)
    } catch (err: any) {
      if (err?.code !== 'resource_missing') throw err
      stripeSub = { id: stripeSubscriptionId, status: 'canceled' } as StripeSubLike
    }
    const { status, billing } = planRowReconcile(row, table, stripeSub)
    if (status) statusChanges.push(status)
    if (billing) {
      billingChanges.push(billing)
      billingWrites.push({ table, id: row.id, stripeSub })
    }
  }

  for (const row of rows) await plan(row as ReconcileRow, 'subscription', row.stripeSubscriptionId)
  for (const row of instanceRows) {
    await plan(
      { ...(row as ReconcileRow), planId: row.instanceSize ?? null },
      'instance_subscription',
      row.stripeSubscriptionId,
    )
  }

  const checked = rows.length + instanceRows.length
  if (statusChanges.length) console.table(statusChanges)
  if (billingChanges.length) console.table(billingChanges)
  log(
    `[reconcile-subs] ${checked} checked, ${statusChanges.length} status and ` +
      `${billingChanges.length} billing-period/interval row(s) out of sync`,
  )

  if (!apply) {
    if (statusChanges.length || billingChanges.length) {
      log('[reconcile-subs] dry run — re-run with --apply to write these changes.')
    }
    return { checked, statusChanges, billingChanges }
  }

  for (const change of statusChanges) {
    const table = change.table === 'subscription' ? db.subscription : db.instanceSubscription
    await table.update({
      where: { id: change.id },
      data: { status: change.to, ...(change.to === 'canceled' ? { cancelAtPeriodEnd: false } : {}) },
    })
  }
  for (const [index, billing] of billingChanges.entries()) {
    const write = billingWrites[index]
    const period = subscriptionPeriodOf(write.stripeSub)
    const table = billing.table === 'subscription' ? db.subscription : db.instanceSubscription
    await table.update({
      where: { id: billing.id },
      data: {
        billingInterval: billing.intervalTo,
        currentPeriodStart: new Date(period.start),
        currentPeriodEnd: new Date(period.end),
      },
    })
  }
  log(`[reconcile-subs] updated ${statusChanges.length} status(es) and ${billingChanges.length} billing row(s)`)
  return { checked, statusChanges, billingChanges }
}

if (import.meta.main) {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY is required')
  // Same pinned version as the API, so `current_period_*` sits on the items
  // here exactly as it does on a webhook payload.
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION })
  await reconcileSubscriptions({
    stripe: stripe as any,
    apply: process.argv.includes('--apply'),
  })
  await prisma.$disconnect()
}
