// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Dry-run replay of the linked-identity trial check against a real database
 * (SHO-693 §F).
 *
 *   bun apps/api/scripts/trial-identity-replay.ts --days 30
 *   bun apps/api/scripts/trial-identity-replay.ts --days 30 --out .tmp/replay.md
 *   bun apps/api/scripts/trial-identity-replay.ts --backfill        # apply step
 *
 * READ-ONLY unless `--backfill` is passed. For every trial redemption in the
 * window, oldest first, it reports what the new rule would have decided using
 * only the data that existed before that redemption started, plus a second
 * column showing what the daily re-link decides with the logins that came
 * later. Stripe is read-only (subscription + default payment method).
 *
 * `--backfill` is the separate apply step: it seeds `account_network_sightings`
 * from surviving `sessions` rows and from `signup_risk_assessments`, so the
 * check has history before it has had time to collect its own. It is
 * idempotent and only runs in the primary region.
 */

import { writeFileSync } from 'node:fs'
import { prisma } from '../src/lib/prisma'
import {
  findTrialIdentityLink,
  normalizeBillingPostal,
  normalizeCardholderName,
  type TrialCardIdentity,
} from '../src/services/trial-identity.service'
import { ipPrefixFor } from '../src/services/signup-risk.service'

const PRIMARY_REGION_ID = 'us-ashburn-1'

interface Args {
  days: number
  out: string | null
  backfill: boolean
}

function parseArgs(argv: string[]): Args {
  const args: Args = { days: 30, out: null, backfill: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--days') args.days = Number(argv[++i])
    else if (arg === '--out') args.out = argv[++i] ?? null
    else if (arg === '--backfill') args.backfill = true
  }
  if (!Number.isFinite(args.days) || args.days <= 0) args.days = 30
  return args
}

interface ReplayRow {
  userId: string
  email: string
  createdAt: Date
  workspaceId: string
  currentStatus: string
  asOfDecision: string
  asOfLinks: string
  relinkDecision: string
  relinkLinks: string
  firstPaidAt: string
}

function describeLink(link: { linked: boolean; evidence: { strong: string[]; weak: string[] } }): {
  decision: string
  links: string
} {
  const kinds = [...link.evidence.strong, ...link.evidence.weak]
  return {
    decision: link.linked ? 'BLOCK' : 'allow',
    links: kinds.length ? kinds.join(' + ') : '—',
  }
}

/**
 * Stripe billing details for one redemption, read-only. Missing key or a
 * deleted subscription just leaves the card links out of the replay.
 */
async function readCard(
  stripe: any,
  stripeSubscriptionId: string | null,
): Promise<TrialCardIdentity | null> {
  if (!stripe || !stripeSubscriptionId) return null
  try {
    const sub = await stripe.subscriptions.retrieve(stripeSubscriptionId, {
      expand: ['default_payment_method'],
    })
    const pm = sub?.default_payment_method
    const card = pm && typeof pm === 'object' && pm.type === 'card' ? pm.card : null
    if (!card) return null
    return {
      fingerprint: card.fingerprint ?? null,
      cardholderName: normalizeCardholderName(pm.billing_details?.name),
      billingCountry: pm.billing_details?.address?.country ?? null,
      billingPostal: normalizeBillingPostal(pm.billing_details?.address?.postal_code),
    }
  } catch {
    return null
  }
}

