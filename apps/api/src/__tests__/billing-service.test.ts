// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `billing.service.ts` — broad coverage of pure logic, Prisma-backed query
 * paths, and Stripe-mediated workflows.
 *
 *   bun test apps/api/src/__tests__/billing-service.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import * as realStripePrices from '../config/stripe-prices'
import * as realUsagePlans from '../config/usage-plans'
import { withPrismaExports } from './helpers/prisma-mock-exports'

delete process.env.SHOGO_LOCAL_MODE
process.env.STRIPE_SECRET_KEY = 'sk_test_mock'

// ────────────────────────────────────────────────────────────────────
// In-memory Prisma mock
// ────────────────────────────────────────────────────────────────────
let walletByWs = new Map<string, any>()
let subsByWs = new Map<string, any[]>()
let grantsByWs = new Map<string, any[]>()
let membersByWs = new Map<string, any[]>()
let usageEvents: any[] = []
let billingAccountsByWs = new Map<string, any>()
// Shogo credit (SHO-572): the balance lives in grants now, not on the wallet.
let creditGrants: any[] = []
// SHO-416: the signup trust gate reads these two.
let assessmentsByUser = new Map<string, any>()
let usersById = new Map<string, any>()

// SHO-706: the model registry and public alias map the Shogo-credit Hoshi check
// reads, seeded the way production has them (read 2026-12-11) — Hoshi 2.0 is a
// `ModelDefinition` row whose own DB alias carries the `hoshi-*` name, Hoshi 1.0
// is reachable only through the public alias, and `claude-opus-4-7` is a plain
// catalog model.
const HOSHI_2_0_ID = '4fa677d1-e4a6-4ea1-88b5-e57101e810cd'
const HOSHI_1_0_ID = '38e6339d-9135-4aff-8641-eba3ae7bebe5'
const GLM_DB_ROW_ID = '8c1f4e02-9d3a-4b7e-8f21-6a5c7d9e0b13'
const modelDefinitionRows: any[] = [
  {
    id: HOSHI_2_0_ID,
    provider: 'custom',
    providerId: null,
    apiModel: 'deepseek/deepseek-v4.1-flash-1017',
    displayName: 'Hoshi 2.0',
    shortDisplayName: 'Hoshi 2.0',
    tier: 'economy',
    family: 'deepseek',
    generation: '2',
    kind: null,
    maxOutputTokens: 128_000,
    enabled: true,
    sortOrder: 1,
    aliases: ['hoshi-2-0', 'deepseek-flash'],
    capabilities: null,
    description: null,
    contextWindow: 128_000,
    reasoningEffort: null,
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.001,
    cacheWritePerMillion: 0.15,
    outputPerMillion: 0.3,
  },
  {
    id: HOSHI_1_0_ID,
    provider: 'custom',
    providerId: null,
    apiModel: 'mimo-v2.5',
    displayName: 'Hoshi 1.0',
    shortDisplayName: 'Hoshi 1.0',
    tier: 'standard',
    family: 'mimo',
    generation: '1',
    kind: null,
    maxOutputTokens: 65_536,
    enabled: true,
    sortOrder: 2,
    aliases: ['mimo-v2.5'],
    capabilities: null,
    description: null,
    contextWindow: 128_000,
    reasoningEffort: null,
    inputPerMillion: 0.3,
    cachedInputPerMillion: 0.03,
    cacheWritePerMillion: 0.3,
    outputPerMillion: 1.2,
  },
  {
    id: GLM_DB_ROW_ID,
    provider: 'custom',
    providerId: null,
    apiModel: 'glm-5-air',
    displayName: 'GLM 5 Air',
    shortDisplayName: 'GLM 5 Air',
    tier: 'standard',
    family: 'glm',
    generation: '5',
    kind: null,
    maxOutputTokens: 65_536,
    enabled: true,
    sortOrder: 3,
    aliases: ['glm-5-air-db'],
    capabilities: null,
    description: null,
    contextWindow: 200_000,
    reasoningEffort: null,
    inputPerMillion: 0.6,
    cachedInputPerMillion: 0.06,
    cacheWritePerMillion: 0.6,
    outputPerMillion: 2.4,
  },
]
const publicModelRows: any[] = [
  { publicId: 'hoshi-1-0', displayName: 'Hoshi 1.0', backingModelId: HOSHI_1_0_ID, enabled: true },
]

// Hooks let individual tests inject behavior (errors, etc.)
let walletUpdateHook: ((args: any) => any) | null = null
let walletCreateHook: ((args: any) => any) | null = null
let usageEventCreateHook: ((args: any) => any) | null = null

const walletStore = {
  findUnique: async (args: any) => walletByWs.get(args.where.workspaceId) ?? null,
  create: async (args: any) => {
    if (walletCreateHook) return walletCreateHook(args)
    walletByWs.set(args.data.workspaceId, { ...args.data })
    return walletByWs.get(args.data.workspaceId)
  },
  upsert: async (args: any) => {
    const ws = args.where.workspaceId
    const existing = walletByWs.get(ws)
    if (existing) {
      const merged = { ...existing, ...args.update }
      walletByWs.set(ws, merged)
      return merged
    }
    walletByWs.set(ws, { ...args.create })
    return walletByWs.get(ws)
  },
  update: async (args: any) => {
    if (walletUpdateHook) return walletUpdateHook(args)
    const ws = args.where.workspaceId
    const existing = walletByWs.get(ws) ?? {}
    const next: any = { ...existing }
    for (const [k, v] of Object.entries(args.data)) {
      if (v && typeof v === 'object' && 'increment' in (v as any)) {
        next[k] = (next[k] ?? 0) + (v as any).increment
      } else if (v && typeof v === 'object' && 'decrement' in (v as any)) {
        next[k] = (next[k] ?? 0) - (v as any).decrement
      } else {
        next[k] = v
      }
    }
    walletByWs.set(ws, next)
    return next
  },
  updateMany: async (args: any) => {
    const ws = args.where.workspaceId
    const existing = walletByWs.get(ws)
    if (!existing) return { count: 0 }
    const matches = Object.entries(args.where).every(([k, v]) => (existing[k] ?? null) === v)
    if (!matches) return { count: 0 }
    const next: any = { ...existing }
    for (const [k, v] of Object.entries(args.data)) {
      if (v && typeof v === 'object' && 'increment' in (v as any)) {
        next[k] = (next[k] ?? 0) + (v as any).increment
      } else if (v && typeof v === 'object' && 'decrement' in (v as any)) {
        next[k] = (next[k] ?? 0) - (v as any).decrement
      } else {
        next[k] = v
      }
    }
    walletByWs.set(ws, next)
    return { count: 1 }
  },
}

const subscriptionStore = {
  findFirst: async (args: any) => {
    const subs = subsByWs.get(args.where.workspaceId) ?? []
    const statusIn: string[] | undefined = args.where.status?.in
    const filtered = statusIn ? subs.filter((s: any) => statusIn.includes(s.status)) : subs
    const s = filtered[0] ?? null
    if (!s) return null
    // Mirror the migration's backfill: an active/past_due row that predates
    // `firstPaidAt` has been charged, so it reads as paid. A trialing row stays
    // null. Tests that need an untrusted active row set `firstPaidAt: null`.
    const firstPaidAt =
      s.firstPaidAt !== undefined
        ? s.firstPaidAt
        : s.status === 'active' || s.status === 'past_due'
          ? (s.currentPeriodStart ?? s.createdAt ?? new Date())
          : null
    return { ...s, firstPaidAt }
  },
  findMany: async (args: any) => subsByWs.get(args.where.workspaceId) ?? [],
  findUnique: async (args: any) => {
    // `syncFromStripe` reads the row by workspaceId to refuse a silent swap of a
    // live subscription (SHO-687); nothing else here calls `findUnique`.
    const row = (subsByWs.get(args.where.workspaceId) ?? [])[0] ?? null
    if (!row || !args.select) return row
    const out: any = {}
    for (const key of Object.keys(args.select)) {
      if (args.select[key]) out[key] = row[key]
    }
    return out
  },
  update: async (args: any) => {
    for (const [ws, subs] of subsByWs.entries()) {
      const idx = subs.findIndex((s: any) => s.id === args.where.id)
      if (idx >= 0) {
        subs[idx] = { ...subs[idx], ...args.data }
        return subs[idx]
      }
    }
    throw new Error(`subscription ${args.where.id} not found`)
  },
  upsert: async (args: any) => {
    const ws = args.where.workspaceId
    const existing = (subsByWs.get(ws) ?? [])[0]
    if (existing) {
      const merged = { ...existing, ...args.update }
      subsByWs.set(ws, [merged])
      return merged
    }
    const created = { id: `s-${ws}`, ...args.create }
    subsByWs.set(ws, [created])
    return created
  },
}

