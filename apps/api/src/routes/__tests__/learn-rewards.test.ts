// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-573 acceptance coverage.
 *
 * LinkedIn and the credit ledger are faked throughout: no test calls the
 * network and none can grant money. The fake ledger serialises its inserts the
 * way the `(userId, courseId)` unique index does, which is what makes the
 * "two callbacks at once" case meaningful.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Hono } from 'hono'
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEPARTMENTS, LEARN_LESSONS } from '../../config/learn-gamification'
import {
  LINKEDIN_POST_MAX_CHARS,
  escapeLinkedInCommentary,
  learnRewardUsd,
  validLearnRewardText,
} from '../../config/learn-rewards'
import { mintLearnRewardState, learnLinkedinMemberHash, verifyLearnRewardState } from '../../lib/learn-token'
import { learnRoutes, type LearnRewardDeps, type LearnRoutesDeps } from '../learn'
import { createLinkedInShareApi } from '../../services/linkedin.service'
import type { LearnRewardRow, LinkedInPostDraft, NewLearnReward } from '../../services/learn-reward.service'

const ENV_KEYS = ['LEARN_TOKEN_SECRET', 'BETTER_AUTH_SECRET', 'LEARN_COOKIE_DOMAIN', 'LEARN_ORIGINS', 'NODE_ENV'] as const
let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env.LEARN_TOKEN_SECRET = 'test-learn-secret'
  process.env.LEARN_ORIGINS = 'https://learn.shogo.ai'
  delete process.env.NODE_ENV
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

// The route file defaults `now` to the live clock and the service reads it for
// the state's expiry, so the seeds below are only meaningful while the system
// clock agrees with NOW.
beforeAll(() => setSystemTime(NOW))
afterAll(() => setSystemTime())
const COURSE = 'agents-for-everyone'
const REWARD = 5
const MEMBER_SUB = 'linkedin-sub-1'

interface Harness {
  app: Hono
  state: {
    enabled: boolean
    verified: boolean
    wallet: string | null
    hold: string | null
    completions: Array<{ userId: string; courseId: string; lessonId: string; day: string; completedAt: Date }>
    rewards: LearnRewardRow[]
    ledger: NewLearnReward[]
    posts: Array<{ draft: LinkedInPostDraft; thumbnailUrn: string; memberId: string }>
    images: Uint8Array[]
    failure: null | 'token' | 'userinfo' | 'image' | 'post'
    grantThrows: boolean
    logs: Array<{ event: string; detail: Record<string, unknown> }>
    signedInUserId: string | null
    memberSub: string
  }
}

function completeAll(state: Harness['state'], userId: string, courseId: string): void {
  for (const lessonId of LEARN_LESSONS[courseId] ?? []) {
    state.completions.push({ userId, courseId, lessonId, day: '2026-11-20', completedAt: new Date(NOW) })
  }
}

