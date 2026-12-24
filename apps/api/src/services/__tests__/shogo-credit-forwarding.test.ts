// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Signup credit writers forward to the workspace's home region (SHO-639).
 *
 * The three writers that can terminate anywhere — the email-verification
 * release, admin approve and admin revoke — must hand the workspace half
 * (wallet + grants) to the home region and never write it here, and a failure
 * there must leave nothing half-done: no `credit_released` decision the second
 * verification click could not retry, no revoked-but-still-spendable credit.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'

type Row = Record<string, any>
const DAY = 24 * 60 * 60 * 1000

const wallets = new Map<string, Row>()
const members: Row[] = []
const assessments = new Map<string, Row>()
const users = new Map<string, Row>()
const usageEvents: Row[] = []
const grants: Row[] = []
let grantSeq = 1

const state = {
  /** Workspaces this region is the home writer for. `null` = single-region. */
  home: null as Set<string> | null,
  routed: { outcome: 'local' } as { outcome: string; data?: unknown; status?: number; error?: unknown },
  routes: [] as Array<{ workspaceId: string; path: string; body: any }>,
  recorded: [] as Array<{ userId: string; decision?: string }>,
  features: null as any,
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR' || k === 'NOT' || k === 'AND') return true
    const actual = row[k] ?? null
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      const a = actual
      return Object.entries(v).every(([op, arg]) => {
        if (op === 'gt') return a !== null && a > arg
        if (op === 'gte') return a !== null && a >= arg
        if (op === 'lt') return a !== null && a < arg
        if (op === 'lte') return a !== null && a <= arg
        if (op === 'in') return (arg as any[]).includes(actual)
        if (op === 'not') return actual !== arg
        return true
      })
    }
    if (v === null) return actual === null
    return actual === v
  })
}

function applyData(row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('increment' in v) row[k] = (row[k] ?? 0) + v.increment
      else if ('decrement' in v) row[k] = (row[k] ?? 0) - v.decrement
      else row[k] = v
    } else {
      row[k] = v
    }
  }
}

function grantRows(where: Row): Row[] {
  return grants.filter((g) => matches(g, where))
}

function newWallet(workspaceId: string): Row {
  const w: Row = { workspaceId, promoCreditStage: 0, promoCreditExpiresAt: null }
  wallets.set(workspaceId, w)
  return w
}

const prismaDouble: Row = {
  $transaction: async (fn: (tx: any) => Promise<any>) => fn(prismaDouble),
  member: {
    findFirst: async ({ where }: { where: Row }) => members.find((m) => matches(m, where)) ?? null,
  },
  workspace: {
    findUnique: async () => ({ kind: 'team' }),
  },
  shogoCreditGrant: {
    create: async ({ data }: { data: Row }) => {
      if (grants.some((g) => g.source === data.source && g.sourceRef === data.sourceRef)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      }
      const row: Row = { id: `grant-${grantSeq++}`, remainingUsd: data.amountUsd, revokedAt: null, createdAt: new Date(), ...data }
      grants.push(row)
      return { ...row }
    },
    findFirst: async ({ where }: { where: Row }) => {
      const row = grantRows(where)[0]
      return row ? { ...row } : null
    },
    findMany: async ({ where }: { where: Row }) => grantRows(where).map((g) => ({ ...g })),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = grantRows(where)
      rows.forEach((g) => applyData(g, data))
      return { count: rows.length }
    },
    count: async ({ where }: { where: Row }) => grantRows(where).length,
    aggregate: async ({ _sum, where }: { _sum: Row; where?: Row }) => {
      const rows = where ? grantRows(where) : grants
      const sums: Row = {}
      for (const field of Object.keys(_sum)) sums[field] = rows.reduce((total, g) => total + (g[field] ?? 0), 0)
      return { _sum: sums }
    },
  },
  usageWallet: {
    findUnique: async ({ where }: { where: Row }) => wallets.get(where.workspaceId) ?? null,
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = [...wallets.values()].filter((w) => matches(w, where))
      rows.forEach((w) => applyData(w, data))
      return { count: rows.length }
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const w = wallets.get(where.workspaceId)
      if (!w) throw new Error(`wallet ${where.workspaceId} not found`)
      applyData(w, data)
      return { ...w }
    },
  },
  signupRiskAssessment: {
    findUnique: async ({ where }: { where: Row }) => {
      const a = assessments.get(where.userId)
      return a ? { ...a } : null
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const a = assessments.get(where.userId)
      if (a) applyData(a, data)
      return { count: a ? 1 : 0 }
    },
  },
  user: {
    findUnique: async ({ where }: { where: Row }) => {
      const u = users.get(where.id)
      return u ? { ...u } : null
    },
  },
  usageEvent: {
    create: async ({ data }: { data: Row }) => {
      usageEvents.push({ ...data })
      return data
    },
  },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaDouble }))