const mockPrisma: any = {
  subscription: subscriptionStore,
  usageWallet: walletStore,
  // SHO-706: what `ensureShogoCreditModelData` loads.
  modelDefinition: {
    findMany: async (args: any) =>
      modelDefinitionRows.filter(
        (row) => args?.where?.enabled === undefined || row.enabled === args.where.enabled,
      ),
  },
  modelProvider: { findMany: async () => [] },
  platformSetting: {
    findUnique: async (args: any) =>
      args.where.key === 'public-models'
        ? { key: 'public-models', value: JSON.stringify(publicModelRows) }
        : null,
  },
  workspaceGrant: {
    findMany: async (args: any) => grantsByWs.get(args.where.workspaceId) ?? [],
  },
  usageEvent: {
    create: async (args: any) => {
      if (usageEventCreateHook) return usageEventCreateHook(args)
      const row = { id: `ue-${usageEvents.length + 1}`, ...args.data }
      usageEvents.push(row)
      return row
    },
    findMany: async (args: any) => {
      let rows = usageEvents.filter((e) => e.workspaceId === args.where.workspaceId)
      if (args.where.projectId) rows = rows.filter((e) => e.projectId === args.where.projectId)
      if (args.where.memberId) rows = rows.filter((e) => e.memberId === args.where.memberId)
      return rows.slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? 100))
    },
  },
  member: {
    findMany: async (args: any) => {
      const wsIds: string[] = args.where.workspaceId?.in ?? [args.where.workspaceId]
      const all = wsIds.flatMap((id: string) => membersByWs.get(id) ?? [])
      return all.filter((m: any) => (args.where.projectId === null ? m.projectId == null : true))
    },
    // Per-seat rolling windows live on the Member row (SHO-312). `role` is
    // honoured so the SHO-416 owner lookup can be exercised.
    findFirst: async (args: any) => {
      const all = membersByWs.get(args.where.workspaceId) ?? []
      return (
        all.find(
          (m: any) =>
            (args.where.userId === undefined || m.userId === args.where.userId) &&
            (args.where.role === undefined || m.role === args.where.role) &&
            (args.where.projectId === null ? m.projectId == null : true),
        ) ?? null
      )
    },
    update: async (args: any) => {
      const all = [...membersByWs.values()].flat()
      const target = all.find((m: any) => m.id === args.where.id)
      if (!target) throw new Error(`member ${args.where.id} not found`)
      Object.assign(target, args.data)
      return target
    },
  },
  workspace: {
    // No parent/child hierarchy in these tests: findUnique returns null so
    // resolveBillingWorkspaceId resolves every workspace to itself, and there
    // are never any children.
    findUnique: async () => null,
    findMany: async () => [],
  },
  // SHO-416: the signup trust gate's two reads.
  signupRiskAssessment: {
    // SHO-459: banned-linked count resolves linked ids first.
    findMany: async () => [],
    findUnique: async (args: any) => assessmentsByUser.get(args.where.userId) ?? null,
  },
  user: {
    findUnique: async (args: any) => usersById.get(args.where.id) ?? null,
  },
  billingAccount: {
    findUnique: async (args: any) => billingAccountsByWs.get(args.where.workspaceId) ?? null,
    upsert: async (args: any) => {
      const ws = args.where.workspaceId
      const existing = billingAccountsByWs.get(ws)
      if (existing) {
        const merged = { ...existing, ...args.update }
        billingAccountsByWs.set(ws, merged)
        return merged
      }
      const created = { workspaceId: ws, ...args.create }
      billingAccountsByWs.set(ws, created)
      return created
    },
  },
  shogoCreditGrant: {
    findFirst: async (args: any) => {
      const now = new Date(args.where.OR[1].expiresAt.gt)
      const rows = creditGrants
        .filter((g) =>
          g.workspaceId === args.where.workspaceId &&
          g.remainingUsd > 0 &&
          g.revokedAt === null &&
          (g.expiresAt === null || g.expiresAt.getTime() > now.getTime()),
        )
        .sort((a: any, b: any) => {
          const at = a.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
          const bt = b.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
          return at - bt || a.createdAt.getTime() - b.createdAt.getTime()
        })
      return rows[0] ?? null
    },
    findMany: async (args: any) =>
      creditGrants.filter((g) => {
        if (args.where.workspaceId !== undefined && g.workspaceId !== args.where.workspaceId) return false
        if (args.where.source !== undefined && g.source !== args.where.source) return false
        if (args.where.revokedAt === null && g.revokedAt !== null) return false
        if (args.where.remainingUsd?.gt !== undefined && !(g.remainingUsd > args.where.remainingUsd.gt)) return false
        return true
      }),
    create: async (args: any) => {
      if (creditGrants.some((g) => g.source === args.data.source && g.sourceRef === args.data.sourceRef)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      }
      const row = {
        id: `cg-${creditGrants.length + 1}`,
        remainingUsd: args.data.amountUsd,
        revokedAt: null,
        expiresAt: null,
        createdAt: new Date(),
        ...args.data,
      }
      creditGrants.push(row)
      return { ...row }
    },
    updateMany: async (args: any) => {
      const ids: string[] = args.where.id?.in ?? (args.where.id ? [args.where.id] : [])
      const rows = creditGrants.filter((g) => {
        if (ids.length > 0 && !ids.includes(g.id)) return false
        if (args.where.revokedAt === null && g.revokedAt !== null) return false
        if (args.where.remainingUsd?.gt !== undefined && !(g.remainingUsd > args.where.remainingUsd.gt)) return false
        if (args.where.remainingUsd?.gte !== undefined && !(g.remainingUsd >= args.where.remainingUsd.gte)) return false
        return true
      })
      for (const g of rows) {
        if (args.data.remainingUsd?.decrement !== undefined) g.remainingUsd -= args.data.remainingUsd.decrement
        else if (typeof args.data.remainingUsd === 'number') g.remainingUsd = args.data.remainingUsd
        if ('revokedAt' in args.data) g.revokedAt = args.data.revokedAt
      }
      return { count: rows.length }
    },
    count: async (args: any) =>
      creditGrants.filter((g) => {
        if (args.where.workspaceId !== undefined && g.workspaceId !== args.where.workspaceId) return false
        if (args.where.source !== undefined && g.source !== args.where.source) return false
        return true
      }).length,
    aggregate: async (args: any) => {
      const rows = creditGrants.filter((g) => {
        if (args.where.workspaceId !== undefined && g.workspaceId !== args.where.workspaceId) return false
        if (args.where.source !== undefined && g.source !== args.where.source) return false
        if (args.where.revokedAt === null && g.revokedAt !== null) return false
        if (args.where.remainingUsd?.gt !== undefined && !(g.remainingUsd > args.where.remainingUsd.gt)) return false
        // `liveGrantWhere` allows `expiresAt: null` OR a future expiry.
        if (args.where.OR) {
          const gt = new Date(args.where.OR[1].expiresAt.gt).getTime()
          if (g.expiresAt !== null && g.expiresAt.getTime() <= gt) return false
        }
        return true
      })
      const sums: Record<string, number | null> = {}
      for (const field of Object.keys(args._sum ?? {})) {
        sums[field] = rows.length > 0 ? rows.reduce((t, g) => t + (g[field] ?? 0), 0) : null
      }
      return { _sum: sums }
    },
  },
  $transaction: async (fn: (tx: any) => any) => fn(mockPrisma),
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: mockPrisma }))

mock.module('../config/usage-plans', () => ({
  // Inherit the real module first: this mock exists to pin the numbers the
  // billing tests assert on, not to enumerate every export. Spreading it means
  // a new constant (like TRIAL_MAX_SEATS in SHO-422) is inherited instead of
  // crashing every suite that loads this file.
  ...realUsagePlans,
  FREE_DAILY_INCLUDED_USD: 1,
  MONTHLY_DAILY_CAP_USD: 30,
  FIVE_HOUR_MS: 5 * 60 * 60 * 1000,
  SEVEN_DAY_MS: 7 * 24 * 60 * 60 * 1000,
  PLAN_INCLUDED_USD: { free: 0, basic: 5, pro: 20, business: 40 },
  PLAN_RANK: { free: 0, basic: 1, pro: 2, business: 3, enterprise: 4 },
  // A plan change invalidates the agent-reply capacity cache, which reads these.
  AGENT_REPLY_CONCURRENCY: { free: 2, basic: 4, pro: 8, business: 12, enterprise: 24 },
  LOCAL_AGENT_REPLY_CONCURRENCY: 24,
  ROLLING_WINDOW_LIMITS: {
    free: { fiveHourUsd: 0.5, weeklyUsd: 2 },
    basic: { fiveHourUsd: 2, weeklyUsd: 10 },
    pro: { fiveHourUsd: 8, weeklyUsd: 40 },
    business: { fiveHourUsd: 20, weeklyUsd: 120 },
    enterprise: null,
  },
  // Mirrors production: the limits are ONE seat's allowance and never multiply.
  getWindowLimitsForPlan: (planId: string | null | undefined) => {
    const lc = String(planId ?? 'free').toLowerCase().trim()
    const limits: Record<string, { fiveHourUsd: number; weeklyUsd: number } | null> = {
      free: { fiveHourUsd: 0.5, weeklyUsd: 2 },
      basic: { fiveHourUsd: 2, weeklyUsd: 10 },
      pro: { fiveHourUsd: 8, weeklyUsd: 40 },
      business: { fiveHourUsd: 20, weeklyUsd: 120 },
      enterprise: null,
    }
    const key = lc.startsWith('enterprise') ? 'enterprise'
      : lc.startsWith('business') ? 'business'
      : lc.startsWith('pro') ? 'pro'
      : lc.startsWith('basic') ? 'basic'
      : 'free'
    const base = limits[key]
    if (base == null) return null
    return { ...base }
  },
  getDailyIncludedForPlan: (planId: string | null | undefined) => {
    if (!planId) return 1
    const lc = String(planId).toLowerCase().trim()
    if (lc.startsWith('free')) return 1
    if (
      lc.startsWith('basic') ||
      lc.startsWith('pro') ||
      lc.startsWith('business') ||
      lc.startsWith('enterprise')
    ) {
      return 0
    }
    return 1
  },
  getMonthlyIncludedForPlan: (plan: string, seats: number) => {
    if (plan === 'basic') return 5
    if (plan === 'pro') return 20 * seats
    if (plan === 'business') return 40 * seats
    if (plan === 'enterprise') return 2000 * seats
    return 0
  },
  // Mirrors config/usage-plans getPlanAllowance: a Business plan with no price
  // id counts as legacy ($9.90/wk, $40/seat) — see SHO-339.
  getPlanAllowance: (planId: string | null | undefined, stripePriceId?: string | null) => {
    const lc = String(planId ?? 'free').toLowerCase().trim()
    const key = lc.startsWith('enterprise') ? 'enterprise'
      : lc.startsWith('business') ? 'business'
      : lc.startsWith('pro') ? 'pro'
      : lc.startsWith('basic') ? 'basic'
      : 'free'
    if (key === 'business' && !stripePriceId) {
      return { windowLimits: { fiveHourUsd: 3.96, weeklyUsd: 9.9 }, monthlyIncludedUsdPerSeat: 40, legacy: true }
    }
    const limits: Record<string, { fiveHourUsd: number; weeklyUsd: number } | null> = {
      free: { fiveHourUsd: 0.5, weeklyUsd: 2 },
      basic: { fiveHourUsd: 2, weeklyUsd: 10 },
      pro: { fiveHourUsd: 8, weeklyUsd: 40 },
      business: { fiveHourUsd: 20, weeklyUsd: 120 },
      enterprise: null,
    }
    const perSeat: Record<string, number> = { free: 0, basic: 5, pro: 20, business: 40, enterprise: 2000 }
    return {
      windowLimits: limits[key] ? { ...(limits[key] as any) } : null,
      monthlyIncludedUsdPerSeat: perSeat[key] ?? 0,
      legacy: false,
    }
  },
  // Mirrors config/usage-plans getGrantAllowance (SHO-343): a grant resolves
  // like a null-price subscription, then its monthlyIncludedUsd raises the
  // per-seat weekly allowance when it buys more.
  getGrantAllowance: (
    planId: string | null | undefined,
    opts: { freeSeats?: number; monthlyIncludedUsd?: number } = {},
  ) => {
    const lc = String(planId ?? 'free').toLowerCase().trim()
    const key = lc.startsWith('enterprise') ? 'enterprise'
      : lc.startsWith('business') ? 'business'
      : lc.startsWith('pro') ? 'pro'
      : lc.startsWith('basic') ? 'basic'
      : 'free'
    const base = key === 'business'
      ? { windowLimits: { fiveHourUsd: 3.96, weeklyUsd: 9.9 }, monthlyIncludedUsdPerSeat: 40, legacy: true }
      : (() => {
          const limits: Record<string, { fiveHourUsd: number; weeklyUsd: number } | null> = {
            free: { fiveHourUsd: 0.5, weeklyUsd: 2 },
            basic: { fiveHourUsd: 2, weeklyUsd: 10 },
            pro: { fiveHourUsd: 8, weeklyUsd: 40 },
            enterprise: null,
          }
          const perSeat: Record<string, number> = { free: 0, basic: 5, pro: 20, enterprise: 2000 }
          return {
            windowLimits: limits[key] ? { ...(limits[key] as any) } : null,
            monthlyIncludedUsdPerSeat: perSeat[key] ?? 0,
            legacy: false,
          }
        })()
    if (base.windowLimits == null) return base
    const monthly = opts.monthlyIncludedUsd ?? 0
    if (monthly <= 0) return base
    const seats = Math.max(1, Math.floor(opts.freeSeats ?? 0))
    const weeklyFromMonthly = monthly / seats / (365.25 / 12 / 7)
    if (weeklyFromMonthly <= base.windowLimits.weeklyUsd) return base
    const ratio = base.windowLimits.fiveHourUsd / base.windowLimits.weeklyUsd
    return {
      windowLimits: { fiveHourUsd: weeklyFromMonthly * ratio, weeklyUsd: weeklyFromMonthly },
      monthlyIncludedUsdPerSeat: monthly / seats,
      legacy: base.legacy,
    }
  },
  getMonthlyIncludedForPlanAndPrice: (plan: string, seats = 1, stripePriceId?: string | null) => {
    if (/^(basic|pro|business)_\d+$/.test(plan)) {
      if (plan.startsWith('basic')) return 5
      if (plan.startsWith('pro')) return 20 * seats
      return 40 * seats
    }
    const lc = String(plan ?? 'free').toLowerCase().trim()
    if (lc.startsWith('basic')) return 5
    if (lc.startsWith('pro')) return 20 * Math.max(1, Math.floor(seats || 1))
    if (lc.startsWith('enterprise')) return 2000 * Math.max(1, Math.floor(seats || 1))
    if (lc.startsWith('business')) {
      const perSeat = !stripePriceId ? 40 : 40
      return perSeat * Math.max(1, Math.floor(seats || 1))
    }
    return 0
  },
  normalizePlanId: (planId: string | null | undefined) => {
    if (!planId) return null
    const lc = String(planId).toLowerCase().trim()
    if (lc.startsWith('enterprise')) return 'enterprise'
    if (lc.startsWith('business')) return 'business'
    if (lc.startsWith('pro')) return 'pro'
    if (lc.startsWith('basic')) return 'basic'
    if (lc.startsWith('free')) return 'free'
    return null
  },
  comparePlanRank: (a: string | null | undefined, b: string | null | undefined) => {
    const rank: Record<string, number> = { free: 0, basic: 1, pro: 2, business: 3, enterprise: 4 }
    const norm = (v: string | null | undefined) => {
      if (!v) return 'free'
      const lc = String(v).toLowerCase().trim()
      if (lc.startsWith('enterprise')) return 'enterprise'
      if (lc.startsWith('business')) return 'business'
      if (lc.startsWith('pro')) return 'pro'
      if (lc.startsWith('basic')) return 'basic'
      return 'free'
    }
    return (rank[norm(a)] ?? 0) - (rank[norm(b)] ?? 0)
  },
  getAlwaysOnAllowance: (planId: string | null | undefined, seats = 1) => {
    const lc = String(planId ?? 'free').toLowerCase().trim()
    const key = lc.startsWith('enterprise') ? 'enterprise'
      : lc.startsWith('business') ? 'business'
      : lc.startsWith('pro') ? 'pro'
      : lc.startsWith('basic') ? 'basic'
      : 'free'
    if (key === 'enterprise') return Infinity
    if (key === 'pro' || key === 'business') return Math.max(1, Math.floor(seats || 1))
    return 0
  },
}))