function makeHarness(): Harness {
  const state: Harness['state'] = {
    enabled: true,
    verified: true,
    wallet: 'ws-1',
    hold: null,
    completions: [],
    rewards: [],
    ledger: [],
    posts: [],
    images: [],
    failure: null,
    grantThrows: false,
    logs: [],
    signedInUserId: 'u1',
    memberSub: MEMBER_SUB,
  }
  completeAll(state, 'u1', COURSE)

  // The unique index serialises the insert: a second concurrent claim reads the
  // row the first one wrote instead of paying again.
  let chain: Promise<unknown> = Promise.resolve()
  const grantReward: LearnRewardDeps['grantReward'] = (input) => {
    const run = chain.then(async () => {
      if (state.grantThrows) throw new Error('credit ledger unavailable')
      const existing = state.rewards.find((r) => r.userId === input.userId && r.courseId === input.courseId)
      if (existing) return { reward: existing, created: false }
      const row: LearnRewardRow = {
        id: `reward-${state.rewards.length + 1}`,
        status: 'granted',
        createdAt: new Date(NOW),
        ...input,
      }
      state.rewards.push(row)
      state.ledger.push(input)
      return { reward: row, created: true }
    })
    chain = run.catch(() => {})
    return run
  }

  const rewards: LearnRewardDeps = {
    isEnabled: async () => state.enabled,
    getLearner: async (userId) => ({ id: userId, emailVerified: state.verified }),
    creditWorkspaceId: async () => state.wallet,
    trustHold: async () => state.hold,
    findReward: async (userId, courseId) =>
      state.rewards.find((r) => r.userId === userId && r.courseId === courseId) ?? null,
    findRewardByMember: async (hash, courseId) =>
      state.rewards.find((r) => r.linkedinMemberHash === hash && r.courseId === courseId) ?? null,
    listRewards: async (userId) => state.rewards.filter((r) => r.userId === userId),
    grantReward,
    thumbnail: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    linkedin: {
      // Same shape the real client builds, so the route test can assert on it.
      authorizeUrl: (s) => {
        const url = new URL('https://www.linkedin.com/oauth/v2/authorization')
        url.searchParams.set('response_type', 'code')
        url.searchParams.set('client_id', 'test-client')
        url.searchParams.set('redirect_uri', 'https://studio.shogo.ai/api/learn/linkedin/callback')
        url.searchParams.set('scope', 'openid profile w_member_social')
        url.searchParams.set('state', s)
        return url.toString()
      },
      exchangeCode: async () => (state.failure === 'token' ? null : 'access-token'),
      readMemberId: async () => (state.failure === 'userinfo' ? null : state.memberSub),
      uploadImage: async (_token, _member, image) => {
        if (state.failure === 'image') return null
        state.images.push(image)
        return 'urn:li:image:C4E22AQ'
      },
      publishPost: async (_token, memberId, draft, thumbnailUrn) => {
        if (state.failure === 'post') return null
        state.posts.push({ draft, thumbnailUrn, memberId })
        return 'urn:li:share:7000000000000000001'
      },
    },
    log: (event, detail) => state.logs.push({ event, detail }),
  }

  const deps: LearnRoutesDeps = {
    getSession: async () => (state.signedInUserId ? { userId: state.signedInUserId, sessionId: 's1' } : null),
    isSessionLive: async () => true,
    getUser: async (userId) => ({ id: userId, name: 'Ada Learner', email: 'ada@example.com', image: null }),
    getWorkspaceIds: async () => ['ws-1'],
    getEffectivePlanId: async () => 'pro',
    getEnrollments: async () => [],
    takeRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }),
    generateCoachReply: async () => 'x',
    getLevelEvidence: async () => ({ publishedApps: 0, agentCardsDone: 0, agentsWithDoneCards: 0 }) as any,
    frontendUrl: () => 'https://learn.shogo.ai',
    listCompletions: async (userId) => state.completions.filter((c) => c.userId === userId),
    recordCompletions: async () => 0,
    listBadges: async () => [{ badgeId: `course-${COURSE}`, earnedAt: new Date(NOW) }],
    awardBadges: async () => {},
    rewards,
    now: () => NOW,
  }

  return { app: learnRoutes(deps), state }
}

function signedState(overrides: { userId?: string; courseId?: string; text?: string } = {}, expShiftSeconds = 0): string {
  return mintLearnRewardState(
    {
      userId: overrides.userId ?? 'u1',
      courseId: overrides.courseId ?? COURSE,
      text: overrides.text ?? 'I finished agents for everyone on Shogo Learn.',
      nonce: 'n1',
    },
    NOW + expShiftSeconds * 1000,
  )
}

