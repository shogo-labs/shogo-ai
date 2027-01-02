// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The time-based lifecycle emails that used to run as Loops workflows. Free
 * accounts only, each email once per user, and at most one lifecycle email a
 * day per user.
 *
 * Every step has a bounded window, so turning this on never mails the back
 * catalogue. Runs hourly after `lifecycle-nurture`, under the same global job
 * lock (see there for why only the primary region may sweep).
 *
 * Not here: the welcome email (sent at signup), the day-1 nudge
 * (`lifecycle-nurture`) and the usage-limit email (`lib/usage-limit-email`).
 */
import { withGlobalJobLock } from '../lib/global-job-lock'
import { freeLifecycleRecipient } from '../lib/lifecycle-audience'
import { appBaseUrl, claimLifecycleEmail, releaseLifecycleEmail, unsubscribeUrl } from '../lib/lifecycle-email'
import { prisma } from '../lib/prisma'
import { isEmailConfigured, sendLifecycleEmail, type LifecycleTemplate } from '../services/email.service'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** A little under a day, so an hourly sweep does not drift later each time. */
const QUIET_MS = 20 * HOUR_MS
const POWER_USER_MESSAGES = 50
const MAX_SENDS_PER_RUN = 200

interface Candidate {
  userId: string
  template: LifecycleTemplate
  data?: Record<string, string>
}

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms)

/** A message the user wrote, in their own session or a shared one. */
const writtenBy = (userId: string) => ({
  role: 'user' as const,
  OR: [{ authorUserId: userId }, { authorUserId: null, session: { createdByUserId: userId } }],
})

async function signedUpBetween(now: Date, oldestDays: number, newestDays: number): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: {
      createdAt: { gte: ago(now, oldestDays * DAY_MS), lte: ago(now, newestDays * DAY_MS) },
      lifecycleEmailOptOutAt: null,
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  return users.map((u) => u.id)
}

async function firstProject(userId: string) {
  return prisma.project.findFirst({
    where: { createdBy: userId },
    orderBy: { createdAt: 'asc' },
    select: { name: true },
  })
}

async function hasWritten(userId: string): Promise<boolean> {
  return !!(await prisma.chatMessage.findFirst({ where: writtenBy(userId), select: { id: true } }))
}

/** Users who wrote a message between `from` and `to`. */
async function authorsBetween(from: Date, to: Date): Promise<string[]> {
  // Grouped in the database: two weeks of messages is too much to load row by row.
  const groups = await prisma.chatMessage.groupBy({
    by: ['sessionId', 'authorUserId'],
    where: { role: 'user', createdAt: { gte: from, lte: to } },
  })
  const unattributed = groups.filter((g) => !g.authorUserId).map((g) => g.sessionId)
  const sessions = unattributed.length
    ? await prisma.chatSession.findMany({ where: { id: { in: unattributed } }, select: { createdByUserId: true } })
    : []
  const ids = [...groups.map((g) => g.authorUserId), ...sessions.map((s) => s.createdByUserId)]
  return [...new Set(ids.filter((id): id is string => !!id))]
}

/** Everyone a step applies to right now, in priority order. */
async function candidates(now: Date): Promise<Candidate[]> {
  const found: Candidate[] = []

  for (const userId of await signedUpBetween(now, 3, 1)) {
    const project = await firstProject(userId)
    if (!project) continue
    if (!(await hasWritten(userId))) {
      found.push({ userId, template: 'drip-first-action', data: { agentName: project.name } })
    } else if (await prisma.toolCallLog.findFirst({ where: { chatSession: { createdByUserId: userId } }, select: { id: true } })) {
      found.push({ userId, template: 'drip-power-up' })
    }
  }

  for (const userId of await signedUpBetween(now, 5, 3)) {
    if (!(await firstProject(userId))) found.push({ userId, template: 'drip-stuck-nudge' })
  }

  for (const userId of await signedUpBetween(now, 9, 7)) {
    const project = await firstProject(userId)
    if (project && !(await hasWritten(userId))) {
      found.push({ userId, template: 'drip-re-engagement', data: { agentName: project.name } })
    }
  }

  // 50 messages, noticed two days after the activity that got them there.
  for (const userId of await authorsBetween(ago(now, 3 * DAY_MS), ago(now, 2 * DAY_MS))) {
    const count = await prisma.chatMessage.count({ where: writtenBy(userId) })
    if (count >= POWER_USER_MESSAGES) {
      found.push({ userId, template: 'conversion-power-user', data: { messageCount: String(count) } })
    }
  }

  // Quiet for a week. Only the 7–14 day window, so long-gone accounts stay alone.
  const recent = new Set(await authorsBetween(ago(now, 7 * DAY_MS), now))
  for (const userId of await authorsBetween(ago(now, 14 * DAY_MS), ago(now, 7 * DAY_MS))) {
    if (recent.has(userId)) continue
    const project = await firstProject(userId)
    found.push({ userId, template: 'conversion-win-back', data: { agentName: project?.name ?? 'Your agent' } })
  }

  return found
}

export interface LifecycleSequenceSummary {
  sent: number
  skipped: number
  failed: number
}

export async function lifecycleSequenceSweep(now: Date): Promise<LifecycleSequenceSummary> {
  const summary: LifecycleSequenceSummary = { sent: 0, skipped: 0, failed: 0 }

  for (const { userId, template, data } of await candidates(now)) {
    if (summary.sent >= MAX_SENDS_PER_RUN) break
    let claim: string | null = null
    try {
      const mailedToday = await prisma.lifecycleEmailSend.findFirst({
        where: { userId, sentAt: { gte: ago(now, QUIET_MS) } },
        select: { id: true },
      })
      const recipient = mailedToday ? null : await freeLifecycleRecipient(userId)
      claim = recipient ? await claimLifecycleEmail(template, userId, '1') : null
      if (!recipient || !claim) {
        summary.skipped += 1
        continue
      }

      const result = await sendLifecycleEmail({
        template,
        to: recipient.email,
        data: { name: recipient.name, appUrl: appBaseUrl(), ...data },
        unsubscribeUrl: unsubscribeUrl(userId),
      })
      if (result.success) {
        summary.sent += 1
      } else {
        await releaseLifecycleEmail(claim)
        summary.failed += 1
      }
    } catch (error: any) {
      if (claim) await releaseLifecycleEmail(claim)
      summary.failed += 1
      console.error('[LifecycleSequence] user failed:', { userId, template, err: error?.message ?? error })
    }
  }

  if (summary.sent > 0 || summary.failed > 0) console.log('[LifecycleSequence] cycle complete', summary)
  return summary
}

export async function runLifecycleSequence(
  now: Date = new Date(),
): Promise<LifecycleSequenceSummary | { skipped: string }> {
  if (!isEmailConfigured()) return { skipped: 'email_not_configured' }
  const lock = await withGlobalJobLock('lifecycle-nurture', () => lifecycleSequenceSweep(now))
  if (!lock.acquired) return { skipped: lock.reason }
  return lock.result
}