mock.module('../config/stripe-prices', () => ({
  ...realStripePrices,
  getOveragePriceConfig: () => ({ priceId: 'price_overage_metered' }),
}))

// ────────────────────────────────────────────────────────────────────
// Stripe mock — capture every call so we can assert on idempotency keys
// and payload shape.
// ────────────────────────────────────────────────────────────────────
type StripeCall = { method: string; args: any[] }
const stripeCalls: StripeCall[] = []
let stripeSubRetrieveImpl: ((id: string) => any) | null = null
let stripeInvoicesPayImpl: ((id: string) => any) | null = null
let stripeInvoiceItemsCreateImpl: ((args: any) => any) | null = null
let stripeInvoiceRetrieveStatus = 'open'
/** Card on file as `resolveDefaultPaymentMethod` reads it (SHO-694). */
let stripeSubPaymentMethod: string | null = 'pm_test'
let stripeCustomerPaymentMethod: string | null = null

class FakeStripe {
  constructor(public key: string, public opts?: any) {}
  subscriptions = {
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'subscriptions.retrieve', args: [id] })
      return stripeSubRetrieveImpl
        ? stripeSubRetrieveImpl(id)
        : {
            id,
            default_payment_method: stripeSubPaymentMethod,
            items: { data: [{ id: 'si_1', price: { id: 'price_seat', recurring: { usage_type: 'licensed' } } }] },
          }
    },
  }
  customers = {
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'customers.retrieve', args: [id] })
      return { id, invoice_settings: { default_payment_method: stripeCustomerPaymentMethod } }
    },
  }
  subscriptionItems = {
    update: async (...args: any[]) => {
      stripeCalls.push({ method: 'subscriptionItems.update', args })
      return { id: args[0], quantity: args[1]?.quantity }
    },
  }
  invoiceItems = {
    create: async (...args: any[]) => {
      stripeCalls.push({ method: 'invoiceItems.create', args })
      if (stripeInvoiceItemsCreateImpl) return stripeInvoiceItemsCreateImpl(args)
      return { id: 'ii_1' }
    },
  }
  invoices = {
    create: async (...args: any[]) => {
      stripeCalls.push({ method: 'invoices.create', args })
      return { id: 'in_1' }
    },
    finalizeInvoice: async (id: string) => {
      stripeCalls.push({ method: 'invoices.finalizeInvoice', args: [id] })
      return { id, status: 'open' }
    },
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'invoices.retrieve', args: [id] })
      return { id, status: stripeInvoiceRetrieveStatus }
    },
    pay: async (id: string, opts?: any) => {
      stripeCalls.push({ method: 'invoices.pay', args: [id, opts] })
      if (stripeInvoicesPayImpl) return stripeInvoicesPayImpl(id)
      return { id, status: 'paid' }
    },
  }
}

mock.module('stripe', () => ({ default: FakeStripe }))

const billing = await import('../services/billing.service')
const { _clearSignupTrustCacheForTests } = await import('../lib/signup-trust')

beforeEach(() => {
  walletByWs.clear()
  subsByWs.clear()
  grantsByWs.clear()
  membersByWs.clear()
  billingAccountsByWs.clear()
  creditGrants = []
  assessmentsByUser.clear()
  usersById.clear()
  _clearSignupTrustCacheForTests()
  usageEvents = []
  stripeCalls.length = 0
  walletUpdateHook = null
  walletCreateHook = null
  usageEventCreateHook = null
  stripeSubRetrieveImpl = null
  stripeInvoicesPayImpl = null
  stripeInvoiceItemsCreateImpl = null
  stripeSubPaymentMethod = 'pm_test'
  stripeCustomerPaymentMethod = null
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock'
  billing?.clearOverageEligibilityCache?.()
})

// Helper to build a wallet row in the store.
function seedWallet(ws: string, overrides: Partial<any> = {}) {
  const now = new Date()
  walletByWs.set(ws, {
    workspaceId: ws,
    monthlyIncludedUsd: 0,
    monthlyIncludedAllocationUsd: 0,
    dailyIncludedUsd: 1,
    dailyUsedThisMonthUsd: 0,
    overageAccumulatedUsd: 0,
    overageBilledUsd: 0,
    overageEnabled: false,
    overageHardLimitUsd: null,
    overagePaidBlocks: 0,
    overageOutstandingInvoiceId: null,
    overageOutstandingUsd: 0,
    anniversaryDay: now.getDate(),
    lastDailyReset: now,
    lastMonthlyReset: now,
    ...overrides,
  })
}

// ────────────────────────────────────────────────────────────────────
// Tests
// ────────────────────────────────────────────────────────────────────

describe('overageBlockUsd', () => {
  test('returns the paid-trust ladder up to the cap', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 50].map(billing.overageBlockUsd)).toEqual([
      25, 25, 25, 25, 100, 200, 300, 400, 500, 500,
    ])
  })
})

describe('getSubscription / getSubscriptions / getUsageWallet', () => {
  test('returns null when there is no subscription', async () => {
    expect(await billing.getSubscription('ws-1')).toBeNull()
  })

  test('returns the most recent subscription when present', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro' }])
    const sub = await billing.getSubscription('ws-1')
    expect(sub?.id).toBe('s-1')
  })

  test('getSubscriptions returns every row', async () => {
    subsByWs.set('ws-1', [{ id: 's-1' }, { id: 's-2' }])
    expect(await billing.getSubscriptions('ws-1')).toHaveLength(2)
  })

  test('getUsageWallet returns wallet when present and null otherwise', async () => {
    expect(await billing.getUsageWallet('ws-1')).toBeNull()
    seedWallet('ws-1', { monthlyIncludedUsd: 5 })
    const w = await billing.getUsageWallet('ws-1')
    expect(w?.monthlyIncludedUsd).toBe(5)
  })
})

describe('getActiveGrantsForWorkspace', () => {
  test('sums freeSeats and monthlyIncludedUsd across rows', async () => {
    grantsByWs.set('ws-1', [
      { freeSeats: 1, monthlyIncludedUsd: 10 },
      { freeSeats: 2, monthlyIncludedUsd: 5 },
    ])
    const g = await billing.getActiveGrantsForWorkspace('ws-1')
    expect(g.freeSeats).toBe(3)
    expect(g.monthlyIncludedUsd).toBe(15)
    expect(g.planId).toBeNull()
    expect(g.rowCount).toBe(2)
  })

  test('returns zero when there are no grants', async () => {
    const g = await billing.getActiveGrantsForWorkspace('ws-none')
    expect(g.freeSeats).toBe(0)
    expect(g.monthlyIncludedUsd).toBe(0)
    expect(g.planId).toBeNull()
    expect(g.rowCount).toBe(0)
  })

  test('picks the highest-tier planId across stacked grants', async () => {
    grantsByWs.set('ws-1', [
      { freeSeats: 0, monthlyIncludedUsd: 0, planId: 'pro' },
      { freeSeats: 0, monthlyIncludedUsd: 0, planId: 'business' },
      { freeSeats: 0, monthlyIncludedUsd: 0, planId: null },
    ])
    const g = await billing.getActiveGrantsForWorkspace('ws-1')
    expect(g.planId).toBe('business')
  })
})

describe('allocateFreeWallet', () => {
  test('creates a fresh wallet on first call', async () => {
    const wallet = await billing.allocateFreeWallet('ws-1')
    expect(wallet.workspaceId).toBe('ws-1')
    expect(wallet.dailyIncludedUsd).toBe(1)
    expect(wallet.monthlyIncludedUsd).toBe(0)
  })

  test('returns the existing wallet without re-creating it', async () => {
    const first = await billing.allocateFreeWallet('ws-1')
    const second = await billing.allocateFreeWallet('ws-1')
    expect(second).toBe(first)
  })

  test('stacks grant-supplied monthly USD on top of plan-included USD', async () => {
    grantsByWs.set('ws-1', [
      { freeSeats: 0, monthlyIncludedUsd: 50 },
      { freeSeats: 0, monthlyIncludedUsd: 25 },
    ])
    const wallet = await billing.allocateFreeWallet('ws-1')
    expect(wallet.monthlyIncludedUsd).toBe(75)
    expect(wallet.monthlyIncludedAllocationUsd).toBe(75)
  })
})

describe('applyGrantMonthlyAllocation', () => {
  test('upserts a wallet with the active grant USD', async () => {
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 100, planId: null }])
    const wallet = await billing.applyGrantMonthlyAllocation('ws-1')
    expect(wallet.monthlyIncludedUsd).toBe(100)
    // Credit-only grant on a free workspace doesn't flip overage on.
    expect(wallet.overageEnabled).toBe(false)
  })

  test('resets daily / overage counters when refreshing an existing wallet', async () => {
    seedWallet('ws-1', {
      dailyUsedThisMonthUsd: 7, overageAccumulatedUsd: 99, overageBilledUsd: 100,
    })
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 25, planId: null }])
    const wallet = await billing.applyGrantMonthlyAllocation('ws-1')
    expect(wallet.monthlyIncludedUsd).toBe(25)
    expect(wallet.dailyUsedThisMonthUsd).toBe(0)
    expect(wallet.overageAccumulatedUsd).toBe(0)
    expect(wallet.overageBilledUsd).toBe(0)
  })

  test('grant-conferred Pro plan allocates per-seat USD + flips overage on', async () => {
    grantsByWs.set('ws-1', [
      { freeSeats: 3, monthlyIncludedUsd: 10, planId: 'pro' },
    ])
    const wallet = await billing.applyGrantMonthlyAllocation('ws-1')
    // 3 seats * $20 (Pro per-seat) + $10 stacked credits.
    expect(wallet.monthlyIncludedUsd).toBe(70)
    expect(wallet.overageEnabled).toBe(true)
  })

  test('grant-conferred Business plan with zero freeSeats still gets 1 seat of USD', async () => {
    grantsByWs.set('ws-1', [
      { freeSeats: 0, monthlyIncludedUsd: 0, planId: 'business' },
    ])
    const wallet = await billing.applyGrantMonthlyAllocation('ws-1')
    expect(wallet.monthlyIncludedUsd).toBe(40)
    expect(wallet.overageEnabled).toBe(true)
  })
})