async function start(app: Hono, body: unknown) {
  return app.request('/reward/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function callback(app: Hono, params: { code?: string | null; state?: string | null; error?: string | null }) {
  const url = new URL('https://studio.shogo.ai/learn/linkedin/callback')
  if (params.code !== null && params.code !== undefined) url.searchParams.set('code', params.code)
  if (params.state !== null && params.state !== undefined) url.searchParams.set('state', params.state)
  if (params.error) url.searchParams.set('error', params.error)
  // The route file is mounted at /api/learn in production, so the app under
  // test serves the path without that prefix.
  const res = await app.request(`/linkedin/callback${url.search}`)
  return { res, location: res.headers.get('location') ?? '' }
}

describe('reward amounts', () => {
  test('every lesson course pays $5 × its level, departments pay the $5 base', () => {
    expect(learnRewardUsd('agents-for-everyone')).toBe(5) // level 1
    expect(learnRewardUsd('start-here')).toBe(10) // level 2
    expect(learnRewardUsd('ai-teammates')).toBe(10) // level 2
    expect(learnRewardUsd('agent-team-playbook')).toBe(15) // level 3
    expect(learnRewardUsd('paid-app')).toBe(20) // level 4
    expect(learnRewardUsd('first-client')).toBe(20) // level 4
    expect(learnRewardUsd('solo-founder')).toBe(20) // level 4
    for (const d of DEPARTMENTS) expect(learnRewardUsd(d.id)).toBe(5)
  })

  test('the whole catalogue is worth $140 — $100 on the ladder plus eight departments', () => {
    const total = Object.keys(LEARN_LESSONS).reduce((sum, id) => sum + (learnRewardUsd(id) ?? 0), 0)
    expect(DEPARTMENTS).toHaveLength(8)
    expect(total).toBe(140)
  })

  test('library and unknown ids pay nothing', () => {
    expect(learnRewardUsd('library')).toBeNull()
    expect(learnRewardUsd('not-a-course')).toBeNull()
    expect(learnRewardUsd('')).toBeNull()
  })
})

describe('post text', () => {
  test('is trimmed and capped at the LinkedIn limit', () => {
    expect(validLearnRewardText('  hi  ')).toEqual({ ok: true, text: 'hi' })
    expect(validLearnRewardText('   ').ok).toBe(false)
    expect(validLearnRewardText('x'.repeat(LINKEDIN_POST_MAX_CHARS)).ok).toBe(true)
    expect(validLearnRewardText('x'.repeat(LINKEDIN_POST_MAX_CHARS + 1)).ok).toBe(false)
  })

  test('escapes every character LinkedIn reads as markup', () => {
    expect(escapeLinkedInCommentary('a (b) #c @d _e *f')).toBe('a \\(b\\) \\#c \\@d \\_e \\*f')
    expect(escapeLinkedInCommentary('back\\slash')).toBe('back\\\\slash')
  })
})

describe('POST /reward/start', () => {
  test('returns LinkedIn’s authorize URL with the course in a signed state', async () => {
    const { app } = makeHarness()
    const res = await start(app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { url: string }
    const url = new URL(body.url)
    expect(url.host).toBe('www.linkedin.com')
    expect(url.searchParams.get('scope')).toBe('openid profile w_member_social')
    const state = verifyLearnRewardState(url.searchParams.get('state'), NOW)
    expect(state?.userId).toBe('u1')
    expect(state?.courseId).toBe(COURSE)
    expect(state?.text).toBe('Done!')
  })

  test('401 when signed out', async () => {
    const harness = makeHarness()
    harness.state.signedInUserId = null
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(401)
  })

  test('503 when the switch is off', async () => {
    const harness = makeHarness()
    harness.state.enabled = false
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(503)
    expect(((await res.json()) as { code: string }).code).toBe('rewards_off')
  })

  test('403 when the email is unverified', async () => {
    const harness = makeHarness()
    harness.state.verified = false
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { code: string }).code).toBe('email_unverified')
  })

  test('404 for a course that pays nothing', async () => {
    const { app } = makeHarness()
    const res = await start(app, { courseId: 'library', text: 'Done!' })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { code: string }).code).toBe('not_rewardable')
  })

  test('403 when the course is not finished', async () => {
    const harness = makeHarness()
    harness.state.completions = harness.state.completions.filter((c) => c.lessonId !== 'final-check')
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { code: string }).code).toBe('not_completed')
  })

  test('403 when there is no wallet to pay into', async () => {
    const harness = makeHarness()
    harness.state.wallet = null
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { code: string }).code).toBe('no_wallet')
  })

  test('403 while the account is on a signup trust hold', async () => {
    const harness = makeHarness()
    harness.state.hold = 'payment_review'
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { code: string }).code).toBe('trust_hold')
  })

  test('409 when the course was already claimed', async () => {
    const harness = makeHarness()
    harness.state.rewards.push({
      id: 'reward-0',
      userId: 'u1',
      courseId: COURSE,
      amountUsd: REWARD,
      workspaceId: 'ws-1',
      linkedinMemberHash: 'hash',
      linkedinPostUrn: 'urn:li:share:1',
      status: 'granted',
      createdAt: new Date(NOW),
    })
    const res = await start(harness.app, { courseId: COURSE, text: 'Done!' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { code: string }).code).toBe('already_claimed')
  })

  test('400 for an empty post', async () => {
    const { app } = makeHarness()
    const res = await start(app, { courseId: COURSE, text: '   ' })
    expect(res.status).toBe(400)
  })
})

