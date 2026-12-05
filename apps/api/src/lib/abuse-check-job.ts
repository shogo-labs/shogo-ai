// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Daily abuse-check job (SHO-459).
 *
 * Runs one hour before the analytics digest (so the digest can link flags).
 * Main region only, wrapped in withGlobalJobLock('abuse-check-daily').
 *
 * Flow:
 *   1. Detect clusters of ≥5 free accounts sharing ip/device/message.
 *   2. Query free-account candidates from last 24h proxy_turns.
 *   3. For each candidate, ask the LLM judge.
 *   4. Apply policy: auto-ban (severity≥80, confidence=high, ≥2 turns), flag, or skip.
 *   5. Upsert AbuseFlag rows and call banUser for auto-bans.
 *   6. Send ops alert summary.
 */

import type { PrismaClient } from './prisma'
import { withGlobalJobLock } from './global-job-lock'
import { detectClusters } from '../services/abuse/clusters'
import { gatherCandidates, hasPayingSubscription } from '../services/abuse/candidates'
import { judgeCandidate, buildEvidence } from '../services/abuse/judge'
import { applyPolicy } from '../services/abuse/policy'
import { banUser } from '../services/abuse/ban'
import { endLinkedTrials } from '../services/trial.service'

const MAIN_REGION_ID = 'us-ashburn-1'
const ABUSE_CHECK_HOUR = parseInt(process.env.ABUSE_CHECK_HOUR || '7', 10) // 1h before digest at 8

function shouldScheduleAbuseCheck(): boolean {
  const region = process.env.REGION_ID
  return !region || region === MAIN_REGION_ID
}

function msUntilNextRun(): number {
  const now = new Date()
  const target = new Date(now)
  target.setUTCHours(ABUSE_CHECK_HOUR, 0, 0, 0)
  if (target <= now) target.setDate(target.getDate() + 1)
  return target.getTime() - now.getTime()
}

async function sendOpsAlert(summary: {
  date: string
  candidates: number
  banned: number
  flagged: number
  paidFlagged: number
  linkedTrialsEnded: number
}): Promise<void> {
  const msg = [
    `abuse-check ${summary.date}:`,
    `${summary.candidates} candidates,`,
    `${summary.banned} auto-banned,`,
    `${summary.flagged} flagged for review,`,
    `${summary.paidFlagged} paid flagged,`,
    `${summary.linkedTrialsEnded} linked trials ended.`,
  ].join(' ')
  console.log(`[abuse-check] ${msg}`)
  const url = process.env.SHOGO_OPS_ALERT_WEBHOOK
  if (!url) return
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: msg, event: 'abuse_check', detail: summary }),
      signal: AbortSignal.timeout(5_000),
    })
  } catch {
    // Best-effort.
  }
}

export type AbuseCheckResult = {
  candidates: number
  banned: number
  flagged: number
  paidFlagged: number
  /** Running trials ended because they became linked (SHO-693). */
  linkedTrialsEnded: number
}

/**
 * Core logic for one full abuse-check pass (no lock).
 * Called by `runAbuseCheck` (inside the lock) and by the replay script.
 * `runDate` defaults to today (UTC); pass a specific date for replay.
 */
/**
 * Check whether the `users.bannedAt` column exists (i.e. whether the
 * SHO-459 migration has been applied). Called once per run; result is passed
 * to `detectClusters` and `gatherCandidates` so neither duplicates the query.
 */
/**
 * The daily re-link of running trials (SHO-693 §C).
 *
 * A trial only becomes linked once the accounts behind it have all logged in.
 * This ends the linked ones with no charge: cancel, `blocked_linked_identity`
 * with the evidence, then the trial-unavailable email. Honours `dryRun`.
 *
 * Stripe and the mailer are optional so a dry run, a CI run and a local stack
 * without keys all work: no key simply means the row is not cancelled.
 */