describe('allocateMonthlyIncluded', () => {
  test('grants `seats * plan-included` USD plus any active grant for paid plans', async () => {
    grantsByWs.set('ws-1', [{ freeSeats: 1, monthlyIncludedUsd: 10 }])
    const wallet = await billing.allocateMonthlyIncluded('ws-1', 'pro', 3)
    expect(wallet.monthlyIncludedUsd).toBe(90)
    expect(wallet.overageEnabled).toBe(true)
  })

  test('updates an existing wallet, carrying unbilled overage into the new period', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 120, overageBilledUsd: 100, overageEnabled: false })
    const wallet = await billing.allocateMonthlyIncluded('ws-1', 'business', 2)
    expect(wallet.monthlyIncludedUsd).toBe(80)
    expect(wallet.overageEnabled).toBe(true)
    expect(wallet.overageAccumulatedUsd).toBe(20)
    expect(wallet.overageBilledUsd).toBe(0)
  })

  test('defaults to seats=1 with no grant', async () => {
    const wallet = await billing.allocateMonthlyIncluded('ws-1', 'basic')
    expect(wallet.monthlyIncludedUsd).toBe(5)
  })

  test('clamps non-positive seats and floats to a sane integer count', async () => {
    const wallet = await billing.allocateMonthlyIncluded('ws-1', 'pro', 0 as any)
    expect(wallet.monthlyIncludedUsd).toBe(20)
  })
})

describe('hasPaidSubscription / hasAdvancedModelAccess / isBusinessOrHigherPlan', () => {
  test('returns false when no subscription exists', async () => {
    expect(await billing.hasPaidSubscription('ws-1')).toBe(false)
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(false)
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(false)
  })

  test('returns true for an active Pro subscription', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro' }])
    expect(await billing.hasPaidSubscription('ws-1')).toBe(true)
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(true)
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(false)
  })

  test('returns true for an active Business subscription', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'trialing', planId: 'business-month' }])
    expect(await billing.hasPaidSubscription('ws-1')).toBe(true)
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(true)
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(true)
  })

  test('returns false for a Basic plan via hasAdvancedModelAccess', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'basic' }])
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(false)
  })

  test('Enterprise plan ID is treated as business-or-higher', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'Enterprise-Annual' }])
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(true)
  })

  test('grant-conferred Pro lifts a workspace with no subscription to advanced access', async () => {
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 0, planId: 'pro' }])
    expect(await billing.hasPaidSubscription('ws-1')).toBe(true)
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(true)
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(false)
  })

  test('grant-conferred Business lifts a workspace with no subscription to business+', async () => {
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 0, planId: 'business' }])
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(true)
  })

  test('credit-only grant (no planId) does not change plan tier', async () => {
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 500, planId: null }])
    expect(await billing.hasPaidSubscription('ws-1')).toBe(false)
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(false)
  })

  test('signup promo credit does not unlock advanced models on a free workspace', async () => {
    // Promo credit doesn't change the plan, so the plan-based advanced-model gate still applies.
    walletByWs.set('ws-1', {
      workspaceId: 'ws-1', promoCreditUsd: 10, promoCreditGrantedUsd: 10, promoCreditStage: 2,
      promoCreditExpiresAt: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
    })
    expect(await billing.getEffectivePlanId('ws-1')).toBe('free')
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(false)
  })

  test('paid subscription wins over a grant-conferred plan', async () => {
    // Subscription is Basic; grant says Business. Sub wins → not advanced.
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'basic' }])
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 0, planId: 'business' }])
    expect(await billing.hasAdvancedModelAccess('ws-1')).toBe(false)
    expect(await billing.isBusinessOrHigherPlan('ws-1')).toBe(false)
  })
})

describe('getEffectivePlanId', () => {
  test("falls back to 'free' when no sub and no grant", async () => {
    expect(await billing.getEffectivePlanId('ws-1')).toBe('free')
  })

  test('returns the subscription plan when present (ignores grant)', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'Business-Annual' }])
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 0, planId: 'enterprise' }])
    expect(await billing.getEffectivePlanId('ws-1')).toBe('business')
  })

  test('returns the grant planId when there is no subscription', async () => {
    grantsByWs.set('ws-1', [{ freeSeats: 0, monthlyIncludedUsd: 0, planId: 'pro' }])
    expect(await billing.getEffectivePlanId('ws-1')).toBe('pro')
  })
})

describe('hasBalance', () => {
  test('returns true when the workspace has included USD covering the request', async () => {
    seedWallet('ws-1', { monthlyIncludedUsd: 5, monthlyIncludedAllocationUsd: 5 })
    expect(await billing.hasBalance('ws-1', 0.001)).toBe(true)
  })

  test('returns false when included is exhausted and overage is disabled', async () => {
    seedWallet('ws-1', { dailyIncludedUsd: 0, dailyUsedThisMonthUsd: 30 })
    expect(await billing.hasBalance('ws-1', 10)).toBe(false)
  })

  // Overage is only reachable while a live paid entitlement backs it, so
  // these cases pin an active subscription (see resolveEffectivePlan).
  test('allows overage spending under the hard cap', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, dailyUsedThisMonthUsd: 30, overageAccumulatedUsd: 5,
      overageEnabled: true, overageHardLimitUsd: 50,
      // The first block is prepaid (§E); this is about the cap after it.
      overagePaidBlocks: 1,
    })
    expect(await billing.hasBalance('ws-1', 20)).toBe(true)
  })

  test('blocks spending past the hard cap even with overage on', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, dailyUsedThisMonthUsd: 30, overageAccumulatedUsd: 50,
      overageEnabled: true, overageHardLimitUsd: 50,
      // Windows full, so the cap is what decides the outcome.
      fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
    })
    expect(await billing.hasBalance('ws-1', 1)).toBe(false)
  })

  test('returns true when overage hard limit is unset (unlimited)', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, dailyUsedThisMonthUsd: 30, overageAccumulatedUsd: 999, overageBilledUsd: 999,
      overageEnabled: true, overageHardLimitUsd: null,
      overagePaidBlocks: 1,
    })
    expect(await billing.hasBalance('ws-1', 1000)).toBe(true)
  })

  test('pauses overage while an overage invoice is outstanding', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, overageAccumulatedUsd: 25, overageBilledUsd: 25,
      overageEnabled: true, overageHardLimitUsd: null,
      overageOutstandingInvoiceId: 'in_open', overageOutstandingUsd: 25,
    })
    expect(await billing.checkUsageBalance('ws-1', 1000)).toEqual({ ok: false, reason: 'overage_payment_pending' })
  })

  test('pauses overage once a full block is unbilled', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, overageAccumulatedUsd: 25, overageBilledUsd: 0,
      overageEnabled: true, overageHardLimitUsd: null,
    })
    expect(await billing.checkUsageBalance('ws-1', 1000)).toEqual({ ok: false, reason: 'overage_payment_pending' })
  })

  // Regression for incident 2026-08-06: `overageEnabled` outlives the
  // entitlement that set it — an expired license-key grant or a lapsed
  // subscription leaves it `true` with nothing to bill against, which is the
  // state asserted here (no active sub, no active grant).
  test('refuses overage for a workspace with no live paid entitlement', async () => {
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, overageAccumulatedUsd: 0,
      overageEnabled: true, overageHardLimitUsd: null,
    })
    expect(await billing.hasBalance('ws-1', 1000)).toBe(false)
  })

  test('allocates a free wallet if none exists', async () => {
    expect(walletByWs.has('ws-new')).toBe(false)
    const out = await billing.hasBalance('ws-new', 0.001)
    expect(walletByWs.has('ws-new')).toBe(true)
    expect(out).toBe(true)
  })

  test('lazy-resets daily on a new day before checking balance', async () => {
    const yesterday = new Date(Date.now() - 36 * 60 * 60 * 1000)
    seedWallet('ws-1', {
      dailyIncludedUsd: 0,
      dailyUsedThisMonthUsd: 5,
      lastDailyReset: yesterday,
      lastMonthlyReset: yesterday,
    })
    // Same month, dispensed 5 < cap 30 → daily refills to 1
    expect(await billing.hasBalance('ws-1', 0.5)).toBe(true)
  })

  test('returns false when both windows are exhausted and overage is off', async () => {
    const start = new Date()
    seedWallet('ws-1', {
      overageEnabled: false,
      fiveHourWindowStart: start, fiveHourUsedUsd: 0.5, // free 5h cap
      weeklyWindowStart: start, weeklyUsedUsd: 2,         // free weekly cap
    })
    expect(await billing.hasBalance('ws-1', 0.5)).toBe(false)
  })
})

// ────────────────────────────────────────────────────────────────────
// consumeUsage / _consumeUsageTransaction
// ────────────────────────────────────────────────────────────────────