describe('GET /linkedin/callback', () => {
  test('posts, grants once, and redirects to the course page', async () => {
    const harness = makeHarness()
    const { res, location } = await callback(harness.app, { code: 'auth-code', state: signedState() })

    expect(res.status).toBe(302)
    expect(location).toBe(`https://learn.shogo.ai/courses/${COURSE}/?reward=ok`)
    expect(harness.state.posts).toHaveLength(1)
    expect(harness.state.ledger).toHaveLength(1)
    expect(harness.state.ledger[0]).toMatchObject({
      userId: 'u1',
      courseId: COURSE,
      amountUsd: REWARD,
      workspaceId: 'ws-1',
      linkedinPostUrn: 'urn:li:share:7000000000000000001',
      linkedinMemberHash: learnLinkedinMemberHash(MEMBER_SUB),
    })
  })

  test('the post carries the badge link, the escaped commentary and the uploaded thumbnail', async () => {
    const harness = makeHarness()
    await callback(harness.app, {
      code: 'auth-code',
      state: signedState({ text: 'Finished (finally) #shogo @team _ok_ *yes*' }),
    })

    const post = harness.state.posts[0]
    expect(post.thumbnailUrn).toBe('urn:li:image:C4E22AQ')
    expect(post.memberId).toBe(MEMBER_SUB)
    expect(post.draft.commentary).toBe('Finished \\(finally\\) \\#shogo \\@team \\_ok\\_ \\*yes\\*')
    expect(post.draft.title).toBe('AI agents for everyone graduate')
    // The server mints the share id; the browser never sends a URL.
    expect(post.draft.sourceUrl.startsWith('https://learn.shogo.ai/share/b/')).toBe(true)
    expect(harness.state.images).toHaveLength(1)
  })

  test('a state issued to another learner posts nothing', async () => {
    const harness = makeHarness()
    const { location } = await callback(harness.app, {
      code: 'auth-code',
      state: signedState({ userId: 'someone-else' }),
    })
    expect(location).toContain('reward=bad_state')
    expect(harness.state.posts).toHaveLength(0)
    expect(harness.state.ledger).toHaveLength(0)
    expect(harness.state.logs.some((l) => l.event === 'learn_reward_bad_state')).toBe(true)
  })

  test('an expired or tampered state posts nothing', async () => {
    const harness = makeHarness()
    const expired = await callback(harness.app, { code: 'auth-code', state: signedState({}, -11 * 60) })
    expect(expired.location).toContain('reward=bad_state')
    const tampered = await callback(harness.app, { code: 'auth-code', state: `${signedState()}x` })
    expect(tampered.location).toContain('reward=bad_state')
    expect(harness.state.posts).toHaveLength(0)
  })

  test('the same LinkedIn account on a second Shogo account is refused before anything is posted', async () => {
    const harness = makeHarness()
    harness.state.rewards.push({
      id: 'reward-other',
      userId: 'u2',
      courseId: COURSE,
      amountUsd: REWARD,
      workspaceId: 'ws-2',
      linkedinMemberHash: learnLinkedinMemberHash(MEMBER_SUB),
      linkedinPostUrn: 'urn:li:share:2',
      status: 'granted',
      createdAt: new Date(NOW),
    })
    const { location } = await callback(harness.app, { code: 'auth-code', state: signedState() })
    expect(location).toContain('reward=linkedin_used')
    expect(harness.state.posts).toHaveLength(0)
    expect(harness.state.ledger).toHaveLength(0)
  })

  test('a second claim on the same course is idempotent: same reward, one credit', async () => {
    const harness = makeHarness()
    const first = await callback(harness.app, { code: 'auth-code', state: signedState() })
    const second = await callback(harness.app, { code: 'auth-code', state: signedState() })
    expect(first.location).toContain('reward=ok')
    expect(second.location).toContain('reward=ok')
    expect(harness.state.posts).toHaveLength(1)
    expect(harness.state.ledger).toHaveLength(1)
  })

  test('two callbacks at once produce one grant', async () => {
    const harness = makeHarness()
    const [a, b] = await Promise.all([
      callback(harness.app, { code: 'auth-code', state: signedState() }),
      callback(harness.app, { code: 'auth-code', state: signedState() }),
    ])
    expect(a.location).toContain('reward=ok')
    expect(b.location).toContain('reward=ok')
    expect(harness.state.ledger).toHaveLength(1)
    expect(harness.state.rewards).toHaveLength(1)
  })

  for (const at of ['token', 'userinfo', 'image', 'post'] as const) {
    test(`a LinkedIn failure at ${at} leaves no row and no grant`, async () => {
      const harness = makeHarness()
      harness.state.failure = at
      const { location } = await callback(harness.app, { code: 'auth-code', state: signedState() })
      expect(location).toContain('reward=linkedin_error')
      expect(harness.state.rewards).toHaveLength(0)
      expect(harness.state.ledger).toHaveLength(0)
      expect(harness.state.logs.some((l) => l.event === 'learn_reward_linkedin_error')).toBe(true)
    })
  }

  test('a grant failure after the post is live is logged with the post URN', async () => {
    const harness = makeHarness()
    harness.state.grantThrows = true
    const { location } = await callback(harness.app, { code: 'auth-code', state: signedState() })
    expect(location).toContain('reward=grant_failed')
    expect(harness.state.rewards).toHaveLength(0)
    const failed = harness.state.logs.find((l) => l.event === 'learn_reward_grant_failed')
    expect(failed?.detail.postUrn).toBe('urn:li:share:7000000000000000001')
  })

  test('LinkedIn sending an error is a cancellation, not a failure', async () => {
    const harness = makeHarness()
    const { location } = await callback(harness.app, { state: signedState(), error: 'user_cancelled_login' })
    expect(location).toContain('reward=cancelled')
    expect(harness.state.posts).toHaveLength(0)
  })

  test('a learner who deleted the last lesson while on LinkedIn is refused', async () => {
    const harness = makeHarness()
    harness.state.completions = []
    const { location } = await callback(harness.app, { code: 'auth-code', state: signedState() })
    expect(location).toContain('reward=not_eligible')
    expect(harness.state.posts).toHaveLength(0)
    expect(harness.state.ledger).toHaveLength(0)
  })

  test('the switch being turned off mid-claim posts nothing', async () => {
    const harness = makeHarness()
    harness.state.enabled = false
    const { location } = await callback(harness.app, { code: 'auth-code', state: signedState() })
    expect(location).toContain('reward=off')
    expect(harness.state.posts).toHaveLength(0)
  })
})

