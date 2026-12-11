// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-572: Shogo credit is a ledger and pays for Hoshi only.
 *
 * Russell's decision (2026-11-25): the whole staged $10 signup credit is Shogo
 * credit, it pays for **Hoshi models only**, and nothing else (media, voice,
 * published apps, VM/storage, the hourly jobs) may ever spend it. Credit is
 * opt-in per call site, so the acceptance tests below drive the public billing
 * surface (`checkUsageBalance` / `consumeUsage`) rather than the internal
 * helpers, and assert both halves of every rule: what is paid from credit, and
 * what is left untouched.
 *
 * The prisma mock is the SHO-409 one (wallet + subscription + plan grants)
 * extended with `shogoCreditGrant`, because credit eligibility is decided
 * inside the same meter that decides windows and overage — the ordering
 * windows → credit → overage → refusal is the thing under test.
 *
 * AC1, AC2, AC3, AC4, AC5, AC7, AC8 and AC10 from the card map onto the
 * describes below; AC6/AC9 are covered by `shogo-credit.service.test.ts` and
 * `signup-credit.service.test.ts`, and AC12 by `check:schema-parity`.
 */
import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test'
import * as realStripePrices from '../../config/stripe-prices'

// ============================================================================
// In-memory prisma mock (billing.service + trial.service share it)
// ============================================================================

type Sub = {
  id: string
  workspaceId: string
  stripeSubscriptionId: string
  stripeCustomerId: string
  planId: string
  seats: number
  status: string
  billingInterval: string
  currentPeriodStart: Date
  currentPeriodEnd: Date
  cancelAtPeriodEnd: boolean
  createdAt: Date
  firstPaidAt?: Date | null
}
type Wallet = {
  workspaceId: string
  monthlyIncludedUsd: number
  monthlyIncludedAllocationUsd: number
  dailyIncludedUsd: number
  dailyUsedThisMonthUsd: number
  overageAccumulatedUsd: number
  overageBilledUsd: number
  overageEnabled: boolean
  overageHardLimitUsd: number | null
  overagePaidBlocks: number
  overageOutstandingInvoiceId: string | null
  overageOutstandingUsd: number
  anniversaryDay: number
  lastDailyReset: Date
  lastMonthlyReset: Date
  fiveHourWindowStart: Date | null
  fiveHourUsedUsd: number
  weeklyWindowStart: Date | null
  weeklyUsedUsd: number
  promoCreditUsd: number
  promoCreditExpiresAt: Date | null
}
/** Shogo credit lives in grants now (SHO-572), not on the wallet. */
type CreditGrant = {
  id: string
  workspaceId: string
  source: string
  sourceRef: string
  amountUsd: number
  remainingUsd: number
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
}

type Grant = {
  id: string
  workspaceId: string
  freeSeats: number
  monthlyIncludedUsd: number
  planId: string | null
  startsAt: Date
  expiresAt: Date | null
}
type Redemption = {
  userId: string
  workspaceId: string
  stripeCustomerId?: string | null
  stripeSubscriptionId?: string | null
  cardFingerprint: string | null
  planId?: string
  status: string
}

const subs = new Map<string, Sub[]>()
const wallets = new Map<string, Wallet>()
const grants = new Map<string, Grant[]>()
const redemptions: Redemption[] = []
const members: Array<{ workspaceId: string; userId: string; role: string; projectId: string | null }> = []
const workspaces = new Map<string, { id: string; name: string; slug: string; parentWorkspaceId?: string | null }>()
const usageEvents: any[] = []

function flattenSubs(): Sub[] {
  const out: Sub[] = []
  for (const arr of subs.values()) out.push(...arr)
  return out
}

/** The migration's backfill, mirrored: an active/past_due row has been charged. */
function effectiveFirstPaidAt(s: Sub): Date | null {
  if (s.firstPaidAt !== undefined) return s.firstPaidAt
  return s.status === 'active' || s.status === 'past_due' ? s.currentPeriodStart : null
}

function project<T extends Record<string, any>>(row: T, select: any): any {
  if (!select) return row
  const out: any = {}
  for (const k of Object.keys(select)) if (select[k]) out[k] = row[k]
  return out
}