describe('consumeUsage', () => {
  test('charges the rolling window with source=window', async () => {
    seedWallet('ws-1')
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.3,
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('window')
    expect(res.overageChargedUsd).toBe(0)
    expect(walletByWs.get('ws-1').fiveHourUsedUsd).toBeCloseTo(0.3)
    expect(walletByWs.get('ws-1').weeklyUsedUsd).toBeCloseTo(0.3)
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0].source).toBe('window')
  })

  test('returns "No usage wallet found" when allocation fails and re-find still misses', async () => {
    // walletByWs starts empty so findUnique returns null. allocateFreeWallet
    // calls walletStore.create — make that throw so the catch swallows it,
    // leaving wallet null and falling through to the error return. Covers
    // the early-return path in _consumeUsageTransaction.
    walletCreateHook = () => { throw new Error('db offline') }
    const res = await billing.consumeUsage({
      workspaceId: 'ws-no-wallet', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.1,
    })
    expect(res.success).toBe(false)
    expect(res.error).toMatch(/No usage wallet found/i)
  })

  test('charges amounts within the weekly window cap', async () => {
    // free caps: 5h = 0.5, weekly = 2. A 0.4 charge fits both windows.
    seedWallet('ws-1')
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.4,
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('window')
    expect(walletByWs.get('ws-1').fiveHourUsedUsd).toBeCloseTo(0.4)
  })

  test('falls through to overage when neither bucket suffices and overage is enabled', async () => {
    seedWallet('ws-1', {
      dailyIncludedUsd: 0.1, monthlyIncludedUsd: 1,
      overageEnabled: true, overageHardLimitUsd: 1000,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      // Windows full so the charge has to fall through to overage.
      fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
    })
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', planId: 'pro', seats: 1 }])

    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 5,
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('overage')
    expect(res.overageChargedUsd).toBe(5)
    expect(walletByWs.get('ws-1').overageAccumulatedUsd).toBe(5)
    // chargeOverageBlocks is fired async; under $100 nothing posts to Stripe.
    await new Promise((r) => setTimeout(r, 10))
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')).toBeUndefined()
  })

  // SHO-408: the debit that would cross the spend cap is refused, so the
  // unbilled remainder used to carry forward forever. The refusal now kicks a
  // partial invoice for it.
  test('kicks a cap invoice when the debit is refused at the spend cap', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, monthlyIncludedUsd: 0,
      overageEnabled: true, overageHardLimitUsd: 10, overageAccumulatedUsd: 9.98,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
    })
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', planId: 'pro', seats: 1 }])

    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 5,
    })
    expect(res.success).toBe(false)
    expect(res.reason).toBe('overage_cap_reached')

    // The kick is fire-and-forget; give its chain of awaits a few ticks.
    for (let i = 0; i < 20 && !stripeCalls.some((c) => c.method === 'invoiceItems.create'); i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const item = stripeCalls.find((c) => c.method === 'invoiceItems.create')
    expect(item?.args[0].amount).toBe(998)
    expect(item?.args[0].metadata).toMatchObject({ reason: 'cap', partial: 'true' })
    expect(walletByWs.get('ws-1').overageBilledUsd).toBe(9.98)
  })

  test('fails when included exhausted, overage disabled', async () => {
    // Both windows are actually used up, so the debit is a call the gate would
    // refuse now — the case rule B (SHO-599) leaves a refusal for. A call the
    // gate would still admit is absorbed by the last of the room instead.
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, monthlyIncludedUsd: 0,
      fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
    })
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 1,
    })
    expect(res.success).toBe(false)
    expect(res.error).toBe('Usage limit reached')
    // The refusal still leaves one row carrying the real cost (SHO-599), and
    // charges nothing.
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]).toMatchObject({ source: 'refused', billedUsd: 0, rawUsd: 1 })
    expect(usageEvents[0].actionMetadata).toMatchObject({
      refused: true,
      refusalReason: 'usage_limit_reached',
      attemptedBilledUsd: 1,
    })
    expect(walletByWs.get('ws-1').weeklyUsedUsd).toBe(500)
  })

  test('fails when overage enabled but hard limit reached', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, monthlyIncludedUsd: 0,
      overageEnabled: true, overageHardLimitUsd: 10, overageAccumulatedUsd: 10,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      // Windows must be full for the overage branch to be reached at all.
      fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
    })
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 5,
    })
    expect(res.success).toBe(false)
    expect(res.error).toBe('Usage hard limit reached')
    expect(res.source).toBe('overage')
  })

  test('allocates a free wallet when missing and proceeds', async () => {
    const res = await billing.consumeUsage({
      workspaceId: 'ws-new', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.01,
    })
    expect(res.success).toBe(true)
    expect(walletByWs.has('ws-new')).toBe(true)
  })

  test('retries on FK constraint for projectId then succeeds', async () => {
    seedWallet('ws-1', { dailyIncludedUsd: 1 })
    let attempts = 0
    usageEventCreateHook = (args: any) => {
      attempts++
      if (attempts < 2) {
        const err: any = new Error('FK violation')
        err.code = 'P2003'
        err.meta = { field_name: 'usage_events_projectId_fkey' }
        throw err
      }
      return { id: 'ue-ok', ...args.data }
    }
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: 'p-pending', memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.1,
    })
    expect(res.success).toBe(true)
    expect(attempts).toBe(2)
  }, 10000)

  test('does not retry FK errors when projectId is null', async () => {
    seedWallet('ws-1', { dailyIncludedUsd: 1 })
    usageEventCreateHook = () => {
      const err: any = new Error('FK violation')
      err.code = 'P2003'
      err.meta = { field_name: 'usage_events_projectId_fkey' }
      throw err
    }
    await expect(
      billing.consumeUsage({
        workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
        actionType: 'chat', billedUsd: 0.1,
      }),
    ).rejects.toThrow('FK violation')
  })

  test('non-FK errors propagate without retry', async () => {
    seedWallet('ws-1', { dailyIncludedUsd: 1 })
    usageEventCreateHook = () => { throw new Error('boom') }
    await expect(
      billing.consumeUsage({
        workspaceId: 'ws-1', projectId: 'p-1', memberId: 'm-1',
        actionType: 'chat', billedUsd: 0.1,
      }),
    ).rejects.toThrow('boom')
  })

  test('resets the five-hour window after it has elapsed', async () => {
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000)
    seedWallet('ws-1', {
      fiveHourWindowStart: sixHoursAgo, fiveHourUsedUsd: 0.5,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 0,
    })
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.3,
    })
    expect(res.success).toBe(true)
    const w = walletByWs.get('ws-1')
    expect(w.fiveHourUsedUsd).toBeCloseTo(0.3) // window reopened, only this charge
  })

  test('blocks (with resetsAt) when the window is exhausted and overage is off', async () => {
    const start = new Date()
    seedWallet('ws-1', {
      overageEnabled: false,
      fiveHourWindowStart: start, fiveHourUsedUsd: 0.5,
      weeklyWindowStart: start, weeklyUsedUsd: 2,
    })
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.3,
    })
    expect(res.success).toBe(false)
    expect(res.resetsAt).toBeInstanceOf(Date)
  })

  test('monthly rollover zeros overage accumulators', async () => {
    // Day 15 of the UTC month two months back: exists in every month, unlike
    // `setUTCMonth(m - 2)` which normalizes out of the intended month (Apr 30
    // - 2 lands on "Feb 30" -> Mar 2) and leaves the reset in the same month.
    const lastMonth = (() => {
      const now = new Date()
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 15))
    })()
    const start = new Date()
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      overageEnabled: true, overageHardLimitUsd: 1000,
      overageAccumulatedUsd: 5, overageBilledUsd: 100,
      lastDailyReset: lastMonth,
      lastMonthlyReset: lastMonth,
      fiveHourWindowStart: start, fiveHourUsedUsd: 500,
      weeklyWindowStart: start, weeklyUsedUsd: 500,
    })
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.1,
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('overage')
    const w = walletByWs.get('ws-1')
    // $5 of the $100 billed was usage; the other $95 was paid ahead of use and
    // rolls into the new period as credit (§E), then 0.1 accrues on top.
    expect(w.overageBilledUsd).toBe(95)
    expect(w.overageAccumulatedUsd).toBeCloseTo(0.1)
  })

  test('paid workspace uses its larger window before overage', async () => {
    seedWallet('ws-1')
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 5,
    })
    // pro 5h cap = 8, so a $5 charge fits the window (not overage).
    expect(res.success).toBe(true)
    expect(res.source).toBe('window')
    expect(walletByWs.get('ws-1').fiveHourUsedUsd).toBeCloseTo(5)
  })
})

// Signup promo credit: spent after the rolling windows and before overage.
describe('consumeUsage — per-seat allowance (SHO-312)', () => {
  // pro mock limits are $8 / 5h and $40 / week — per SEAT, never multiplied.
  function seedTwoSeatPro() {
    seedWallet('ws-seats')
    subsByWs.set('ws-seats', [
      { id: 's-seat', workspaceId: 'ws-seats', status: 'active', stripeCustomerId: 'cus_1', planId: 'pro', seats: 2 },
    ])
    membersByWs.set('ws-seats', [
      { id: 'mem-a', userId: 'user-a', workspaceId: 'ws-seats', projectId: null, fiveHourUsedUsd: 0, weeklyUsedUsd: 0, fiveHourWindowStart: null, weeklyWindowStart: null },
      { id: 'mem-b', userId: 'user-b', workspaceId: 'ws-seats', projectId: null, fiveHourUsedUsd: 0, weeklyUsedUsd: 0, fiveHourWindowStart: null, weeklyWindowStart: null },
    ])
  }

  const seat = (userId: string) =>
    (membersByWs.get('ws-seats') ?? []).find((m: any) => m.userId === userId)!

  test('one seat exhausting its window leaves the other seat untouched', async () => {
    seedTwoSeatPro()

    // A spends its whole 5-hour window ($8 of the mock's pro allowance).
    const a1 = await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 8,
    })
    expect(a1.success).toBe(true)
    expect(seat('user-a').fiveHourUsedUsd).toBeCloseTo(8)

    // A is now out of allowance and has no overage: blocked, not subsidised.
    const a2 = await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 0.5,
    })
    expect(a2.success).toBe(false)
    expect(a2.reason).toBe('usage_limit_reached')

    // B's allowance is untouched: same workspace, same plan, its own window.
    const b1 = await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-b',
      actionType: 'chat', billedUsd: 0.5,
    })
    expect(b1.success).toBe(true)
    expect(b1.source).toBe('window')
    expect(seat('user-b').fiveHourUsedUsd).toBeCloseTo(0.5)
    expect(seat('user-b').weeklyUsedUsd).toBeCloseTo(0.5)
    expect(seat('user-a').weeklyUsedUsd).toBeCloseTo(8)
  })

  test('the workspace wallet accrues nothing on a paid plan (no pooled bucket)', async () => {
    seedTwoSeatPro()
    await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 1,
    })
    await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-b',
      actionType: 'chat', billedUsd: 2,
    })
    const wallet = walletByWs.get('ws-seats')
    expect(wallet.fiveHourUsedUsd ?? 0).toBe(0)
    expect(wallet.weeklyUsedUsd ?? 0).toBe(0)
    expect(seat('user-a').weeklyUsedUsd).toBeCloseTo(1)
    expect(seat('user-b').weeklyUsedUsd).toBeCloseTo(2)
  })

  test('seat count does not enlarge one member’s allowance', async () => {
    seedTwoSeatPro()
    // A 2-seat pro workspace would have given a pooled $80/week bucket. Per
    // seat it is $40: A can spend at most $40, and the 5h guard stops it first.
    const a1 = await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 8,
    })
    const a2 = await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 8,
    })
    expect(a1.success).toBe(true)
    expect(a2.success).toBe(false)
  })

  test('usage with no seat behind it falls back to the workspace wallet', async () => {
    seedTwoSeatPro()
    const res = await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'system',
      actionType: 'chat', billedUsd: 0.25,
    })
    expect(res.success).toBe(true)
    expect(walletByWs.get('ws-seats').weeklyUsedUsd).toBeCloseTo(0.25)
    expect(seat('user-a').weeklyUsedUsd).toBe(0)
  })

  test('getUsageWindows reports the caller’s own seat', async () => {
    seedTwoSeatPro()
    await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 4,
    })
    const windows = await billing.getUsageWindows('ws-seats', 'user-b')
    expect(windows.fiveHour.usedUsd).toBe(0)
    expect(windows.fiveHour.limitUsd).toBe(8)
    const aWindows = await billing.getUsageWindows('ws-seats', 'user-a')
    expect(aWindows.fiveHour.usedUsd).toBeCloseTo(4)
  })

  test('checkUsageBalance gates the caller’s own seat, not the workspace', async () => {
    seedTwoSeatPro()
    await billing.consumeUsage({
      workspaceId: 'ws-seats', projectId: null, memberId: 'user-a',
      actionType: 'chat', billedUsd: 8,
    })
    expect((await billing.checkUsageBalance('ws-seats', 0.001, 'user-a')).ok).toBe(false)
    expect((await billing.checkUsageBalance('ws-seats', 0.001, 'user-b')).ok).toBe(true)
  })
})