async function relinkRunningTrials(
  db: any,
  opts: { now: Date; dryRun: boolean },
): Promise<number> {
  let stripe: any = null
  const key = process.env.STRIPE_SECRET_KEY
  if (key && !opts.dryRun) {
    try {
      const { default: Stripe } = await import('stripe')
      stripe = new Stripe(key)
    } catch (err: any) {
      console.warn('[trial] re-link: no Stripe client; trials will not be cancelled', err?.message ?? err)
    }
  }

  try {
    const sweep = await endLinkedTrials({
      stripe,
      dryRun: opts.dryRun,
      now: opts.now,
      notify: async ({ workspaceId, planId }) => {
        if (opts.dryRun) return
        const { sendTrialUnavailableEmail } = await import('../services/email.service')
        const contact = await workspaceOwnerContact(db, workspaceId)
        if (!contact) return
        await sendTrialUnavailableEmail({
          to: contact.email,
          workspaceName: contact.workspaceName,
          planName: planId.charAt(0).toUpperCase() + planId.slice(1),
          dashboardUrl: `${process.env.FRONTEND_URL ?? 'https://shogo.ai'}/billing`,
          reason: 'blocked_linked_identity',
        })
      },
    })
    console.log(
      `[abuse-check] trial re-link: ${sweep.ended} of ${sweep.scanned} running trials ` +
        `${opts.dryRun ? 'would end' : 'ended'}${sweep.samples.length ? ` (${sweep.samples.length} linked)` : ''}`,
    )
    return sweep.ended
  } catch (err: any) {
    // A re-link failure must never cost the day's abuse run.
    console.error('[abuse-check] trial re-link failed:', err?.message ?? err)
    return 0
  }
}

/** Owner email and workspace name for the trial-unavailable email. */
async function workspaceOwnerContact(
  db: any,
  workspaceId: string,
): Promise<{ email: string; workspaceName: string } | null> {
  try {
    const workspace = await db.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        name: true,
        members: {
          where: { role: 'owner', projectId: null },
          select: { user: { select: { email: true } } },
          orderBy: { createdAt: 'asc' },
          take: 1,
        },
      },
    })
    const email = workspace?.members?.[0]?.user?.email
    return workspace && email ? { email, workspaceName: workspace.name } : null
  } catch (err: any) {
    console.warn('[trial] re-link: could not read the owner contact', err?.message ?? err)
    return null
  }
}

