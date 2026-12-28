// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The upgrade email a free user gets on hitting their usage limit. At most one
 * every five days. Never throws: it hangs off a 402 the user is waiting on.
 */
import { isEmailConfigured, sendLifecycleEmail } from '../services/email.service'
import { freeLifecycleRecipient } from './lifecycle-audience'
import { appBaseUrl, claimLifecycleEmail, releaseLifecycleEmail, unsubscribeUrl } from './lifecycle-email'
import { prisma } from './prisma'

export const USAGE_LIMIT_KIND = 'usage_limit_upgrade'
const COOLDOWN_MS = 5 * 24 * 60 * 60 * 1000

export async function sendUsageLimitUpgradeEmail(
  userId: string,
  workspaceId: string,
  now: Date = new Date(),
): Promise<boolean> {
  if (!isEmailConfigured()) return false
  let claim: string | null = null
  try {
    const recent = await prisma.lifecycleEmailSend.findFirst({
      where: { userId, kind: USAGE_LIMIT_KIND, sentAt: { gte: new Date(now.getTime() - COOLDOWN_MS) } },
      select: { id: true },
    })
    if (recent) return false

    // The capped wallet may belong to a paid workspace the user is not a member row of.
    const { getEffectivePlanId } = await import('../services/billing.service')
    if ((await getEffectivePlanId(workspaceId)) !== 'free') return false
    const recipient = await freeLifecycleRecipient(userId)
    if (!recipient) return false

    claim = await claimLifecycleEmail(USAGE_LIMIT_KIND, userId, now.toISOString().slice(0, 10))
    if (!claim) return false

    const result = await sendLifecycleEmail({
      template: 'conversion-usage-limit',
      to: recipient.email,
      data: { name: recipient.name, appUrl: appBaseUrl() },
      unsubscribeUrl: unsubscribeUrl(userId),
    })
    if (!result.success) await releaseLifecycleEmail(claim)
    return result.success
  } catch (error: any) {
    if (claim) await releaseLifecycleEmail(claim)
    console.warn('[UsageLimitEmail] failed:', error?.message ?? error)
    return false
  }
}
