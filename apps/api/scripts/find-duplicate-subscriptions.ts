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
 * subscription, attributes each one to a workspace and prints each workspace
 * with more than one: ids, customers, plans, amounts, created dates, and which
 * of them the DB row tracks.
 *
 * `metadata.workspaceId` alone is not enough to attribute a subscription: on
 * prod, 13 of 75 live subscriptions carry no such metadata — including the
 * surviving subscription of the 9873c02d case, so a sweep keyed on it alone
 * reported "no workspace has more than one live subscription" the day support
 * found that case. Each sub therefore falls back to the row that names it and
 * then to the row (or billing account) that names its customer.
 *
 * `--apply` retires every extra subscription (the most recently created one
 * wins, as in the webhook), tells the owner, and writes the winner's row —
 * including when the row tracked nothing, so a workspace never ends up paying
 * for a plan its row does not show.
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
  notifyDuplicateSubscriptionRetired,
  retireDuplicateSubscription,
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
  /** Present from the DB loader; lets a sub with no metadata resolve by customer. */
  stripeCustomerId?: string | null
  planId: string
  status: string
}

/** A billing account's customer, the last way to attribute a subscription. */
export interface CustomerOwner {
  stripeCustomerId: string
  workspaceId: string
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
 * Attribute a live subscription to its workspace.
 *
 * `metadata.workspaceId` is only stamped by checkouts that go through our
 * current code, so it is the first guess, not the answer: 13 of 75 live
 * subscriptions on prod carry none. Fall back to the row that names the
 * subscription, then to the row (or billing account) that names its customer.
 */
function buildWorkspaceResolver(rows: TrackedRow[], customerOwners: CustomerOwner[]) {
  const rowBySubscriptionId = new Map(rows.map((row) => [row.stripeSubscriptionId, row]))
  const rowByCustomerId = new Map<string, TrackedRow>()
  for (const row of rows) {
    if (row.stripeCustomerId && !rowByCustomerId.has(row.stripeCustomerId)) {
      rowByCustomerId.set(row.stripeCustomerId, row)
    }
  }
  const workspaceByCustomerId = new Map(customerOwners.map((owner) => [owner.stripeCustomerId, owner.workspaceId]))

  return (sub: StripeSubscriptionLike): string | null => {
    const tagged = sub.metadata?.workspaceId
    if (tagged) return tagged
    const bySubscription = rowBySubscriptionId.get(sub.id)
    if (bySubscription) return bySubscription.workspaceId
    const customerId = customerIdOf(sub)
    if (!customerId) return null
    return rowByCustomerId.get(customerId)?.workspaceId ?? workspaceByCustomerId.get(customerId) ?? null
  }
}

/**
 * Group live Stripe subscriptions by workspace and return the ones with more
 * than one, newest first. Pure: no writes, no API calls of its own.
 */
export function findDuplicateWorkspaces(
  liveSubscriptions: StripeSubscriptionLike[],
  rows: TrackedRow[],
  customerOwners: CustomerOwner[] = [],
): DuplicateWorkspace[] {
  const resolveWorkspaceId = buildWorkspaceResolver(rows, customerOwners)
  const byWorkspace = new Map<string, StripeSubscriptionLike[]>()
  for (const sub of liveSubscriptions) {
    if (!isLiveSubscriptionStatus(sub.status)) continue
    const workspaceId = resolveWorkspaceId(sub)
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
  loadRows: (query: {
    workspaceIds: string[]
    subscriptionIds: string[]
    customerIds: string[]
  }) => Promise<TrackedRow[]>
  loadCustomerOwners?: (customerIds: string[]) => Promise<CustomerOwner[]>
}): Promise<DuplicateWorkspace[]> {
  const live = await listLiveSubscriptions(deps.stripe as Stripe)
  const workspaceIds = [...new Set(live.map((sub) => sub.metadata?.workspaceId).filter(Boolean))] as string[]
  const subscriptionIds = live.map((sub) => sub.id)
  const customerIds = [...new Set(live.map(customerIdOf).filter(Boolean))] as string[]
  const rows = await deps.loadRows({ workspaceIds, subscriptionIds, customerIds })
  const customerOwners = deps.loadCustomerOwners && customerIds.length
    ? await deps.loadCustomerOwners(customerIds)
    : []

  const resolve = buildWorkspaceResolver(rows, customerOwners)
  const unattributed = live.filter((sub) => !resolve(sub))
  if (unattributed.length) {
    // Report it rather than drop it: an unattributable live subscription is
    // still money leaving someone's card.
    console.warn(
      `[dup-subs] ${unattributed.length} live subscription(s) could not be attributed to a workspace: ` +
        unattributed.map((sub) => `${sub.id} (${customerIdOf(sub) ?? 'no customer'})`).join(', '),
    )
  }

  return findDuplicateWorkspaces(live, rows, customerOwners)
}

async function main(): Promise<void> {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY is required')
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION as any })

  const duplicates = await findDuplicates({
    stripe,
    loadRows: ({ workspaceIds, subscriptionIds, customerIds }) => {
      const matches = [
        ...(workspaceIds.length ? [{ workspaceId: { in: workspaceIds } }] : []),
        ...(subscriptionIds.length ? [{ stripeSubscriptionId: { in: subscriptionIds } }] : []),
        ...(customerIds.length ? [{ stripeCustomerId: { in: customerIds } }] : []),
      ]
      if (!matches.length) return Promise.resolve([])
      return prisma.subscription.findMany({
        where: { OR: matches },
        select: {
          workspaceId: true,
          stripeSubscriptionId: true,
          stripeCustomerId: true,
          planId: true,
          status: true,
        },
      })
    },
    loadCustomerOwners: async (customerIds) => {
      const accounts = await prisma.billingAccount.findMany({
        where: { stripeCustomerId: { in: customerIds } },
        select: { stripeCustomerId: true, workspaceId: true },
      })
      return accounts.filter((account): account is CustomerOwner => Boolean(account.stripeCustomerId))
    },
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

  await applyDuplicates({ stripe, duplicates })
}

/** What `--apply` does to one workspace's duplicates, with the writes injectable. */
export async function applyDuplicates(deps: {
  stripe: Stripe
  duplicates: DuplicateWorkspace[]
  writeRow?: (workspaceId: string, stripeSubscriptionId: string, supersedes: string | null) => Promise<void>
  notify?: typeof notifyDuplicateSubscriptionRetired
}): Promise<void> {
  const writeRow =
    deps.writeRow ??
    ((workspaceId, stripeSubscriptionId, supersedes) =>
      writeRowFromStripe(deps.stripe, workspaceId, stripeSubscriptionId, supersedes))
  const notify = deps.notify ?? notifyDuplicateSubscriptionRetired

  for (const duplicate of deps.duplicates) {
    const [winner, ...losers] = duplicate.subscriptions
    if (!winner) continue
    // Every loser, not just the first: a workspace with three live subs is as
    // broken as one with two.
    for (const loser of losers) {
      const retired = await retireDuplicateSubscription(
        deps.stripe as unknown as SupersedeStripe,
        loser.id,
      )
      console.log('[dup-subs] superseded', {
        workspaceId: duplicate.workspaceId,
        kept: winner.id,
        cancelled: loser.id,
        cancelledPlan: loser.plan,
        refundId: retired.refundId,
        refundAmountCents: retired.refundAmountCents,
      })
      await notify({
        workspaceId: duplicate.workspaceId,
        planId: loser.plan,
        refundId: retired.refundId,
        refundAmountCents: retired.refundAmountCents,
      })
    }
    // The row follows the winner even when it tracked nothing or tracked a sub
    // that is no longer live: retiring the extras without writing the winner
    // would leave the workspace paying for a plan its row does not show.
    if (duplicate.trackedSubscriptionId !== winner.id) {
      await writeRow(
        duplicate.workspaceId,
        winner.id,
        duplicate.trackedSubscriptionId,
      )
      console.log('[dup-subs] row now tracks the winner', {
        workspaceId: duplicate.workspaceId,
        stripeSubscriptionId: winner.id,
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
