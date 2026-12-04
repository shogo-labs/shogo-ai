// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Find (and, with `--apply`, retire) workspaces that are paying twice (SHO-687).
 *
 * Before SHO-451 a second Checkout on a workspace that already subscribed
 * created a second live Stripe subscription while our row tracked only one, so
 * the other billed silently. `9873c02d` was one: Basic annual on `cus_VdX1…`
 * and Business monthly, 15 hours apart, on different customers.
 *
 * The dry run is the default and touches nothing. It lists every live Stripe
 * subscription, groups them by `metadata.workspaceId` and prints each workspace
 * with more than one: ids, customers, plans, amounts, created dates, and which
 * of them the DB row tracks.
 *
 * `--apply` runs `supersedeDuplicateSubscription` for each extra subscription
 * (the most recently created one wins, as in the webhook) and points the row at
 * the winner — so the DB and the money agree afterwards.
 *
 * Subscriptions are replicated across regions, so run it once against the
 * primary:
 *
 *   STRIPE_SECRET_KEY=sk_live_... DATABASE_URL=<us primary> bun apps/api/scripts/find-duplicate-subscriptions.ts
 *   ... --apply   # only with Russell's go-ahead
 */
import Stripe from 'stripe'
import { prisma } from '../src/lib/prisma'
import { STRIPE_API_VERSION } from '../src/lib/stripe-helpers'
import { planFromPriceId } from '../src/config/stripe-prices'
import { selectPlanItem } from '../src/services/stripe-subscription-sync.service'
import {
  isLiveSubscriptionStatus,
  retireDuplicateSubscription,
  supersedeDuplicateSubscription,
  syncFromStripe,
  type SupersedeStripe,
} from '../src/services/billing.service'

const APPLY = process.argv.includes('--apply')

export interface StripeSubscriptionLike {
  id: string
  status: string
  created: number
  customer?: string | { id?: string } | null
  metadata?: Record<string, string> | null
  items?: { data?: Array<{ id?: string; quantity?: number; price?: { id?: string; unit_amount?: number | null } | string | null }> } | null
}

export interface TrackedRow {
  workspaceId: string
  stripeSubscriptionId: string
  planId: string
  status: string
}

export interface DuplicateSubscription {
  id: string
  customer: string | null
  plan: string | null
  amountCents: number | null
  created: number
  /** True when this is the subscription the DB row points at. */
  tracked: boolean
}

export interface DuplicateWorkspace {
  workspaceId: string
  trackedSubscriptionId: string | null
  trackedStatus: string | null
  subscriptions: DuplicateSubscription[]
}

function customerIdOf(sub: StripeSubscriptionLike): string | null {
  const customer = sub.customer
  if (!customer) return null
  return typeof customer === 'string' ? customer : customer.id ?? null
}

function priceIdOf(item: NonNullable<NonNullable<StripeSubscriptionLike['items']>['data']>[number] | undefined): string | null {
  const price = item?.price
  if (!price) return null
  return typeof price === 'string' ? price : price.id ?? null
}

/**
 * Group live Stripe subscriptions by workspace and return the ones with more
 * than one, newest first. Pure: no writes, no API calls of its own.
 */
export function findDuplicateWorkspaces(
  liveSubscriptions: StripeSubscriptionLike[],
  rows: TrackedRow[],
): DuplicateWorkspace[] {
  const byWorkspace = new Map<string, StripeSubscriptionLike[]>()
  for (const sub of liveSubscriptions) {
    if (!isLiveSubscriptionStatus(sub.status)) continue
    const workspaceId = sub.metadata?.workspaceId
    if (!workspaceId) continue
    const list = byWorkspace.get(workspaceId) ?? []
    list.push(sub)
    byWorkspace.set(workspaceId, list)
  }

  const rowByWorkspace = new Map(rows.map((row) => [row.workspaceId, row]))
  const duplicates: DuplicateWorkspace[] = []
  for (const [workspaceId, subs] of byWorkspace) {
    if (subs.length < 2) continue
    const row = rowByWorkspace.get(workspaceId) ?? null
    duplicates.push({
      workspaceId,
      trackedSubscriptionId: row?.stripeSubscriptionId ?? null,
      trackedStatus: row?.status ?? null,
      subscriptions: [...subs]
        .sort((a, b) => b.created - a.created)
        .map((sub) => {
          const item = selectPlanItem(sub as any) as any
          const priceId = priceIdOf(item)
          return {
            id: sub.id,
            customer: customerIdOf(sub),
            plan: (priceId && planFromPriceId(priceId)) || sub.metadata?.planId || null,
            amountCents:
              typeof item?.price === 'object' && typeof item?.price?.unit_amount === 'number'
                ? item.price.unit_amount * Math.max(1, Math.floor(item.quantity ?? 1))
                : null,
            created: sub.created,
            tracked: row?.stripeSubscriptionId === sub.id,
          }
        }),
    })
  }
  return duplicates.sort((a, b) => (b.subscriptions[0]?.created ?? 0) - (a.subscriptions[0]?.created ?? 0))
}

/**
 * Every live subscription in the account, following `has_more`.
 *
 * Paged by hand rather than with `for await`: the SDK's `list()` returns a
 * promise subclass that also carries an async iterator, and relying on that
 * makes the walk untestable with a plain fake.
 */