mock.module('../../lib/region', () => ({
  homeWorkspaceIds: async (ids: string[]) =>
    state.home === null ? null : new Set(ids.filter((id) => state.home!.has(id))),
}))
mock.module('../../lib/home-region-route', () => ({
  routeToHomeRegion: async (workspaceId: string, path: string, body: unknown) => {
    state.routes.push({ workspaceId, path, body })
    return state.routed as any
  },
}))
mock.module('../billing.service', () => ({
  allocateFreeWallet: async (workspaceId: string) => wallets.get(workspaceId) ?? newWallet(workspaceId),
}))
mock.module('../signup-risk.service', () => ({
  collectSignupRiskFeatures: async () => state.features,
  recordSignupRiskAssessment: async (params: { userId: string; decision?: string; result: any }) => {
    state.recorded.push({ userId: params.userId, decision: params.decision ?? params.result.decision })
    const a = assessments.get(params.userId)
    if (a) {
      a.decision = params.decision ?? params.result.decision
      a.band = params.result.band
      a.score = params.result.score
    }
  },
}))
mock.module('../../lib/signup-trust', () => ({
  invalidateSignupTrustHold: () => {},
  SIGNUP_TRUST_MESSAGES: {
    email_verification_required: 'Verify your email to start using AI.',
    account_review_required: 'Your account is under review.',
    account_banned: 'Account suspended. Contact support@shogo.ai.',
  },
}))

const credit = await import('../signup-credit.service')
const { CREDIT_DECISIONS } = credit
const { scoreSignupRisk } = await import('../signup-risk-scoring')
const { ShogoCreditHomeRegionUnavailableError } = await import('../shogo-credit-home-region')

const CLEAN = {
  email: 'alice@company.io',
  provider: 'credential' as const,
  emailVerified: true,
  allowlisted: false,
  canonicalCollisions: 0,
  deviceLinkedAccounts: 0,
  ipLinkedAccounts: 0,
  burstSignups: 0,
}

function seedAssessment(decision: string) {
  const result = scoreSignupRisk({ ...CLEAN, emailVerified: false })
  assessments.set('u-1', {
    userId: 'u-1',
    decision,
    band: result.band,
    score: result.score,
    signals: { provider: 'credential', allowlisted: false },
    ip: '203.0.113.9',
    ipPrefix: null,
    deviceId: null,
    emailCanonical: 'alice@company.io',
    country: 'US',
  })
  return result
}

function signupGrants(workspaceId = 'ws-1'): Row[] {
  return grants.filter((g) => g.workspaceId === workspaceId && g.source === 'signup')
}

beforeEach(() => {
  wallets.clear()
  members.length = 0
  assessments.clear()
  users.clear()
  usageEvents.length = 0
  grants.length = 0
  grantSeq = 1
  state.home = null
  state.routed = { outcome: 'local' }
  state.routes = []
  state.recorded = []
  state.features = { ...CLEAN }
  // ws-peer is homed in another region (EU); nothing is homed here.
  members.push({ id: 'm-1', userId: 'u-1', workspaceId: 'ws-peer', role: 'owner', projectId: null, createdAt: new Date(0) })
  users.set('u-1', { id: 'u-1', email: 'alice@company.io', emailVerified: true })
})

