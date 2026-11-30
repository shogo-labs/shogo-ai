// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-648 §B regression — `lifecycle-nurture` must not send from a peer region.
 *
 * On the v2.7.0 prod deploy (2026-12-01, run 46460535809) EU was serving 2.7.0
 * before `Refresh logical replication subscriptions`, so `lifecycle_email_sends`
 * was still empty there. EU's own `lifecycle-nurture` tick then found the same
 * 24–72h signups US had just mailed and re-sent the same 20 emails at
 * 17:01–17:03Z. The ledger could not help: it dedupes only once replication has
 * caught up.
 *
 * This runs the REAL `withGlobalJobLock` gate (not a stub) with the region
 * module reporting an EU pod in a two-region mesh, and asserts the sweep neither
 * queries, nor claims, nor sends.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test'

process.env.BETTER_AUTH_SECRET ||= 'lifecycle-nurture-region-test-secret'
process.env.APP_URL = 'https://app.test'

const HOUR = 60 * 60 * 1000
const NOW = new Date('2026-12-01T17:01:00.000Z')

// ─── region: an EU pod in a two-region mesh ──────────────────────────────
// `./region` from lib/ (global-job-lock) and `../lib/region` from here resolve
// to the same file, so the mock applies to both.
mock.module('../../lib/region', () => ({
  PRIMARY_REGION: 'us-ashburn-1',
  RAW_REGION_ID: 'eu-frankfurt-1',
  REGION_ID: 'eu-frankfurt-1',
  REGION_LABEL: 'eu-frankfurt-1',
  REGION_PEERS: [{ id: 'us-ashburn-1', label: 'us-ashburn-1' }],
  HOST_HEADER_FOR_PEERS: 'studio.shogo.ai',
  isMultiRegionActive: () => true,
  getPeer: (id: string) => ({ id }),
  isKnownRegion: () => true,
  homeRegionWorkspaceWhere: () => ({ homeRegion: 'eu-frankfurt-1' }),
  homeWorkspaceIds: async () => new Set<string>(),
  regionCodeForId: () => 'eu',
  currentRegionCode: () => 'eu',
}))

// ─── a prisma that records every read ────────────────────────────────────
const prismaCalls: string[] = []
const claims: string[] = []

mock.module('../../lib/prisma', () => ({
  prisma: {
    user: {
      findMany: async () => {
        prismaCalls.push('user.findMany')
        return [{ id: 'u-1', email: 'u-1@example.com' }]
      },
      findUnique: async () => {
        prismaCalls.push('user.findUnique')
        return { lifecycleEmailOptOutAt: null }
      },
    },
    project: {
      findMany: async () => {
        prismaCalls.push('project.findMany')
        return []
      },
    },
    chatSession: {
      findFirst: async () => {
        prismaCalls.push('chatSession.findFirst')
        return null
      },
    },
    chatMessage: {
      findFirst: async () => {
        prismaCalls.push('chatMessage.findFirst')
        return null
      },
    },
    lifecycleEmailSend: {
      create: async ({ data }: any) => {
        prismaCalls.push('lifecycleEmailSend.create')
        claims.push(data.id)
        return data
      },
      delete: async () => ({}),
    },
  },
}))

const sent: any[] = []
mock.module('../../services/email.service', () => ({
  isEmailConfigured: () => true,
  sendFirstBuildNudgeEmail: async (params: any) => {
    sent.push(params)
    return { success: true }
  },
}))

const { runLifecycleNurture } = await import('../lifecycle-nurture')

beforeAll(() => setSystemTime(NOW))
afterAll(() => setSystemTime())

beforeEach(() => {
  prismaCalls.length = 0
  claims.length = 0
  sent.length = 0
  // A postgres URL so the lock helper takes the region gate rather than the
  // local-mode shortcut. The gate returns before any connection is opened.
  process.env.DATABASE_DIRECT_URL = 'postgres://eu-should-never-connect:1/nope'
  delete process.env.SHOGO_LOCAL_MODE
})

describe('runLifecycleNurture on a non-primary region', () => {
  it('skips the whole sweep: no query, no claim, no email', async () => {
    const out = await runLifecycleNurture({ now: NOW })

    expect(out).toEqual({ skipped: 'not_primary_region' })
    expect(sent).toHaveLength(0)
    expect(claims).toHaveLength(0)
    // The candidate query is the first thing the sweep would do — it must not
    // have run at all, otherwise the emails were one ledger race away.
    expect(prismaCalls).toEqual([])
  })
})