describe('consumeUsage Shogo credit', () => {
  const FUTURE = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000)
  const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const fullWindows = {
    fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
    weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
  }

  function seedCredit(ws: string, amountUsd: number, expiresAt: Date | null = FUTURE) {
    const row = {
      id: `cg-${creditGrants.length + 1}`,
      workspaceId: ws,
      source: 'signup',
      sourceRef: `signup:${ws}:${creditGrants.length}`,
      amountUsd,
      remainingUsd: amountUsd,
      expiresAt,
      revokedAt: null,
      createdAt: new Date(),
    }
    creditGrants.push(row)
    return row
  }

  test('spends Shogo credit after the windows are full and before overage', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      ...fullWindows, overageEnabled: true, overageHardLimitUsd: 1000,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
    })
    const grant = seedCredit('ws-1', 2)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.5, shogoCreditModel: 'hoshi-2.0',
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('promo')
    expect(res.overageChargedUsd).toBe(0)
    expect(grant.remainingUsd).toBeCloseTo(1.5)
    expect(walletByWs.get('ws-1').overageAccumulatedUsd).toBe(0)
    expect(usageEvents[0].source).toBe('promo')
    expect(usageEvents[0].actionMetadata).toMatchObject({ shogoCreditGrantIds: [grant.id] })
  })

  test('splits a charge: the credit remainder pays first, overage meters the rest', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      ...fullWindows, overageEnabled: true, overageHardLimitUsd: 1000,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
    })
    const grant = seedCredit('ws-1', 0.2)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.5, shogoCreditModel: 'hoshi-2.0',
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('overage')
    expect(res.overageChargedUsd).toBeCloseTo(0.3)
    expect(grant.remainingUsd).toBeCloseTo(0)
    expect(walletByWs.get('ws-1').overageAccumulatedUsd).toBeCloseTo(0.3)
  })

  test('free tier: the last of the credit absorbs a larger call (no free repeat calls)', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 0.2)
    const first = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.5, shogoCreditModel: 'hoshi-2.0',
    })
    expect(first.success).toBe(true)
    expect(first.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(0)
    expect(usageEvents[0].billedUsd).toBe(0.5)
    expect(usageEvents[0].balanceAfter).toBeCloseTo(0)

    expect((await billing.checkUsageBalance('ws-1', 0.001, undefined, { shogoCredit: 'turn' })).ok).toBe(false)
  })

  test('overage payment pending: the credit remainder absorbs the call instead of refusing it', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', planId: 'pro', seats: 1 }])
    seedWallet('ws-1', {
      ...fullWindows,
      overageEnabled: true, overageHardLimitUsd: 1000, overageOutstandingInvoiceId: 'in_1',
    })
    const grant = seedCredit('ws-1', 0.2)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.5, shogoCreditModel: 'hoshi-2.0',
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(0)
    expect(walletByWs.get('ws-1').overageAccumulatedUsd).toBe(0)
  })

  test('ignores expired credit (no spend, hard limit applies)', async () => {
    seedWallet('ws-1', { ...fullWindows })
    const grant = seedCredit('ws-1', 2, PAST)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.5, shogoCreditModel: 'hoshi-2.0',
    })
    expect(res.success).toBe(false)
    expect(res.error).toBe('Usage limit reached')
    expect(grant.remainingUsd).toBe(2)
  })

  test('is spendable on the free tier (no paid entitlement needed)', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 2)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 1, shogoCreditModel: 'hoshi-2.0',
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(1)
  })

  // The credit is Hoshi-only: the same call on any other model must be refused
  // with that reason, and the balance must be untouched.
  test('is not spent on a non-Hoshi model, and the refusal says why', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 2)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 1, shogoCreditModel: 'claude-opus-4-7',
    })
    expect(res.success).toBe(false)
    expect(res.reason).toBe('shogo_credit_hoshi_only')
    expect(grant.remainingUsd).toBe(2)
  })

  test('balance preflight admits only the opted-in call, with or without a known model', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    seedCredit('ws-1', 2)
    // No opt-in: credit is never a default (voice, media, jobs pass nothing).
    expect((await billing.checkUsageBalance('ws-1', 0.001)).ok).toBe(false)
    // A chat turn does not know its model yet, so it is admitted on any balance.
    expect((await billing.checkUsageBalance('ws-1', 0.001, undefined, { shogoCredit: 'turn' })).ok).toBe(true)
    // A known model call is admitted only when it is Hoshi.
    expect(
      (await billing.checkUsageBalance('ws-1', 0.001, undefined, { shogoCredit: 'hoshi', shogoCreditModel: 'hoshi-2.0' })).ok,
    ).toBe(true)
    const blocked = await billing.checkUsageBalance('ws-1', 0.001, undefined, {
      shogoCredit: 'hoshi',
      shogoCreditModel: 'claude-opus-4-7',
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toBe('shogo_credit_hoshi_only')
    expect(blocked.shogoCreditUsd).toBeCloseTo(2)
  })

  // SHO-706: the app, the runtime and the AI proxy send Hoshi 2.0 as its
  // ModelDefinition id, so a `hoshi-*` prefix test refused every real Hoshi
  // call once the free window was gone (14,877 refusals in ten days).
  test('a Hoshi 2.0 call sent as its model-definition id spends the signup grant', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 10)

    const check = await billing.checkUsageBalance('ws-1', 0.001, undefined, {
      shogoCredit: 'hoshi',
      shogoCreditModel: HOSHI_2_0_ID,
    })
    expect(check.ok).toBe(true)

    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.4, shogoCreditModel: HOSHI_2_0_ID,
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(9.6)
  })

  test('a DB alias slug for that row is Hoshi too', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 10)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.25, shogoCreditModel: 'deepseek-flash',
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(9.75)
  })

  // Hoshi 1.0 has no `hoshi-*` alias of its own: only the public alias
  // `hoshi-1-0` marks its row as Hoshi.
  test('the row an enabled public hoshi alias forwards to is Hoshi', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 10)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.25, shogoCreditModel: HOSHI_1_0_ID,
    })
    expect(res.success).toBe(true)
    expect(res.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(9.75)
  })

  test('the public spellings keep working', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    seedCredit('ws-1', 10)
    for (const model of ['hoshi-2-0', 'hoshi-2.0']) {
      const check = await billing.checkUsageBalance('ws-1', 0.001, undefined, {
        shogoCredit: 'hoshi',
        shogoCreditModel: model,
      })
      expect(check.ok).toBe(true)
    }
  })

  test('a non-Hoshi DB model is still refused, and the balance is untouched', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 10)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.4, shogoCreditModel: GLM_DB_ROW_ID,
    })
    expect(res.success).toBe(false)
    expect(res.reason).toBe('shogo_credit_hoshi_only')
    expect(grant.remainingUsd).toBe(10)
  })

  // A model that is not Shogo-branded never spends credit, however the caller
  // spells it — here a plain catalog model picked directly.
  test('the catalog model behind a hoshi alias stays non-Hoshi', async () => {
    seedWallet('ws-1', { ...fullWindows, overageEnabled: false })
    const grant = seedCredit('ws-1', 10)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-1', projectId: null, memberId: 'm-1',
      actionType: 'chat', billedUsd: 0.4, shogoCreditModel: 'claude-opus-4-7',
    })
    expect(res.success).toBe(false)
    expect(res.reason).toBe('shogo_credit_hoshi_only')
    expect(grant.remainingUsd).toBe(10)
  })
})

describe('consumeCredits (legacy shim)', () => {
  test('converts credits to USD at $0.10/credit and proxies to consumeUsage', async () => {
    seedWallet('ws-1')
    const res = await billing.consumeCredits('ws-1', null, 'm-1', 'chat', 2)
    expect(res.success).toBe(true)
    // billed 0.2; free window remaining = min(0.5-0.2, 2-0.2) = 0.3 → /0.1 = 3
    expect(res.remainingCredits).toBeCloseTo(0.3 / 0.1)
  })

  test('propagates failure shape', async () => {
    seedWallet('ws-1', {
      dailyIncludedUsd: 0, monthlyIncludedUsd: 0,
      // Windows used up: the gate would refuse this call, so the debit does too.
      fiveHourWindowStart: new Date(), fiveHourUsedUsd: 500,
      weeklyWindowStart: new Date(), weeklyUsedUsd: 500,
    })
    const res = await billing.consumeCredits('ws-1', null, 'm-1', 'chat', 10)
    expect(res.success).toBe(false)
    expect(res.error).toBeDefined()
  })
})

// ────────────────────────────────────────────────────────────────────
// chargeOverageBlocks
// ────────────────────────────────────────────────────────────────────

describe('chargeOverageBlocks', () => {
  test('no-op when STRIPE_SECRET_KEY missing', async () => {
    delete process.env.STRIPE_SECRET_KEY
    seedWallet('ws-1', { overageAccumulatedUsd: 200, overageBilledUsd: 0 })
    const n = await billing.chargeOverageBlocks('ws-1')
    expect(n).toBe(0)
  })

  test('no-op when wallet missing', async () => {
    const n = await billing.chargeOverageBlocks('ws-missing')
    expect(n).toBe(0)
  })

  const activeSub = { id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' }

  test('no-op when unbilled overage is below the starter block', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 24.99, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [activeSub])
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(0)
  })

  test('skips when no active Stripe customer found', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 200, overageBilledUsd: 0 })
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(0)
  })

  test('no-op while an earlier block is still outstanding', async () => {
    seedWallet('ws-1', {
      overageAccumulatedUsd: 80, overageBilledUsd: 25,
      overageOutstandingInvoiceId: 'in_prev', overageOutstandingUsd: 25,
    })
    subsByWs.set('ws-1', [activeSub])
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(0)
    expect(stripeCalls.find((c) => c.method === 'invoices.create')).toBeUndefined()
  })

  test('invoices one $25 block against the subscription card and counts it once paid', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 60, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [activeSub])
    stripeSubRetrieveImpl = (id) => ({ id, default_payment_method: 'pm_sub' })
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(1)

    const create = stripeCalls.find((c) => c.method === 'invoices.create')!
    expect(create.args[0].auto_advance).toBe(true)
    expect(create.args[0].default_payment_method).toBe('pm_sub')
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')!.args[0].amount).toBe(25 * 100)
    expect(stripeCalls.find((c) => c.method === 'invoices.pay')!.args[1]).toEqual({ payment_method: 'pm_sub', off_session: true })

    const w = walletByWs.get('ws-1')
    expect(w.overageBilledUsd).toBe(25)
    expect(w.overagePaidBlocks).toBe(1)
    expect(w.overageOutstandingInvoiceId).toBeNull()
  })

  test('bills the larger block once enough blocks have been paid', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 150, overageBilledUsd: 0, overagePaidBlocks: 4 })
    subsByWs.set('ws-1', [activeSub])
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(1)
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')!.args[0].amount).toBe(100 * 100)
    expect(walletByWs.get('ws-1').overagePaidBlocks).toBe(5)
  })

  test('a failed payment leaves the block outstanding and does not advance trust', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 30, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [activeSub])
    stripeInvoicesPayImpl = () => { throw new Error('card_declined') }
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(1)
    const w = walletByWs.get('ws-1')
    expect(w.overageBilledUsd).toBe(25)
    expect(w.overageOutstandingInvoiceId).toBe('in_1')
    expect(w.overageOutstandingUsd).toBe(25)
    expect(w.overagePaidBlocks).toBe(0)
  })

  test('returns 0 and swallows when stripe.invoiceItems.create throws', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 120, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [activeSub])
    stripeInvoiceItemsCreateImpl = () => { throw new Error('stripe outage') }
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(0)
    expect(walletByWs.get('ws-1').overageBilledUsd).toBe(0)
  })

  // ── SHO-408: cap / final partial invoices ──────────────────────────────

  test('cap = block: invoices the unbilled amount just under the cap', async () => {
    seedWallet('ws-1', {
      overageAccumulatedUsd: 24.9996, overageBilledUsd: 0, overageHardLimitUsd: 25,
    })
    subsByWs.set('ws-1', [activeSub])
    stripeInvoicesPayImpl = () => { throw new Error('card_declined') }

    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'cap' })).toBe(1)

    const item = stripeCalls.find((c) => c.method === 'invoiceItems.create')!
    expect(item.args[0].amount).toBe(2499)
    expect(item.args[0].description).toBe('Usage overage ($24.99)')
    expect(item.args[0].metadata).toMatchObject({ kind: 'overage_block', reason: 'cap', partial: 'true' })

    const w = walletByWs.get('ws-1')
    expect(w.overageBilledUsd).toBe(24.99)
    expect(w.overageOutstandingUsd).toBe(24.99)
    expect(w.overageOutstandingInvoiceId).toBe('in_1')

    // Settling it clears the pause but does NOT advance the trust ladder.
    expect(await billing.markOverageInvoicePaid('ws-1', 'in_1')).toBe(true)
    expect(walletByWs.get('ws-1').overageOutstandingInvoiceId).toBeNull()
    expect(walletByWs.get('ws-1').overagePaidBlocks).toBe(0)
  })

  test('cap < block: invoices the unbilled amount, and a second kick does not double-invoice', async () => {
    seedWallet('ws-1', {
      overageAccumulatedUsd: 9.98, overageBilledUsd: 0, overageHardLimitUsd: 10,
    })
    subsByWs.set('ws-1', [activeSub])
    stripeInvoicesPayImpl = () => { throw new Error('card_declined') }

    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'cap' })).toBe(1)
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')!.args[0].amount).toBe(998)

    stripeCalls.length = 0
    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'cap' })).toBe(0)
    expect(stripeCalls.find((c) => c.method === 'invoices.create')).toBeUndefined()
  })

  test('cap > block: the full block still invoices as a block, then the tail at the cap', async () => {
    seedWallet('ws-1', {
      overageAccumulatedUsd: 39.99, overageBilledUsd: 0, overageHardLimitUsd: 40,
    })
    subsByWs.set('ws-1', [activeSub])

    // The $25 block goes out through the normal path, unchanged.
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(1)
    const blockItem = stripeCalls.find((c) => c.method === 'invoiceItems.create')!
    expect(blockItem.args[0].amount).toBe(2500)
    expect(blockItem.args[0].metadata).toMatchObject({ reason: 'block', partial: 'false' })
    expect(walletByWs.get('ws-1').overagePaidBlocks).toBe(1)

    // Then the $14.99 tail invoices at the cap.
    stripeCalls.length = 0
    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'cap' })).toBe(1)
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')!.args[0].amount).toBe(1499)
  })

  test('final: invoices the remainder against a canceled subscription', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 5, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [{ ...activeSub, status: 'canceled', firstPaidAt: new Date('2026-10-01') }])

    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'final' })).toBe(1)
    const item = stripeCalls.find((c) => c.method === 'invoiceItems.create')!
    expect(item.args[0].amount).toBe(500)
    expect(item.args[0].metadata).toMatchObject({ reason: 'final', partial: 'true' })
    expect(walletByWs.get('ws-1').overageBilledUsd).toBe(5)
  })

  // SHO-409's rule holds on the way out too: a subscription that never paid a
  // real invoice must not get its remainder charged at cancellation, or the
  // final invoice becomes the first thing the card sees — the Nov 2026 fraud.
  test('final: a canceled subscription that never paid is not charged', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 5, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [{ ...activeSub, status: 'canceled', firstPaidAt: null }])

    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'final' })).toBe(0)
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')).toBeUndefined()
    expect(walletByWs.get('ws-1').overageBilledUsd).toBe(0)
  })

  test('final: a canceled subscription is not billed by the block path', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 60, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [{ ...activeSub, status: 'canceled' }])
    expect(await billing.chargeOverageBlocks('ws-1')).toBe(0)
    expect(stripeCalls.find((c) => c.method === 'invoices.create')).toBeUndefined()
  })

  test('remainder under the Stripe minimum is not invoiced and keeps carrying forward', async () => {
    seedWallet('ws-1', {
      overageAccumulatedUsd: 0.49, overageBilledUsd: 0, overageHardLimitUsd: 0.49,
    })
    subsByWs.set('ws-1', [activeSub])
    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'cap' })).toBe(0)
    expect(stripeCalls.find((c) => c.method === 'invoices.create')).toBeUndefined()
    expect(walletByWs.get('ws-1').overageBilledUsd).toBe(0)
  })

  test('a paid cap invoice leaves ~$0 to carry into the next period', async () => {
    seedWallet('ws-1', {
      overageAccumulatedUsd: 24.9996, overageBilledUsd: 0, overageHardLimitUsd: 25,
    })
    subsByWs.set('ws-1', [activeSub])
    expect(await billing.chargeOverageBlocks('ws-1', { reason: 'cap' })).toBe(1)

    await billing.allocateMonthlyIncluded('ws-1', 'pro', 1)
    const w = walletByWs.get('ws-1')
    expect(w.overageBilledUsd).toBe(0)
    expect(w.overageAccumulatedUsd).toBeCloseTo(0.0096, 4)
  })
})

