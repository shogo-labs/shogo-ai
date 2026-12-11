// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Report live Stripe subscriptions whose workspace no longer exists.
 *
 * SHO-688 fixed the cause: deleting a workspace now cancels its Stripe
 * subscriptions first. This finds the cases that happened *before* that fix —
 * a subscription that is still `active` (and will renew) with nothing behind it
 * to bill — so support can cancel them by hand. The Dec 3, 2026 case was a $156
 * Business annual on a workspace deleted four hours after purchase.
 *
 * **Dry run only.** It prints a table and writes nothing, to Stripe or the DB.
 *
 * How a subscription is attributed to a workspace, in order:
 *   1. `metadata.workspaceId` on the subscription;
 *   2. our own `subscriptions.stripeSubscriptionId` row (the local row exists
 *      even when the workspace is gone? no — the cascade removes it, so this
 *      only catches rows whose workspace was deleted without the cascade);
 *   3. `billing_accounts.stripe_customerId` → workspace, for a customer whose
 *      billing account still resolves.
 * A subscription none of those attribute is reported as `unknown` — not as an
 * orphan, because we cannot prove the workspace is gone.
 *
 *   STRIPE_SECRET_KEY=sk_live_... DATABASE_URL=<primary> bun apps/api/scripts/find-orphaned-subscriptions.ts
 */
import Stripe from 'stripe'
import { prisma } from '../src/lib/prisma'

export type OrphanAttribution = 'metadata' | 'subscription_row' | 'billing_account' | 'unknown'

export interface OrphanCandidate {
  subscriptionId: string
  customerId: string | null
  status: string
  plan: string
  interval: string | null
  amountUsd: number | null
  currentPeriodEnd: string | null
  workspaceId: string | null
  attribution: OrphanAttribution
  /** True only when a workspace id was resolved and no such workspace exists. */
  orphaned: boolean
}

export interface FindOrphanedSubscriptionsOptions {
  stripe: {
    subscriptions: {
      list(params?: Record<string, unknown>): Promise<{ data: any[]; has_more?: boolean }> | any
    }
  }
  prisma: any
  /** Statuses to scan. Stripe keeps `past_due` subscriptions renewing too. */
  statuses?: string[]
}

function amountOf(subscription: any): number | null {
  const items = subscription?.items?.data
  if (!Array.isArray(items) || items.length === 0) return null
  let cents = 0
  for (const item of items) {
    const price = item?.price
    const unit = Number(price?.unit_amount ?? 0)
    const quantity = Number(item?.quantity ?? 1)
    if (!price?.recurring) continue
    // Annual prices are per year: divide so the column compares like-for-like.
    cents += price.recurring.interval === 'year' ? (unit * quantity) / 12 : unit * quantity
  }
  return Math.round(cents) / 100
}

export async function findOrphanedSubscriptions(
  options: FindOrphanedSubscriptionsOptions,
): Promise<OrphanCandidate[]> {
  const { stripe, prisma } = options
  const statuses = options.statuses ?? ['active', 'trialing', 'past_due']

  const found: any[] = []
  for (const status of statuses) {
    let startingAfter: string | undefined
    // Page until Stripe says there are no more.
    for (;;) {
      const page: any = await stripe.subscriptions.list({
        status,
        limit: 100,
        expand: ['data.items.data.price'],
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
      const data = Array.isArray(page?.data) ? page.data : []
      found.push(...data)
      if (!page?.has_more || data.length === 0) break
      startingAfter = data[data.length - 1]?.id
    }
  }

  const candidates: OrphanCandidate[] = []
  for (const subscription of found) {
    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : (subscription.customer?.id ?? null)

    let workspaceId: string | null = subscription.metadata?.workspaceId ?? null
    let attribution: OrphanAttribution = workspaceId ? 'metadata' : 'unknown'

    if (!workspaceId) {
      const row = await prisma.subscription.findUnique({
        where: { stripeSubscriptionId: subscription.id },
        select: { workspaceId: true },
      })
      if (row?.workspaceId) {
        workspaceId = row.workspaceId
        attribution = 'subscription_row'
      }
    }

    if (!workspaceId && customerId) {
      const account = await prisma.billingAccount.findFirst({
        where: { stripeCustomerId: customerId },
        select: { workspaceId: true },
      })
      if (account?.workspaceId) {
        workspaceId = account.workspaceId
        attribution = 'billing_account'
      }
    }

    let orphaned = false
    if (workspaceId) {
      const workspace = await prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true },
      })
      orphaned = !workspace
    }

    const price = subscription?.items?.data?.[0]?.price
    candidates.push({
      subscriptionId: subscription.id,
      customerId,
      status: subscription.status ?? 'unknown',
      plan: price?.nickname ?? price?.id ?? 'unknown',
      interval: price?.recurring?.interval ?? null,
      amountUsd: amountOf(subscription),
      currentPeriodEnd: subscription.current_period_end
        ? new Date(subscription.current_period_end * 1000).toISOString()
        : null,
      workspaceId,
      attribution,
      orphaned,
    })
  }

  return candidates
}

async function main() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY is required')
  const stripe = new Stripe(key)

  const candidates = await findOrphanedSubscriptions({ stripe: stripe as any, prisma })
  const orphaned = candidates.filter((candidate) => candidate.orphaned)

  console.log(
    `[orphaned-subscriptions] ${candidates.length} live subscription(s) checked, ${orphaned.length} orphaned`,
  )
  if (orphaned.length > 0) {
    console.table(
      orphaned.map((candidate) => ({
        subscription: candidate.subscriptionId,
        workspace: candidate.workspaceId,
        plan: candidate.plan,
        interval: candidate.interval,
        usdPerMonth: candidate.amountUsd,
        status: candidate.status,
        renews: candidate.currentPeriodEnd,
      })),
    )
    // The two routes that should prevent this now: deleting a workspace cancels
    // its subscriptions (SHO-688), and `customer.subscription.deleted` marks the
    // local row canceled. Anything here predates them or came from a surface
    // that bypassed both (a manual Stripe cancel, a migrated customer).
    console.log(
      '[orphaned-subscriptions] cancel these in Stripe, or record them for support to refund.',
    )
  } else {
    console.log('[orphaned-subscriptions] no orphaned subscriptions found.')
  }

  const unresolved = candidates.filter((candidate) => candidate.attribution === 'unknown')
  if (unresolved.length > 0) {
    console.log(
      `[orphaned-subscriptions] ${unresolved.length} subscription(s) could not be attributed to a workspace:`,
    )
    console.table(
      unresolved.map((candidate) => ({
        subscription: candidate.subscriptionId,
        customer: candidate.customerId,
        plan: candidate.plan,
        status: candidate.status,
      })),
    )
  }

  // Report only: this script never writes.
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[orphaned-subscriptions] failed:', err)
    process.exit(1)
  })
}