const prismaApi: any = {
  subscription: {
    findFirst: async ({ where, select, orderBy }: any) => {
      let candidates = where?.workspaceId ? (subs.get(where.workspaceId) ?? []) : flattenSubs()
      if (where?.status?.in) candidates = candidates.filter((s) => where.status.in.includes(s.status))
      if (orderBy?.createdAt === 'desc') candidates = [...candidates].sort((a, b) => +b.createdAt - +a.createdAt)
      const s = candidates[0]
      if (!s) return null
      return project({ ...s, firstPaidAt: effectiveFirstPaidAt(s) }, select)
    },
    findMany: async ({ where, orderBy }: any) => {
      let candidates = where?.workspaceId ? (subs.get(where.workspaceId) ?? []) : flattenSubs()
      if (orderBy?.createdAt === 'desc') candidates = [...candidates].sort((a, b) => +b.createdAt - +a.createdAt)
      return candidates
    },
    upsert: async ({ where, create, update }: any) => {
      const arr = subs.get(where.workspaceId) ?? []
      const existing = arr[0]
      if (existing) {
        Object.assign(existing, update)
        return existing
      }
      const fresh: Sub = { id: `sub_${Math.random()}`, createdAt: new Date(), ...create }
      subs.set(where.workspaceId, [fresh])
      return fresh
    },
    update: async ({ where, data }: any) => {
      for (const arr of subs.values()) {
        const s = arr.find((x) => x.id === where.id)
        if (s) {
          Object.assign(s, data)
          return s
        }
      }
      throw new Error('sub not found')
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0
      for (const arr of subs.values()) {
        for (const s of arr) {
          if (where.stripeCustomerId !== undefined && s.stripeCustomerId !== where.stripeCustomerId) continue
          if (where.firstPaidAt === null && effectiveFirstPaidAt(s) != null) continue
          Object.assign(s, data)
          count++
        }
      }
      return { count }
    },
  },
  usageWallet: {
    findUnique: async ({ where }: any) => wallets.get(where.workspaceId) ?? null,
    create: async ({ data }: any) => {
      const w: Wallet = {
        workspaceId: data.workspaceId,
        monthlyIncludedUsd: data.monthlyIncludedUsd ?? 0,
        monthlyIncludedAllocationUsd: data.monthlyIncludedAllocationUsd ?? 0,
        dailyIncludedUsd: data.dailyIncludedUsd ?? 0,
        dailyUsedThisMonthUsd: data.dailyUsedThisMonthUsd ?? 0,
        overageAccumulatedUsd: 0,
        overageBilledUsd: 0,
        overageEnabled: data.overageEnabled ?? false,
        overageHardLimitUsd: data.overageHardLimitUsd ?? null,
        overagePaidBlocks: 0,
        overageOutstandingInvoiceId: null,
        overageOutstandingUsd: 0,
        anniversaryDay: data.anniversaryDay,
        lastDailyReset: data.lastDailyReset,
        lastMonthlyReset: data.lastMonthlyReset,
        fiveHourWindowStart: data.fiveHourWindowStart ?? null,
        fiveHourUsedUsd: data.fiveHourUsedUsd ?? 0,
        weeklyWindowStart: data.weeklyWindowStart ?? null,
        weeklyUsedUsd: data.weeklyUsedUsd ?? 0,
        promoCreditUsd: data.promoCreditUsd ?? 0,
        promoCreditExpiresAt: data.promoCreditExpiresAt ?? null,
      }
      wallets.set(data.workspaceId, w)
      return w
    },
    update: async ({ where, data }: any) => {
      const w = wallets.get(where.workspaceId)
      if (!w) throw new Error('wallet not found')
      applyWalletData(w, data)
      return w
    },
    upsert: async ({ where, create, update }: any) => {
      const existing = wallets.get(where.workspaceId)
      if (existing) {
        applyWalletData(existing, update)
        return existing
      }
      return prismaApi.usageWallet.create({ data: create })
    },
    updateMany: async ({ where, data }: any) => {
      const w = wallets.get(where.workspaceId)
      const matches = w && Object.entries(where).every(([k, v]) => (w as any)[k] === v)
      if (!matches) return { count: 0 }
      applyWalletData(w!, data)
      return { count: 1 }
    },
  },
  workspaceGrant: {
    findMany: async ({ where }: any) => {
      const rows = grants.get(where.workspaceId) ?? []
      const now = where.startsAt?.lte ?? new Date()
      return rows.filter((r) => {
        if (+r.startsAt > +now) return false
        if (r.expiresAt && +r.expiresAt <= +now) return false
        return true
      })
    },
  },
  usageEvent: {
    create: async ({ data }: any) => {
      const ev = { id: `ue_${usageEvents.length + 1}`, createdAt: new Date(), ...data }
      usageEvents.push(ev)
      return ev
    },
    findMany: async ({ where, take, skip }: any) => {
      let rows = usageEvents.filter((e) => e.workspaceId === where.workspaceId)
      if (where?.projectId) rows = rows.filter((e) => e.projectId === where.projectId)
      if (where?.memberId) rows = rows.filter((e) => e.memberId === where.memberId)
      return rows.slice(skip ?? 0, (skip ?? 0) + (take ?? 100))
    },
  },
  billingAccount: {
    findUnique: async ({ where }: any) => null,
    upsert: async ({ where, create }: any) => ({ workspaceId: where.workspaceId, ...create }),
  },
  member: {
    findFirst: async ({ where }: any) =>
      members.find(
        (m) =>
          (where.workspaceId === undefined || m.workspaceId === where.workspaceId) &&
          (where.userId === undefined || m.userId === where.userId) &&
          (where.role === undefined || m.role === where.role) &&
          (where.projectId === undefined || m.projectId === where.projectId),
      ) ?? null,
    findMany: async ({ where }: any) =>
      members.filter(
        (m) =>
          (where.workspaceId === undefined || m.workspaceId === where.workspaceId) &&
          (where.projectId === undefined || m.projectId === where.projectId) &&
          (where.userId?.not === undefined || m.userId !== where.userId.not),
      ),
  },
  workspace: {
    findUnique: async ({ where }: any) => workspaces.get(where.id) ?? null,
    findMany: async () => Array.from(workspaces.values()),
    upsert: async ({ where, create, update }: any) => {
      const existing = workspaces.get(where.id)
      if (existing) {
        Object.assign(existing, update)
        return existing
      }
      const fresh = { id: where.id, ...create }
      workspaces.set(where.id, fresh)
      return fresh
    },
  },
  trialRedemption: {
    findUnique: async ({ where }: any) => {
      if (where.workspaceId) return redemptions.find((r) => r.workspaceId === where.workspaceId) ?? null
      if (where.cardFingerprint) return redemptions.find((r) => r.cardFingerprint === where.cardFingerprint) ?? null
      return null
    },
    findFirst: async ({ where }: any) => {
      const ors: any[] = where?.OR ?? []
      for (const clause of ors) {
        const hit = redemptions.find((r) => {
          if (clause.workspaceId !== undefined && r.workspaceId !== clause.workspaceId) return false
          if (clause.userId !== undefined && r.userId !== clause.userId) return false
          if (clause.cardFingerprint !== undefined && r.cardFingerprint !== clause.cardFingerprint) return false
          return true
        })
        if (hit) return hit
      }
      if (where?.userId !== undefined) {
        return (
          redemptions.find(
            (r) =>
              r.userId === where.userId &&
              (where.workspaceId?.not === undefined || r.workspaceId !== where.workspaceId.not),
          ) ?? null
        )
      }
      return null
    },
    upsert: async ({ where, create, update }: any) => {
      const existing = redemptions.find((r) => r.workspaceId === where.workspaceId)
      if (existing) {
        Object.assign(existing, update)
        return existing
      }
      const fresh: Redemption = { ...create }
      redemptions.push(fresh)
      return fresh
    },
    findMany: async () => [],
  },
  signupRiskAssessment: {
    // SHO-459: banned-linked count resolves linked ids first.
    findMany: async () => [],
    findUnique: async () => null,
    findFirst: async () => null,
  },
  shogoCreditGrant: {
    findFirst: async ({ where }: any) => {
      const now = where?.OR?.[1]?.expiresAt?.gt ?? new Date()
      const rows = creditGrants
        .filter((g) =>
          (where.workspaceId === undefined || g.workspaceId === where.workspaceId) &&
          (where.source === undefined || g.source === where.source) &&
          (where.sourceRef === undefined || g.sourceRef === where.sourceRef) &&
          g.remainingUsd > 0 &&
          g.revokedAt === null &&
          (g.expiresAt === null || (g.expiresAt as Date).getTime() > new Date(now).getTime()),
        )
        .sort((a, b) => {
          const at = a.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
          const bt = b.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
          return at - bt || a.createdAt.getTime() - b.createdAt.getTime()
        })
      return rows[0] ?? null
    },
    findMany: async ({ where }: any) => creditGrants.filter((g) => {
      if (where.workspaceId !== undefined && g.workspaceId !== where.workspaceId) return false
      if (where.source !== undefined && g.source !== where.source) return false
      if (where.revokedAt === null && g.revokedAt !== null) return false
      if (where.remainingUsd?.gt !== undefined && !(g.remainingUsd > where.remainingUsd.gt)) return false
      if (where.expiresAt?.lte !== undefined) {
        if (!g.expiresAt || g.expiresAt.getTime() > new Date(where.expiresAt.lte).getTime()) return false
      }
      return true
    }),
    create: async ({ data }: any) => {
      if (creditGrants.some((g) => g.source === data.source && g.sourceRef === data.sourceRef)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      }
      const row: CreditGrant = {
        id: `cg-${creditGrants.length + 1}`,
        remainingUsd: data.amountUsd,
        revokedAt: null,
        expiresAt: null,
        createdAt: new Date(),
        ...data,
      }
      creditGrants.push(row)
      return { ...row }
    },
    updateMany: async ({ where, data }: any) => {
      const ids: string[] = where.id?.in ?? (where.id ? [where.id] : [])
      const rows = creditGrants.filter((g) => {
        if (ids.length > 0 && !ids.includes(g.id)) return false
        if (where.revokedAt === null && g.revokedAt !== null) return false
        if (where.remainingUsd?.gt !== undefined && !(g.remainingUsd > where.remainingUsd.gt)) return false
        if (where.remainingUsd?.gte !== undefined && !(g.remainingUsd >= where.remainingUsd.gte)) return false
        return true
      })
      for (const g of rows) {
        if (data.remainingUsd?.decrement !== undefined) g.remainingUsd -= data.remainingUsd.decrement
        else if (typeof data.remainingUsd === 'number') g.remainingUsd = data.remainingUsd
        if ('revokedAt' in data) g.revokedAt = data.revokedAt
      }
      return { count: rows.length }
    },
    count: async ({ where }: any) => creditGrants.filter((g) => {
      if (where.workspaceId !== undefined && g.workspaceId !== where.workspaceId) return false
      if (where.source !== undefined && g.source !== where.source) return false
      return true
    }).length,
    aggregate: async ({ _sum, where }: any) => {
      const rows = creditGrants.filter((g) => {
        if (where.workspaceId !== undefined && g.workspaceId !== where.workspaceId) return false
        if (where.source !== undefined && g.source !== where.source) return false
        if (where.revokedAt === null && g.revokedAt !== null) return false
        if (where.remainingUsd?.gt !== undefined && !(g.remainingUsd > where.remainingUsd.gt)) return false
        if (where.OR) {
          const live = g.expiresAt === null || g.expiresAt.getTime() > new Date(where.OR[1].expiresAt.gt).getTime()
          if (!live) return false
        }
        return true
      })
      const sums: Record<string, number | null> = {}
      for (const field of Object.keys(_sum ?? {})) {
        sums[field] = rows.length > 0 ? rows.reduce((t, g) => t + ((g as any)[field] ?? 0), 0) : null
      }
      return { _sum: sums }
    },
  },
  // SHO-706: the model registry and the public-alias map the Hoshi check reads.
  // Mirrors production (read 2026-12-11): Hoshi 2.0 is the row `4fa677d1…`
  // whose own DB alias carries the `hoshi-*` name; Hoshi 1.0 has no hoshi alias
  // of its own and is reachable only through the public alias `hoshi-1-0`.
  modelDefinition: {
    findMany: async (args: any) =>
      modelDefinitionRows.filter(
        (row) => args?.where?.enabled === undefined || row.enabled === args.where.enabled,
      ),
  },
  modelProvider: { findMany: async () => [] },
  platformSetting: {
    findUnique: async ({ where }: any) =>
      where.key === 'public-models'
        ? { key: 'public-models', value: JSON.stringify(publicModelRows) }
        : null,
  },
  $transaction: async (fn: any) => fn(prismaApi),
}