describe('GET /me', () => {
  test('exposes what each course pays and what was claimed', async () => {
    const harness = makeHarness()
    harness.state.rewards.push({
      id: 'reward-1',
      userId: 'u1',
      courseId: COURSE,
      amountUsd: REWARD,
      workspaceId: 'ws-1',
      linkedinMemberHash: 'hash',
      linkedinPostUrn: 'urn:li:share:9',
      status: 'granted',
      createdAt: new Date(NOW),
    })
    const res = await harness.app.request('/me')
    const body = (await res.json()) as {
      courses: Record<string, { rewardUsd?: number }>
      rewards: Record<string, { amountUsd: number; postUrl: string }>
    }
    expect(body.courses[COURSE].rewardUsd).toBeUndefined() // already claimed
    expect(body.courses['start-here'].rewardUsd).toBe(10)
    expect(body.rewards[COURSE]).toEqual({
      amountUsd: REWARD,
      claimedAt: new Date(NOW).toISOString(),
      postUrl: 'https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A9',
    })
  })

  test('omits rewardUsd while the switch is off', async () => {
    const harness = makeHarness()
    harness.state.enabled = false
    const res = await harness.app.request('/me')
    const body = (await res.json()) as { courses: Record<string, { rewardUsd?: number }>; rewards: Record<string, unknown> }
    expect(body.courses['start-here'].rewardUsd).toBeUndefined()
    expect(body.rewards).toEqual({})
  })
})

