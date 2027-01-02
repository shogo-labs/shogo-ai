// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The lifecycle emails that replaced the Loops workflows: who gets which one,
 * once, and never on a paid plan or after opting out.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'

process.env.BETTER_AUTH_SECRET ||= 'lifecycle-sequence-test-secret'
process.env.APP_URL = 'https://app.test'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-29T12:00:00.000Z')

let users: any[] = []
let projects: Record<string, string> = {}
let messages: { authorUserId: string; createdAt: Date }[] = []
let plan = 'free'
const ledger = new Map<string, { userId: string; kind: string; sentAt: Date }>()
let sent: { template: string; to: string }[] = []

const inRange = (at: Date, range: any) =>
  (!range?.gte || at >= range.gte) && (!range?.lte || at <= range.lte)
const authorOf = (where: any) => where.OR[0].authorUserId

mock.module('../../lib/prisma', () => ({
  prisma: {
    user: {
      findMany: async ({ where }: any) => users.filter((u) => inRange(u.createdAt, where.createdAt)),
      findUnique: async ({ where }: any) => users.find((u) => u.id === where.id) ?? null,
    },
    member: { findMany: async () => [{ workspaceId: 'w1' }] },
    project: {
      findFirst: async ({ where }: any) =>
        projects[where.createdBy] ? { name: projects[where.createdBy] } : null,
    },
    chatMessage: {
      findFirst: async ({ where }: any) => messages.find((m) => m.authorUserId === authorOf(where)) ?? null,
      count: async ({ where }: any) => messages.filter((m) => m.authorUserId === authorOf(where)).length,
      groupBy: async ({ where }: any) =>
        messages
          .filter((m) => inRange(m.createdAt, where.createdAt))
          .map((m) => ({ sessionId: 's', authorUserId: m.authorUserId })),
    },
    chatSession: { findMany: async () => [] },
    toolCallLog: { findFirst: async () => null },
    lifecycleEmailSend: {
      findFirst: async ({ where }: any) =>
        [...ledger.values()].find((r) => r.userId === where.userId && inRange(r.sentAt, where.sentAt)) ?? null,
      create: async ({ data }: any) => {
        if (ledger.has(data.id)) throw Object.assign(new Error('dupe'), { code: 'P2002' })
        ledger.set(data.id, { ...data, sentAt: NOW })
      },
      delete: async ({ where }: any) => void ledger.delete(where.id),
    },
  },
}))
mock.module('../../services/email.service', () => ({
  isEmailConfigured: () => true,
  sendLifecycleEmail: async ({ template, to }: any) => {
    sent.push({ template, to })
    return { success: true }
  },
}))
mock.module('../../services/billing.service', () => ({ getEffectivePlanId: async () => plan }))
mock.module('../../lib/signup-trust', () => ({ getSignupTrustHold: async () => null }))

const { lifecycleSequenceSweep } = await import('../lifecycle-sequence')

const signup = (id: string, daysAgo: number, extra: object = {}) =>
  users.push({
    id,
    email: `${id}@example.com`,
    name: id,
    bannedAt: null,
    lifecycleEmailOptOutAt: null,
    createdAt: new Date(NOW.getTime() - daysAgo * DAY),
    ...extra,
  })

beforeEach(() => {
  users = []
  projects = {}
  messages = []
  plan = 'free'
  sent = []
  ledger.clear()
})

describe('lifecycleSequenceSweep', () => {
  it('sends the step that matches where each signup is, once', async () => {
    signup('configured', 2)
    projects.configured = 'Bakery'
    signup('stuck', 4)
    signup('quiet', 8)
    projects.quiet = 'Salon'

    await lifecycleSequenceSweep(NOW)
    await lifecycleSequenceSweep(NOW)

    expect(sent).toEqual([
      { template: 'drip-first-action', to: 'configured@example.com' },
      { template: 'drip-stuck-nudge', to: 'stuck@example.com' },
      { template: 'drip-re-engagement', to: 'quiet@example.com' },
    ])
  })

  it('wins back a user quiet for 7–14 days, but not one still active or long gone', async () => {
    for (const id of ['lapsed', 'active', 'gone']) signup(id, 60)
    const at = (authorUserId: string, days: number) =>
      messages.push({ authorUserId, createdAt: new Date(NOW.getTime() - days * DAY) })
    at('lapsed', 10)
    at('active', 10)
    at('active', 1)
    at('gone', 40)

    await lifecycleSequenceSweep(NOW)

    expect(sent).toEqual([{ template: 'conversion-win-back', to: 'lapsed@example.com' }])
  })

  it('emails nobody who opted out or is on a paid plan', async () => {
    signup('optedOut', 4, { lifecycleEmailOptOutAt: NOW })
    await lifecycleSequenceSweep(NOW)
    plan = 'business'
    signup('paying', 4)
    await lifecycleSequenceSweep(NOW)

    expect(sent).toEqual([])
  })
})