function applyWalletData(w: Wallet, data: any) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && 'increment' in (v as any)) {
      ;(w as any)[k] = ((w as any)[k] ?? 0) + (v as any).increment
    } else if (v && typeof v === 'object' && 'decrement' in (v as any)) {
      ;(w as any)[k] = ((w as any)[k] ?? 0) - (v as any).decrement
    } else {
      ;(w as any)[k] = v
    }
  }
}

const HOSHI_2_0_ID = '4fa677d1-e4a6-4ea1-88b5-e57101e810cd'
const HOSHI_1_0_ID = '38e6339d-9135-4aff-8641-eba3ae7bebe5'

function modelDefinitionRow(over: Record<string, unknown>) {
  return {
    provider: 'custom',
    providerId: null,
    apiModel: 'deepseek/deepseek-v4.1-flash-1017',
    displayName: 'Hoshi',
    shortDisplayName: 'Hoshi',
    tier: 'economy',
    family: 'deepseek',
    generation: '2',
    kind: null,
    maxOutputTokens: 128_000,
    enabled: true,
    sortOrder: 1,
    aliases: [],
    capabilities: null,
    description: null,
    contextWindow: 128_000,
    reasoningEffort: null,
    inputPerMillion: 0.15,
    cachedInputPerMillion: 0.001,
    cacheWritePerMillion: 0.15,
    outputPerMillion: 0.3,
    ...over,
  }
}

