// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Which subscription statuses mean a workspace is still paying (SHO-687).
 *
 * One definition, three readers: the checkout 409 guard, the abandoned-checkout
 * recovery service and `billing.service`'s duplicate-supersede logic. They must
 * agree — a status one of them calls live and another calls dead is how a
 * workspace ends up billed twice.
 */
import type { SubscriptionStatus } from '../lib/prisma'

/**
 * Stripe statuses that mean a subscription is still live: it exists and is
 * either billing or still owed money. `canceled` and `incomplete_expired` are
 * the terminal ones and are the only two left out.
 */
export const LIVE_SUBSCRIPTION_STATUSES = [
  'active',
  'trialing',
  'past_due',
  'unpaid',
  'incomplete',
  'paused',
] as const

/**
 * The live statuses our `SubscriptionStatus` enum can hold.
 *
 * Stripe's `unpaid` and `incomplete` have no enum value and adding one is a
 * migration, so a row can never say either: `unpaid` is written as `past_due`
 * (see `normalizeSubscriptionStatus`), and `incomplete` is not provisioned at
 * all until Stripe says it is paid. A liveness check that reads only the row
 * therefore misses both — `billingService.findLiveStripeSubscription` asks
 * Stripe when the row is clear.
 */
export const LIVE_DB_SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
  'active',
  'trialing',
  'past_due',
  'paused',
]

export function isLiveSubscriptionStatus(status: string | null | undefined): boolean {
  return !!status && (LIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(status)
}

/**
 * Map a Stripe status onto the `SubscriptionStatus` enum for the write.
 *
 * `unpaid` becomes `past_due` and `incomplete_expired` becomes `canceled` — the
 * same mapping `scripts/reconcile-subscription-status.ts` already writes — so a
 * raw Stripe status the enum cannot hold does not make the upsert throw and
 * leave the row on a stale status while Stripe bills the card. `incomplete` is
 * deliberately not mapped: nothing has been paid on it, so it must never be
 * provisioned.
 */
export function normalizeSubscriptionStatus(status: string): SubscriptionStatus {
  if (status === 'unpaid') return 'past_due'
  if (status === 'incomplete_expired') return 'canceled'
  return status as SubscriptionStatus
}
