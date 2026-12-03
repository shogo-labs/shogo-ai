// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The LinkedIn reward lands in the wallet workspace's home region (SHO-639).
 *
 * SHO-573's callback wrote the reward row and its credit wherever the browser
 * happened to land, because a GET never goes through the home-region write
 * router. This runs the whole chain — `completeLearnReward` → the same
 * `runInCreditHomeRegion` wrapper `server.ts` uses → the real
 * `POST /api/internal/shogo-credit` handler → `grantLearnRewardLocal` — with the
 * callback served in a peer region, and asserts where the rows were written.
 *
 * The prisma double is one store shared by both region contexts, standing in for
 * replication, and it stamps every write with the region that made it: "the peer
 * wrote nothing" is the assertion, not "the peer's copy looks empty".
 */

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'

type Row = Record<string, any>

const US = 'us-ashburn-1'
const EU = 'eu-frankfurt-1'
const WALLET = 'ws-eu'
const USER = 'u-1'
const COURSE = 'agents-for-everyone'
// Derived from the clock: the signed claim state expires relative to this,
// so a fixed date would rot the test (see check:test-clock).
const NOW = Date.now()
const SECRET = 'test-internal-secret'
const POST_URN = 'urn:li:share:7000000000000000001'

const state = {
  /** False outside these tests, so the module mocks stay single-region for
   *  every other file in the same `bun test` process. */
  active: false,
  /** Which region is serving the request right now. */
  region: US,
  /** Every workspace's home region. */
  home: { [WALLET]: EU } as Record<string, string>,
  homeUp: true,
  learnRewards: [] as Row[],
  grants: [] as Row[],
  writers: [] as Array<{ table: string; region: string }>,
  forwarded: [] as Array<{ workspaceId: string; path: string; body: any; servedIn: string }>,
  logs: [] as Array<{ event: string; detail: Row }>,
  rewardIds: 1,
  grantIds: 1,
}

const prismaDouble: Row = {
  // The row and the credit share one transaction in the home region.
  $transaction: async (fn: (tx: any) => Promise<any>) => fn(prismaDouble),
  learnReward: {
    create: async ({ data }: { data: Row }) => {
      const duplicate = state.learnRewards.some(
        (r) => r.userId === data.userId && r.courseId === data.courseId,
      )
      if (duplicate) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      const row: Row = { id: `reward-${state.rewardIds++}`, status: 'granted', createdAt: new Date(NOW), ...data }
      state.learnRewards.push(row)
      state.writers.push({ table: 'learn_rewards', region: state.region })
      return { ...row }
    },
    findUnique: async ({ where }: { where: Row }) => {
      const [where_]: [string, Row] = Object.entries(where)[0] as any
      const row = state.learnRewards.find((r) => Object.entries(where_).every(([k, v]) => r[k] === v))
      return row ? { ...row } : null
    },
    findMany: async ({ where }: { where: Row }) => state.learnRewards.filter((r) => r.userId === where.userId),
  },
  shogoCreditGrant: {
    create: async ({ data }: { data: Row }) => {
      if (state.grants.some((g) => g.source === data.source && g.sourceRef === data.sourceRef)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      }
      const row: Row = { id: `grant-${state.grantIds++}`, revokedAt: null, createdAt: new Date(NOW), ...data }
      state.grants.push(row)
      state.writers.push({ table: 'shogo_credit_grants', region: state.region })
      return { ...row }
    },
    findFirst: async ({ where }: { where: Row }) => {
      const row = state.grants.find((g) => g.source === where.source && g.sourceRef === where.sourceRef)
      return row ? { ...row } : null
    },
    findMany: async ({ where }: { where: Row }) => state.grants.filter((g) => g.workspaceId === where.workspaceId),
    // `availableShogoCredit` sums the live grants; the double holds only this
    // reward's grant, so summing the workspace's rows is the same answer.
    aggregate: async ({ where }: { where?: Row }) => ({
      _sum: {
        remainingUsd: state.grants
          .filter((g) => !where?.workspaceId || g.workspaceId === where.workspaceId)
          .reduce((total, g) => total + (g.remainingUsd ?? 0), 0),
      },
    }),
  },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaDouble }))