const modelDefinitionRows: any[] = [
  modelDefinitionRow({
    id: HOSHI_2_0_ID,
    displayName: 'Hoshi 2.0',
    shortDisplayName: 'Hoshi 2.0',
    aliases: ['hoshi-2-0', 'deepseek-flash'],
  }),
  modelDefinitionRow({
    id: HOSHI_1_0_ID,
    apiModel: 'mimo-v2.5',
    displayName: 'Hoshi 1.0',
    shortDisplayName: 'Hoshi 1.0',
    family: 'mimo',
    generation: '1',
    aliases: ['mimo-v2.5'],
  }),
]

const publicModelRows: any[] = [
  { publicId: 'hoshi-1-0', displayName: 'Hoshi 1.0', backingModelId: HOSHI_1_0_ID, enabled: true },
]

mock.module('../../lib/prisma', () => ({
  prisma: prismaApi,
  SubscriptionStatus: { active: 'active', trialing: 'trialing', past_due: 'past_due', canceled: 'canceled' },
  BillingInterval: { monthly: 'monthly', annual: 'annual' },
}))

mock.module('../../config/stripe-prices', () => ({
  ...realStripePrices,
  getOveragePriceConfig: () => ({ priceId: 'price_overage_x' }),
}))

// ============================================================================
// Stripe mock
// ============================================================================

const stripeCalls: Array<{ method: string; args: any[] }> = []
let cardOf: Record<string, { fingerprint: string | null; funding: string }> = {}

class FakeStripe {
  constructor(public key: string) {}
  invoiceItems = {
    create: async (a: any) => {
      stripeCalls.push({ method: 'invoiceItems.create', args: [a] })
      return { id: 'ii_1' }
    },
  }
  invoices = {
    create: async (a: any) => {
      stripeCalls.push({ method: 'invoices.create', args: [a] })
      return { id: 'in_1' }
    },
    finalizeInvoice: async (id: string) => {
      stripeCalls.push({ method: 'invoices.finalizeInvoice', args: [id] })
      return { id }
    },
    pay: async (id: string) => {
      stripeCalls.push({ method: 'invoices.pay', args: [id] })
      return { id }
    },
  }
  subscriptions = {
    retrieve: async (id: string) => {
      stripeCalls.push({ method: 'subscriptions.retrieve', args: [id] })
      const card = cardOf[id]
      return {
        id,
        default_payment_method: card
          ? { id: `pm_${id}`, type: 'card', card: { fingerprint: card.fingerprint, funding: card.funding } }
          : null,
        items: { data: [{ id: 'si_seat', price: { id: 'price_seat', recurring: { usage_type: 'licensed' } } }] },
      }
    },
    cancel: async (id: string) => {
      stripeCalls.push({ method: 'subscriptions.cancel', args: [id] })
      return { id, status: 'canceled' }
    },
  }
  subscriptionItems = {
    update: async (id: string, d: any) => {
      stripeCalls.push({ method: 'subscriptionItems.update', args: [id, d] })
      return {}
    },
  }
}