describe('verification release', () => {
  test('forwards signup_grant when the workspace is homed in a peer region', async () => {
    seedAssessment(CREDIT_DECISIONS.initial)
    state.home = new Set(['ws-home'])
    state.routed = { outcome: 'forwarded', data: { granted: true } }

    const outcome = await credit.releaseSignupCreditOnVerification({ userId: 'u-1' })

    expect(outcome).toMatchObject({ released: true, reason: 'released' })
    expect(state.routes).toHaveLength(1)
    expect(state.routes[0].workspaceId).toBe('ws-peer')
    expect(state.routes[0].body).toMatchObject({ op: 'signup_grant', workspaceId: 'ws-peer', toStage: 2 })
    // The wallet is the home region's row: it must not move here.
    expect(wallets.get('ws-peer')?.promoCreditStage ?? 0).toBe(0)
    expect(signupGrants('ws-peer')).toHaveLength(0)
    expect(state.recorded).toEqual([{ userId: 'u-1', decision: CREDIT_DECISIONS.released }])
  })

  test('a failed grant records nothing, so a second click can retry', async () => {
    seedAssessment(CREDIT_DECISIONS.initial)
    state.home = new Set(['ws-home'])
    state.routed = { outcome: 'unavailable' }

    await expect(credit.releaseSignupCreditOnVerification({ userId: 'u-1' })).rejects.toBeInstanceOf(
      ShogoCreditHomeRegionUnavailableError,
    )
    expect(state.recorded).toHaveLength(0)
    expect(assessments.get('u-1')!.decision).toBe(CREDIT_DECISIONS.initial)
    expect(signupGrants('ws-peer')).toHaveLength(0)
  })

  test('writes locally in the home region without forwarding', async () => {
    seedAssessment(CREDIT_DECISIONS.initial)
    state.home = new Set(['ws-peer'])
    state.routed = { outcome: 'local' }

    const outcome = await credit.releaseSignupCreditOnVerification({ userId: 'u-1' })

    expect(outcome.released).toBe(true)
    expect(wallets.get('ws-peer')!.promoCreditStage).toBe(2)
    expect(signupGrants('ws-peer')).toHaveLength(1)
    expect(state.recorded[0].decision).toBe(CREDIT_DECISIONS.released)
  })
})

describe('the signup hook', () => {
  test('writes in the region that created the workspace, with no peer hop', async () => {
    const result = scoreSignupRisk({ ...CLEAN, emailVerified: false })
    state.home = new Set(['ws-peer'])
    state.routed = { outcome: 'local' }

    const out = await credit.applyInitialSignupCredit({ userId: 'u-1', result })

    expect(out).toEqual({ granted: true, workspaceId: 'ws-peer' })
    expect(wallets.get('ws-peer')!.promoCreditStage).toBe(1)
    expect(signupGrants('ws-peer')).toHaveLength(1)
    // `local` is the only outcome that ran the write here.
    expect(state.routed.outcome).toBe('local')
  })
})

describe('admin approve', () => {
  test('forwards signup_approve for a peer-homed workspace and keeps the user writes here', async () => {
    const result = seedAssessment(CREDIT_DECISIONS.none)
    state.home = new Set(['ws-home'])
    state.routed = { outcome: 'forwarded', data: { granted: true, grantedUsd: 8 } }

    const out = await credit.approveSignupCredit({ userId: 'u-1', adminUserId: 'admin-1' })

    expect(out).toEqual({ granted: true, grantedUsd: 8 })
    expect(state.routes[0].body).toMatchObject({ op: 'signup_approve', workspaceId: 'ws-peer' })
    expect(signupGrants('ws-peer')).toHaveLength(0)
    const assessment = assessments.get('u-1')!
    expect(assessment.reviewDecision).toBe('approved')
    expect(assessment.decision).toBe(CREDIT_DECISIONS.released)
    expect(result.band).toBe('low')
  })

  test('surfaces an unreachable home region and leaves the approval unsettled', async () => {
    seedAssessment(CREDIT_DECISIONS.none)
    state.home = new Set(['ws-home'])
    state.routed = { outcome: 'unavailable' }

    await expect(credit.approveSignupCredit({ userId: 'u-1', adminUserId: 'admin-1' })).rejects.toBeInstanceOf(
      ShogoCreditHomeRegionUnavailableError,
    )
    expect(assessments.get('u-1')!.reviewDecision).toBeUndefined()
  })
})