describe('markOverageInvoicePaid / releaseOverageInvoice', () => {
  test('settles the matching outstanding invoice exactly once', async () => {
    seedWallet('ws-1', { overageOutstandingInvoiceId: 'in_9', overageOutstandingUsd: 25, overagePaidBlocks: 3 })
    expect(await billing.markOverageInvoicePaid('ws-1', 'in_9')).toBe(true)
    expect(await billing.markOverageInvoicePaid('ws-1', 'in_9')).toBe(false)
    const w = walletByWs.get('ws-1')
    expect(w.overagePaidBlocks).toBe(4)
    expect(w.overageOutstandingInvoiceId).toBeNull()
    expect(billing.overageBlockUsd(w.overagePaidBlocks)).toBe(100)
  })

  test('ignores invoices that are not the outstanding one', async () => {
    seedWallet('ws-1', { overageOutstandingInvoiceId: 'in_9', overageOutstandingUsd: 25 })
    expect(await billing.markOverageInvoicePaid('ws-1', 'in_other')).toBe(false)
    expect(walletByWs.get('ws-1').overageOutstandingInvoiceId).toBe('in_9')
  })

  test('voiding releases the pause without advancing trust', async () => {
    seedWallet('ws-1', { overageOutstandingInvoiceId: 'in_9', overageOutstandingUsd: 25, overagePaidBlocks: 2 })
    expect(await billing.releaseOverageInvoice('ws-1', 'in_9')).toBe(true)
    const w = walletByWs.get('ws-1')
    expect(w.overageOutstandingInvoiceId).toBeNull()
    expect(w.overagePaidBlocks).toBe(2)
  })

  test('a partial (cap / final) invoice settles without advancing the trust ladder', async () => {
    seedWallet('ws-1', { overageOutstandingInvoiceId: 'in_p', overageOutstandingUsd: 0.5, overagePaidBlocks: 0 })
    expect(await billing.markOverageInvoicePaid('ws-1', 'in_p')).toBe(true)
    const w = walletByWs.get('ws-1')
    expect(w.overageOutstandingInvoiceId).toBeNull()
    expect(w.overageOutstandingUsd).toBe(0)
    expect(w.overagePaidBlocks).toBe(0)
  })

  test('a cap invoice that happens to equal a full block still counts', async () => {
    seedWallet('ws-1', { overageOutstandingInvoiceId: 'in_f', overageOutstandingUsd: 25, overagePaidBlocks: 0 })
    expect(await billing.markOverageInvoicePaid('ws-1', 'in_f')).toBe(true)
    expect(walletByWs.get('ws-1').overagePaidBlocks).toBe(1)
  })
})

describe('reconcileOutstandingOverage', () => {
  test('settles from Stripe when the invoice was paid, then throttles', async () => {
    seedWallet('ws-rc1', { overageOutstandingInvoiceId: 'in_9', overageOutstandingUsd: 25, overagePaidBlocks: 0 })
    stripeInvoiceRetrieveStatus = 'paid'
    expect(await billing.reconcileOutstandingOverage('ws-rc1', 'in_9')).toBe(true)
    expect(walletByWs.get('ws-rc1').overagePaidBlocks).toBe(1)
    expect(walletByWs.get('ws-rc1').overageOutstandingInvoiceId).toBeNull()
    stripeCalls.length = 0
    expect(await billing.reconcileOutstandingOverage('ws-rc1', 'in_9')).toBe(false)
    expect(stripeCalls.find((c) => c.method === 'invoices.retrieve')).toBeUndefined()
  })

  test('keeps the hold on a void invoice and leaves open invoices paused', async () => {
    seedWallet('ws-rc2', { overageOutstandingInvoiceId: 'in_8', overageOutstandingUsd: 25, overagePaidBlocks: 2 })
    stripeInvoiceRetrieveStatus = 'open'
    expect(await billing.reconcileOutstandingOverage('ws-rc2', 'in_8')).toBe(false)
    expect(walletByWs.get('ws-rc2').overageOutstandingInvoiceId).toBe('in_8')

    // SHO-694: a default no longer lifts the hold — only a super-admin can.
    seedWallet('ws-rc3', { overageOutstandingInvoiceId: 'in_7', overageOutstandingUsd: 25, overagePaidBlocks: 2 })
    stripeInvoiceRetrieveStatus = 'void'
    expect(await billing.reconcileOutstandingOverage('ws-rc3', 'in_7')).toBe(false)
    expect(walletByWs.get('ws-rc3').overageOutstandingInvoiceId).toBe('in_7')
    expect(walletByWs.get('ws-rc3').overagePaidBlocks).toBe(2)
    stripeInvoiceRetrieveStatus = 'open'
  })
})

describe('reportOverageToStripe (deprecated shim)', () => {
  test('delegates to chargeOverageBlocks', async () => {
    seedWallet('ws-1', { overageAccumulatedUsd: 150, overageBilledUsd: 0 })
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' }])
    await billing.reportOverageToStripe('ws-1', 25)
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')).toBeTruthy()
  })
})

// ────────────────────────────────────────────────────────────────────
// syncFromStripe / getUsageEvents / billingAccount helpers
// ────────────────────────────────────────────────────────────────────

describe('syncFromStripe', () => {
  test('creates a new subscription row', async () => {
    const sub = await billing.syncFromStripe({
      stripeSubscriptionId: 'sub_1',
      stripeCustomerId: 'cus_1',
      workspaceId: 'ws-1',
      planId: 'pro',
      seats: 3,
      status: 'active' as any,
      billingInterval: 'monthly' as any,
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(),
    })
    expect(sub.workspaceId).toBe('ws-1')
    expect(sub.seats).toBe(3)
  })

  test('clamps seats to at least 1 and floors fractions', async () => {
    const sub = await billing.syncFromStripe({
      stripeSubscriptionId: 'sub_1',
      stripeCustomerId: 'cus_1',
      workspaceId: 'ws-1',
      planId: 'basic',
      seats: 0 as any,
      status: 'active' as any,
      billingInterval: 'monthly' as any,
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(),
    })
    expect(sub.seats).toBe(1)
  })

  // SHO-687: replacing a *live* row's `stripeSubscriptionId` is how a workspace
  // ended up billed twice, so it needs an explicit `supersedes` naming the
  // subscription the caller has already retired.
  test('updates an existing row by workspaceId, given the supersede', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', stripeSubscriptionId: 'sub_old', planId: 'basic', seats: 1, status: 'active', cancelAtPeriodEnd: false }])
    const sub = await billing.syncFromStripe({
      stripeSubscriptionId: 'sub_new',
      stripeCustomerId: 'cus_1',
      workspaceId: 'ws-1',
      planId: 'pro',
      seats: 2,
      status: 'active' as any,
      billingInterval: 'monthly' as any,
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(),
      cancelAtPeriodEnd: true,
    }, { supersedes: 'sub_old' })
    expect(sub.planId).toBe('pro')
    expect(sub.seats).toBe(2)
    expect(sub.cancelAtPeriodEnd).toBe(true)
  })

  test('refuses to repoint a live row at a different subscription without one', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', stripeSubscriptionId: 'sub_old', planId: 'basic', seats: 1, status: 'active', cancelAtPeriodEnd: false }])
    await expect(billing.syncFromStripe({
      stripeSubscriptionId: 'sub_new',
      stripeCustomerId: 'cus_1',
      workspaceId: 'ws-1',
      planId: 'pro',
      seats: 2,
      status: 'active' as any,
      billingInterval: 'monthly' as any,
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(),
    })).rejects.toThrow(billing.DuplicateSubscriptionError)
    expect(subsByWs.get('ws-1')?.[0]?.stripeSubscriptionId).toBe('sub_old')
  })
})