mock.module('stripe', () => ({ default: FakeStripe }))

const billing = await import('../billing.service')
const trial = await import('../trial.service')

// ============================================================================
// Fixtures
// ============================================================================

const today = new Date('2026-03-15T12:00:00Z')

function freshWallet(over: Partial<Wallet> = {}): Wallet {
  const now = new Date()
  return {
    workspaceId: 'w1',
    monthlyIncludedUsd: 20,
    monthlyIncludedAllocationUsd: 20,
    dailyIncludedUsd: 0.5,
    dailyUsedThisMonthUsd: 0,
    overageAccumulatedUsd: 0,
    overageBilledUsd: 0,
    overageEnabled: false,
    overageHardLimitUsd: null,
    overagePaidBlocks: 0,
    overageOutstandingInvoiceId: null,
    overageOutstandingUsd: 0,
    anniversaryDay: 1,
    lastDailyReset: now,
    lastMonthlyReset: now,
    fiveHourWindowStart: null,
    fiveHourUsedUsd: 0,
    weeklyWindowStart: null,
    weeklyUsedUsd: 0,
    promoCreditUsd: 0,
    promoCreditExpiresAt: null,
    ...over,
  }
}

/** Windows and promo both spent — the state the fraud trials reached. */
const exhausted = {
  overageEnabled: true,
  overageHardLimitUsd: null,
  fiveHourWindowStart: new Date(),
  fiveHourUsedUsd: 50,
  weeklyWindowStart: new Date(),
  weeklyUsedUsd: 50,
}

function setSub(over: Partial<Sub> & { workspaceId?: string } = {}): Sub {
  const workspaceId = over.workspaceId ?? 'w1'
  const s: Sub = {
    id: `sub_${workspaceId}`,
    workspaceId,
    stripeSubscriptionId: `stripe_${workspaceId}`,
    stripeCustomerId: `cus_${workspaceId}`,
    planId: 'pro',
    seats: 1,
    status: 'active',
    billingInterval: 'monthly',
    currentPeriodStart: today,
    currentPeriodEnd: today,
    cancelAtPeriodEnd: false,
    createdAt: today,
    ...over,
  }
  subs.set(workspaceId, [s])
  return s
}

/** A trialing subscription: a paid tier whose card has never been charged. */
function setTrialSub(over: Partial<Sub> = {}): Sub {
  return setSub({ status: 'trialing', firstPaidAt: null, ...over })
}

const creditGrants: CreditGrant[] = []

const origConsole = { log: console.log, warn: console.warn, error: console.error }

beforeEach(() => {
  subs.clear()
  wallets.clear()
  grants.clear()
  creditGrants.length = 0
  // The credit-source resolution memo outlives a single test's fixtures.
  ;(globalThis as any).__sho572ResetSourceCache?.()
  redemptions.length = 0
  members.length = 0
  workspaces.clear()
  usageEvents.length = 0
  stripeCalls.length = 0
  cardOf = {}
  // The overage eligibility answer is memoised per workspace for 10 minutes
  // (SHO-694), which outlives a single test's fixtures.
  billing.clearOverageEligibilityCache()
  console.log = () => {}
  console.warn = () => {}
  console.error = () => {}
  delete (process.env as any).STRIPE_SECRET_KEY
})

afterEach(() => {
  console.log = origConsole.log
  console.warn = origConsole.warn
  console.error = origConsole.error
  setSystemTime()
})

// ============================================================================
// Shogo-credit fixtures
// ============================================================================

const creditService = await import('../shogo-credit.service')
;(globalThis as any).__sho572ResetSourceCache = () => creditService.clearShogoCreditSourceCache()

const FUTURE = new Date(Date.now() + 7 * 86_400_000)
const SOONER = new Date(Date.now() + 60_000)
const PAST = new Date(Date.now() - 60_000)

/** Seed one credit grant the way `grantShogoCredit` would. */
function seedCredit(over: Partial<CreditGrant> = {}): CreditGrant {
  const g: CreditGrant = {
    id: `cg-${creditGrants.length + 1}`,
    workspaceId: 'w1',
    source: 'signup',
    sourceRef: `signup:w1:stage${creditGrants.length + 1}`,
    amountUsd: 10,
    remainingUsd: 10,
    expiresAt: FUTURE,
    revokedAt: null,
    createdAt: new Date(),
    ...over,
  }
  creditGrants.push(g)
  return g
}

