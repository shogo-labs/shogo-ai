// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/** The usage-limit upgrade email: free accounts only, once per five days. */
import { beforeEach, describe, expect, it, mock } from 'bun:test'

process.env.BETTER_AUTH_SECRET ||= 'usage-limit-email-test-secret'
process.env.APP_URL = 'https://app.test'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-29T12:00:00.000Z')

let plan = 'free'
let delivered = true
const sent: string[] = []
const ledger = new Map<string, Date>()
let clock = NOW

mock.module('../prisma', () => ({
  prisma: {
    user: {
      findUnique: async () => ({ email: 'a@example.com', name: 'Ada L', bannedAt: null, lifecycleEmailOptOutAt: null }),
    },
    member: { findMany: async () => [{ workspaceId: 'w1' }] },
    lifecycleEmailSend: {
      findFirst: async ({ where }: any) =>
        [...ledger].find(([, at]) => at >= where.sentAt.gte) ? { id: 'recent' } : null,
      create: async ({ data }: any) => void ledger.set(data.id, clock),
      delete: async ({ where }: any) => void ledger.delete(where.id),
    },
  },
}))
mock.module('../../services/email.service', () => ({
  isEmailConfigured: () => true,
  sendLifecycleEmail: async ({ template }: any) => {
    sent.push(template)
    return { success: delivered }
  },
}))
mock.module('../../services/billing.service', () => ({ getEffectivePlanId: async () => plan }))
mock.module('../signup-trust', () => ({ getSignupTrustHold: async () => null }))

const { sendUsageLimitUpgradeEmail } = await import('../usage-limit-email')

const hit = (daysLater = 0) => {
  clock = new Date(NOW.getTime() + daysLater * DAY)
  return sendUsageLimitUpgradeEmail('u1', 'w1', clock)
}

beforeEach(() => {
  plan = 'free'
  delivered = true
  sent.length = 0
  ledger.clear()
})

describe('sendUsageLimitUpgradeEmail', () => {
  it('sends once, stays quiet for five days, then may send again', async () => {
    expect(await hit()).toBe(true)
    expect(await hit(4)).toBe(false)
    expect(await hit(6)).toBe(true)
    expect(sent).toEqual(['conversion-usage-limit', 'conversion-usage-limit'])
  })

  it('never emails a paid workspace', async () => {
    plan = 'business'
    expect(await hit()).toBe(false)
    expect(sent).toEqual([])
  })

  it('tries again after a failed send', async () => {
    delivered = false
    expect(await hit()).toBe(false)
    delivered = true
    expect(await hit()).toBe(true)
  })
})
