// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Cancel a workspace's live Stripe subscriptions before the workspace is deleted.
 *
 * Deleting the row first drops `subscriptions` / `instance_subscriptions` /
 * `course_enrollments` in the cascade while the Stripe subscriptions behind them
 * keep renewing with no workspace to bill (SHO-688: a $156 Business annual that
 * renews on Dec 3, 2027 with nothing behind it). Both delete paths — cloud
 * `workspace.beforeDelete` and the desktop `DELETE /api/workspaces/:id` — call
 * this one service, so the two surfaces cannot drift.
 *
 * The decision is *cancel*, not refuse: the only self-serve cancel in Billing is
 * `cancel_at_period_end`, which leaves the subscription live for up to a year
 * after the workspace is gone. The owner has already typed the workspace name,
 * so the delete acts and the dialog tells them what happened to the money.
 *
 * It **fails closed**: if a cancel fails, the caller must not delete anything.
 * Money is involved, so unlike the bucket / Zernio steps (warnings) this one
 * blocks the delete.
 *
 * Only the workspace's OWN rows are read. Never `resolveBillingWorkspaceId`: a
 * child workspace pools its parent's plan, and deleting the child must not
 * cancel the parent's subscription.
 */

import type { BillingInterval } from '../config/stripe-prices'

type Db = any

export type WorkspaceBillingSubscriptionKind = 'plan' | 'instance' | 'course' | 'marketplace'

/** Statuses that still bill (or will renew). Anything else is already finished. */
const LIVE_STATUSES: readonly string[] = ['active', 'trialing', 'past_due', 'paused']

export interface WorkspaceBillingSubscription {
  /** Which row it came from, so the dialog can say "plan" vs "add-on". */
  kind: WorkspaceBillingSubscriptionKind
  /** Human label, e.g. "Business plan" or "Instance add-on (large)". */
  label: string
  planId: string | null
  seats: number | null
  billingInterval: BillingInterval | null
  status: string
  /** ISO timestamp of the next renewal, when the row knows it. */
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  stripeSubscriptionId: string
}

export interface BillingTeardownFailure {
  subscription: WorkspaceBillingSubscription
  message: string
}

export interface BillingTeardownResult {
  /** Subscriptions Stripe confirmed as canceled (already-gone counts). */
  canceled: WorkspaceBillingSubscription[]
  /** Cancel attempts that failed. Non-empty means the delete must be refused. */
  failed: BillingTeardownFailure[]
  /**
   * Live subscriptions that could not be canceled because no Stripe key is
   * configured (desktop, CI). Non-empty means the delete must be refused.
   */
  blocked: WorkspaceBillingSubscription[]
}

/** The subset of the Stripe SDK this service uses. */
export interface BillingTeardownStripe {
  subscriptions: {
    cancel(
      id: string,
      params?: {
        prorate?: boolean
        invoice_now?: boolean
        cancellation_details?: { comment?: string }
      },
    ): Promise<any>
  }
}

function planLabel(planId: string): string {
  return `${planId.charAt(0).toUpperCase()}${planId.slice(1)} plan`
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value as string)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * Every live Stripe subscription this workspace owns, deduped by
 * `stripeSubscriptionId` (a sub shared by two sources is canceled once).
 *
 * `MarketplaceInstall` has no foreign key to Workspace, so it would survive the
 * delete and keep billing — it is read here for exactly that reason.
 */