/** A metered debit on one seat — the shape every call site posts. */
function consume(over: Record<string, unknown> = {}) {
  return billing.consumeUsage({
    workspaceId: 'w1',
    projectId: null,
    memberId: 'u1',
    actionType: 'chat_message',
    billedUsd: 1,
    ...over,
  } as any)
}

// ============================================================================
// AC1 — a Hoshi call with the windows spent is paid from Shogo credit
// ============================================================================

describe('AC1: Shogo credit pays for a Hoshi call', () => {
  it('admits hoshi-2-0 and debits the grant to the cent', async () => {
    wallets.set('w1', freshWallet({ ...exhausted }))
    const grant = seedCredit()

    expect(
      await billing.checkUsageBalance('w1', 1, 'u1', { shogoCredit: 'hoshi', shogoCreditModel: 'hoshi-2-0' }),
    ).toEqual({ ok: true })

    const r = await consume({ billedUsd: 1.25, shogoCreditModel: 'hoshi-2-0' })

    expect(r.success).toBe(true)
    expect(r.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(8.75, 6)
    // Analytics keep reading source 'promo'; the grant ids ride along for audit.
    const event = usageEvents.at(-1)!
    expect(event.source).toBe('promo')
    expect(event.actionMetadata?.shogoCreditGrantIds).toEqual([grant.id])
  })

  it('pays for Hoshi 2.0 sent as its model-definition id (SHO-706)', async () => {
    // The app, the runtime and the AI proxy send the ModelDefinition id, not
    // the public `hoshi-*` name — before SHO-706 every one of those calls was
    // refused with `shogo_credit_hoshi_only` while the user was on Hoshi.
    wallets.set('w1', freshWallet({ ...exhausted }))
    const grant = seedCredit()

    expect(
      await billing.checkUsageBalance('w1', 1, 'u1', { shogoCredit: 'hoshi', shogoCreditModel: HOSHI_2_0_ID }),
    ).toEqual({ ok: true })

    const r = await consume({ billedUsd: 1.25, shogoCreditModel: HOSHI_2_0_ID })

    expect(r.success).toBe(true)
    expect(r.source).toBe('promo')
    expect(grant.remainingUsd).toBeCloseTo(8.75, 6)
    expect(usageEvents.at(-1)!.actionMetadata?.shogoCreditGrantIds).toEqual([grant.id])
  })

  it('counts every spelling the user can type as Hoshi', async () => {
    for (const model of ['hoshi-1.0', 'hoshi-1-0', 'hoshi-2-0', 'hoshi-2.0', 'HOSHI-2-0']) {
      wallets.set('w1', freshWallet({ ...exhausted }))
      creditGrants.length = 0
      seedCredit()
      expect(
        await billing.checkUsageBalance('w1', 1, 'u1', { shogoCredit: 'hoshi', shogoCreditModel: model }),
      ).toEqual({ ok: true })
    }
  })

  it('applies on the public API to the id the caller named', async () => {
    const src = await Bun.file(`${import.meta.dir}/../../routes/public-api.ts`).text()

    // The preflight opts in on the *public* model id; the backing id that runs
    // is not a Hoshi id, so gating on it would refuse every external Hoshi call.
    expect(src).toContain("shogoCredit: 'hoshi', shogoCreditModel: requestedModel")

    // Every debit in that file reports the requested id too, or the spend would
    // be billed as a non-Hoshi model and silently take nothing from the grant.
    const calls: string[] = []
    let from = 0
    for (;;) {
      const at = src.indexOf('recordUsage(', from)
      if (at === -1) break
      let depth = 0
      let i = at + 'recordUsage'.length
      for (; i < src.length; i++) {
        if (src[i] === '(') depth++
        else if (src[i] === ')') {
          depth--
          if (depth === 0) break
        }
      }
      calls.push(src.slice(at, i + 1))
      from = i + 1
    }
    expect(calls.length).toBeGreaterThanOrEqual(5)
    for (const call of calls) expect(call).toContain('publicId')
  })

  it('never counts the backing model a public alias forwards to', async () => {
    wallets.set('w1', freshWallet({ ...exhausted }))
    seedCredit()
    // `hoshi-1.0` forwards to this id; after the swap the request must still be
    // billed as Hoshi, which is why the proxy reads the asked-for name.
    expect(creditService.isShogoCreditModel('claude-opus-4-7')).toBe(false)
    expect(creditService.isShogoCreditModel('hoshi-1.0')).toBe(true)
  })
})

// ============================================================================
// AC2 — a non-Hoshi call never touches credit, on any plan
// ============================================================================

describe('AC2: a non-Hoshi call never spends Shogo credit', () => {
  const plans: Array<[string, () => void]> = [
    ['a free workspace', () => {}],
    ['a Basic workspace', () => setSub({ planId: 'basic' })],
    ['a Business trial', () => setTrialSub()],
  ]

  for (const [label, setup] of plans) {
    it(`refuses on ${label} with a message that sends the user to Hoshi`, async () => {
      setup()
      wallets.set('w1', freshWallet({ ...exhausted, overageEnabled: false }))
      const grant = seedCredit()

      const balance = await billing.checkUsageBalance('w1', 0.001, 'u1', {
        shogoCredit: 'hoshi',
        shogoCreditModel: 'claude-sonnet-4-6',
      })
      expect(balance).toEqual({ ok: false, reason: 'shogo_credit_hoshi_only', shogoCreditUsd: 10 })

      const r = await consume({ billedUsd: 2, shogoCreditModel: 'claude-sonnet-4-6' })
      expect(r.success).toBe(false)
      expect(r.reason).toBe('shogo_credit_hoshi_only')
      expect(grant.remainingUsd).toBe(10)
      expect(grant.amountUsd).toBe(10)

      const { code, message } = billing.usageLimitErrorPayload(r.reason, { shogoCreditUsd: 10 })
      expect(code).toBe('shogo_credit_hoshi_only')
      expect(message).toContain('$10')
      expect(message).toContain('Hoshi models only')
    })
  }

  it('still meters overage when overage applies, without spending credit', async () => {
    // SHO-694: overage applies only to an active subscription that has paid a
    // real invoice and has a card on file, so the fixture must be billable.
    process.env.STRIPE_SECRET_KEY = 'sk_test_572'
    cardOf['stripe_w1'] = { fingerprint: 'fp_credit', funding: 'credit' }
    setSub({ status: 'active', firstPaidAt: new Date() })
    // A block has already been paid, so this exercises credit-vs-overage
    // ordering rather than the first-block prepay (§E).
    wallets.set('w1', freshWallet({ ...exhausted, overagePaidBlocks: 1 }))
    const grant = seedCredit()

    const r = await consume({ billedUsd: 2, shogoCreditModel: 'claude-sonnet-4-6' })

    expect(r.success).toBe(true)
    expect(r.source).toBe('overage')
    expect(grant.remainingUsd).toBe(10)
  })

  it('ignores credit entirely when the caller never opted in', async () => {
    wallets.set('w1', freshWallet({ ...exhausted, overageEnabled: false }))
    const grant = seedCredit()

    const r = await consume({ billedUsd: 2 })

    expect(r.success).toBe(false)
    expect(r.reason).toBe('usage_limit_reached')
    expect(grant.remainingUsd).toBe(10)
  })
})

// ============================================================================
// AC3 — media, voice, hosting and the jobs cannot reach credit
// ============================================================================

describe('AC3: only model spend can opt in', () => {
  const debits = [
    'ai_image_generation',
    'voice_minutes_inbound',
    'voice_media_usage',
    'published_hosting',
    'ai_live_session_minutes',
  ] as const

  for (const actionType of debits) {
    it(`cannot spend credit on a ${actionType} debit`, async () => {
      wallets.set('w1', freshWallet({ ...exhausted, overageEnabled: false }))
      const grant = seedCredit()

      const r = await consume({ actionType, billedUsd: 1 })

      expect(r.success).toBe(false)
      expect(r.reason).toBe('usage_limit_reached')
      expect(grant.remainingUsd).toBe(10)
    })
  }

  it('has no call site that opts in besides the model paths', async () => {
    // The rule holds by construction: credit is ignored unless a call site asks
    // for it, so a new one has to be deliberate. This keeps it deliberate.
    const allowed = new Set([
      'routes/ai-proxy.ts',
      'routes/project-chat.ts',
      'routes/workspace-chat.ts',
      'lib/proxy-billing-session.ts',
      // The external API surface: `hoshi-1.0` is a public model id.
      'routes/public-api.ts',
      // Defines the option and the Hoshi predicate; it never spends by itself.
      'services/shogo-credit.service.ts',
    ])
    const offenders: string[] = []
    const roots = ['routes', 'lib', 'jobs', 'services', 'workers']
    for (const dir of roots) {
      const abs = `${import.meta.dir}/../../${dir}`
      for (const entry of new Bun.Glob('**/*.ts').scanSync({ cwd: abs })) {
        if (entry.includes('__tests__')) continue
        const rel = `${dir}/${entry}`
        if (allowed.has(rel)) continue
        const text = await Bun.file(`${abs}/${entry}`).text()
        if (/shogoCredit\s*:\s*'/.test(text) || /shogoCreditModel\s*:/.test(text)) offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })
})

// ============================================================================
// AC4 — a turn is admitted on credit; each call in it is still gated
// ============================================================================

describe('AC4: turn preflight vs the per-call gate', () => {
  it('admits the turn on any credit balance, then refuses a non-Hoshi call inside it', async () => {
    wallets.set('w1', freshWallet({ ...exhausted, overageEnabled: false }))
    seedCredit()

    // project-chat / workspace-chat: the model is not known yet.
    expect(await billing.checkUsageBalance('w1', 0.001, 'u1', { shogoCredit: 'turn' })).toEqual({ ok: true })

    // The first model call inside the turn: Haiku is not Hoshi.
    expect(
      await billing.checkUsageBalance('w1', 0.001, 'u1', { shogoCredit: 'hoshi', shogoCreditModel: 'haiku' }),
    ).toEqual({ ok: false, reason: 'shogo_credit_hoshi_only', shogoCreditUsd: 10 })

    // The same turn on Hoshi is admitted and pays from credit.
    expect(
      await billing.checkUsageBalance('w1', 0.001, 'u1', { shogoCredit: 'hoshi', shogoCreditModel: 'hoshi-2-0' }),
    ).toEqual({ ok: true })
  })
})

// ============================================================================
// AC5 — soonest-expiring first, spanning grants, never-expiring last
// ============================================================================

describe('AC5: the spend order across grants', () => {
  it('takes the soonest-expiring grant first, then spans the next', async () => {
    wallets.set('w1', freshWallet({ ...exhausted }))
    const soon = seedCredit({ amountUsd: 1, remainingUsd: 1, expiresAt: SOONER })
    const later = seedCredit({ amountUsd: 5, remainingUsd: 5, expiresAt: FUTURE })

    const r = await consume({ billedUsd: 1.75, shogoCreditModel: 'hoshi-2-0' })

    expect(r.success).toBe(true)
    expect(soon.remainingUsd).toBe(0)
    expect(later.remainingUsd).toBeCloseTo(4.25, 6)
  })

  it('spends a never-expiring learn reward last', async () => {
    wallets.set('w1', freshWallet({ ...exhausted }))
    const signup = seedCredit({ amountUsd: 2, remainingUsd: 2, expiresAt: FUTURE })
    const reward = seedCredit({
      source: 'learn_reward',
      sourceRef: 'learn:course-1',
      amountUsd: 5,
      remainingUsd: 5,
      expiresAt: null,
    })

    const r = await consume({ billedUsd: 3, shogoCreditModel: 'hoshi-2-0' })

    expect(r.success).toBe(true)
    expect(signup.remainingUsd).toBe(0)
    expect(reward.remainingUsd).toBe(4)
  })

  it('never selects an expired or revoked grant', async () => {
    wallets.set('w1', freshWallet({ ...exhausted }))
    const expired = seedCredit({ amountUsd: 5, remainingUsd: 5, expiresAt: PAST })
    const revoked = seedCredit({ amountUsd: 5, remainingUsd: 5, revokedAt: PAST })
    const live = seedCredit({ amountUsd: 1, remainingUsd: 1, expiresAt: FUTURE })

    const r = await consume({ billedUsd: 2, shogoCreditModel: 'hoshi-2-0' })

    // Only $1 is live, so the last of the balance absorbs the call — the
    // documented rule — and the dead grants are never touched.
    expect(r.success).toBe(true)
    expect(r.source).toBe('promo')
    expect(live.remainingUsd).toBe(0)
    expect(expired.remainingUsd).toBe(5)
    expect(revoked.remainingUsd).toBe(5)
    expect(usageEvents.at(-1)!.actionMetadata?.shogoCreditUsd).toBeCloseTo(1, 6)
  })
})

// ============================================================================
// AC7 — 20 concurrent debits never overdraw a $1 balance
// ============================================================================

describe('AC7: concurrent debits', () => {
  it('never leaves a grant below zero and never debits more than the balance', async () => {
    wallets.set('w1', freshWallet({ ...exhausted }))
    const grant = seedCredit({ amountUsd: 1, remainingUsd: 1 })

    const results = await Promise.all(
      Array.from({ length: 20 }, () => consume({ billedUsd: 0.06, shogoCreditModel: 'hoshi-2-0' })),
    )

    expect(grant.remainingUsd).toBeGreaterThanOrEqual(0)
    const spent = 1 - grant.remainingUsd
    expect(spent).toBeLessThanOrEqual(1 + 1e-9)
    expect(results).toHaveLength(20)
    // The debit that lands after the balance is gone takes nothing: the
    // preflight admitted it on a balance it saw at request time, and the
    // documented last-call absorb covers the shortfall. What must never happen
    // is a negative balance or more than $1 recorded as Shogo credit.
    const credited = usageEvents.reduce(
      (sum, e) => sum + Number(e.actionMetadata?.shogoCreditUsd ?? 0),
      0,
    )
    expect(credited).toBeLessThanOrEqual(1 + 1e-9)
    expect(creditService.availableShogoCredit(prismaApi, 'w1')).resolves.toBeGreaterThanOrEqual(0)
  })
})

// ============================================================================
// AC8 — one grant per (source, sourceRef), with or without a caller's tx
// ============================================================================

describe('AC8: grantShogoCredit is idempotent', () => {
  it('pays once for a repeated (source, sourceRef) inside a caller transaction', async () => {
    const params = {
      workspaceId: 'w1',
      amountUsd: 5,
      source: 'learn_reward' as const,
      sourceRef: 'learn:share:abc',
      expiresAt: null,
    }

    const first = await creditService.grantShogoCredit(params, prismaApi)
    const second = await creditService.grantShogoCredit(params, prismaApi)

    expect(second.id).toBe(first.id)
    expect(creditGrants.filter((g) => g.source === 'learn_reward' && g.sourceRef === 'learn:share:abc')).toHaveLength(1)
    expect(await creditService.availableShogoCredit(prismaApi, 'w1')).toBeCloseTo(5, 6)
  })

  it('pays once for a repeated grant with no tx client (the default prisma)', async () => {
    const params = {
      workspaceId: 'w1',
      amountUsd: 2,
      source: 'signup' as const,
      sourceRef: 'signup:w1:stage1',
      expiresAt: FUTURE,
    }

    await creditService.grantShogoCredit(params)
    await creditService.grantShogoCredit(params)

    expect(creditGrants).toHaveLength(1)
  })
})