const regionReal = await import('../../lib/region')
mock.module('../../lib/region', () => ({
  ...regionReal,
  // A workspace is "ours" only while we are the region it is homed in.
  homeWorkspaceIds: async (ids: string[]) =>
    state.active
      ? new Set(ids.filter((id) => (state.home[id] ?? state.region) === state.region))
      : null,
}))
mock.module('../../lib/home-region-route', () => ({
  // The peer hop, in-process: the real handler, run as the home region.
  routeToHomeRegion: async (workspaceId: string, path: string, body: any) => {
    if (!state.active) return { outcome: 'local' }
    const home = state.home[workspaceId] ?? state.region
    if (home === state.region) return { outcome: 'local' }
    if (!state.homeUp) return { outcome: 'unavailable' }
    state.forwarded.push({ workspaceId, path, body, servedIn: state.region })
    const servedIn = state.region
    state.region = home
    try {
      const res = await app.request(path.replace(/^\/api\/internal/, ''), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shogo-internal-secret': SECRET },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) return { outcome: 'rejected', status: res.status, error: data }
      return { outcome: 'forwarded', data }
    } finally {
      state.region = servedIn
    }
  },
}))

const { default: app } = await import('../../routes/internal')
const { grantLearnRewardLocal } = await import('../learn-reward-grant.service')
const { availableShogoCredit } = await import('../shogo-credit.service')
const { runInCreditHomeRegion } = await import('../shogo-credit-home-region')
const { completeLearnReward } = await import('../learn-reward.service')
const { learnRewardUsd } = await import('../../config/learn-rewards')
const { mintLearnRewardState } = await import('../../lib/learn-token')

const AMOUNT = learnRewardUsd(COURSE)!
process.env.LEARN_TOKEN_SECRET = 'test-learn-secret'

const env = {
  now: () => NOW,
  isEnabled: async () => true,
  getLearner: async () => ({ id: USER, emailVerified: true }),
  creditWorkspaceId: async () => WALLET,
  trustHold: async () => null,
  coursesCompleted: async () => [COURSE],
  courseTitle: (courseId: string) => (courseId === COURSE ? 'Agents for everyone' : null),
  findReward: async (userId: string, courseId: string) =>
    (state.learnRewards.find((r) => r.userId === userId && r.courseId === courseId) as any) ?? null,
  findRewardByMember: async (hash: string, courseId: string) =>
    (state.learnRewards.find((r) => r.linkedinMemberHash === hash && r.courseId === courseId) as any) ?? null,
  listRewards: async (userId: string) => state.learnRewards.filter((r) => r.userId === userId) as any,
  // The production wiring, from server.ts `learnDeps.rewards.grantReward`.
  grantReward: (input: any) =>
    runInCreditHomeRegion(input.workspaceId, 'learn_reward', { reward: input }, () => grantLearnRewardLocal(input)),
  badgeShareUrl: async (userId: string, courseId: string) => `https://learn.shogo.ai/badges/${userId}/${courseId}`,
  thumbnail: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  linkedin: {
    authorizeUrl: (s: string) => `https://www.linkedin.com/oauth/v2/authorization?state=${s}`,
    exchangeCode: async () => 'access-token',
    readMemberId: async () => 'linkedin-sub-1',
    uploadImage: async () => 'urn:li:image:1',
    publishPost: async () => POST_URN,
  },
  log: (event: string, detail: Row) => state.logs.push({ event, detail }),
}

const callbackState = () =>
  mintLearnRewardState(
    { userId: USER, courseId: COURSE, text: 'I finished agents for everyone on Shogo Learn.', nonce: 'n1' },
    NOW,
  )

const runCallback = () =>
  completeLearnReward(env, { userId: USER, code: 'auth-code', state: callbackState(), error: null })

beforeEach(() => {
  state.active = true
  state.region = US
  state.home = { [WALLET]: EU }
  state.homeUp = true
  state.learnRewards = []
  state.grants = []
  state.writers = []
  state.forwarded = []
  state.logs = []
  state.rewardIds = 1
  state.grantIds = 1
  process.env.SHOGO_INTERNAL_SECRET = SECRET
})

afterAll(() => {
  state.active = false
  state.home = {}
})

describe('the reward is written in the wallet workspace home region', () => {
  test('a callback served in a peer region forwards both rows to the home region', async () => {
    const result = await runCallback()

    // The redirect the learner gets is `ok`, built from the forwarded row.
    expect(result).toMatchObject({ reason: 'ok', courseId: COURSE, amountUsd: AMOUNT })
    expect(result.postUrl).toBe(`https://www.linkedin.com/feed/update/${encodeURIComponent(POST_URN)}`)

    // Exactly one row of each, and the EU handler wrote both.
    expect(state.writers).toEqual([
      { table: 'learn_rewards', region: EU },
      { table: 'shogo_credit_grants', region: EU },
    ])
    expect(state.forwarded).toHaveLength(1)
    expect(state.forwarded[0]).toMatchObject({
      workspaceId: WALLET,
      path: '/api/internal/shogo-credit',
      servedIn: US,
    })
    expect(state.forwarded[0].body).toMatchObject({ op: 'learn_reward', workspaceId: WALLET })

    // One balance, whichever region asks: the row is the home region's, not a
    // per-region copy that would diverge.
    state.region = US
    const fromPeer = await availableShogoCredit(prismaDouble, WALLET)
    state.region = EU
    const fromHome = await availableShogoCredit(prismaDouble, WALLET)
    expect(fromPeer).toBe(AMOUNT)
    expect(fromHome).toBe(AMOUNT)
  })

  test('a callback served in the home region writes locally, with no peer hop', async () => {
    state.region = EU

    const result = await runCallback()

    expect(result.reason).toBe('ok')
    expect(state.forwarded).toHaveLength(0)
    expect(state.writers).toEqual([
      { table: 'learn_rewards', region: EU },
      { table: 'shogo_credit_grants', region: EU },
    ])
  })

  test('a repeat claim pays once, through the forwarded path too', async () => {
    expect((await runCallback()).reason).toBe('ok')
    // The second callback still resolves to the row the home region wrote, so it
    // is reported as the same claim instead of paying twice.
    const again = await runCallback()

    expect(again).toMatchObject({ reason: 'ok', amountUsd: AMOUNT })
    expect(again.postUrl).toBe(`https://www.linkedin.com/feed/update/${encodeURIComponent(POST_URN)}`)
    expect(state.learnRewards).toHaveLength(1)
    expect(state.grants).toHaveLength(1)
  })
})

describe('an unreachable home region', () => {
  test('writes nothing anywhere, fails the grant, and says why', async () => {
    state.homeUp = false

    const result = await runCallback()

    expect(result).toMatchObject({ reason: 'grant_failed', amountUsd: null })
    // The post went live, so the caller still gets its URL — but no row, no
    // credit, and no local fallback.
    expect(result.postUrl).toBe(`https://www.linkedin.com/feed/update/${encodeURIComponent(POST_URN)}`)
    expect(state.learnRewards).toHaveLength(0)
    expect(state.grants).toHaveLength(0)
    expect(state.writers).toHaveLength(0)

    const failed = state.logs.find((l) => l.event === 'learn_reward_grant_failed')
    expect(failed?.detail).toMatchObject({ homeRegion: 'unavailable', postUrn: POST_URN })
  })

  test('a rejected answer is surfaced, not retried', async () => {
    // The home region refuses the write outright: the reward names a different
    // workspace than the one we routed for, so the handler answers 400. That is
    // definitive — the callback reports grant_failed instead of forwarding again.
    const result = await completeLearnReward(
      {
        ...env,
        grantReward: (input: any) =>
          runInCreditHomeRegion(input.workspaceId, 'learn_reward', { reward: { ...input, workspaceId: 'ws-other' } }, () =>
            grantLearnRewardLocal(input),
          ),
      },
      { userId: USER, code: 'auth-code', state: callbackState(), error: null },
    )

    expect(result.reason).toBe('grant_failed')
    expect(state.forwarded).toHaveLength(1)
    expect(state.learnRewards).toHaveLength(0)
    expect(state.grants).toHaveLength(0)
    // A definitive 4xx is not retried: the log carries the error, not a retry.
    const failed = state.logs.find((l) => l.event === 'learn_reward_grant_failed')
    expect(failed?.detail.error).toContain('400')
    expect(failed?.detail).not.toHaveProperty('homeRegion')
  })
})