async function listLiveSubscriptions(stripe: Stripe): Promise<StripeSubscriptionLike[]> {
  const live: StripeSubscriptionLike[] = []
  let startingAfter: string | undefined
  for (let page = 0; page < 100; page++) {
    const result: any = await stripe.subscriptions.list({
      status: 'all',
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
    for (const sub of result?.data ?? []) {
      if (isLiveSubscriptionStatus(sub?.status)) live.push(sub as StripeSubscriptionLike)
    }
    if (!result?.has_more) break
    startingAfter = result.data?.[result.data.length - 1]?.id
    if (!startingAfter) break
  }
  return live
}

/** Everything the sweep needs, so the dry-run test can drive it without Stripe. */
export async function findDuplicates(deps: {
  stripe: Pick<Stripe, 'subscriptions'>
  loadRows: (workspaceIds: string[]) => Promise<TrackedRow[]>
}): Promise<DuplicateWorkspace[]> {
  const live = await listLiveSubscriptions(deps.stripe as Stripe)
  const workspaceIds = [...new Set(live.map((sub) => sub.metadata?.workspaceId).filter(Boolean))] as string[]
  const rows = workspaceIds.length ? await deps.loadRows(workspaceIds) : []
  return findDuplicateWorkspaces(live, rows)
}

async function main(): Promise<void> {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY is required')
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION as any })

  const duplicates = await findDuplicates({
    stripe,
    loadRows: (workspaceIds) =>
      prisma.subscription.findMany({
        where: { workspaceId: { in: workspaceIds } },
        select: { workspaceId: true, stripeSubscriptionId: true, planId: true, status: true },
      }),
  })

  if (duplicates.length === 0) {
    console.log('[dup-subs] no workspace has more than one live subscription.')
    return
  }

  for (const duplicate of duplicates) {
    console.log(`\n[dup-subs] workspace ${duplicate.workspaceId} — DB row: ${duplicate.trackedSubscriptionId ?? 'none'} (${duplicate.trackedStatus ?? '-'})`)
    console.table(
      duplicate.subscriptions.map((sub) => ({
        id: sub.id,
        tracked: sub.tracked ? 'yes' : '',
        customer: sub.customer ?? '-',
        plan: sub.plan ?? '-',
        amount: sub.amountCents == null ? '-' : `$${(sub.amountCents / 100).toFixed(2)}`,
        created: new Date(sub.created * 1000).toISOString().slice(0, 10),
      })),
    )
  }
  const extra = duplicates.reduce((total, d) => total + d.subscriptions.length - 1, 0)
  console.log(`\n[dup-subs] ${duplicates.length} workspace(s) paying twice, ${extra} subscription(s) too many.`)

  if (!APPLY) {
    console.log('[dup-subs] dry run — nothing was cancelled or refunded. Re-run with --apply to supersede the extras.')
    return
  }

  for (const duplicate of duplicates) {
    const [winner, ...losers] = duplicate.subscriptions
    if (!winner) continue
    for (const loser of losers) {
      if (loser.id === duplicate.trackedSubscriptionId) {
        // The row still points at the older sub, so the winner takes the row:
        // `supersedeDuplicateSubscription` cancels the row's sub, and the row is
        // then written from the winner — never left billing a cancelled plan.
        const verdict = await supersedeDuplicateSubscription({
          stripe: stripe as unknown as SupersedeStripe,
          workspaceId: duplicate.workspaceId,
          incoming: {
            id: winner.id,
            customer: winner.customer,
            created: winner.created,
            status: 'active',
            planId: winner.plan,
          },
        })
        await writeRowFromStripe(stripe, duplicate.workspaceId, winner.id, verdict.supersededSubscriptionId)
        console.log('[dup-subs] superseded', {
          workspaceId: duplicate.workspaceId,
          kept: winner.id,
          cancelled: verdict.cancelledSubscriptionId,
          refundId: verdict.refundId,
          refundAmountCents: verdict.refundAmountCents,
        })
        continue
      }
      const retired = await retireDuplicateSubscription(
        stripe as unknown as SupersedeStripe,
        loser.id,
      )
      console.log('[dup-subs] superseded', {
        workspaceId: duplicate.workspaceId,
        kept: winner.id,
        cancelled: loser.id,
        refundId: retired.refundId,
        refundAmountCents: retired.refundAmountCents,
      })
    }
  }
}

/** Point the workspace's row at the subscription that is now the live one. */
async function writeRowFromStripe(
  stripe: Stripe,
  workspaceId: string,
  stripeSubscriptionId: string,
  supersedes: string | null,
): Promise<void> {
  const sub = await stripe.subscriptions.retrieve(stripeSubscriptionId)
  const item = selectPlanItem(sub as any) as any
  const priceId = priceIdOf(item)
  const planId = (priceId && planFromPriceId(priceId)) || sub.metadata?.planId
  if (!planId) {
    console.warn('[dup-subs] could not resolve a plan for the winner; row left as-is:', stripeSubscriptionId)
    return
  }
  const now = Date.now()
  await syncFromStripe(
    {
      workspaceId,
      stripeSubscriptionId,
      stripeCustomerId: customerIdOf(sub as any) ?? '',
      planId,
      seats: Math.max(1, Math.floor(item?.quantity ?? 1)),
      stripePriceId: priceId,
      status: sub.status as any,
      billingInterval: sub.metadata?.billingInterval === 'annual' ? 'annual' : 'monthly',
      currentPeriodStart: new Date(Number((sub as any).current_period_start ?? 0) * 1000 || now),
      currentPeriodEnd: new Date(Number((sub as any).current_period_end ?? 0) * 1000 || now),
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    },
    { supersedes },
  )
}

if (import.meta.main) {
  main()
    .catch((err) => {
      console.error(err)
      process.exitCode = 1
    })
    .finally(() => prisma.$disconnect())
}