export async function listWorkspaceSubscriptions(
  workspaceId: string,
  prisma: Db,
): Promise<WorkspaceBillingSubscription[]> {
  const out: WorkspaceBillingSubscription[] = []
  const seen = new Set<string>()

  const push = (subscription: WorkspaceBillingSubscription | null) => {
    if (!subscription) return
    if (seen.has(subscription.stripeSubscriptionId)) return
    seen.add(subscription.stripeSubscriptionId)
    out.push(subscription)
  }

  const [planRows, instanceRow, courseRows, marketplaceRows] = await Promise.all([
    prisma.subscription.findMany({ where: { workspaceId } }),
    prisma.instanceSubscription.findFirst({ where: { workspaceId } }),
    prisma.courseEnrollment.findMany({ where: { workspaceId, status: 'active' } }),
    prisma.marketplaceInstall.findMany({
      where: { workspaceId, status: 'active' },
      include: { listing: { select: { title: true } } },
    }),
  ])

  for (const row of planRows as any[]) {
    if (!LIVE_STATUSES.includes(row.status) || !row.stripeSubscriptionId) continue
    push({
      kind: 'plan',
      label: planLabel(row.planId),
      planId: row.planId,
      seats: row.seats ?? 1,
      billingInterval: row.billingInterval ?? null,
      status: row.status,
      currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
      cancelAtPeriodEnd: !!row.cancelAtPeriodEnd,
      stripeSubscriptionId: row.stripeSubscriptionId,
    })
  }

  const instance = instanceRow as any
  if (instance && LIVE_STATUSES.includes(instance.status) && instance.stripeSubscriptionId) {
    push({
      kind: 'instance',
      label: `Instance add-on (${instance.instanceSize})`,
      planId: null,
      seats: null,
      billingInterval: instance.billingInterval ?? null,
      status: instance.status,
      currentPeriodEnd: isoOrNull(instance.currentPeriodEnd),
      cancelAtPeriodEnd: !!instance.cancelAtPeriodEnd,
      stripeSubscriptionId: instance.stripeSubscriptionId,
    })
  }

  for (const row of courseRows as any[]) {
    if (!row.stripeSubscriptionId) continue
    push({
      kind: 'course',
      label: `Course (${row.courseId})`,
      planId: null,
      seats: null,
      billingInterval: null,
      status: row.status,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      stripeSubscriptionId: row.stripeSubscriptionId,
    })
  }

  for (const row of marketplaceRows as any[]) {
    if (!row.stripeSubscriptionId) continue
    push({
      kind: 'marketplace',
      label: `Marketplace app (${row.listing?.title ?? row.listingId})`,
      planId: null,
      seats: null,
      billingInterval: null,
      status: row.status,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      stripeSubscriptionId: row.stripeSubscriptionId,
    })
  }

  return out
}

/** A cancel that Stripe answers with "already gone" counts as success. */
function isAlreadyGone(err: any): boolean {
  const code = String(err?.code ?? err?.raw?.code ?? '')
  if (code === 'resource_missing' || code === 'subscription_already_canceled') return true
  if (Number(err?.statusCode ?? err?.raw?.statusCode) === 404) return true
  const message = String(err?.message ?? '')
  return /already (been )?cancel(l)?ed|canceled subscription|no such subscription/i.test(message)
}

async function loadStripe(): Promise<BillingTeardownStripe | null> {
  const key = process.env.STRIPE_SECRET_KEY
  // No Stripe key (desktop, CI) → the caller refuses a delete that would leave
  // a live subscription behind, rather than silently deleting the workspace.
  if (!key) return null
  try {
    // Imported lazily, the same way `abuse/ban.ts` does, so this module needs
    // neither the SDK nor a key to be imported.
    const { default: Stripe } = (await import('stripe')) as unknown as {
      default: new (key: string) => BillingTeardownStripe
    }
    return new Stripe(key)
  } catch (err: any) {
    console.warn('[workspace-billing-teardown] Stripe unavailable:', err?.message ?? err)
    return null
  }
}

async function markRowsCanceled(
  workspaceId: string,
  canceled: WorkspaceBillingSubscription[],
  prisma: Db,
): Promise<void> {
  const ids = canceled.map((subscription) => subscription.stripeSubscriptionId)
  if (ids.length === 0) return
  const kinds = new Set(canceled.map((subscription) => subscription.kind))

  // A webhook racing the delete must see these rows as done (customer.subscription
  // .deleted may arrive before or after the cascade).
  if (kinds.has('plan')) {
    await prisma.subscription.updateMany({
      where: { workspaceId, stripeSubscriptionId: { in: ids }, status: { not: 'canceled' } },
      data: { status: 'canceled', cancelAtPeriodEnd: false },
    })
  }
  if (kinds.has('instance')) {
    await prisma.instanceSubscription.updateMany({
      where: { workspaceId, stripeSubscriptionId: { in: ids }, status: { not: 'canceled' } },
      data: { status: 'canceled', cancelAtPeriodEnd: false },
    })
  }
  if (kinds.has('course')) {
    await prisma.courseEnrollment.updateMany({
      where: { workspaceId, stripeSubscriptionId: { in: ids }, status: 'active' },
      data: { status: 'canceled' },
    })
  }
  if (kinds.has('marketplace')) {
    await prisma.marketplaceInstall.updateMany({
      where: { workspaceId, stripeSubscriptionId: { in: ids }, status: 'active' },
      data: { status: 'cancelled' },
    })
  }
}