describe('admin revoke', () => {
  test('forwards signup_revoke and stops the release only once the home region answered', async () => {
    seedAssessment(CREDIT_DECISIONS.released)
    // A stale local copy of the grant the home region actually owns.
    grants.push({
      id: 'grant-peers',
      workspaceId: 'ws-peer',
      source: 'signup',
      sourceRef: 'signup:ws-peer:stage1',
      amountUsd: 2,
      remainingUsd: 2,
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date(),
    })
    state.home = new Set(['ws-home'])
    state.routed = { outcome: 'forwarded', data: { revokedUsd: 2 } }

    const out = await credit.revokeSignupCredit({ userId: 'u-1', adminUserId: 'admin-1' })

    expect(out).toEqual({ revokedUsd: 2 })
    expect(state.routes[0].body).toMatchObject({ op: 'signup_revoke', workspaceId: 'ws-peer' })
    // Nothing was revoked here — that row belongs to the home region.
    expect(grants[0].remainingUsd).toBe(2)
    expect(assessments.get('u-1')!.decision).toBe(CREDIT_DECISIONS.none)
  })

  test('an unreachable home region leaves the credit and the decision alone', async () => {
    seedAssessment(CREDIT_DECISIONS.released)
    state.home = new Set(['ws-home'])
    state.routed = { outcome: 'unavailable' }

    await expect(
      credit.revokeSignupCredit({ userId: 'u-1', adminUserId: 'admin-1', reviewDecision: 'banned' }),
    ).rejects.toBeInstanceOf(ShogoCreditHomeRegionUnavailableError)
    expect(assessments.get('u-1')!.decision).toBe(CREDIT_DECISIONS.released)
    expect(assessments.get('u-1')!.reviewDecision).toBeUndefined()
  })

  test('revokes locally in the home region and records the audit event once', async () => {
    seedAssessment(CREDIT_DECISIONS.released)
    grants.push({
      id: 'grant-home',
      workspaceId: 'ws-peer',
      source: 'signup',
      sourceRef: 'signup:ws-peer:stage1',
      amountUsd: 2,
      remainingUsd: 2,
      expiresAt: null,
      revokedAt: null,
      createdAt: new Date(),
    })
    state.home = new Set(['ws-peer'])
    state.routed = { outcome: 'local' }

    const out = await credit.revokeSignupCredit({ userId: 'u-1', adminUserId: 'admin-1' })

    expect(out.revokedUsd).toBe(2)
    expect(grants[0].remainingUsd).toBe(0)
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0].actionType).toBe('signup_credit_revoked')
  })
})

describe('idempotency through a forwarded retry', () => {
  test('a retried verification forward still pays one stage', async () => {
    seedAssessment(CREDIT_DECISIONS.initial)
    state.home = new Set(['ws-peer'])
    state.routed = { outcome: 'local' }

    const first = await credit.releaseSignupCreditOnVerification({ userId: 'u-1' })
    // The home region re-scores the same stored features and sees a settled
    // account: the second run records the decision again but grants nothing new.
    assessments.get('u-1')!.decision = CREDIT_DECISIONS.initial
    const second = await credit.grantPromoCredit({ workspaceId: 'ws-peer', amountUsd: 8, toStage: 2 })

    expect(first.released).toBe(true)
    expect(second).toBe(false)
    expect(signupGrants('ws-peer')).toHaveLength(1)
  })
})

describe('expiry clock', () => {
  test('the second stage does not extend the anchor the first set', async () => {
    state.home = new Set(['ws-peer'])
    // Both instants come off the clock the service reads, so the test cannot rot.
    const t0 = new Date(Date.now() - DAY)
    await credit.grantPromoCredit({ workspaceId: 'ws-peer', amountUsd: 2, toStage: 1, now: t0 })
    const anchor = wallets.get('ws-peer')!.promoCreditExpiresAt
    await credit.grantPromoCredit({
      workspaceId: 'ws-peer',
      amountUsd: 8,
      toStage: 2,
      now: new Date(t0.getTime() + 4 * DAY),
    })
    expect(wallets.get('ws-peer')!.promoCreditExpiresAt).toBe(anchor)
  })
})