describe('the LinkedIn client', () => {
  test('sends the article thumbnail URN and reads the post id from x-restli-id', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const responses: Array<() => Response> = [
      () => new Response(JSON.stringify({ value: { uploadUrl: 'https://upload.linkedin.example/img', image: 'urn:li:image:X1' } }), { status: 200 }),
      () => new Response(null, { status: 201 }),
      () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:Y2' } }),
    ]
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init })
      const next = responses.shift()
      if (!next) throw new Error('unexpected request')
      return next()
    }) as unknown as typeof fetch

    const api = createLinkedInShareApi({
      clientId: 'id',
      clientSecret: 'secret',
      redirectUri: 'https://studio.shogo.ai/api/learn/linkedin/callback',
      fetchImpl,
    })

    expect(api.authorizeUrl('st').startsWith('https://www.linkedin.com/oauth/v2/authorization')).toBe(true)
    const imageUrn = await api.uploadImage('tok', 'sub', new Uint8Array([1, 2, 3]))
    expect(imageUrn).toBe('urn:li:image:X1')
    const urn = await api.publishPost(
      'tok',
      'sub',
      { commentary: 'hi \\(there\\)', sourceUrl: 'https://learn.shogo.ai/share/b/x', title: 'T', description: 'D' },
      imageUrn!,
    )
    expect(urn).toBe('urn:li:share:Y2')

    const post = calls[2]
    const body = JSON.parse(String(post.init.body))
    expect(body.author).toBe('urn:li:person:sub')
    expect(body.content.article.thumbnail).toBe('urn:li:image:X1')
    expect(body.content.article.source).toBe('https://learn.shogo.ai/share/b/x')
    expect(body.visibility).toBe('PUBLIC')
    expect(body.lifecycleState).toBe('PUBLISHED')
    expect((post.init.headers as Record<string, string>)['LinkedIn-Version']).toMatch(/^\d{6}$/)
    expect((post.init.headers as Record<string, string>)['X-Restli-Protocol-Version']).toBe('2.0.0')
  })

  test('returns null instead of throwing when LinkedIn is unreachable', async () => {
    const api = createLinkedInShareApi({
      clientId: 'id',
      clientSecret: 'secret',
      redirectUri: 'https://studio.shogo.ai/api/learn/linkedin/callback',
      fetchImpl: (async () => {
        throw new Error('ECONNRESET')
      }) as unknown as typeof fetch,
    })
    expect(await api.exchangeCode('code')).toBeNull()
    expect(await api.readMemberId('tok')).toBeNull()
  })
})
