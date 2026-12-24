// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One-off backfill: move subscriptions off Personal workspaces onto the
 * owner's Team workspace.
 *
 * Why this exists
 * ---------------
 * A Personal workspace is not a billing entity: an account has exactly one
 * Team workspace, and that is what a plan belongs to. Until now checkout
 * attached the plan to whichever space was open, so a buyer who upgraded from
 * their Personal space ended up paying for a plan that their Team workspace
 * (the one holding their projects) could not see — they were shown Free, hit
 * the cap and started a second checkout. `resolveBillingWorkspaceId` now sends
 * Personal to the Team, and keeps serving a Personal-only subscription in the
 * meantime, so nothing breaks if this runs late; once it has run, the
 * transitional path in that resolver stops applying to anyone.
 *
 * What it moves
 * -------------
 *   * a live subscription (`active`, `trialing`, `past_due`) on a
 *     `kind = 'personal'` workspace whose owner has a top-level Team workspace
 *     that has no live subscription of its own.
 * It updates BOTH sides:
 *   1. `subscriptions."workspaceId"` → the Team id, so the app reads the plan
 *      from the Team and the Personal space inherits it.
 *   2. the Stripe subscription's `metadata.workspaceId` → the Team id. This is
 *      what a later `customer.subscription.updated` webhook upserts on, so
 *      leaving it behind would make the next Stripe event fail on the unique
 *      `stripeSubscriptionId` and never provision the Team's wallet.
 * The wallet is left to that webhook (or to `syncFromStripe`): the allowance
 * is derived from the price, and hand-writing it here is how wallets drift.
 *
 * Reported, never touched:
 *   * a Personal subscription whose Team already has a live plan — someone is
 *     paying twice and a human must decide which to keep.
 *   * an owner with no top-level Team workspace (pre-dates the two-space
 *     sign-up); nothing safe to move it to.
 *
 * Why a script and not a migration step
 * -------------------------------------
 * The row moves are DML on `subscriptions`, which is a published table, so
 * logical replication carries them. Run inside the migration they would write
 * the same logical rows in every region — the SHO-344 outage shape, and
 * `bun run check:migration-ids` rejects it (RUNBOOK §3). Run ONCE against the
 * US primary; the moves then replicate out to EU.
 *
 * Idempotent: only rows still on a Personal workspace are candidates, so a
 * re-run after success finds nothing. Each move re-checks the Team's plan and
 * runs in a transaction, so a subscription bought between the scan and the
 * apply is refused rather than overwritten.
 *
 * Order relative to the release
 * -----------------------------
 * Either order is safe (the resolver's transitional path covers "deployed
 * first"), but running this FIRST leaves no window at all: the Team has the
 * plan before any code reads billing through it.
 *
 * Usage:
 *   bun scripts/backfill-personal-subscriptions.ts            # dry run (default)
 *   bun scripts/backfill-personal-subscriptions.ts --apply    # move the rows
 *   bun scripts/backfill-personal-subscriptions.ts --apply --force  # skip region guard
 */

import Stripe from 'stripe'
import { prisma } from '../apps/api/src/lib/prisma'
import { STRIPE_API_VERSION } from '../apps/api/src/lib/stripe-helpers'
import { LIVE_DB_SUBSCRIPTION_STATUSES } from '../apps/api/src/config/subscription-statuses'

const PRIMARY_REGION = 'us-ashburn-1'

const args = new Set(process.argv.slice(2))
const APPLY = args.has('--apply')
const FORCE = args.has('--force')

const log = (msg: string) => console.log(`[personal-subs-backfill] ${msg}`)

interface Candidate {
  subscriptionId: string
  stripeSubscriptionId: string
  planId: string
  status: string
  personalWorkspaceId: string
  teamWorkspaceId: string
  teamName: string
}

interface Problem {
  subscriptionId: string
  stripeSubscriptionId: string
  reason: string
}

/** The owner's first top-level owned Team workspace — the same rule the resolver uses. */
async function ownerTeamWorkspace(userId: string): Promise<{ id: string; name: string } | null> {
  const owned = await prisma.member.findFirst({
    where: {
      userId,
      role: 'owner',
      projectId: null,
      workspace: { kind: 'team', parentWorkspaceId: null },
    },
    select: { workspace: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  })
  return owned?.workspace ?? null
}

async function liveSubscriptionWorkspaceIds(workspaceIds: string[]): Promise<Set<string>> {
  if (workspaceIds.length === 0) return new Set()
  const rows = await prisma.subscription.findMany({
    where: { workspaceId: { in: workspaceIds }, status: { in: LIVE_DB_SUBSCRIPTION_STATUSES } },
    select: { workspaceId: true },
  })
  return new Set(rows.map((r) => r.workspaceId))
}

async function scan(): Promise<{ candidates: Candidate[]; problems: Problem[] }> {
  const personalSubs = await prisma.subscription.findMany({
    where: {
      status: { in: LIVE_DB_SUBSCRIPTION_STATUSES },
      workspace: { kind: 'personal' },
    },
    select: {
      id: true,
      workspaceId: true,
      stripeSubscriptionId: true,
      planId: true,
      status: true,
      workspace: { select: { personalOwnerId: true } },
    },
  })

  const candidates: Candidate[] = []
  const problems: Problem[] = []

  for (const sub of personalSubs) {
    const ownerId =
      sub.workspace.personalOwnerId ??
      (
        await prisma.member.findFirst({
          where: { workspaceId: sub.workspaceId, role: 'owner', projectId: null },
          select: { userId: true },
          orderBy: { createdAt: 'asc' },
        })
      )?.userId ??
      null

    if (!ownerId) {
      problems.push({
        subscriptionId: sub.id,
        stripeSubscriptionId: sub.stripeSubscriptionId,
        reason: 'personal workspace has no owner',
      })
      continue
    }

    const team = await ownerTeamWorkspace(ownerId)
    if (!team) {
      problems.push({
        subscriptionId: sub.id,
        stripeSubscriptionId: sub.stripeSubscriptionId,
        reason: `owner ${ownerId} has no top-level team workspace`,
      })
      continue
    }

    const teamHasPlan = (await liveSubscriptionWorkspaceIds([team.id])).has(team.id)
    if (teamHasPlan) {
      problems.push({
        subscriptionId: sub.id,
        stripeSubscriptionId: sub.stripeSubscriptionId,
        reason: `team ${team.id} already has a live subscription — two live plans, decide by hand`,
      })
      continue
    }

    candidates.push({
      subscriptionId: sub.id,
      stripeSubscriptionId: sub.stripeSubscriptionId,
      planId: sub.planId,
      status: sub.status,
      personalWorkspaceId: sub.workspaceId,
      teamWorkspaceId: team.id,
      teamName: team.name,
    })
  }

  return { candidates, problems }
}

async function applyOne(stripe: Stripe, c: Candidate): Promise<'moved' | 'skipped'> {
  const moved = await prisma.$transaction(async (tx) => {
    // Re-check under the transaction: a plan bought on the Team since the scan
    // must win, not be overwritten.
    const teamLive = await tx.subscription.count({
      where: { workspaceId: c.teamWorkspaceId, status: { in: LIVE_DB_SUBSCRIPTION_STATUSES } },
    })
    if (teamLive > 0) return false

    const { count } = await tx.subscription.updateMany({
      where: {
        id: c.subscriptionId,
        workspaceId: c.personalWorkspaceId,
        status: { in: LIVE_DB_SUBSCRIPTION_STATUSES },
      },
      data: { workspaceId: c.teamWorkspaceId },
    })
    return count === 1
  })

  if (!moved) return 'skipped'

  // Point Stripe at the same workspace so the next webhook upserts onto the row
  // we just moved instead of colliding on the unique stripeSubscriptionId.
  await stripe.subscriptions.update(c.stripeSubscriptionId, {
    metadata: { workspaceId: c.teamWorkspaceId },
  })
  return 'moved'
}

async function main() {
  const region = process.env.REGION_ID || null
  if (APPLY && region && region !== PRIMARY_REGION && !FORCE) {
    console.error(
      `[personal-subs-backfill] Refusing to apply: REGION_ID=${region} is not the primary ${PRIMARY_REGION}.\n` +
        `Run this once against the US primary (its writes replicate to EU), or pass --force if you really mean to.`,
    )
    process.exit(1)
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (APPLY && !stripeKey) {
    console.error(
      '[personal-subs-backfill] Refusing to apply without STRIPE_SECRET_KEY: the Stripe subscription metadata\n' +
        'must move with the row, or the next webhook collides on the unique stripeSubscriptionId.',
    )
    process.exit(1)
  }

  const { candidates, problems } = await scan()

  log(`${APPLY ? 'APPLY' : 'DRY RUN'} — ${candidates.length} subscription(s) to move, ${problems.length} needing a human`)

  for (const c of candidates) {
    log(
      `  move ${c.stripeSubscriptionId} (${c.planId}, ${c.status}): ` +
        `${c.personalWorkspaceId} -> ${c.teamWorkspaceId} ("${c.teamName}")`,
    )
  }
  for (const p of problems) {
    log(`  SKIP ${p.stripeSubscriptionId} (${p.subscriptionId}): ${p.reason}`)
  }

  if (!APPLY || candidates.length === 0) {
    if (!APPLY) log('Dry run only. Re-run with --apply to move them.')
    return
  }

  const stripe = new Stripe(stripeKey!, { apiVersion: STRIPE_API_VERSION as never })
  let moved = 0
  let skipped = 0
  for (const c of candidates) {
    try {
      if ((await applyOne(stripe, c)) === 'moved') {
        moved++
        log(`  moved ${c.stripeSubscriptionId} -> ${c.teamWorkspaceId}`)
      } else {
        skipped++
        log(`  skipped ${c.stripeSubscriptionId}: changed since the scan`)
      }
    } catch (err) {
      skipped++
      log(`  FAILED ${c.stripeSubscriptionId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  log(`done — ${moved} moved, ${skipped} skipped, ${problems.length} for a human`)
  log('Each moved subscription gets its Team wallet allowance from the next Stripe webhook (or a syncFromStripe re-sync).')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[personal-subs-backfill] failed:', err)
    process.exit(1)
  })