export interface CancelWorkspaceSubscriptionsOptions {
  prisma: Db
  /** Injected in tests; otherwise built from `STRIPE_SECRET_KEY`. */
  stripe?: BillingTeardownStripe | null
  /**
   * Final overage invoice, run while the rows still resolve. The webhook cannot
   * bill it after the workspace is gone. A failure here warns, never blocks.
   */
  chargeOverage?: (workspaceId: string, reason: 'final') => Promise<number>
}

/**
 * Cancel every live Stripe subscription for `workspaceId` and mark the local
 * rows canceled. Returns `failed` / `blocked`; the caller must refuse the
 * delete when either is non-empty (fail closed).
 */
export async function cancelWorkspaceSubscriptionsForDeletion(
  workspaceId: string,
  options: CancelWorkspaceSubscriptionsOptions,
): Promise<BillingTeardownResult> {
  const { prisma } = options
  const result: BillingTeardownResult = { canceled: [], failed: [], blocked: [] }

  if (options.chargeOverage) {
    try {
      const invoiced = await options.chargeOverage(workspaceId, 'final')
      if (invoiced > 0) {
        console.log('[workspace-billing-teardown] final overage invoiced', { workspaceId, invoiced })
      }
    } catch (err: any) {
      console.warn(
        `[workspace-billing-teardown] final overage for ${workspaceId} failed:`,
        err?.message ?? err,
      )
    }
  }

  const subscriptions = await listWorkspaceSubscriptions(workspaceId, prisma)
  if (subscriptions.length === 0) return result

  const stripe = options.stripe === undefined ? await loadStripe() : options.stripe
  if (!stripe) {
    // No key (desktop, CI): refuse rather than delete a workspace that is still
    // being billed. The caller answers 409 `billing_active`.
    result.blocked = subscriptions
    return result
  }

  for (const subscription of subscriptions) {
    try {
      await stripe.subscriptions.cancel(subscription.stripeSubscriptionId, {
        prorate: false,
        invoice_now: false,
        cancellation_details: { comment: 'workspace_deleted' },
      })
      result.canceled.push(subscription)
    } catch (err: any) {
      if (isAlreadyGone(err)) {
        result.canceled.push(subscription)
        continue
      }
      result.failed.push({ subscription, message: err?.message ?? String(err) })
    }
  }

  // Best-effort: the rows are about to be deleted by the cascade anyway, and a
  // failed mark must not turn a successful Stripe cancel into a refused delete.
  try {
    await markRowsCanceled(workspaceId, result.canceled, prisma)
  } catch (err: any) {
    console.warn(
      `[workspace-billing-teardown] could not mark rows canceled for ${workspaceId}:`,
      err?.message ?? err,
    )
  }
  return result
}

/** The 409 message when Stripe is not configured on this surface. */
export const BILLING_ACTIVE_MESSAGE =
  'This workspace has a paid plan billed through Shogo Cloud. Cancel it in Billing first.'

/** The 502 message when a cancel failed. Names what could not be canceled. */
export function billingCancelFailedMessage(failures: BillingTeardownFailure[]): string {
  const labels = failures.map((failure) => failure.subscription.label).join(', ')
  const detail = failures[0]?.message ?? 'Stripe refused the cancellation.'
  return `Could not cancel ${labels} in Stripe: ${detail}. Nothing was deleted.`
}

export function blockedMessage(blocked: WorkspaceBillingSubscription[]): string {
  if (blocked.length === 0) return BILLING_ACTIVE_MESSAGE
  const labels = blocked.map((subscription) => subscription.label).join(', ')
  return `This workspace has a paid plan billed through Shogo Cloud (${labels}). Cancel it in Billing first.`
}