async function checkHasBannedAt(db: any): Promise<boolean> {
  const rows = await db.$queryRaw<[{ exists: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'bannedAt'
    ) AS exists
  `
  return rows[0]?.exists ?? false
}

export async function runAbuseCheckCore(
  prismaClient: PrismaClient,
  options: { runDate?: string; dryRun?: boolean } = {},
): Promise<AbuseCheckResult> {
  const db = prismaClient as any
  const dryRun = options.dryRun ?? false
  const now = new Date()
  const runDate = options.runDate ?? now.toISOString().split('T')[0]
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000)

  console.log(`[abuse-check] Starting run for ${runDate} (dryRun=${dryRun})`)

  // 0. Schema check: does users.bannedAt exist yet?
  const hasBannedAt = await checkHasBannedAt(db)
  if (!hasBannedAt) {
    if (!dryRun) {
      throw new Error(
        'abuse-check: users.bannedAt column not found — run prisma migrate deploy before running with --apply',
      )
    }
    console.warn('[abuse-check] users.bannedAt not found — running pre-migration dry-run (no bans will be written)')
  }

  // 1. Detect clusters.
  const clusterKeys = await detectClusters(db, since, hasBannedAt)
  console.log(`[abuse-check] ${clusterKeys.size} cluster members detected`)

  // 2. Gather candidates.
  const candidates = await gatherCandidates(db, since, clusterKeys, hasBannedAt)
  console.log(`[abuse-check] ${candidates.length} candidates after pre-filter`)

  let autoBanned = 0
  let flagged = 0
  let paidFlagged = 0

  for (const candidate of candidates) {
    // Still free at decision time (SHO-693): only a subscription the card has
    // actually paid for counts. A trialing subscription — and a `past_due` one
    // whose trial never converted — is a free account, and the Nov 2026 ring
    // stayed out of this check by holding a trial on every account.
    const isFreeAccount = !(await hasPayingSubscription(db, candidate.userId))

    // 3. Judge.
    const result = await judgeCandidate(
      candidate.turns,
      candidate.clusterKey ? `This account belongs to cluster ${candidate.clusterKey}.` : undefined,
    )
    if (!result) continue // malformed JSON on both attempts

    for (const verdict of result.verdicts) {
      // 4. Policy.
      const decision = applyPolicy({ verdict, isFreeAccount })
      if (decision === 'none') continue

      const isBan = decision === 'ban' && !dryRun
      const evidence = buildEvidence(verdict.turnIds, candidate.turns)

      // 5. Upsert AbuseFlag.
      let flagId: string | null = null
      if (!dryRun) {
        const flag = await db.abuseFlag.upsert({
          where: {
            userId_runDate_category: {
              userId: candidate.userId,
              runDate,
              category: verdict.category,
            },
          },
          create: {
            userId: candidate.userId,
            runDate,
            category: verdict.category,
            severity: verdict.severity,
            confidence: verdict.confidence,
            summary: verdict.summary,
            evidence,
            clusterKey: candidate.clusterKey ?? null,
            status: isBan ? 'banned' : 'flagged',
            decidedByUserId: null,
            decidedAt: isBan ? new Date() : null,
            model: result.model,
          },
          update: {
            severity: verdict.severity,
            confidence: verdict.confidence,
            summary: verdict.summary,
            evidence,
            clusterKey: candidate.clusterKey ?? null,
            status: isBan ? 'banned' : 'flagged',
            decidedByUserId: null,
            decidedAt: isBan ? new Date() : null,
            model: result.model,
          },
        })
        flagId = flag.id
      }

      if (isBan) {
        await banUser({
          userId: candidate.userId,
          reason: `auto-ban: ${verdict.category} (severity=${verdict.severity}, confidence=${verdict.confidence})`,
          bannedByUserId: null,
          flagIds: flagId ? [flagId] : [],
        })
        autoBanned++
        console.log(
          `[abuse-check] AUTO-BAN userId=${candidate.userId} email=${candidate.email} category=${verdict.category} severity=${verdict.severity}`,
        )
      } else {
        if (!isFreeAccount) paidFlagged++
        else flagged++
        console.log(
          `[abuse-check] FLAG userId=${candidate.userId} email=${candidate.email} category=${verdict.category} severity=${verdict.severity} decision=${decision}`,
        )
      }
    }
  }

  const linkedTrialsEnded = await relinkRunningTrials(db, { now, dryRun })

  const summary = {
    date: runDate,
    candidates: candidates.length,
    banned: autoBanned,
    flagged,
    paidFlagged,
    linkedTrialsEnded,
  }
  if (!dryRun) await sendOpsAlert(summary)

  return { candidates: candidates.length, banned: autoBanned, flagged, paidFlagged, linkedTrialsEnded }
}

/**
 * Locked entry-point for the daily scheduler.
 * `withGlobalJobLock` is the outermost await in the body (required by
 * scripts/check-multiregion-cron-locks.ts).
 */
export async function runAbuseCheck(
  prismaClient: PrismaClient,
  options: { runDate?: string; dryRun?: boolean } = {},
): Promise<AbuseCheckResult> {
  const locked = await withGlobalJobLock('abuse-check-daily', () =>
    runAbuseCheckCore(prismaClient, options),
  )
  if (!locked.acquired) return { candidates: 0, banned: 0, flagged: 0, paidFlagged: 0, linkedTrialsEnded: 0 }
  return locked.result
}

let abuseCheckTimer: ReturnType<typeof setTimeout> | null = null

/** Run the signup-risk backfill sweep alongside the daily abuse check. */
async function runSignupRiskBackfillSafe(): Promise<void> {
  try {
    const { runSignupRiskBackfill } = await import('../services/signup-risk.service')
    await runSignupRiskBackfill()
  } catch (err: any) {
    console.error('[signup-risk] backfill job failed (non-fatal):', err?.message ?? err)
  }
}

export function startAbuseCheckJob(prismaClient: PrismaClient): void {
  if (!shouldScheduleAbuseCheck()) {
    console.log(
      `[abuse-check] Not the main region (REGION_ID=${process.env.REGION_ID}); scheduler not started.`,
    )
    return
  }

  function scheduleNext() {
    const delay = msUntilNextRun()
    const nextRun = new Date(Date.now() + delay)
    console.log(`[abuse-check] Next run at ${nextRun.toISOString()} (in ${Math.round(delay / 60000)}m)`)

    abuseCheckTimer = setTimeout(async () => {
      try {
        await runAbuseCheck(prismaClient)
      } catch (err: any) {
        console.error('[abuse-check] Job failed:', err.message)
      }
      // Backfill runs after the abuse check so any newly-scored accounts
      // are already in `signupRiskAssessment` and are skipped.
      await runSignupRiskBackfillSafe()
      scheduleNext()
    }, delay)
  }

  scheduleNext()
  console.log('[abuse-check] Scheduler started')
}

export function stopAbuseCheckJob(): void {
  if (abuseCheckTimer) {
    clearTimeout(abuseCheckTimer)
    abuseCheckTimer = null
  }
}