async function replay(args: Args): Promise<void> {
  const since = new Date(Date.now() - args.days * 24 * 60 * 60 * 1000)
  const redemptions = await prisma.trialRedemption.findMany({
    where: { createdAt: { gte: since } },
    orderBy: { createdAt: 'asc' },
    select: {
      userId: true,
      workspaceId: true,
      status: true,
      cardFingerprint: true,
      cardholderName: true,
      billingCountry: true,
      billingPostal: true,
      stripeSubscriptionId: true,
      createdAt: true,
    },
  })

  let stripe: any = null
  if (process.env.STRIPE_SECRET_KEY) {
    const { default: Stripe } = await import('stripe')
    stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
  } else {
    console.warn('[replay] no STRIPE_SECRET_KEY: card links are limited to what the rows hold')
  }

  const rows: ReplayRow[] = []
  for (const redemption of redemptions) {
    const [user, subscription] = await Promise.all([
      prisma.user.findUnique({
        where: { id: redemption.userId },
        select: { email: true },
      }),
      prisma.subscription.findFirst({
        where: { workspaceId: redemption.workspaceId },
        select: { firstPaidAt: true },
      }),
    ])

    const card =
      (await readCard(stripe, redemption.stripeSubscriptionId)) ??
      ({
        fingerprint: redemption.cardFingerprint,
        cardholderName: redemption.cardholderName,
        billingCountry: redemption.billingCountry,
        billingPostal: redemption.billingPostal,
      } satisfies TrialCardIdentity)

    const asOf = await findTrialIdentityLink({
      userId: redemption.userId,
      workspaceId: redemption.workspaceId,
      card,
      asOf: redemption.createdAt,
    })
    const relink = await findTrialIdentityLink({
      userId: redemption.userId,
      workspaceId: redemption.workspaceId,
      card,
    })

    rows.push({
      userId: redemption.userId,
      email: user?.email ?? '(deleted)',
      createdAt: redemption.createdAt,
      workspaceId: redemption.workspaceId,
      currentStatus: redemption.status,
      asOfDecision: describeLink(asOf).decision,
      asOfLinks: describeLink(asOf).links,
      relinkDecision: describeLink(relink).decision,
      relinkLinks: describeLink(relink).links,
      firstPaidAt: subscription?.firstPaidAt ? subscription.firstPaidAt.toISOString() : 'never',
    })
  }

  const blocker = rows.filter((row) => row.asOfDecision === 'BLOCK' || row.relinkDecision === 'BLOCK')
  const payingBlocked = blocker.filter((row) => row.firstPaidAt !== 'never')

  const lines: string[] = []
  lines.push(`# Trial linked-identity replay — last ${args.days} days`)
  lines.push('')
  lines.push(`Generated ${new Date().toISOString()} · ${rows.length} trial redemptions · ${blocker.length} would be blocked`)
  lines.push('')
  lines.push(
    payingBlocked.length === 0
      ? '**No paying account would be blocked.**'
      : `**${payingBlocked.length} paying account(s) would be blocked — do not merge until Russell decides.**`,
  )
  lines.push('')
  lines.push(
    '| user | email | created | workspace | status | as of start | links (as of) | with later logins | links (later) | firstPaidAt |',
  )
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of rows) {
    lines.push(
      `| ${row.userId} | ${row.email} | ${row.createdAt.toISOString()} | ${row.workspaceId} | ${row.currentStatus} | ` +
        `${row.asOfDecision} | ${row.asOfLinks} | ${row.relinkDecision} | ${row.relinkLinks} | ${row.firstPaidAt} |`,
    )
  }

  const report = lines.join('\n')
  if (args.out) {
    writeFileSync(args.out, `${report}\n`)
    console.log(`wrote ${args.out}`)
  }
  console.log(report)
}

/**
 * Seed `account_network_sightings` from history. Primary region only: the
 * table is replicated, so every region seeding the same derived rows would
 * make the ids disagree (the SHO-142 shape).
 */
async function backfill(): Promise<void> {
  const region = process.env.REGION_ID
  if (region && region !== PRIMARY_REGION_ID) {
    console.error(`[backfill] refusing to run in ${region}; run it in ${PRIMARY_REGION_ID}`)
    process.exit(1)
  }

  let created = 0
  let seen = 0

  const assessments = await prisma.signupRiskAssessment.findMany({
    select: { userId: true, ipPrefix: true, deviceId: true, ip: true, createdAt: true },
  })
  for (const row of assessments) {
    if (!row.ipPrefix && !row.deviceId) continue
    seen++
    const existing = await prisma.accountNetworkSighting.findFirst({
      where: { userId: row.userId, ipPrefix: row.ipPrefix ?? null, deviceId: row.deviceId ?? null },
      select: { id: true },
    })
    if (existing) continue
    await prisma.accountNetworkSighting.create({
      data: {
        userId: row.userId,
        ip: row.ip ?? null,
        ipPrefix: row.ipPrefix ?? null,
        deviceId: row.deviceId ?? null,
        hosting: false,
        source: 'signup',
        firstSeenAt: row.createdAt,
        lastSeenAt: row.createdAt,
      },
    })
    created++
  }

  // Surviving sessions: only the address, and only for accounts that still
  // exist. Signing out deleted the rest, which is exactly why this table is
  // the durable record going forward.
  const sessions = await prisma.session.findMany({
    where: { ipAddress: { not: null } },
    select: { userId: true, ipAddress: true, createdAt: true },
  })
  for (const session of sessions) {
    const ip = session.ipAddress
    if (!ip) continue
    const ipPrefix = ipPrefixFor(ip)
    if (!ipPrefix) continue
    seen++
    const existing = await prisma.accountNetworkSighting.findFirst({
      where: { userId: session.userId, ipPrefix, deviceId: null },
      select: { id: true },
    })
    if (existing) continue
    await prisma.accountNetworkSighting.create({
      data: {
        userId: session.userId,
        ip,
        ipPrefix,
        deviceId: null,
        hosting: false,
        source: 'session',
        firstSeenAt: session.createdAt,
        lastSeenAt: session.createdAt,
      },
    })
    created++
  }

  console.log(`[backfill] ${created} sightings created from ${seen} candidate rows`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.backfill) {
    await backfill()
    return
  }
  await replay(args)
}

if (import.meta.main) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (err) => {
      console.error(err)
      await prisma.$disconnect().catch(() => undefined)
      process.exit(1)
    })
}