describe('getUsageEvents', () => {
  test('filters by projectId and memberId, respecting paging', async () => {
    usageEvents.push(
      { id: 'e1', workspaceId: 'ws-1', projectId: 'p1', memberId: 'm1' },
      { id: 'e2', workspaceId: 'ws-1', projectId: 'p2', memberId: 'm1' },
      { id: 'e3', workspaceId: 'ws-1', projectId: 'p1', memberId: 'm2' },
      { id: 'e4', workspaceId: 'ws-2', projectId: 'p1', memberId: 'm1' },
    )
    const all = await billing.getUsageEvents('ws-1')
    expect(all.length).toBe(3)
    const byProject = await billing.getUsageEvents('ws-1', { projectId: 'p1' })
    expect(byProject.length).toBe(2)
    const byMember = await billing.getUsageEvents('ws-1', { memberId: 'm1', limit: 1, offset: 1 })
    expect(byMember.length).toBe(1)
  })
})

describe('billingAccount helpers', () => {
  test('getBillingAccount returns null when missing', async () => {
    expect(await billing.getBillingAccount('ws-1')).toBeNull()
  })

  test('upsertBillingAccount creates then updates', async () => {
    const a = await billing.upsertBillingAccount('ws-1', { stripeCustomerId: 'cus_1', taxId: 'tax_1' })
    expect(a.stripeCustomerId).toBe('cus_1')
    const b = await billing.upsertBillingAccount('ws-1', { stripeCustomerId: 'cus_2' })
    expect(b.stripeCustomerId).toBe('cus_2')
  })
})

describe('countActiveWorkspaceMembers', () => {
  test('counts unique workspace-level (projectId=null) members, min 1', async () => {
    membersByWs.set('ws-1', [
      { userId: 'u1', projectId: null },
      { userId: 'u2', projectId: null },
      { userId: 'u1', projectId: null }, // duplicate userId
    ])
    expect(await billing.countActiveWorkspaceMembers('ws-1')).toBe(2)
  })

  test('returns 1 when there are no members (floor)', async () => {
    expect(await billing.countActiveWorkspaceMembers('ws-empty')).toBe(1)
  })
})

// ────────────────────────────────────────────────────────────────────
// syncSeatsFromMembership
// ────────────────────────────────────────────────────────────────────

describe('syncSeatsFromMembership', () => {
  test('returns no_active_subscription when there is no sub', async () => {
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('no_active_subscription')
  })

  test('returns basic_plan_single_seat for Basic plan', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'basic', seats: 1, stripeSubscriptionId: 'sub_1' }])
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.reason).toBe('basic_plan_single_seat')
  })

  test('when already in sync, just refreshes wallet allocation', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 2, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }, { userId: 'u2', projectId: null }])
    seedWallet('ws-1', { monthlyIncludedUsd: 0 })
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(2)
    expect(walletByWs.get('ws-1').monthlyIncludedUsd).toBe(40)
    expect(stripeCalls.find((c) => c.method === 'subscriptionItems.update')).toBeUndefined()
  })

  test('when key missing, updates local seats only', async () => {
    delete process.env.STRIPE_SECRET_KEY
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }, { userId: 'u2', projectId: null }, { userId: 'u3', projectId: null }])
    seedWallet('ws-1', {})
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(3)
    expect(r.reason).toBe('stripe_unconfigured')
    expect(subsByWs.get('ws-1')![0].seats).toBe(3)
    expect(walletByWs.get('ws-1').monthlyIncludedUsd).toBe(60)
  })

  test('updates Stripe and DB when seat count changed', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }, { userId: 'u2', projectId: null }])
    seedWallet('ws-1', {})
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(2)
    const upd = stripeCalls.find((c) => c.method === 'subscriptionItems.update')!
    expect(upd.args[1].quantity).toBe(2)
    expect(upd.args[1].proration_behavior).toBe('always_invoice')
    expect(subsByWs.get('ws-1')![0].seats).toBe(2)
  })

  test('returns no_seat_item when only the overage metered item exists', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }, { userId: 'u2', projectId: null }])
    seedWallet('ws-1', {})
    stripeSubRetrieveImpl = () => ({
      id: 'sub_1',
      items: { data: [{ id: 'si_meter', price: { id: 'price_overage_metered', recurring: { usage_type: 'metered' } } }] },
    })
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('no_seat_item')
  })

  test('errors are caught and reported', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }, { userId: 'u2', projectId: null }])
    seedWallet('ws-1', {})
    stripeSubRetrieveImpl = () => { throw new Error('stripe down') }
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('error')
  })

  test('clamps desiredStripeSeats to 1 when grant freeSeats exceeds member count', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }])
    grantsByWs.set('ws-1', [{ freeSeats: 5, monthlyIncludedUsd: 0 }])
    seedWallet('ws-1', {})
    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(1)
    // Regression: the wallet's included USD must reflect the seats the
    // workspace is *entitled* to (1 paid + 5 granted free = 6), not just the
    // member count. Previously this clobbered the allocation back to a single
    // seat ($20), silently dropping the granted free seats' included usage.
    expect(walletByWs.get('ws-1').monthlyIncludedUsd).toBe(120)
    expect(walletByWs.get('ws-1').monthlyIncludedAllocationUsd).toBe(120)
  })

  test('does not clobber a grant allocation applied just before sync (prod repro)', async () => {
    // Mirrors prod ticket: a Pro 1-seat personal workspace (1 member) gets a
    // super-admin grant of 5 free seats + $250/mo. `allocateMonthlyIncluded`
    // first sets the wallet to 20×(1+5) + 250 = $370; the follow-up
    // `syncSeatsFromMembership` must NOT overwrite it with 20×1 + 250 = $270.
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1, stripeSubscriptionId: 'sub_1' }])
    membersByWs.set('ws-1', [{ userId: 'u1', projectId: null }])
    grantsByWs.set('ws-1', [{ freeSeats: 5, monthlyIncludedUsd: 250, planId: 'pro' }])

    await billing.allocateMonthlyIncluded('ws-1', 'pro', 1)
    expect(walletByWs.get('ws-1').monthlyIncludedUsd).toBe(370)

    const r = await billing.syncSeatsFromMembership('ws-1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(1)
    expect(walletByWs.get('ws-1').monthlyIncludedUsd).toBe(370)
    expect(walletByWs.get('ws-1').monthlyIncludedAllocationUsd).toBe(370)
  })
})

// ────────────────────────────────────────────────────────────────────
// setUsageBasedPricing
// ────────────────────────────────────────────────────────────────────

describe('setUsageBasedPricing', () => {
  test('creates a wallet when missing, applying overage settings', async () => {
    subsByWs.set('ws-1', [{ id: 's-1', workspaceId: 'ws-1', status: 'active', planId: 'pro', seats: 1 }])
    const w = await billing.setUsageBasedPricing('ws-1', { overageEnabled: true, overageHardLimitUsd: 250 })
    expect(w.overageEnabled).toBe(true)
    expect(w.overageHardLimitUsd).toBe(250)
  })

  test('updates an existing wallet without clobbering monthly USD', async () => {
    seedWallet('ws-1', { monthlyIncludedUsd: 20 })
    const w = await billing.setUsageBasedPricing('ws-1', { overageEnabled: false })
    expect(w.overageEnabled).toBe(false)
    expect(w.overageHardLimitUsd).toBeNull()
    expect(w.monthlyIncludedUsd).toBe(20)
  })
})

// ────────────────────────────────────────────────────────────────────
// SHO-416 — a held signup gets no free allowance
// ────────────────────────────────────────────────────────────────────

describe('SHO-416 signup trust hold', () => {
  const HIGH = { band: 'high', reviewDecision: null, signals: { provider: 'credential' } }

  /** A free-plan wallet with plenty of room — the farm's shape. */
  function seedFreeWithRoom(ws: string) {
    seedWallet(ws, { dailyIncludedUsd: 1, monthlyIncludedUsd: 0 })
  }

  test('checkUsageBalance refuses a held caller even with the whole window free', async () => {
    seedFreeWithRoom('ws-held')
    assessmentsByUser.set('user-held', HIGH)
    usersById.set('user-held', { emailVerified: false })

    const res = await billing.checkUsageBalance('ws-held', 0.001, 'user-held')
    expect(res).toEqual({ ok: false, reason: 'email_verification_required' })
  })

  test('checkUsageBalance refuses a clean caller on a wallet whose owner is held', async () => {
    seedFreeWithRoom('ws-owned')
    membersByWs.set('ws-owned', [
      { id: 'mem-owner', userId: 'user-owner', workspaceId: 'ws-owned', projectId: null, role: 'owner' },
    ])
    assessmentsByUser.set('user-owner', HIGH)
    usersById.set('user-owner', { emailVerified: false })

    const res = await billing.checkUsageBalance('ws-owned', 0.001, 'user-clean')
    expect(res).toEqual({ ok: false, reason: 'email_verification_required' })
  })

  test('consumeUsage refuses a held caller but keeps the spend on record', async () => {
    seedFreeWithRoom('ws-held')
    assessmentsByUser.set('user-held', HIGH)
    usersById.set('user-held', { emailVerified: false })

    const res = await billing.consumeUsage({
      workspaceId: 'ws-held', projectId: null, memberId: 'user-held',
      actionType: 'chat', billedUsd: 0.01,
    })
    expect(res.success).toBe(false)
    expect(res.reason).toBe('email_verification_required')
    expect(res.error).toContain('Verify your email')
    // A refusal charges nothing but must not make real provider spend vanish
    // (SHO-599): one row, real cost, zero billed, counters untouched.
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]).toMatchObject({ source: 'refused', billedUsd: 0, rawUsd: 0.01 })
    expect(usageEvents[0].actionMetadata).toMatchObject({
      refused: true,
      refusalReason: 'email_verification_required',
      attemptedBilledUsd: 0.01,
    })
    expect(walletByWs.get('ws-held').weeklyUsedUsd ?? 0).toBe(0)
  })

  test('a verified-but-still-clustered account is refused with account_review_required', async () => {
    seedFreeWithRoom('ws-held')
    assessmentsByUser.set('user-held', HIGH)
    usersById.set('user-held', { emailVerified: true })

    const res = await billing.consumeUsage({
      workspaceId: 'ws-held', projectId: null, memberId: 'user-held',
      actionType: 'chat', billedUsd: 0.01,
    })
    expect(res.success).toBe(false)
    expect(res.reason).toBe('account_review_required')
  })

  test('a paid tier is never held', async () => {
    seedWallet('ws-paid')
    subsByWs.set('ws-paid', [
      { id: 's-paid', workspaceId: 'ws-paid', status: 'active', planId: 'pro', seats: 1, stripeCustomerId: 'cus_1' },
    ])
    assessmentsByUser.set('user-held', HIGH)
    usersById.set('user-held', { emailVerified: false })

    expect((await billing.checkUsageBalance('ws-paid', 0.001, 'user-held')).ok).toBe(true)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-paid', projectId: null, memberId: 'user-held',
      actionType: 'chat', billedUsd: 0.01,
    })
    expect(res.success).toBe(true)
  })

  test('a low-band account keeps its free allowance', async () => {
    seedFreeWithRoom('ws-low')
    assessmentsByUser.set('user-low', { band: 'low', reviewDecision: null, signals: { provider: 'credential' } })
    usersById.set('user-low', { emailVerified: false })

    expect((await billing.checkUsageBalance('ws-low', 0.001, 'user-low')).ok).toBe(true)
    const res = await billing.consumeUsage({
      workspaceId: 'ws-low', projectId: null, memberId: 'user-low',
      actionType: 'chat', billedUsd: 0.01,
    })
    expect(res.success).toBe(true)
  })

  test('an admin approval releases the hold', async () => {
    seedFreeWithRoom('ws-held')
    assessmentsByUser.set('user-held', { ...HIGH, reviewDecision: 'approved' })
    usersById.set('user-held', { emailVerified: false })

    expect((await billing.checkUsageBalance('ws-held', 0.001, 'user-held')).ok).toBe(true)
  })
})
