// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * banUser / unbanUser — the single entry point for a real account ban.
 *
 * Used by the daily abuse-check job (bannedByUserId = null) and by the admin
 * Abuse tab (bannedByUserId = adminUserId). Each step is idempotent so
 * calling banUser twice is safe.
 *
 * SHO-459. Cloud-only: local mode is a no-op (desktop has no abuse job).
 */

import { prisma } from '../../lib/prisma'
import { invalidateSignupTrustHold } from '../../lib/signup-trust'
import { revokeSignupCredit } from '../signup-credit.service'

function isLocalMode(): boolean {
  return process.env.SHOGO_LOCAL_MODE === 'true'
}

/**
 * Suspend every runtime a banned user could still be running: the projects they
 * created, plus every project and the session runtime of each workspace they
 * own. Goes through the substrate, because cloud runtimes live on metal hosts
 * and this process's RuntimeManager has never heard of them.
 *
 * Returns the runtime keys that could not be confirmed stopped, or null when the
 * check itself failed and nothing is known.
 */
async function stopUserRuntimes(userId: string): Promise<string[] | null> {
  try {
    const owned = await prisma.member.findMany({
      where: { userId, role: 'owner', projectId: null },
      select: { workspaceId: true },
    })
    const workspaceIds = owned.flatMap((m) => (m.workspaceId ? [m.workspaceId] : []))
    const projects = await prisma.project.findMany({
      where: { OR: [{ createdBy: userId }, { workspaceId: { in: workspaceIds } }] },
      select: { id: true },
    })
    const { suspendRuntimes } = await import('../../lib/substrate/router')
    const stillRunning = await suspendRuntimes({ workspaceIds, projectIds: projects.map((p) => p.id) })
    if (stillRunning.length > 0) {
      console.error(`[banUser] ${userId}: runtimes not confirmed stopped: ${stillRunning.join(', ')}`)
    }
    return stillRunning
  } catch (err) {
    console.error('[banUser] stopUserRuntimes failed', err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * Cancel any Stripe trial — and any never-paid `past_due` subscription — for
 * workspaces the user owns (SHO-693).
 *
 * A past_due subscription whose trial never converted is still a free account
 * (nothing was ever charged), so a ban has to end it too; a subscription with
 * `firstPaidAt` set is a paying customer's and is left to the admin.
 */
async function cancelUserTrials(userId: string): Promise<void> {
  try {
    // No Stripe key (local, CI) → nothing to cancel.
    const key = process.env.STRIPE_SECRET_KEY
    if (!key) return
    const { default: Stripe } = await import('stripe')
    const stripe = new Stripe(key)

    // TrialRedemption has no relation to Workspace, so resolve owned workspaces first.
    const owned = await prisma.member.findMany({
      where: { userId, role: 'owner', projectId: null },
      select: { workspaceId: true },
    })
    const workspaceIds = owned.flatMap((m) => (m.workspaceId ? [m.workspaceId] : []))
    if (!workspaceIds.length) return
    const subs = await prisma.subscription.findMany({
      where: {
        workspaceId: { in: workspaceIds },
        firstPaidAt: null,
        status: { in: ['trialing', 'past_due'] },
      },
      select: { stripeSubscriptionId: true, status: true },
    })

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await stripe.subscriptions.update(sub.stripeSubscriptionId, {
            cancel_at_period_end: true,
            metadata: { cancellation_reason: 'account_banned' },
          })
          await prisma.trialRedemption.updateMany({
            where: { stripeSubscriptionId: sub.stripeSubscriptionId, status: 'trialing' },
            data: { status: 'ended' },
          })
        } catch (err) {
          console.warn('[banUser] cancel trial failed', sub.stripeSubscriptionId, err instanceof Error ? err.message : err)
        }
      }),
    )
  } catch (err) {
    console.warn('[banUser] cancelUserTrials failed', err instanceof Error ? err.message : err)
  }
}

export interface BanResult {
  alreadyBanned: boolean
  sessionsDeleted: number
  keysRevoked: number
  /** Runtime keys the ban could not confirm stopped; null when that check itself failed. */
  runtimesStillRunning: string[] | null
}

/**
 * Ban a user. Each step is idempotent.
 *
 * @param bannedByUserId  Null = auto (the daily job). An admin's userId otherwise.
 */
export async function banUser(params: {
  userId: string
  reason: string
  bannedByUserId: string | null
  /** Flag ids to mark as 'banned'. */
  flagIds?: string[]
}): Promise<BanResult> {
  if (isLocalMode()) return { alreadyBanned: false, sessionsDeleted: 0, keysRevoked: 0, runtimesStillRunning: [] }

  const db = prisma
  const { userId, reason, bannedByUserId, flagIds } = params

  // 1. Stamp bannedAt (idempotent — only writes on the first call).
  const existing = await db.user.findUnique({
    where: { id: userId },
    select: { bannedAt: true },
  })
  const alreadyBanned = !!existing?.bannedAt

  await db.user.update({
    where: { id: userId },
    data: {
      bannedAt: existing?.bannedAt ?? new Date(),
      banReason: reason,
      bannedByUserId,
    },
  })

  // 2. Delete sessions (idempotent).
  const { count: sessionsDeleted } = await db.session.deleteMany({ where: { userId } })

  // 3. Revoke every API key (idempotent — revokedAt stays once set).
  const { count: keysRevoked } = await db.apiKey.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  })

  // 4. Revoke signup credit.
  try {
    await revokeSignupCredit({ userId, adminUserId: bannedByUserId ?? 'auto', reviewDecision: 'banned' })
  } catch (err) {
    console.warn('[banUser] revokeSignupCredit failed', err instanceof Error ? err.message : err)
  }

  // 5. Cancel Stripe trial (best-effort).
  await cancelUserTrials(userId)

  // 6. Stop runtimes (best-effort).
  const runtimesStillRunning = await stopUserRuntimes(userId)

  // 7. Mark flags as banned.
  if (flagIds && flagIds.length > 0) {
    await db.abuseFlag.updateMany({
      where: { id: { in: flagIds } },
      data: { status: 'banned', decidedByUserId: bannedByUserId, decidedAt: new Date() },
    })
  }

  // 8. Invalidate signup-trust cache so the ban takes effect immediately.
  invalidateSignupTrustHold(userId)

  return { alreadyBanned, sessionsDeleted, keysRevoked, runtimesStillRunning }
}

export async function unbanUser(params: {
  userId: string
  adminUserId: string
}): Promise<void> {
  if (isLocalMode()) return

  const db = prisma
  const { userId, adminUserId } = params

  await db.user.update({
    where: { id: userId },
    data: { bannedAt: null, banReason: null, bannedByUserId: null },
  })

  // Clear flags linked to this user.
  await db.abuseFlag.updateMany({
    where: { userId, status: 'banned' },
    data: { status: 'cleared', decidedByUserId: adminUserId, decidedAt: new Date() },
  })

  // Keys stay revoked — the user mints new ones.
  invalidateSignupTrustHold(userId)
}
