// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Who may receive free-plan lifecycle email: not opted out, not banned, not
 * held by signup trust, and on no paid plan in any workspace.
 */
import { getEffectivePlanId } from '../services/billing.service'
import { prisma } from './prisma'
import { lifecycleEmailAllowed } from './lifecycle-email'
import { getSignupTrustHold } from './signup-trust'

export interface FreeRecipient {
  email: string
  name: string
}

/** The address and greeting name, or null when this user must not be emailed. */
export async function freeLifecycleRecipient(userId: string): Promise<FreeRecipient | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, name: true, bannedAt: true, lifecycleEmailOptOutAt: true },
  })
  if (!user?.email || user.bannedAt || !lifecycleEmailAllowed(user)) return null
  if (await getSignupTrustHold(userId)) return null

  const memberships = await prisma.member.findMany({
    where: { userId, workspaceId: { not: null } },
    select: { workspaceId: true },
  })
  for (const { workspaceId } of memberships) {
    if ((await getEffectivePlanId(workspaceId!)) !== 'free') return null
  }

  return { email: user.email, name: user.name?.split(' ')[0] || 'there' }
}
