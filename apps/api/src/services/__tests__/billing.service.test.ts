// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test'
import * as realStripePrices from '../../config/stripe-prices'
import { SOLO_FOUNDER_OVERAGE_CAP_USD, TRIAL_MAX_SEATS } from '../../config/usage-plans'

// ============================================================================
// In-memory prisma mock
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
  /** Set once the card has paid a real invoice; null while trialing. */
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
type Grant = {
  id: string
  workspaceId: string
  freeSeats: number
  monthlyIncludedUsd: number
  planId: string | null
  startsAt: Date
  expiresAt: Date | null
}
type UsageEvent = {
  id: string
  workspaceId: string
  projectId: string | null
  memberId: string
  actionType: string
  rawUsd: number | null
  billedUsd: number
  source: string
  balanceBefore: number
  balanceAfter: number
  actionMetadata: any
  createdAt: Date
}
type BillingAccount = { workspaceId: string; stripeCustomerId: string | null; taxId: string | null }
type Member = { workspaceId: string; userId: string; projectId: string | null }

const subs = new Map<string, Sub[]>() // by workspaceId
const wallets = new Map<string, Wallet>()
const grants = new Map<string, Grant[]>() // by workspaceId
const usageEvents: UsageEvent[] = []
const billingAccounts = new Map<string, BillingAccount>()
/**
 * Shogo credit grants (SHO-572). The balance lives in one row per grant now,
 * not on the wallet, so the fake delegate below has to answer the same queries
 * `shogo-credit.service` makes.
 */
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
const creditGrants: CreditGrant[] = []
let creditGrantSeq = 1

function liveCreditGrants(workspaceId: string, now = new Date()): CreditGrant[] {
  return creditGrants.filter(
    (g) =>
      g.workspaceId === workspaceId &&
      g.remainingUsd > 0 &&
      g.revokedAt === null &&
      (g.expiresAt === null || g.expiresAt.getTime() > now.getTime()),
  )
}

const members: Member[] = []
const workspaces = new Map<string, { id: string; name: string; slug: string; parentWorkspaceId?: string | null; hostInstanceId?: string | null; kind?: 'personal' | 'team'; personalOwnerId?: string | null }>()
const instances = new Map<string, { id: string; workspaceId: string; userId: string | null }>()

let usageEventCreateImpl: (data: any) => Promise<any> | any = (data) => {
  const ev: UsageEvent = {
    id: `ue_${usageEvents.length + 1}`,
    workspaceId: data.workspaceId,
    projectId: data.projectId ?? null,
    memberId: data.memberId,
    actionType: data.actionType,
    rawUsd: data.rawUsd ?? null,
    billedUsd: data.billedUsd,
    source: data.source,
    balanceBefore: data.balanceBefore,
    balanceAfter: data.balanceAfter,
    actionMetadata: data.actionMetadata ?? null,
    createdAt: new Date(),
  }
  usageEvents.push(ev)
  return ev
}

function flattenSubs() {
  const out: Sub[] = []
  for (const arr of subs.values()) out.push(...arr)
  return out
}

const trialRedemptions: Array<{ workspaceId: string; userId: string }> = []

const prismaApi = {
  subscription: {
    findFirst: async ({ where, select, orderBy }: any) => {
      let candidates = where?.workspaceId ? (subs.get(where.workspaceId) ?? []) : flattenSubs()
      if (where?.status?.in) candidates = candidates.filter((s) => where.status.in.includes(s.status))
      if (orderBy?.createdAt === 'desc') candidates = [...candidates].sort((a, b) => +b.createdAt - +a.createdAt)
      const s = candidates[0]
      if (!s) return null
      // Mirror the migration's backfill: an active/past_due row that predates
      // `firstPaidAt` has been charged, so it reads as paid. A trialing row
      // stays null (its first invoice is $0). Tests that need an untrusted
      // active row set `firstPaidAt: null` explicitly.
      const firstPaidAt =
        s.firstPaidAt !== undefined
          ? s.firstPaidAt
          : s.status === 'active' || s.status === 'past_due'
            ? (s.currentPeriodStart ?? s.createdAt ?? new Date())
            : null
      if (!select) return { ...s, firstPaidAt }
      const out: any = {}
      for (const k of Object.keys(select)) {
        if (!select[k]) continue
        out[k] = k === 'firstPaidAt' ? firstPaidAt : (s as any)[k]
      }
      return out
    },
    findMany: async ({ where, orderBy }: any) => {
      let candidates = where?.workspaceId?.in
        ? where.workspaceId.in.flatMap((id: string) => subs.get(id) ?? [])
        : where?.workspaceId ? (subs.get(where.workspaceId) ?? []) : flattenSubs()
      if (where?.status?.in) candidates = candidates.filter((s) => where.status.in.includes(s.status))
      if (orderBy?.createdAt === 'desc') candidates = [...candidates].sort((a, b) => +b.createdAt - +a.createdAt)
      return candidates
    },
    findUnique: async ({ where, select }: any) => {
      const row = (subs.get(where.workspaceId) ?? [])[0]
      if (!row) return null
      if (!select) return row
      const out: any = {}
      for (const key of Object.keys(select)) {
        if (select[key]) out[key] = (row as any)[key]
      }
      return out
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
        if (s) { Object.assign(s, data); return s }
      }
      throw new Error('sub not found')
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0
      for (const arr of subs.values()) {
        for (const s of arr) {
          if (where.stripeCustomerId !== undefined && s.stripeCustomerId !== where.stripeCustomerId) continue
          if (where.firstPaidAt === null && s.firstPaidAt != null) continue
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
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && 'increment' in (v as any)) {
          ;(w as any)[k] = ((w as any)[k] ?? 0) + (v as any).increment
        } else if (v && typeof v === 'object' && 'decrement' in (v as any)) {
          ;(w as any)[k] = ((w as any)[k] ?? 0) - (v as any).decrement
        } else {
          ;(w as any)[k] = v
        }
      }
      return w
    },
    upsert: async ({ where, create, update }: any) => {
      const existing = wallets.get(where.workspaceId)
      if (existing) {
        Object.assign(existing, update)
        return existing
      }
      return prismaApi.usageWallet.create({ data: create })
    },
    updateMany: async ({ where, data }: any) => {
      const w = wallets.get(where.workspaceId)
      const matches = w && Object.entries(where).every(([k, v]) => (w as any)[k] === v)
      if (!matches) return { count: 0 }
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && 'increment' in (v as any)) {
          ;(w as any)[k] = ((w as any)[k] ?? 0) + (v as any).increment
        } else if (v && typeof v === 'object' && 'decrement' in (v as any)) {
          ;(w as any)[k] = ((w as any)[k] ?? 0) - (v as any).decrement
        } else {
          ;(w as any)[k] = v
        }
      }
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
    create: async ({ data }: any) => usageEventCreateImpl(data),
    findMany: async ({ where, take, skip }: any) => {
      let rows = usageEvents.filter((e) => e.workspaceId === where.workspaceId)
      if (where?.projectId) rows = rows.filter((e) => e.projectId === where.projectId)
      if (where?.memberId) rows = rows.filter((e) => e.memberId === where.memberId)
      return rows.slice(skip ?? 0, (skip ?? 0) + (take ?? 100))
    },
  },
  billingAccount: {
    findUnique: async ({ where }: any) => billingAccounts.get(where.workspaceId) ?? null,
    upsert: async ({ where, create, update }: any) => {
      const existing = billingAccounts.get(where.workspaceId)
      if (existing) { Object.assign(existing, update); return existing }
      const fresh = { workspaceId: where.workspaceId, ...create }
      billingAccounts.set(where.workspaceId, fresh)
      return fresh
    },
  },
  trialRedemption: {
    // SHO-693: only the redeemer has a seat while a trial is unpaid.
    findFirst: async ({ where }: any) =>
      trialRedemptions.find((r: any) => r.workspaceId === where?.workspaceId) ?? null,
  },
  member: {
    findFirst: async ({ where, select }: any) => {
      // Seat-allowance lookup (SHO-312): this suite models a single workspace
      // allowance, so it seeds no per-seat counters — return no seat and let
      // billing fall back to the wallet, which is what these tests assert on.
      if (select?.fiveHourWindowStart) return null
      const rows = members.filter((m: any) => {
        if (where.userId !== undefined && m.userId !== where.userId) return false
        if (where.role !== undefined && m.role !== undefined && m.role !== where.role) return false
        if (where.workspaceId !== undefined && m.workspaceId !== where.workspaceId) return false
        if (where.projectId === null && m.projectId !== null) return false
        const wsWhere = where.workspace
        if (wsWhere) {
          const ws: any = workspaces.get(m.workspaceId)
          if (!ws) return false
          if (wsWhere.kind !== undefined && ws.kind !== wsWhere.kind) return false
          if (wsWhere.parentWorkspaceId === null && (ws.parentWorkspaceId ?? null) !== null) return false
        }
        return true
      })
      const m = rows[0]
      if (!m) return null
      if (!select) return m
      const out: any = {}
      for (const k of Object.keys(select)) if (select[k]) out[k] = (m as any)[k]
      return out
    },
    findMany: async ({ where }: any) => {
      return members.filter((m) => {
        const wsMatch = where.workspaceId?.in
          ? where.workspaceId.in.includes(m.workspaceId)
          : m.workspaceId === where.workspaceId
        const projMatch = where.projectId === null ? m.projectId === null : true
        return wsMatch && projMatch
      })
    },
  },
  instance: {
    findUnique: async ({ where }: any) => instances.get(where.id) ?? null,
  },
  workspace: {
    findUnique: async ({ where }: any) => {
      if (where.personalOwnerId !== undefined) {
        return Array.from(workspaces.values()).find((w) => w.personalOwnerId === where.personalOwnerId) ?? null
      }
      return workspaces.get(where.id) ?? null
    },
    findMany: async ({ where }: any) => {
      let rows = Array.from(workspaces.values())
      if (where?.parentWorkspaceId !== undefined) {
        rows = rows.filter((w: any) => (w.parentWorkspaceId ?? null) === where.parentWorkspaceId)
      }
      return rows
    },
    upsert: async ({ where, create, update }: any) => {
      const existing = workspaces.get(where.id)
      if (existing) { Object.assign(existing, update); return existing }
      const fresh = { id: where.id, ...create }
      workspaces.set(where.id, fresh)
      return fresh
    },
  },
  shogoCreditGrant: {
    findFirst: async ({ where }: any) => {
      const now = where?.OR?.[1]?.expiresAt?.gt ?? new Date()
      const rows = liveCreditGrants(where.workspaceId, now).sort((a, b) => {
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
        id: `cg-${creditGrantSeq++}`,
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
  $transaction: async (fn: any) => fn(prismaApi),
}

mock.module('../../lib/prisma', () => ({
  prisma: prismaApi,
  SubscriptionStatus: { active: 'active', trialing: 'trialing', past_due: 'past_due', canceled: 'canceled' },
  BillingInterval: { monthly: 'monthly', annual: 'annual' },
}))

// ============================================================================
// stripe-prices mock
// ============================================================================
mock.module('../../config/stripe-prices', () => ({
  ...realStripePrices,
  getOveragePriceConfig: () => ({ priceId: 'price_overage_x' }),
}))

// ============================================================================
// stripe dynamic-import mock
// ============================================================================
const stripeCalls: Array<{ method: string; args: any[]; opts?: any }> = []
let stripeInvoiceItemsCreate = async (args: any, opts: any) => {
  stripeCalls.push({ method: 'invoiceItems.create', args: [args], opts })
  return { id: 'ii_1' }
}
let stripeInvoicesCreate = async (args: any, opts: any) => {
  stripeCalls.push({ method: 'invoices.create', args: [args], opts })
  return { id: 'in_1' }
}
/**
 * What the finalize step reports as `total`, and whether `invoices.pay` settles.
 * Unset by default, which is the "raised but not paid" state most tests want;
 * the prepay tests (§E) pin them to model a card that goes through.
 */
let stripeFinalizeTotal: number | null = null
let stripeInvoicePaySettles = false
let stripeInvoicesFinalize = async (id: string) => {
  stripeCalls.push({ method: 'invoices.finalizeInvoice', args: [id] })
  return {
    id,
    ...(stripeFinalizeTotal != null ? { total: stripeFinalizeTotal } : {}),
    hosted_invoice_url: `https://pay.stripe.test/${id}`,
  }
}
let stripeInvoicesPay = async (id: string) => {
  stripeCalls.push({ method: 'invoices.pay', args: [id] })
  return { id, status: stripeInvoicePaySettles ? 'paid' : 'open' }
}
/** Stripe's view of an outstanding invoice, for `reconcileOutstandingOverage`. */
let stripeInvoiceStatus = 'open'
let stripeInvoicesRetrieve = async (id: string) => {
  stripeCalls.push({ method: 'invoices.retrieve', args: [id] })
  return { id, status: stripeInvoiceStatus, hosted_invoice_url: `https://pay.stripe.test/${id}` }
}
/** Card on file, as `resolveDefaultPaymentMethod` reads it (SHO-694). */
let stripeSubDefaultPaymentMethod: string | null = 'pm_test'
let stripeCustomerDefaultPaymentMethod: string | null = null
let stripeSubscriptionsRetrieve = async (id: string) => {
  stripeCalls.push({ method: 'subscriptions.retrieve', args: [id] })
  return {
    items: { data: [{ id: 'si_seat', price: { id: 'price_seat', recurring: { usage_type: 'licensed' } } }] },
    default_payment_method: stripeSubDefaultPaymentMethod,
  }
}
let stripeCustomersRetrieve = async (id: string) => {
  stripeCalls.push({ method: 'customers.retrieve', args: [id] })
  return { id, invoice_settings: { default_payment_method: stripeCustomerDefaultPaymentMethod } }
}
let stripeSubscriptionItemsUpdate = async (id: string, data: any) => {
  stripeCalls.push({ method: 'subscriptionItems.update', args: [id, data] })
  return {}
}

class FakeStripe {
  constructor(public key: string) {}
  invoiceItems = { create: (a: any, o: any) => stripeInvoiceItemsCreate(a, o) }
  invoices = {
    create: (a: any, o: any) => stripeInvoicesCreate(a, o),
    finalizeInvoice: (id: string) => stripeInvoicesFinalize(id),
    pay: (id: string) => stripeInvoicesPay(id),
    retrieve: (id: string) => stripeInvoicesRetrieve(id),
  }
  subscriptions = { retrieve: (id: string) => stripeSubscriptionsRetrieve(id) }
  customers = { retrieve: (id: string) => stripeCustomersRetrieve(id) }
  subscriptionItems = { update: (id: string, d: any) => stripeSubscriptionItemsUpdate(id, d) }
}

mock.module('stripe', () => ({ default: FakeStripe }))

/**
 * The Stripe fakes are `let` so a test can model a failure, which means a test
 * that does not restore its own override leaks it into everything after it.
 * Snapshot the defaults and put them back before each test.
 */
const stripeFakesDefault = {
  stripeInvoiceItemsCreate,
  stripeInvoicesCreate,
  stripeInvoicesFinalize,
  stripeInvoicesPay,
  stripeInvoicesRetrieve,
  stripeSubscriptionsRetrieve,
  stripeCustomersRetrieve,
  stripeSubscriptionItemsUpdate,
}

// Signup trust holds are a separate module that reads its own prisma calls;
// pin the answer per test so the refusal branches (incl. the trust hold) are
// reachable without modelling `signup_risk_assessments` here.
let trustHold: 'email_verification_required' | 'account_review_required' | 'account_banned' | null = null
mock.module('../../lib/signup-trust', () => ({
  SIGNUP_TRUST_MESSAGES: {
    email_verification_required: 'verify your email',
    account_review_required: 'account under review',
    account_banned: 'account suspended',
  },
  getBillingWorkspaceTrustHold: async () => trustHold,
}))

const billing = await import('../billing.service')
const { diskSpendPreflight } = await import('../project-disk.service')
const { diskAddonDailyUsd } = await import('../../config/disk-pricing')
const { getWindowLimitsForPlan } = await import('../../config/usage-plans')

// ============================================================================
// Lifecycle
// ============================================================================
const origConsole = { log: console.log, warn: console.warn, error: console.error }
const logs: any[][] = []

beforeEach(() => {
  subs.clear()
  wallets.clear()
  grants.clear()
  creditGrants.length = 0
  creditGrantSeq = 1
  usageEvents.length = 0
  billingAccounts.clear()
  members.length = 0
  trialRedemptions.length = 0
  workspaces.clear()
  instances.clear()
  stripeCalls.length = 0
  logs.length = 0
  usageEventCreateImpl = (data) => {
    const ev: UsageEvent = {
      id: `ue_${usageEvents.length + 1}`,
      workspaceId: data.workspaceId,
      projectId: data.projectId ?? null,
      memberId: data.memberId,
      actionType: data.actionType,
      rawUsd: data.rawUsd ?? null,
      billedUsd: data.billedUsd,
      source: data.source,
      balanceBefore: data.balanceBefore,
      balanceAfter: data.balanceAfter,
      actionMetadata: data.actionMetadata ?? null,
      createdAt: new Date(),
    }
    usageEvents.push(ev)
    return ev
  }
  trustHold = null
  console.log = (...a) => logs.push(a)
  console.warn = (...a) => logs.push(a)
  console.error = (...a) => logs.push(a)
  // Overage eligibility asks Stripe for a card on file (SHO-694), so the
  // harness starts configured and holding one. Tests that need either absent
  // clear it themselves.
  process.env.STRIPE_SECRET_KEY = 'sk_test'
  stripeSubDefaultPaymentMethod = 'pm_test'
  stripeCustomerDefaultPaymentMethod = null
  stripeInvoiceStatus = 'open'
  stripeFinalizeTotal = null
  stripeInvoicePaySettles = false
  stripeInvoiceItemsCreate = stripeFakesDefault.stripeInvoiceItemsCreate
  stripeInvoicesCreate = stripeFakesDefault.stripeInvoicesCreate
  stripeInvoicesFinalize = stripeFakesDefault.stripeInvoicesFinalize
  stripeInvoicesPay = stripeFakesDefault.stripeInvoicesPay
  stripeInvoicesRetrieve = stripeFakesDefault.stripeInvoicesRetrieve
  stripeSubscriptionsRetrieve = stripeFakesDefault.stripeSubscriptionsRetrieve
  stripeCustomersRetrieve = stripeFakesDefault.stripeCustomersRetrieve
  stripeSubscriptionItemsUpdate = stripeFakesDefault.stripeSubscriptionItemsUpdate
  billing?.clearOverageEligibilityCache?.()
  billing?.clearOwnerTeamCache?.()
})

afterEach(() => {
  console.log = origConsole.log
  console.warn = origConsole.warn
  console.error = origConsole.error
  // Any test that pins the clock must not leak it into the next one.
  setSystemTime()
})

// Helpers. Use real current time as default so consumeUsage's needsDaily/
// needsMonthly reset branches stay false unless a test explicitly overrides.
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

// ============================================================================
// getSubscription / getSubscriptions / getUsageWallet
// ============================================================================
describe('basic getters', () => {
  it('getSubscription returns null when nothing exists', async () => {
    expect(await billing.getSubscription('w1')).toBeNull()
  })
  it('getSubscription returns the latest by createdAt', async () => {
    const old: Sub = { id: 's1', workspaceId: 'w1', stripeSubscriptionId: 'sub_old', stripeCustomerId: 'cus_x', planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: new Date('2026-01-01') }
    const fresh: Sub = { ...old, id: 's2', stripeSubscriptionId: 'sub_new', createdAt: new Date('2026-03-01') }
    subs.set('w1', [old, fresh])
    expect((await billing.getSubscription('w1'))?.stripeSubscriptionId).toBe('sub_new')
  })
  it('getSubscriptions returns all', async () => {
    subs.set('w1', [{} as Sub, {} as Sub])
    expect(await billing.getSubscriptions('w1')).toHaveLength(2)
  })
  it('getUsageWallet returns null when missing', async () => {
    expect(await billing.getUsageWallet('w1')).toBeNull()
  })
  it('getUsageWallet returns the wallet', async () => {
    wallets.set('w1', freshWallet())
    expect((await billing.getUsageWallet('w1'))?.workspaceId).toBe('w1')
  })
})

// ============================================================================
// Grants + effective plan
// ============================================================================
describe('getActiveGrantsForWorkspace', () => {
  it('returns zero defaults when no grants', async () => {
    expect(await billing.getActiveGrantsForWorkspace('w1')).toEqual({
      freeSeats: 0, monthlyIncludedUsd: 0, planId: null, rowCount: 0,
    })
  })
  it('sums multiple active grants and picks highest plan tier', async () => {
    grants.set('w1', [
      { id: 'g1', workspaceId: 'w1', freeSeats: 2, monthlyIncludedUsd: 100, planId: 'basic', startsAt: new Date('2026-01-01'), expiresAt: null },
      { id: 'g2', workspaceId: 'w1', freeSeats: 3, monthlyIncludedUsd: 500, planId: 'pro', startsAt: new Date('2026-01-01'), expiresAt: null },
    ])
    const r = await billing.getActiveGrantsForWorkspace('w1', today)
    expect(r).toEqual({ freeSeats: 5, monthlyIncludedUsd: 600, planId: 'pro', rowCount: 2 })
  })
  it('filters expired grants', async () => {
    grants.set('w1', [
      { id: 'g1', workspaceId: 'w1', freeSeats: 99, monthlyIncludedUsd: 99, planId: 'business', startsAt: new Date('2025-01-01'), expiresAt: new Date('2025-02-01') },
    ])
    const r = await billing.getActiveGrantsForWorkspace('w1', today)
    expect(r.rowCount).toBe(0)
  })
})

describe('getEffectivePlanId', () => {
  it('returns "free" when no sub or grant', async () => {
    expect(await billing.getEffectivePlanId('w1')).toBe('free')
  })
  it('uses paid subscription planId', async () => {
    subs.set('w1', [{ id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
    expect(await billing.getEffectivePlanId('w1')).toBe('pro')
  })
  it('falls back to grant planId when no paid sub', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 0, monthlyIncludedUsd: 0, planId: 'business', startsAt: today, expiresAt: null }])
    expect(await billing.getEffectivePlanId('w1')).toBe('business')
  })
})

// ============================================================================
// Wallet allocation
// ============================================================================
describe('allocateFreeWallet', () => {
  it('creates a wallet with daily-only allocation', async () => {
    const w = await billing.allocateFreeWallet('w1')
    expect(w.monthlyIncludedUsd).toBe(0)
    expect(w.dailyIncludedUsd).toBe(1)
    expect(wallets.get('w1')).toBeDefined()
  })
  it('returns existing wallet untouched', async () => {
    wallets.set('w1', freshWallet({ monthlyIncludedUsd: 999 }))
    const w = await billing.allocateFreeWallet('w1')
    expect(w.monthlyIncludedUsd).toBe(999)
  })
  it('seeds monthly USD from active grants', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 0, monthlyIncludedUsd: 250, planId: null, startsAt: today, expiresAt: null }])
    const w = await billing.allocateFreeWallet('w1')
    expect(w.monthlyIncludedUsd).toBe(250)
  })
  // Regression for incident 2026-08-06: a workspace with an active *paid*
  // grant (e.g. a redeemed license key) whose first wallet-touching call is
  // the lazy `allocateFreeWallet` path (races ahead of, or never reaches,
  // `applyGrantMonthlyAllocation`) must still come up paid-shaped instead of
  // getting stuck on free-tier limits.
  it('provisions the paid plan instead of a free wallet when an active grant confers a paid tier', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: today, expiresAt: null }])
    const w = await billing.allocateFreeWallet('w1')
    expect(w.overageEnabled).toBe(true)
    expect(w.monthlyIncludedAllocationUsd).toBeGreaterThan(0)
  })
  it('still provisions a plain free wallet for additive credit-only grants (no paid tier)', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 0, monthlyIncludedUsd: 10, planId: null, startsAt: today, expiresAt: null }])
    const w = await billing.allocateFreeWallet('w1')
    expect(w.overageEnabled).toBe(false)
    expect(w.monthlyIncludedUsd).toBe(10)
  })
})

describe('applyGrantMonthlyAllocation', () => {
  it('creates wallet with grant USD when none exists', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 2, monthlyIncludedUsd: 100, planId: 'pro', startsAt: today, expiresAt: null }])
    const w = await billing.applyGrantMonthlyAllocation('w1', today)
    expect(w.monthlyIncludedUsd).toBeGreaterThan(100)
    expect(w.overageEnabled).toBe(true)
  })
  it('updates existing wallet and resets accumulated overage', async () => {
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 50, overageBilledUsd: 30 }))
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 75, planId: null, startsAt: today, expiresAt: null }])
    const w = await billing.applyGrantMonthlyAllocation('w1', today)
    expect(w.overageAccumulatedUsd).toBe(0)
    expect(w.overageBilledUsd).toBe(0)
  })
  it('leaves overageEnabled unchanged for additive-only grants on update', async () => {
    wallets.set('w1', freshWallet({ overageEnabled: false }))
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 0, monthlyIncludedUsd: 10, planId: null, startsAt: today, expiresAt: null }])
    const w = await billing.applyGrantMonthlyAllocation('w1', today)
    expect(w.overageEnabled).toBe(false)
  })
})

// ============================================================================
// Overage block ladder
// ============================================================================
describe('overageBlockUsd', () => {
  it('starts at $25 for the first four paid blocks', () => {
    for (const paid of [0, 1, 2, 3]) expect(billing.overageBlockUsd(paid)).toBe(25)
  })
  it('steps to $100 after four paid blocks, then +$100 per paid block, capped at $500', () => {
    expect(billing.overageBlockUsd(4)).toBe(100)
    expect(billing.overageBlockUsd(5)).toBe(200)
    expect(billing.overageBlockUsd(6)).toBe(300)
    expect(billing.overageBlockUsd(7)).toBe(400)
    expect(billing.overageBlockUsd(8)).toBe(500)
    expect(billing.overageBlockUsd(1_000)).toBe(500)
  })
  it('clamps negatives to the starter block', () => {
    expect(billing.overageBlockUsd(-5)).toBe(25)
  })
})

// ============================================================================
// allocateMonthlyIncluded
// ============================================================================
describe('allocateMonthlyIncluded', () => {
  it('creates wallet with per-seat pro USD', async () => {
    const w = await billing.allocateMonthlyIncluded('w1', 'pro', 3)
    expect(w.monthlyIncludedUsd).toBe(60) // 20 * 3
    expect(w.overageEnabled).toBe(true)
  })
  // A license-key redeemer who later subscribes has a real payment method, so
  // the grant-era cap must not keep throttling them (incident 2026-08-06).
  it('releases the auto-applied grant overage cap once a subscription backs the plan', async () => {
    wallets.set('w1', freshWallet({ overageHardLimitUsd: billing.GRANT_ONLY_OVERAGE_HARD_LIMIT_USD }))
    const w = await billing.allocateMonthlyIncluded('w1', 'pro', 1)
    expect(w.overageHardLimitUsd).toBeNull()
  })
  it('preserves a deliberate spend cap that is not the grant default', async () => {
    wallets.set('w1', freshWallet({ overageHardLimitUsd: 250 }))
    const w = await billing.allocateMonthlyIncluded('w1', 'pro', 1)
    expect(w.overageHardLimitUsd).toBe(250)
  })
  // SHO-428 AC6: the $50 cap the Solo Founder offer applies is not the
  // grant-only default ($5), so the monthly reset must leave it alone — the
  // promise in the checkout disclosure is "$50/mo", not "until the first
  // reset". Annual subscriptions refill monthly, and every refill lands here.
  it('keeps the Solo Founder $50 cap through the monthly reset', async () => {
    wallets.set('w1', freshWallet({ overageHardLimitUsd: SOLO_FOUNDER_OVERAGE_CAP_USD }))
    const w = await billing.allocateMonthlyIncluded('w1', 'business', 1)
    expect(w.overageHardLimitUsd).toBe(SOLO_FOUNDER_OVERAGE_CAP_USD)
    expect(w.alertsSentThisPeriod).toEqual({})
  })
  it('basic single user ignores seats > 1', async () => {
    const w = await billing.allocateMonthlyIncluded('w1', 'basic', 5)
    expect(w.monthlyIncludedUsd).toBe(10)
  })
  it('adds grant-conferred seats + USD', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 2, monthlyIncludedUsd: 50, planId: null, startsAt: today, expiresAt: null }])
    const w = await billing.allocateMonthlyIncluded('w1', 'pro', 1)
    expect(w.monthlyIncludedUsd).toBe(20 * 3 + 50)
  })
  it('updates existing wallet and carries unbilled overage into the new period', async () => {
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 99, overageBilledUsd: 88 }))
    const w = await billing.allocateMonthlyIncluded('w1', 'pro', 1)
    expect(w.overageAccumulatedUsd).toBe(11)
    expect(w.overageBilledUsd).toBe(0)
  })
  it('seats coerced to floor and minimum 1', async () => {
    const w = await billing.allocateMonthlyIncluded('w1', 'pro', 0)
    expect(w.monthlyIncludedUsd).toBe(20)
  })
})

// ============================================================================
// Plan-tier helpers
// ============================================================================
describe('plan helpers (no local mode)', () => {
  it('hasPaidSubscription false for free', async () => {
    expect(await billing.hasPaidSubscription('w1')).toBe(false)
  })
  it('hasPaidSubscription true for basic', async () => {
    subs.set('w1', [{ id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: 'basic', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
    expect(await billing.hasPaidSubscription('w1')).toBe(true)
  })
  it('hasAdvancedModelAccess true for pro, false for basic', async () => {
    subs.set('w1', [{ id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
    expect(await billing.hasAdvancedModelAccess('w1')).toBe(true)
    subs.set('w2', [{ id: 's2', workspaceId: 'w2', stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: 'basic', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
    expect(await billing.hasAdvancedModelAccess('w2')).toBe(false)
  })
  it('isBusinessOrHigherPlan only for business+', async () => {
    subs.set('w1', [{ id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: 'business', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
    expect(await billing.isBusinessOrHigherPlan('w1')).toBe(true)
  })
  it('canPublishSubdomain false for free and basic', async () => {
    expect(await billing.canPublishSubdomain('w1')).toBe(false)
    subs.set('w2', [{ id: 's2', workspaceId: 'w2', stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: 'basic', seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
    expect(await billing.canPublishSubdomain('w2')).toBe(false)
  })
  it('canPublishSubdomain true for pro, business, enterprise', async () => {
    for (const [ws, plan] of [['wp', 'pro'], ['wb', 'business'], ['we', 'enterprise']] as const) {
      subs.set(ws, [{ id: `s_${ws}`, workspaceId: ws, stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: plan, seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
      expect(await billing.canPublishSubdomain(ws)).toBe(true)
    }
  })
  // SHO-323: a native release costs real money on Shogo's Expo account, so it
  // is paid-plans-only — and the floor is `basic`, one tier below publishing a
  // web app to a subdomain.
  it('canUseNativeRelease is false for free and true from basic up', async () => {
    expect(await billing.canUseNativeRelease('w1')).toBe(false)
    for (const [ws, plan] of [['wnb', 'basic'], ['wnp', 'pro'], ['wne', 'enterprise']] as const) {
      subs.set(ws, [{ id: `s_${ws}`, workspaceId: ws, stripeSubscriptionId: 's', stripeCustomerId: 'c', planId: plan, seats: 1, status: 'active', billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today }])
      expect(await billing.canUseNativeRelease(ws)).toBe(true)
    }
  })
})

// ============================================================================
// hasBalance
// ============================================================================
// Build a Sub row with the minimum fields resolveEffectivePlan reads
// (planId + seats), so tests can pin a workspace to a specific plan tier.
function setPlan(planId: string, seats = 1, workspaceId = 'w1') {
  const s: Sub = {
    id: `sub_${planId}`, workspaceId, stripeSubscriptionId: `stripe_${planId}`,
    stripeCustomerId: 'cus_x', planId, seats, status: 'active',
    billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today,
    cancelAtPeriodEnd: false, createdAt: today,
  }
  subs.set(workspaceId, [s])
}

// A trialing subscription: a paid tier whose card has never been charged
// (`firstPaidAt` null). Overage must not apply to it (SHO-409).
function setTrialPlan(planId: string, seats = 1, workspaceId = 'w1') {
  const s: Sub = {
    id: `sub_trial_${planId}`, workspaceId, stripeSubscriptionId: `stripe_trial_${planId}`,
    stripeCustomerId: 'cus_trial', planId, seats, status: 'trialing',
    billingInterval: 'monthly', currentPeriodStart: today, currentPeriodEnd: today,
    cancelAtPeriodEnd: false, createdAt: today, firstPaidAt: null,
  }
  subs.set(workspaceId, [s])
}

const now0 = () => new Date()

describe('hasBalance (rolling windows)', () => {
  it('lazy-allocates wallet on first call; free window has room', async () => {
    expect(await billing.hasBalance('w1', 0.01)).toBe(true)
    expect(wallets.get('w1')).toBeDefined()
  })
  it('returns true when a window still has room (pro plan)', async () => {
    setPlan('pro') // 5h=1.6, weekly=4
    wallets.set('w1', freshWallet())
    expect(await billing.hasBalance('w1', 0.5)).toBe(true)
  })
  it('returns false when both windows exhausted and no overage (free)', async () => {
    wallets.set('w1', freshWallet({
      overageEnabled: false,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 0.5, // over free 5h cap = 0.2
      weeklyWindowStart: now0(), weeklyUsedUsd: 2,         // over free weekly cap = 0.5
    }))
    expect(await billing.hasBalance('w1', 0.4)).toBe(false)
  })
  it('returns true via overage when window exhausted and overage uncapped', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: null,
      // The first block is prepaid (§E); this test is about the ladder after it.
      overagePaidBlocks: 1,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.hasBalance('w1', 9999)).toBe(true)
  })
  it('returns false when window exhausted and overage hard limit blocks', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 10, overageAccumulatedUsd: 10,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.hasBalance('w1', 5)).toBe(false)
  })
  // Regression for incident 2026-08-06: `overageEnabled` is a persisted
  // snapshot and nothing walks it back when the entitlement behind it lapses,
  // so overage has to be gated on the live plan. Otherwise an expired
  // license-key grant keeps metering usage that can never be invoiced.
  it('returns false via overage when the paid grant has expired', async () => {
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000)
    const lastWeek = new Date(Date.now() - 8 * 24 * 3600 * 1000)
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: lastWeek, expiresAt: yesterday }])
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: null,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.hasBalance('w1', 1)).toBe(false)
  })
  it('still allows overage while the paid grant is live', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: today, expiresAt: new Date(Date.now() + 24 * 3600 * 1000) }])
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: null,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.hasBalance('w1', 1)).toBe(true)
  })
  it('enterprise plan is always within balance (uncapped)', async () => {
    setPlan('enterprise')
    wallets.set('w1', freshWallet({ fiveHourUsedUsd: 1e9, weeklyUsedUsd: 1e9 }))
    expect(await billing.hasBalance('w1', 1e9)).toBe(true)
  })
  it('an elapsed five-hour window frees up room', async () => {
    const sixHoursAgo = new Date(Date.now() - 6 * 3600 * 1000)
    wallets.set('w1', freshWallet({
      fiveHourWindowStart: sixHoursAgo, fiveHourUsedUsd: 0.5, // would block if not reset
      weeklyWindowStart: now0(), weeklyUsedUsd: 0,
    }))
    expect(await billing.hasBalance('w1', 0.1)).toBe(true)
  })

  // Regression: the API server's internal AI-proxy token uses the synthetic
  // `system` workspace which has no Workspace row, so wallet allocation throws
  // on the workspaceId FK. hasBalance must NOT propagate that as a 500 out of
  // the proxy balance preflight — it returns false (clean usage-limit path).
  it('returns false (no throw) when wallet allocation fails for a missing workspace', async () => {
    const origCreate = prismaApi.usageWallet.create
    prismaApi.usageWallet.create = async () => {
      const err: any = new Error(
        'Foreign key constraint violated on the constraint: `credit_ledgers_workspaceId_fkey`',
      )
      err.code = 'P2003'
      throw err
    }
    try {
      // Awaiting directly fails the test if hasBalance rejects (the bug we fixed).
      const result = await billing.hasBalance('system', 0.01)
      expect(result).toBe(false)
    } finally {
      prismaApi.usageWallet.create = origCreate
    }
  })
})

// ============================================================================
// checkUsageBalance / usageLimitErrorPayload / getOverageStatus
//
// Covers the "user sees usage limit reached despite on-demand usage being
// on" bug: `hasBalance`/`consumeUsage` correctly gate on the live paid
// entitlement (`paidTier`), but until this fix nothing told the caller *why*
// it was blocked, so every route emitted the generic "enable usage-based
// pricing" message even when `overageEnabled` was already `true`. These
// tests assert the richer reason is surfaced, and that the stale wallet
// flag is self-healed once detected so the client's own on-demand status
// (`getOverageStatus`) stops lying about it.
// ============================================================================
describe('checkUsageBalance', () => {
  it('returns ok:true with no reason when a window has room', async () => {
    wallets.set('w1', freshWallet())
    expect(await billing.checkUsageBalance('w1', 0.1)).toEqual({ ok: true })
  })

  it('reason "usage_limit_reached" when overage was never enabled', async () => {
    wallets.set('w1', freshWallet({
      overageEnabled: false,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 0.5,
      weeklyWindowStart: now0(), weeklyUsedUsd: 2,
    }))
    expect(await billing.checkUsageBalance('w1', 0.4)).toEqual({ ok: false, reason: 'usage_limit_reached' })
  })

  it('reason "overage_cap_reached" when overage is live but the spend cap is exhausted', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 10, overageAccumulatedUsd: 10,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.checkUsageBalance('w1', 5)).toEqual({ ok: false, reason: 'overage_cap_reached' })
  })

  // SHO-408: a cap at or below the block size used to carry the remainder
  // forward forever. The refusal now kicks a partial invoice for it.
  it('kicks a cap invoice for the unbilled remainder when the spend cap is reached', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    setPlan('pro')
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 10, overageAccumulatedUsd: 9.98,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.checkUsageBalance('w1', 5)).toEqual({ ok: false, reason: 'overage_cap_reached' })

    // The kick is fire-and-forget; give its chain of awaits a few ticks.
    for (let i = 0; i < 20 && !stripeCalls.some((c) => c.method === 'invoiceItems.create'); i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const item = stripeCalls.find((c) => c.method === 'invoiceItems.create')
    expect(item?.args[0].amount).toBe(998)
    expect(item?.args[0].metadata).toMatchObject({ reason: 'cap', partial: 'true' })
    expect(wallets.get('w1')!.overageBilledUsd).toBe(9.98)
  })

  // The core regression: `overageEnabled: true` (the user's on-demand toggle
  // reads as "on") but the grant backing it expired, so `paidTier` is false.
  it('reason "entitlement_expired" when overageEnabled is true but the paid grant has expired, and self-heals the flag', async () => {
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000)
    const lastWeek = new Date(Date.now() - 8 * 24 * 3600 * 1000)
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: lastWeek, expiresAt: yesterday }])
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: null,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(), weeklyUsedUsd: 50,
    }))
    expect(await billing.checkUsageBalance('w1', 1)).toEqual({ ok: false, reason: 'entitlement_expired' })
    // The self-heal write is fire-and-forget; give its microtask a tick.
    await new Promise((r) => setTimeout(r, 0))
    expect(wallets.get('w1')!.overageEnabled).toBe(false)
  })

  it('does not touch overageEnabled when overage is off entirely (nothing stale to heal)', async () => {
    wallets.set('w1', freshWallet({
      overageEnabled: false,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 0.5,
      weeklyWindowStart: now0(), weeklyUsedUsd: 2,
    }))
    await billing.checkUsageBalance('w1', 0.4)
    await new Promise((r) => setTimeout(r, 0))
    expect(wallets.get('w1')!.overageEnabled).toBe(false)
  })
})

describe('usageLimitErrorPayload', () => {
  it('maps entitlement_expired to a reactivate-oriented message, not "enable usage-based pricing"', () => {
    const { code, message } = billing.usageLimitErrorPayload('entitlement_expired')
    expect(code).toBe('entitlement_expired')
    expect(message).not.toMatch(/enable usage-based pricing/i)
    expect(message).toMatch(/expired/i)
  })

  it('maps overage_cap_reached to a spending-cap message', () => {
    const { code, message } = billing.usageLimitErrorPayload('overage_cap_reached')
    expect(code).toBe('overage_cap_reached')
    expect(message).toMatch(/spending cap/i)
  })

  it('defaults unknown/undefined reasons to usage_limit_reached', () => {
    expect(billing.usageLimitErrorPayload(undefined).code).toBe('usage_limit_reached')
  })
})

describe('getOverageStatus', () => {
  it('overageActive is true only when both overageEnabled and paidTier are true', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({ overageEnabled: true }))
    expect(await billing.getOverageStatus('w1')).toEqual({
      overageEnabled: true, paidTier: true, overageActive: true,
      overageBlockedReason: null, overageOutstandingInvoiceUrl: null,
      overagePrepayRequired: true,
    })
  })

  // This is exactly the client-visible symptom of the bug: the raw wallet
  // flag still reads "on" after the entitlement expires, so a naive read of
  // `overageEnabled` alone (as the workspace-plan API used to expose it)
  // would show on-demand usage as enabled while every request is blocked.
  it('overageActive is false when overageEnabled is true but there is no live paid entitlement', async () => {
    wallets.set('w1', freshWallet({ overageEnabled: true }))
    expect(await billing.getOverageStatus('w1')).toEqual({
      overageEnabled: true, paidTier: false, overageActive: false,
      overageBlockedReason: null, overageOutstandingInvoiceUrl: null,
      overagePrepayRequired: false,
    })
  })

  it('overageActive is false when overageEnabled is false, regardless of paidTier', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({ overageEnabled: false }))
    expect(await billing.getOverageStatus('w1')).toEqual({
      overageEnabled: false, paidTier: true, overageActive: false,
      overageBlockedReason: null, overageOutstandingInvoiceUrl: null,
      overagePrepayRequired: false,
    })
  })
})

describe('overage requires a paid invoice (SHO-409)', () => {
  const exhausted = {
    overageEnabled: true, overageHardLimitUsd: null,
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
    weeklyWindowStart: now0(), weeklyUsedUsd: 50,
  }

  it('checkUsageBalance refuses a trialing workspace with overage_requires_paid_plan', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet(exhausted))
    expect(await billing.checkUsageBalance('w1', 1)).toEqual({ ok: false, reason: 'overage_requires_paid_plan' })
  })

  it('consumeUsage refuses a trialing workspace, records no overage, and keeps the toggle on', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet(exhausted))
    const r = await billing.consumeUsage({
      workspaceId: 'w1', projectId: null, memberId: 'u1',
      actionType: 'chat_message', billedUsd: 5,
    })
    expect(r.success).toBe(false)
    expect(r.reason).toBe('overage_requires_paid_plan')
    const w = wallets.get('w1')!
    expect(w.overageAccumulatedUsd).toBe(0)
    // The user's setting is not healed away — it switches on after payment.
    expect(w.overageEnabled).toBe(true)
  })

  it('chargeOverageBlocks returns 0 and creates no invoice for a trialing workspace', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: null,
      overageAccumulatedUsd: 30, overageBilledUsd: 0,
    }))
    const before = stripeCalls.length
    expect(await billing.chargeOverageBlocks('w1')).toBe(0)
    expect(stripeCalls.length).toBe(before)
  })

  it('overage applies once firstPaidAt is set (the card has paid)', async () => {
    setPlan('pro') // active sub, backfilled firstPaidAt
    // A block has already been paid, so this exercises the ladder, not the
    // first-block prepay (§E).
    wallets.set('w1', freshWallet({ ...exhausted, overagePaidBlocks: 1 }))
    const r = await billing.consumeUsage({
      workspaceId: 'w1', projectId: null, memberId: 'u1',
      actionType: 'chat_message', billedUsd: 5,
    })
    expect(r.success).toBe(true)
    expect(r.source).toBe('overage')
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(5)
  })

  it('getOverageStatus reports overageActive false for a trialing workspace', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet({ overageEnabled: true }))
    expect(await billing.getOverageStatus('w1')).toEqual({
      overageEnabled: true, paidTier: true, overageActive: false,
      overageBlockedReason: 'trialing', overageOutstandingInvoiceUrl: null,
      overagePrepayRequired: false,
    })
  })
})

describe('markSubscriptionFirstPaid (SHO-409)', () => {
  it('sets firstPaidAt on a null row for a real payment', async () => {
    setTrialPlan('pro')
    expect(await billing.markSubscriptionFirstPaid('cus_trial', 2500)).toBe(1)
    expect(subs.get('w1')![0].firstPaidAt).toBeInstanceOf(Date)
  })

  it('does nothing for a $0 invoice (a trial invoice)', async () => {
    setTrialPlan('pro')
    expect(await billing.markSubscriptionFirstPaid('cus_trial', 0)).toBe(0)
    expect(subs.get('w1')![0].firstPaidAt).toBeNull()
  })

  it('is idempotent: a second payment does not move an already-set firstPaidAt', async () => {
    setTrialPlan('pro')
    await billing.markSubscriptionFirstPaid('cus_trial', 2500)
    const first = subs.get('w1')![0].firstPaidAt
    expect(await billing.markSubscriptionFirstPaid('cus_trial', 2500)).toBe(0)
    expect(subs.get('w1')![0].firstPaidAt).toBe(first)
  })
})

describe('ensureSystemWorkspace', () => {
  it('idempotently creates the system sentinel workspace row', async () => {
    await billing.ensureSystemWorkspace()
    const ws = workspaces.get(billing.SYSTEM_WORKSPACE_ID)
    expect(ws).toBeDefined()
    expect(ws?.id).toBe('system')
    // Once the row exists, allocateFreeWallet for `system` no longer FK-fails,
    // so the internal usage path and any preflight fallback are both safe.
    const wallet = await billing.allocateFreeWallet(billing.SYSTEM_WORKSPACE_ID)
    expect(wallet.workspaceId).toBe('system')
  })
})

// ============================================================================
// consumeUsage (rolling windows)
// ============================================================================
describe('consumeUsage (rolling windows)', () => {
  const base = {
    workspaceId: 'w1', projectId: null, memberId: 'u1',
    actionType: 'chat_message', billedUsd: 0.1,
  }

  it('charges within the window with source=window and increments both windows', async () => {
    wallets.set('w1', freshWallet())
    const r = await billing.consumeUsage({ ...base, billedUsd: 0.2 })
    expect(r.success).toBe(true)
    expect(r.source).toBe('window')
    const w = wallets.get('w1')!
    expect(w.fiveHourUsedUsd).toBeCloseTo(0.2, 5)
    expect(w.weeklyUsedUsd).toBeCloseTo(0.2, 5)
    expect(w.fiveHourWindowStart).toBeInstanceOf(Date)
    expect(w.weeklyWindowStart).toBeInstanceOf(Date)
  })

  it('opens the window on first action then accumulates across calls', async () => {
    wallets.set('w1', freshWallet())
    await billing.consumeUsage({ ...base, billedUsd: 0.1 })
    await billing.consumeUsage({ ...base, billedUsd: 0.1 })
    expect(wallets.get('w1')!.fiveHourUsedUsd).toBeCloseTo(0.2, 5)
  })

  it('blocks with resetsAt + window when exhausted and no overage', async () => {
    const start = now0()
    wallets.set('w1', freshWallet({
      overageEnabled: false,
      fiveHourWindowStart: start, fiveHourUsedUsd: 0.4,  // 5h room = 0.1
      weeklyWindowStart: start, weeklyUsedUsd: 1.95,     // weekly room = 0.05
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 0.2 })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Usage limit reached/)
    expect(r.resetsAt).toBeInstanceOf(Date)
    expect(r.window).toBeDefined()
  })

  it('falls through to overage when window exhausted and overage enabled', async () => {
    setPlan('pro') // overage needs a live paid entitlement behind it
    const start = now0()
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 1000,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      fiveHourWindowStart: start, fiveHourUsedUsd: 50,
      weeklyWindowStart: start, weeklyUsedUsd: 50,
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 5 })
    expect(r.success).toBe(true)
    expect(r.source).toBe('overage')
    expect(r.overageChargedUsd).toBe(5)
    const w = wallets.get('w1')!
    expect(w.overageAccumulatedUsd).toBe(5)
    // Beyond-window usage does NOT accrue to the windows.
    expect(w.weeklyUsedUsd).toBe(50)
    expect(w.fiveHourUsedUsd).toBe(50)
  })

  it('returns hard-limit error (with resetsAt) when overage room insufficient', async () => {
    setPlan('pro')
    const start = now0()
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 3, overageAccumulatedUsd: 0,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      fiveHourWindowStart: start, fiveHourUsedUsd: 50,
      weeklyWindowStart: start, weeklyUsedUsd: 50,
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 5 })
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/hard limit/)
    expect(r.resetsAt).toBeInstanceOf(Date)
  })

  // Regression for incident 2026-08-06: once the grant behind `overageEnabled`
  // expires, usage must hard-stop rather than meter into an unbillable balance.
  it('hard-stops instead of metering overage when the paid grant has expired', async () => {
    const start = now0()
    grants.set('w1', [{
      id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro',
      startsAt: new Date(Date.now() - 40 * 24 * 3600 * 1000),
      expiresAt: new Date(Date.now() - 24 * 3600 * 1000),
    }])
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 1000,
      fiveHourWindowStart: start, fiveHourUsedUsd: 50,
      weeklyWindowStart: start, weeklyUsedUsd: 50,
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 5 })
    expect(r.success).toBe(false)
    expect(r.error).toBe('Usage limit reached')
    expect(r.reason).toBe('entitlement_expired')
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(0)
    // Self-heals the stale wallet flag in the same transaction so the
    // client's on-demand status stops reporting it as still on.
    expect(wallets.get('w1')!.overageEnabled).toBe(false)
  })

  it('reason is "usage_limit_reached" (not entitlement_expired) when overage was never enabled', async () => {
    const start = now0()
    wallets.set('w1', freshWallet({
      overageEnabled: false,
      fiveHourWindowStart: start, fiveHourUsedUsd: 50,
      weeklyWindowStart: start, weeklyUsedUsd: 50,
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 5 })
    expect(r.success).toBe(false)
    expect(r.reason).toBe('usage_limit_reached')
  })

  it('reason is "overage_cap_reached" on the hard-limit branch', async () => {
    setPlan('pro')
    const start = now0()
    wallets.set('w1', freshWallet({
      overageEnabled: true, overageHardLimitUsd: 3, overageAccumulatedUsd: 0,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
      fiveHourWindowStart: start, fiveHourUsedUsd: 50,
      weeklyWindowStart: start, weeklyUsedUsd: 50,
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 5 })
    expect(r.success).toBe(false)
    expect(r.reason).toBe('overage_cap_reached')
  })

  it('seatless usage reports the pooled allowance (per-seat × seats)', async () => {
    // A caller with no seat behind it — an agent/schedule turn, `system`, or
    // the child-workspace admin view — meters the pooled allowance, never one
    // seat's worth for the whole workspace (SHO-343). Per-member isolation is
    // proven with real member rows in
    // `apps/api/src/__tests__/billing-service.test.ts`.
    wallets.set('w1', freshWallet())
    setPlan('pro', 1)
    const oneSeat = await billing.getUsageWindows('w1')
    setPlan('pro', 3)
    const threeSeats = await billing.getUsageWindows('w1')

    expect(oneSeat.fiveHour.limitUsd).toBeGreaterThan(0)
    expect(threeSeats.fiveHour.limitUsd).toBeCloseTo(oneSeat.fiveHour.limitUsd! * 3)
    expect(threeSeats.weekly.limitUsd).toBeCloseTo(oneSeat.weekly.limitUsd! * 3)
  })

  it('enterprise is unlimited within windows (no block)', async () => {
    setPlan('enterprise')
    wallets.set('w1', freshWallet())
    const r = await billing.consumeUsage({ ...base, billedUsd: 100000 })
    expect(r.success).toBe(true)
    expect(r.source).toBe('window')
  })

  it('resets the five-hour window once it has elapsed', async () => {
    const sixHoursAgo = new Date(Date.now() - 6 * 3600 * 1000)
    wallets.set('w1', freshWallet({
      fiveHourWindowStart: sixHoursAgo, fiveHourUsedUsd: 0.5,
      weeklyWindowStart: now0(), weeklyUsedUsd: 0,
    }))
    const r = await billing.consumeUsage({ ...base, billedUsd: 0.1 })
    expect(r.success).toBe(true)
    const w = wallets.get('w1')!
    expect(w.fiveHourUsedUsd).toBeCloseTo(0.1, 5)
    expect(w.fiveHourWindowStart!.getTime()).toBeGreaterThan(sixHoursAgo.getTime())
  })

  it('records a usage event row with source=window', async () => {
    wallets.set('w1', freshWallet())
    await billing.consumeUsage({ ...base, billedUsd: 0.2 })
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0].source).toBe('window')
  })
})

// ============================================================================
// getUsageWindows
// ============================================================================
describe('getUsageWindows', () => {
  it('reports utilization and resetsAt for an open window (free)', async () => {
    const start = now0()
    wallets.set('w1', freshWallet({
      fiveHourWindowStart: start, fiveHourUsedUsd: 0.1,   // free 5h cap 0.2 → 50%
      weeklyWindowStart: start, weeklyUsedUsd: 0.125,     // free weekly cap 0.5 → 25%
    }))
    const w = await billing.getUsageWindows('w1')
    expect(w.fiveHour.limitUsd).toBe(0.2)
    expect(w.fiveHour.utilization).toBeCloseTo(0.5, 5)
    expect(w.fiveHour.resetsAt).toBeInstanceOf(Date)
    expect(w.weekly.utilization).toBeCloseTo(0.25, 5)
  })

  it('reports zero usage / null reset for an unopened window', async () => {
    wallets.set('w1', freshWallet())
    const w = await billing.getUsageWindows('w1')
    expect(w.fiveHour.usedUsd).toBe(0)
    expect(w.fiveHour.resetsAt).toBeNull()
  })

  it('clamps utilization to 1 when over the cap', async () => {
    wallets.set('w1', freshWallet({
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 99,
      weeklyWindowStart: now0(), weeklyUsedUsd: 99,
    }))
    const w = await billing.getUsageWindows('w1')
    expect(w.fiveHour.utilization).toBe(1)
  })

  it('returns null limit + zero utilization for uncapped (enterprise)', async () => {
    setPlan('enterprise')
    wallets.set('w1', freshWallet({ fiveHourWindowStart: now0(), fiveHourUsedUsd: 123 }))
    const w = await billing.getUsageWindows('w1')
    expect(w.fiveHour.limitUsd).toBeNull()
    expect(w.fiveHour.utilization).toBe(0)
  })
})

// ============================================================================
// consumeCredits (legacy shim)
// ============================================================================
describe('consumeCredits (legacy)', () => {
  it('converts credit-cost to USD and returns credits-remaining', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 0.5, monthlyIncludedUsd: 10 }))
    // 1 credit → $0.10 billed; leaves room under the free 5h cap ($0.20).
    const r = await billing.consumeCredits('w1', null, 'u', 'x', 1)
    expect(r.success).toBe(true)
    expect(r.remainingCredits).toBeGreaterThan(0)
  })
  it('surfaces error from underlying consumeUsage', async () => {
    const start = new Date()
    wallets.set('w1', freshWallet({
      overageEnabled: false,
      fiveHourWindowStart: start, fiveHourUsedUsd: 0.5, // free 5h cap exhausted
      weeklyWindowStart: start, weeklyUsedUsd: 2,         // free weekly cap exhausted
    }))
    const r = await billing.consumeCredits('w1', null, 'u', 'x', 1)
    expect(r.success).toBe(false)
    expect(r.error).toBeDefined()
  })
})

// ============================================================================
// chargeOverageBlocks
// ============================================================================
describe('chargeOverageBlocks', () => {
  it('returns 0 when STRIPE_SECRET_KEY unset', async () => {
    delete (process.env as any).STRIPE_SECRET_KEY
    expect(await billing.chargeOverageBlocks('w1')).toBe(0)
  })
  it('returns 0 when no wallet', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    expect(await billing.chargeOverageBlocks('missing')).toBe(0)
  })
  it('returns 0 when nothing to bill', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 20, overageBilledUsd: 0 }))
    expect(await billing.chargeOverageBlocks('w1')).toBe(0)
  })
  it('returns 0 when no Stripe customer linked', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 150, overageBilledUsd: 0 }))
    expect(await billing.chargeOverageBlocks('w1')).toBe(0)
  })
  it('invoices one $25 starter block and holds it outstanding until paid', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 150, overageBilledUsd: 0 }))
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 'sub_x', stripeCustomerId: 'cus_x',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    const n = await billing.chargeOverageBlocks('w1')
    expect(n).toBe(1)
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')?.args[0].amount).toBe(2500)
    expect(wallets.get('w1')?.overageBilledUsd).toBe(25)
    expect(wallets.get('w1')?.overageOutstandingInvoiceId).toBe('in_1')
    expect(await billing.chargeOverageBlocks('w1')).toBe(0)
  })
  it('handles stripe.invoices.pay throwing (dunning fallback)', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 150 }))
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 'sub_x', stripeCustomerId: 'cus_x',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    const origPay = stripeInvoicesPay
    stripeInvoicesPay = async () => { throw new Error('card declined') }
    try {
      const n = await billing.chargeOverageBlocks('w1')
      expect(n).toBe(1)
    } finally {
      stripeInvoicesPay = origPay
    }
  })
  it('returns 0 and logs when Stripe invoiceItems.create throws', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    wallets.set('w1', freshWallet({ overageAccumulatedUsd: 150 }))
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 'sub_x', stripeCustomerId: 'cus_x',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    const orig = stripeInvoiceItemsCreate
    stripeInvoiceItemsCreate = async () => { throw new Error('stripe down') }
    try {
      expect(await billing.chargeOverageBlocks('w1')).toBe(0)
    } finally {
      stripeInvoiceItemsCreate = orig
    }
  })
})

// ============================================================================
// reportOverageToStripe (deprecated shim)
// ============================================================================
describe('reportOverageToStripe', () => {
  it('delegates to chargeOverageBlocks', async () => {
    await billing.reportOverageToStripe('w1', 0)
    // No-op without Stripe key — just shouldn't throw
  })
})

// ============================================================================
// syncFromStripe
// ============================================================================
describe('syncFromStripe', () => {
  const base = {
    stripeSubscriptionId: 'sub_x', stripeCustomerId: 'cus_x',
    workspaceId: 'w1', planId: 'pro',
    status: 'active' as const, billingInterval: 'monthly' as const,
    currentPeriodStart: today, currentPeriodEnd: today,
  }
  it('creates new subscription with default seats=1', async () => {
    await billing.syncFromStripe(base)
    expect(subs.get('w1')?.[0].seats).toBe(1)
  })
  it('clamps seats below 1 to 1', async () => {
    await billing.syncFromStripe({ ...base, seats: 0 })
    expect(subs.get('w1')?.[0].seats).toBe(1)
  })
  it('passes through explicit seats', async () => {
    await billing.syncFromStripe({ ...base, seats: 5 })
    expect(subs.get('w1')?.[0].seats).toBe(5)
  })
  it('updates existing subscription', async () => {
    await billing.syncFromStripe(base)
    await billing.syncFromStripe({ ...base, planId: 'business' })
    expect(subs.get('w1')?.[0].planId).toBe('business')
  })
  it('respects cancelAtPeriodEnd', async () => {
    await billing.syncFromStripe({ ...base, cancelAtPeriodEnd: true })
    expect(subs.get('w1')?.[0].cancelAtPeriodEnd).toBe(true)
  })

  // SHO-687 AC3: the row's `stripeSubscriptionId` is the only pointer to the
  // subscription we bill against, so a *live* row is never swapped silently.
  describe('a live row is never silently repointed', () => {
    it('refuses a different subscription id without an explicit supersede', async () => {
      await billing.syncFromStripe(base)
      await expect(
        billing.syncFromStripe({ ...base, stripeSubscriptionId: 'sub_other', planId: 'business' }),
      ).rejects.toThrow(billing.DuplicateSubscriptionError)
      expect(subs.get('w1')?.[0].stripeSubscriptionId).toBe('sub_x')
      expect(subs.get('w1')?.[0].planId).toBe('pro')
    })

    it('replaces the row when the caller names the subscription it supersedes', async () => {
      await billing.syncFromStripe(base)
      await billing.syncFromStripe(
        { ...base, stripeSubscriptionId: 'sub_other', planId: 'business' },
        { supersedes: 'sub_x' },
      )
      expect(subs.get('w1')?.[0].stripeSubscriptionId).toBe('sub_other')
      expect(subs.get('w1')?.[0].planId).toBe('business')
    })

    it('allows a swap over a canceled row — that is a normal re-subscribe', async () => {
      await billing.syncFromStripe(base)
      await billing.syncFromStripe({ ...base, status: 'canceled' })
      await billing.syncFromStripe({ ...base, stripeSubscriptionId: 'sub_new' })
      expect(subs.get('w1')?.[0].stripeSubscriptionId).toBe('sub_new')
    })

    it('a same-subscription write is always allowed', async () => {
      await billing.syncFromStripe(base)
      await billing.syncFromStripe({ ...base, seats: 4 })
      expect(subs.get('w1')?.[0].seats).toBe(4)
    })
  })

  // The enum cannot hold Stripe's `unpaid`, so writing it raw made the upsert
  // throw and left the row on a stale status while Stripe billed the card.
  it('stores Stripe `unpaid` as `past_due` rather than throwing', async () => {
    await billing.syncFromStripe({ ...base, status: 'unpaid' as any })
    expect(subs.get('w1')?.[0].status).toBe('past_due')
  })
})

// ============================================================================
// getUsageEvents
// ============================================================================
describe('getUsageEvents', () => {
  beforeEach(() => {
    for (let i = 0; i < 3; i++) {
      usageEvents.push({
        id: `ue${i}`, workspaceId: 'w1', projectId: `p${i % 2}`, memberId: 'u1',
        actionType: 'x', rawUsd: null, billedUsd: 0.1, source: 'daily',
        balanceBefore: 0, balanceAfter: 0, actionMetadata: null, createdAt: new Date(),
      })
    }
  })
  it('returns all events for a workspace', async () => {
    expect((await billing.getUsageEvents('w1')).length).toBeGreaterThanOrEqual(3)
  })
  it('filters by projectId', async () => {
    const r = await billing.getUsageEvents('w1', { projectId: 'p0' })
    expect(r.every((e: any) => e.projectId === 'p0')).toBe(true)
  })
  it('respects limit + offset', async () => {
    expect((await billing.getUsageEvents('w1', { limit: 1, offset: 1 })).length).toBe(1)
  })
})

// ============================================================================
// billing account
// ============================================================================
describe('getBillingAccount / upsertBillingAccount', () => {
  it('returns null when missing', async () => {
    expect(await billing.getBillingAccount('w1')).toBeNull()
  })
  it('creates then updates an account', async () => {
    await billing.upsertBillingAccount('w1', { stripeCustomerId: 'cus_x' })
    expect((await billing.getBillingAccount('w1'))?.stripeCustomerId).toBe('cus_x')
    await billing.upsertBillingAccount('w1', { stripeCustomerId: 'cus_y' })
    expect((await billing.getBillingAccount('w1'))?.stripeCustomerId).toBe('cus_y')
  })
})

// ============================================================================
// Membership + seat sync
// ============================================================================
describe('countActiveWorkspaceMembers', () => {
  it('returns 1 floor even with zero members', async () => {
    expect(await billing.countActiveWorkspaceMembers('w1')).toBe(1)
  })
  it('dedupes by userId across overlapping rows', async () => {
    members.push(
      { workspaceId: 'w1', userId: 'u1', projectId: null },
      { workspaceId: 'w1', userId: 'u1', projectId: null },
      { workspaceId: 'w1', userId: 'u2', projectId: null },
    )
    expect(await billing.countActiveWorkspaceMembers('w1')).toBe(2)
  })
})

describe('syncSeatsFromMembership', () => {
  it('returns no_active_subscription when none', async () => {
    expect((await billing.syncSeatsFromMembership('w1')).reason).toBe('no_active_subscription')
  })
  it('skips basic plan', async () => {
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'basic', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    expect((await billing.syncSeatsFromMembership('w1')).reason).toBe('basic_plan_single_seat')
  })
  it('returns ok when already in sync', async () => {
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    const r = await billing.syncSeatsFromMembership('w1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(1)
  })
  it('updates DB only when Stripe is unconfigured', async () => {
    delete (process.env as any).STRIPE_SECRET_KEY
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    members.push(
      { workspaceId: 'w1', userId: 'u1', projectId: null },
      { workspaceId: 'w1', userId: 'u2', projectId: null },
      { workspaceId: 'w1', userId: 'u3', projectId: null },
    )
    const r = await billing.syncSeatsFromMembership('w1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(3)
    expect(r.reason).toBe('stripe_unconfigured')
    expect(subs.get('w1')?.[0].seats).toBe(3)
  })
  it('drives Stripe item quantity when configured', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    members.push(
      { workspaceId: 'w1', userId: 'u1', projectId: null },
      { workspaceId: 'w1', userId: 'u2', projectId: null },
    )
    const r = await billing.syncSeatsFromMembership('w1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(2)
    const u = stripeCalls.find((c) => c.method === 'subscriptionItems.update')!
    expect(u.args[1].quantity).toBe(2)
    expect(u.args[1].proration_behavior).toBe('always_invoice')
  })
  it('returns no_seat_item when no licensed item found', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    // Need 2+ members so desiredStripeSeats(=2) differs from sub.seats(=1)
    members.push(
      { workspaceId: 'w1', userId: 'u1', projectId: null },
      { workspaceId: 'w1', userId: 'u2', projectId: null },
    )
    const orig = stripeSubscriptionsRetrieve
    stripeSubscriptionsRetrieve = async () => ({ items: { data: [{ id: 'si_metered', price: { id: 'price_overage_x' } }] } }) as any
    try {
      expect((await billing.syncSeatsFromMembership('w1')).reason).toBe('no_seat_item')
    } finally {
      stripeSubscriptionsRetrieve = orig
    }
  })
  it('returns error on exception', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test'
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    members.push(
      { workspaceId: 'w1', userId: 'u1', projectId: null },
      { workspaceId: 'w1', userId: 'u2', projectId: null },
    )
    const orig = stripeSubscriptionsRetrieve
    stripeSubscriptionsRetrieve = async () => { throw new Error('boom') }
    try {
      expect((await billing.syncSeatsFromMembership('w1')).reason).toBe('error')
    } finally {
      stripeSubscriptionsRetrieve = orig
    }
  })
  it('clamps a trialing subscription to TRIAL_MAX_SEATS', async () => {
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'trialing', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    for (let i = 1; i <= TRIAL_MAX_SEATS + 3; i++) {
      members.push({ workspaceId: 'w1', userId: `u${i}`, projectId: null })
    }
    const r = await billing.syncSeatsFromMembership('w1')
    expect(r.ok).toBe(true)
    expect(r.seats).toBe(TRIAL_MAX_SEATS)
    expect(subs.get('w1')?.[0].seats).toBe(TRIAL_MAX_SEATS)
  })
  it('does not clamp an active subscription', async () => {
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 's', stripeCustomerId: 'c',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
    }])
    for (let i = 1; i <= TRIAL_MAX_SEATS + 3; i++) {
      members.push({ workspaceId: 'w1', userId: `u${i}`, projectId: null })
    }
    const r = await billing.syncSeatsFromMembership('w1')
    expect(r.seats).toBe(TRIAL_MAX_SEATS + 3)
  })
})

// ============================================================================
// assertTrialSeatRoom — the trial seat cap (SHO-422)
// ============================================================================

function seedTrial(workspaceId: string, status = 'trialing') {
  subs.set(workspaceId, [{
    id: `s_${workspaceId}`, workspaceId, stripeSubscriptionId: 's', stripeCustomerId: 'c',
    planId: 'pro', seats: 1, status, billingInterval: 'monthly',
    currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false, createdAt: today,
  }])
}

function seedMembers(workspaceId: string, count: number) {
  for (let i = 1; i <= count; i++) {
    members.push({ workspaceId, userId: `${workspaceId}_u${i}`, projectId: null })
  }
}

describe('assertTrialSeatRoom', () => {
  it('allows any seat count when the workspace is not trialing', async () => {
    seedTrial('w1', 'active')
    seedMembers('w1', TRIAL_MAX_SEATS + 5)
    expect(await billing.assertTrialSeatRoom('w1')).toEqual({ ok: true })
  })

  it('allows any seat count with no subscription at all', async () => {
    seedMembers('w1', TRIAL_MAX_SEATS + 5)
    expect(await billing.assertTrialSeatRoom('w1')).toEqual({ ok: true })
  })

  it('allows the join that lands exactly on the cap', async () => {
    seedTrial('w1')
    seedMembers('w1', TRIAL_MAX_SEATS - 1)
    expect(await billing.assertTrialSeatRoom('w1')).toEqual({ ok: true })
  })

  it('refuses the join that would exceed the cap', async () => {
    seedTrial('w1')
    seedMembers('w1', TRIAL_MAX_SEATS)
    expect(await billing.assertTrialSeatRoom('w1')).toEqual({
      ok: false,
      code: 'trial_seat_limit',
      maxSeats: TRIAL_MAX_SEATS,
    })
  })

  it('refuses a multi-seat add that would exceed the cap', async () => {
    seedTrial('w1')
    seedMembers('w1', TRIAL_MAX_SEATS - 1)
    expect((await billing.assertTrialSeatRoom('w1', 2)).ok).toBe(false)
  })

  it('counts granted free seats against the cap', async () => {
    seedTrial('w1')
    seedMembers('w1', TRIAL_MAX_SEATS + 1)
    grants.set('w1', [{
      id: 'g1', workspaceId: 'w1', freeSeats: 2, monthlyIncludedUsd: 0, planId: null,
      startsAt: new Date(today.getTime() - 86_400_000), expiresAt: null,
    }])
    expect(await billing.assertTrialSeatRoom('w1')).toEqual({ ok: true })
  })

  it('counts a child workspace against the parent trial', async () => {
    workspaces.set('parent', { id: 'parent', name: 'Parent', slug: 'parent', parentWorkspaceId: null })
    workspaces.set('child', { id: 'child', name: 'Child', slug: 'child', parentWorkspaceId: 'parent' })
    seedTrial('parent')
    seedMembers('parent', TRIAL_MAX_SEATS)
    expect((await billing.assertTrialSeatRoom('child')).ok).toBe(false)
  })
})

describe('canManageBilling', () => {
  it('allows the owner', () => {
    expect(billing.canManageBilling({ role: 'owner', isBillingAdmin: false })).toBe(true)
  })
  it('allows an admin', () => {
    expect(billing.canManageBilling({ role: 'admin', isBillingAdmin: false })).toBe(true)
  })
  it('allows a member granted billing admin', () => {
    expect(billing.canManageBilling({ role: 'member', isBillingAdmin: true })).toBe(true)
  })
  it('refuses a plain member', () => {
    expect(billing.canManageBilling({ role: 'member', isBillingAdmin: false })).toBe(false)
  })
  it('refuses a non-member', () => {
    expect(billing.canManageBilling(null)).toBe(false)
  })
})

// ============================================================================
// setUsageBasedPricing
// ============================================================================
describe('setUsageBasedPricing', () => {
  it('creates a wallet when none exists', async () => {
    setPlan('pro')
    const w = await billing.setUsageBasedPricing('w1', { overageEnabled: true })
    expect(w.overageEnabled).toBe(true)
    expect(wallets.get('w1')?.overageEnabled).toBe(true)
  })
  it('updates existing wallet flags', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet())
    await billing.setUsageBasedPricing('w1', { overageEnabled: true, overageHardLimitUsd: 500 })
    expect(wallets.get('w1')?.overageHardLimitUsd).toBe(500)
  })
  it('supports clearing the hard limit', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({ overageHardLimitUsd: 100 }))
    await billing.setUsageBasedPricing('w1', { overageEnabled: true, overageHardLimitUsd: null })
    expect(wallets.get('w1')?.overageHardLimitUsd).toBeNull()
  })
  // Regression for incident 2026-08-06: overage with nothing to bill against
  // accrues a balance `chargeOverageBlocks` can only defer, so it must be
  // refused rather than trusted from the request body.
  it('refuses to enable overage with no subscription and no paid grant', async () => {
    wallets.set('w1', freshWallet())
    await expect(
      billing.setUsageBasedPricing('w1', { overageEnabled: true }),
    ).rejects.toThrow(billing.OVERAGE_REQUIRES_SUBSCRIPTION)
    expect(wallets.get('w1')?.overageEnabled).toBe(false)
  })
  it('always allows turning overage off, even with no entitlement', async () => {
    wallets.set('w1', freshWallet({ overageEnabled: true, overageHardLimitUsd: 5 }))
    const w = await billing.setUsageBasedPricing('w1', { overageEnabled: false })
    expect(w.overageEnabled).toBe(false)
  })
  it('clamps a grant-only workspace to the grant overage cap instead of uncapping', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: today, expiresAt: null }])
    wallets.set('w1', freshWallet({ overageHardLimitUsd: billing.GRANT_ONLY_OVERAGE_HARD_LIMIT_USD }))
    await billing.setUsageBasedPricing('w1', { overageEnabled: true, overageHardLimitUsd: null })
    expect(wallets.get('w1')?.overageHardLimitUsd).toBe(billing.GRANT_ONLY_OVERAGE_HARD_LIMIT_USD)
  })
  it('lets a grant-only workspace tighten its cap below the grant ceiling', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: today, expiresAt: null }])
    wallets.set('w1', freshWallet())
    await billing.setUsageBasedPricing('w1', { overageEnabled: true, overageHardLimitUsd: 1 })
    expect(wallets.get('w1')?.overageHardLimitUsd).toBe(1)
  })
})

// ============================================================================
// Coverage gap-closers — consumeUsage transactional branches
// Targets uncovered lines: 257, 400-404, 443-459, 461, 472, 477-483, 532-540,
// 556-563, 573-579, 640-647.
// ============================================================================

describe('consumeUsage — FK retry (L398-404, isFkConstraintError branches)', () => {
  it('retries on usage_events_projectId_fkey P2003 then succeeds', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    let calls = 0
    usageEventCreateImpl = (data) => {
      calls += 1
      if (calls === 1) {
        const err: any = new Error('FK constraint')
        err.code = 'P2003'
        err.meta = { field_name: 'usage_events_projectId_fkey' }
        throw err
      }
      const ev: UsageEvent = {
        id: `ue_${usageEvents.length + 1}`,
        workspaceId: data.workspaceId,
        projectId: data.projectId ?? null,
        memberId: data.memberId,
        actionType: data.actionType,
        rawUsd: data.rawUsd ?? null,
        billedUsd: data.billedUsd,
        source: data.source,
        balanceBefore: data.balanceBefore,
        balanceAfter: data.balanceAfter,
        actionMetadata: data.actionMetadata ?? null,
        createdAt: new Date(),
      }
      usageEvents.push(ev)
      return ev
    }
    const realSetTimeout = setTimeout
    ;(globalThis as any).setTimeout = (cb: any) => realSetTimeout(cb, 0)
    try {
      const r = await billing.consumeUsage({
        workspaceId: 'w1', projectId: 'proj-1', memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      })
      expect(r.success).toBe(true)
      expect(calls).toBe(2)
    } finally {
      ;(globalThis as any).setTimeout = realSetTimeout
    }
  })

  it('re-throws non-FK errors immediately', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    usageEventCreateImpl = () => { throw new Error('connection reset') }
    await expect(
      billing.consumeUsage({
        workspaceId: 'w1', projectId: 'proj-1', memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      }),
    ).rejects.toThrow(/connection reset/)
  })

  it('re-throws FK errors after exhausting retry attempts', async () => {
    // Uncapped plan so the (non-transactional) retry loop always reaches the
    // usage-event create — keeps this FK test independent of window cap tuning.
    setPlan('enterprise')
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    usageEventCreateImpl = () => {
      const err: any = new Error('FK constraint')
      err.code = 'P2003'
      err.meta = { field_name: 'usage_events_projectId_fkey' }
      throw err
    }
    const realSetTimeout = setTimeout
    ;(globalThis as any).setTimeout = (cb: any) => realSetTimeout(cb, 0)
    try {
      await expect(
        billing.consumeUsage({
          workspaceId: 'w1', projectId: 'proj-1', memberId: 'u1',
          actionType: 'x', billedUsd: 0.1,
        }),
      ).rejects.toThrow(/FK constraint/)
    } finally {
      ;(globalThis as any).setTimeout = realSetTimeout
    }
  })

  it('does NOT retry FK errors when projectId is null', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    let calls = 0
    usageEventCreateImpl = () => {
      calls += 1
      const err: any = new Error('FK constraint')
      err.code = 'P2003'
      err.meta = { field_name: 'usage_events_projectId_fkey' }
      throw err
    }
    await expect(
      billing.consumeUsage({
        workspaceId: 'w1', projectId: null, memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      }),
    ).rejects.toThrow()
    expect(calls).toBe(1)
  })

  it('isFkConstraintError returns false for P2002 (different code)', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    usageEventCreateImpl = () => {
      const err: any = new Error('unique violation')
      err.code = 'P2002'
      err.meta = { field_name: 'usage_events_projectId_fkey' }
      throw err
    }
    await expect(
      billing.consumeUsage({
        workspaceId: 'w1', projectId: 'p1', memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      }),
    ).rejects.toThrow(/unique violation/)
  })

  it('isFkConstraintError returns false for P2003 with wrong field_name', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    usageEventCreateImpl = () => {
      const err: any = new Error('FK other')
      err.code = 'P2003'
      err.meta = { field_name: 'usage_events_memberId_fkey' }
      throw err
    }
    await expect(
      billing.consumeUsage({
        workspaceId: 'w1', projectId: 'p1', memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      }),
    ).rejects.toThrow(/FK other/)
  })

  it('isFkConstraintError returns false for non-object errors', async () => {
    wallets.set('w1', freshWallet({ dailyIncludedUsd: 1, monthlyIncludedUsd: 0 }))
    usageEventCreateImpl = () => { throw 'just a string' }
    await expect(
      billing.consumeUsage({
        workspaceId: 'w1', projectId: 'p1', memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      }),
    ).rejects.toBe('just a string')
  })
})

describe('consumeUsage — wallet allocation fallback (L532-540)', () => {
  it('returns failure when allocateFreeWallet throws and wallet stays missing', async () => {
    const origCreate = prismaApi.usageWallet.create
    prismaApi.usageWallet.create = async () => { throw new Error('allocate explosion') }
    try {
      const r = await billing.consumeUsage({
        workspaceId: 'w1', projectId: null, memberId: 'u1',
        actionType: 'x', billedUsd: 0.1,
      })
      expect(r.success).toBe(false)
      expect(r.error).toMatch(/No usage wallet found/)
    } finally {
      prismaApi.usageWallet.create = origCreate
    }
  })

  it('allocates a wallet on the fly when none pre-exists', async () => {
    const r = await billing.consumeUsage({
      workspaceId: 'w1', projectId: null, memberId: 'u1',
      actionType: 'x', billedUsd: 0.1,
    })
    expect(r.success).toBe(true)
    expect(wallets.get('w1')).toBeDefined()
  })
})

/**
 * A date that sits inside the UTC month `monthsBack` months before now, on
 * day 15. Day 15 exists in every month, so this can never roll forward into
 * the current month the way `setUTCMonth(getUTCMonth() - 1)` does on the
 * 29th–31st (e.g. Sep 31 normalizes to Oct 1, i.e. "this month").
 */
function utcMonthOffset(monthsBack: number): Date {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 15))
}

/**
 * Seeds prior-period overage and asserts the month boundary zeroed it. Shared
 * by the plain test and the pinned-clock guard so both exercise the same path.
 */
async function expectMonthRolloverZerosOverage() {
  const lastMonth = utcMonthOffset(1)
  const now = new Date()
  // Precondition: the seeded reset is genuinely in an earlier UTC month.
  expect(
    lastMonth.getUTCFullYear() !== now.getUTCFullYear() ||
    lastMonth.getUTCMonth() !== now.getUTCMonth(),
  ).toBe(true)
  // Window is exhausted so the charge takes the overage path; the month
  // boundary should have already zeroed prior overage accumulation.
  const start = now0()
  setPlan('pro')
  wallets.set('w1', freshWallet({
    overageEnabled: true, overageHardLimitUsd: 1000,
    overageAccumulatedUsd: 25, overageBilledUsd: 100,
    overagePaidBlocks: 1,
    lastMonthlyReset: lastMonth,
    fiveHourWindowStart: start, fiveHourUsedUsd: 50,
    weeklyWindowStart: start, weeklyUsedUsd: 50,
  }))
  const r = await billing.consumeUsage({
    workspaceId: 'w1', projectId: null, memberId: 'u1',
    actionType: 'x', billedUsd: 5,
  })
  expect(r.success).toBe(true)
  expect(r.source).toBe('overage')
  const w = wallets.get('w1')!
  // Prior 25 of usage is settled by the $100 already billed; the $75 the
  // customer paid ahead of use is prepaid credit and rolls into the new period
  // (§E), so `billed` starts at 75 rather than 0 and 5 accrues on top.
  expect(w.overageAccumulatedUsd).toBe(5)
  expect(w.overageBilledUsd).toBe(75)
  expect(+w.lastMonthlyReset).toBeGreaterThan(+lastMonth)
}

describe('consumeUsage — monthly boundary resets overage bookkeeping', () => {
  it('zeros accumulated/billed overage and advances lastMonthlyReset on month rollover', async () => {
    await expectMonthRolloverZerosOverage()
  })

  it('does not drain the legacy monthly included pool on a normal charge', async () => {
    wallets.set('w1', freshWallet({ monthlyIncludedUsd: 100 }))
    const r = await billing.consumeUsage({
      workspaceId: 'w1', projectId: null, memberId: 'u1',
      actionType: 'x', billedUsd: 0.1,
    })
    expect(r.success).toBe(true)
    expect(r.source).toBe('window')
    // The vestigial monthly pool is untouched by the window path.
    expect(wallets.get('w1')!.monthlyIncludedUsd).toBe(100)
  })
})

// The rollover assertion must hold whatever today's day of the month is — the
// original `setUTCMonth(m - 1)` arithmetic landed back in the current month on
// the 29th–31st and turned the required CI check red for every open PR.
describe('month rollover precondition — any day of the month', () => {
  const clocks = [
    '2026-10-31T00:19:00Z', // the day it broke: 31st -> "Sep 31" -> Oct 1
    '2026-03-31T12:00:00Z',
    '2026-08-30T23:59:59Z',
    '2026-12-31T23:59:59Z', // month end at a year end
    '2026-01-01T00:00:00Z', // year boundary
    '2026-01-15T00:00:00Z', // ordinary mid-month day
  ]
  for (const iso of clocks) {
    it(`zeros prior overage with the clock pinned to ${iso}`, async () => {
      setSystemTime(new Date(iso))
      await expectMonthRolloverZerosOverage()
    })
  }
})

// ============================================================================
// Pooled child workspaces (Business/Enterprise parent)
// ============================================================================
describe('pooled child workspaces', () => {
  function setupFamily() {
    workspaces.set('parent', { id: 'parent', name: 'Parent', slug: 'parent', parentWorkspaceId: null })
    workspaces.set('child', { id: 'child', name: 'Child', slug: 'child', parentWorkspaceId: 'parent' })
  }

  it('resolveBillingWorkspaceId returns the parent for a child and self for a top-level workspace', async () => {
    setupFamily()
    expect(await billing.resolveBillingWorkspaceId('child')).toBe('parent')
    expect(await billing.resolveBillingWorkspaceId('parent')).toBe('parent')
    // Unknown workspace resolves to itself (no row -> no parent).
    expect(await billing.resolveBillingWorkspaceId('ghost')).toBe('ghost')
  })

  it('getEffectivePlanId for a child resolves to the parent plan', async () => {
    setupFamily()
    setPlan('business', 3, 'parent')
    expect(await billing.getEffectivePlanId('child')).toBe('business')
    // The child itself has no subscription row.
    expect(subs.get('child')).toBeUndefined()
  })

  it('getUsageWallet for a child returns the parent wallet', async () => {
    setupFamily()
    wallets.set('parent', freshWallet({ workspaceId: 'parent' }))
    const w = await billing.getUsageWallet('child')
    expect(w?.workspaceId).toBe('parent')
  })

  it('consumeUsage on a child debits the parent wallet but attributes the event to the child', async () => {
    setupFamily()
    setPlan('business', 3, 'parent') // finite rolling windows
    wallets.set('parent', freshWallet({ workspaceId: 'parent' }))

    const r = await billing.consumeUsage({
      workspaceId: 'child', projectId: null, memberId: 'u1',
      actionType: 'ai_proxy_completion', billedUsd: 0.5,
    })

    expect(r.success).toBe(true)
    // The child never gets its own wallet — usage is pooled to the parent.
    expect(wallets.get('child')).toBeUndefined()
    expect(wallets.get('parent')!.fiveHourUsedUsd).toBeGreaterThan(0)
    // The usage event is still attributed to the child for per-child reporting.
    const ev = usageEvents.find((e) => e.actionType === 'ai_proxy_completion')
    expect(ev?.workspaceId).toBe('child')
  })

  it('countActiveWorkspaceMembers pools distinct members across the family', async () => {
    setupFamily()
    members.push(
      { workspaceId: 'parent', userId: 'u1', projectId: null },
      { workspaceId: 'child', userId: 'u2', projectId: null },
      { workspaceId: 'child', userId: 'u1', projectId: null }, // same user counts once
    )
    // Counting from either the parent or a child yields the family total.
    expect(await billing.countActiveWorkspaceMembers('parent')).toBe(2)
    expect(await billing.countActiveWorkspaceMembers('child')).toBe(2)
  })
})

// ============================================================================
// Desktop-hosted workspaces (SHO-472): plan inherited from host's workspace
// ============================================================================
// A workspace with hostInstanceId set has no subscription of its own.
// resolveBillingWorkspaceId must follow hostInstanceId → Instance.workspaceId
// so the host's entitlement is used for model-tier and usage-window checks.
describe('desktop-hosted workspace inherits the host workspace plan (SHO-472)', () => {
  function setupHosted({
    instanceUserId = 'russell',
    instanceMemberOfHosted = true,
    payerRole = 'owner',
    payerBillingAdmin = false,
  }: {
    instanceUserId?: string | null
    instanceMemberOfHosted?: boolean
    payerRole?: 'owner' | 'admin' | 'member' | null
    payerBillingAdmin?: boolean
  } = {}) {
    // Hosted workspace: no subscription, no grant — only a hostInstanceId.
    workspaces.set('hosted', {
      id: 'hosted',
      name: 'Local User Personal',
      slug: 'hosted',
      parentWorkspaceId: null,
      hostInstanceId: 'inst-1',
    })
    // The desktop owner's cloud workspace — has an enterprise grant.
    workspaces.set('odin', {
      id: 'odin',
      name: 'Odin AI',
      slug: 'odin',
      parentWorkspaceId: null,
    })
    // The pairing instance: registered under the owner's cloud workspace.
    instances.set('inst-1', { id: 'inst-1', workspaceId: 'odin', userId: instanceUserId ?? null })
    // Owner is a member of the hosted workspace (the safety guard).
    if (instanceMemberOfHosted && instanceUserId) {
      members.push({ workspaceId: 'hosted', userId: instanceUserId, projectId: null })
    }
    // The desktop owner's standing in the paying workspace (SEC-29).
    if (payerRole && instanceUserId) {
      members.push({ workspaceId: 'odin', userId: instanceUserId, projectId: null, role: payerRole, isBillingAdmin: payerBillingAdmin } as any)
    }
    // Enterprise grant on the host's cloud workspace (not on the hosted workspace).
    const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)
    grants.set('odin', [{ id: 'g1', workspaceId: 'odin', freeSeats: 0, monthlyIncludedUsd: 0, planId: 'enterprise', startsAt: new Date(0), expiresAt: future }])
  }

  it('resolveBillingWorkspaceId returns the host workspace id', async () => {
    setupHosted()
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('odin')
  })

  it('getEffectivePlanId for a hosted workspace resolves to the host plan', async () => {
    setupHosted()
    expect(await billing.getEffectivePlanId('hosted')).toBe('enterprise')
  })

  it('workspace-plan paidTier is true for a hosted workspace whose host has a grant', async () => {
    setupHosted()
    wallets.set('odin', freshWallet({ workspaceId: 'odin' }))
    const status = await billing.getOverageStatus('hosted')
    expect(status.paidTier).toBe(true)
  })

  it('falls back to the hosted workspace plan when the instance owner is not a member', async () => {
    setupHosted({ instanceMemberOfHosted: false })
    // No membership → safety guard blocks the hop → resolve to self → free
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('hosted')
    expect(await billing.getEffectivePlanId('hosted')).toBe('free')
  })

  it('SEC-29: a plain member of the paying workspace cannot lend its plan', async () => {
    setupHosted({ payerRole: 'member' })
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('hosted')
    expect(await billing.getEffectivePlanId('hosted')).toBe('free')
  })

  it('SEC-29: an admin who is not a billing admin cannot lend its plan', async () => {
    setupHosted({ payerRole: 'admin' })
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('hosted')
  })

  it('SEC-29: a billing admin of the paying workspace can', async () => {
    setupHosted({ payerRole: 'member', payerBillingAdmin: true })
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('odin')
  })

  it('SEC-29: someone removed from the paying workspace keeps nothing', async () => {
    setupHosted({ payerRole: null })
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('hosted')
    expect(await billing.getEffectivePlanId('hosted')).toBe('free')
  })

  it('falls back when the instance has no userId (legacy row)', async () => {
    setupHosted({ instanceUserId: null })
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('hosted')
  })

  it('falls back when the instance row is missing (unpaired or deleted)', async () => {
    workspaces.set('hosted', { id: 'hosted', name: 'Orphan', slug: 'orphan', parentWorkspaceId: null, hostInstanceId: 'gone' })
    expect(await billing.resolveBillingWorkspaceId('hosted')).toBe('hosted')
  })
})

// ============================================================================
// Shogo credit reaches the personal workspace
// ============================================================================
// Credit is granted on the user's team workspace, and the personal workspace
// draws it: Personal is not a billing entity, so its plan, wallet and credit are
// the Team's (`resolveBillingWorkspaceId`). The free windows that gate a call
// therefore belong to the Team too — a Personal wallet's counters no longer
// gate anything.
describe("personal workspace draws the owner's Shogo credit", () => {
  function setupPersonalWithCredit(creditOver: Partial<CreditGrant> = {}) {
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    workspaces.set('personal', { id: 'personal', name: 'Personal', slug: 'personal', kind: 'personal', parentWorkspaceId: null } as any)
    workspaces.set('team', { id: 'team', name: 'Team', slug: 'team', kind: 'team', parentWorkspaceId: null } as any)
    members.push(
      { workspaceId: 'personal', userId: 'u1', projectId: null, role: 'owner' } as any,
      { workspaceId: 'team', userId: 'u1', projectId: null, role: 'owner' } as any,
    )
    // The account's free windows are spent, so credit is the only source left.
    wallets.set('personal', freshWallet({ workspaceId: 'personal' }))
    wallets.set('team', freshWallet({
      workspaceId: 'team',
      fiveHourWindowStart: new Date(),
      fiveHourUsedUsd: 0.5,
      weeklyWindowStart: new Date(),
      weeklyUsedUsd: 2,
    }))
    creditGrants.push({
      id: 'cg-team',
      workspaceId: 'team',
      source: 'signup',
      sourceRef: 'signup:team:stage1',
      amountUsd: 10,
      remainingUsd: 10,
      expiresAt: future,
      revokedAt: null,
      createdAt: new Date(),
      ...creditOver,
    })
  }

  it('admits a chat turn on the team workspace\'s credit', async () => {
    setupPersonalWithCredit()
    const check = await billing.checkUsageBalance('personal', 0.001, undefined, { shogoCredit: 'turn' })
    expect(check.ok).toBe(true)
  })

  // Credit is opt-in at the call site: the same workspace with the same balance
  // is refused when the caller did not ask for it (voice, media, jobs, …).
  it('refuses the same call when the caller did not opt in', async () => {
    setupPersonalWithCredit()
    const check = await billing.checkUsageBalance('personal', 0.001)
    expect(check.ok).toBe(false)
  })

  it('debits a Hoshi call from the team workspace grant, attributing the event to the personal one', async () => {
    setupPersonalWithCredit()
    const result = await billing.consumeUsage({
      workspaceId: 'personal',
      memberId: 'm1',
      projectId: null,
      actionType: 'ai_proxy_completion',
      billedUsd: 0.05,
      rawUsd: 0.02,
      shogoCreditModel: 'hoshi-2.0',
    })
    expect(result.success).toBe(true)
    expect(result.source).toBe('promo')
    expect(creditGrants[0].remainingUsd).toBeCloseTo(9.95, 10)
    expect(usageEvents.at(-1)).toMatchObject({ workspaceId: 'personal', source: 'promo' })
    expect(usageEvents.at(-1)!.actionMetadata).toMatchObject({ shogoCreditGrantIds: ['cg-team'] })
  })

  it('refuses a non-Hoshi call with the reason that sends the user to Hoshi', async () => {
    setupPersonalWithCredit()
    const result = await billing.consumeUsage({
      workspaceId: 'personal',
      memberId: 'm1',
      projectId: null,
      actionType: 'ai_proxy_completion',
      billedUsd: 0.05,
      rawUsd: 0.02,
      shogoCreditModel: 'claude-opus-4-7',
    })
    expect(result.success).toBe(false)
    expect(result.reason).toBe('shogo_credit_hoshi_only')
    expect(creditGrants[0].remainingUsd).toBe(10)
  })

  it('blocks when the credit has expired', async () => {
    setupPersonalWithCredit({ expiresAt: new Date(Date.now() - 1000) })
    const check = await billing.checkUsageBalance('personal', 0.001, undefined, { shogoCredit: 'turn' })
    expect(check.ok).toBe(false)
  })
})

// ============================================================================
// Every paid call leaves a usage row (SHO-599)
//
// The proxy and the session closer debit only after the provider has already
// charged us. A refused debit used to write nothing at all, which is how
// $5,126 of a $17,266 Anthropic bill vanished from `usage_events`.
// ============================================================================
describe('a refused debit still records the provider spend (SHO-599)', () => {
  const debit = (over: Record<string, unknown> = {}) => ({
    workspaceId: 'w1',
    projectId: null,
    memberId: 'u1',
    actionType: 'ai_proxy_completion' as const,
    rawUsd: 3,
    billedUsd: 3,
    ...over,
  })

  const exhaustedFree = {
    overageEnabled: false,
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 0.5, // free 5h cap 0.2
    weeklyWindowStart: now0(), weeklyUsedUsd: 2,        // free weekly cap 0.5
  }
  // Pro limits are $1.60 / 5h and $4 / week; both windows have to be full for
  // the "a window is exhausted" branch to be reached on that plan.
  const exhaustedPro = {
    overageEnabled: false,
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 2,
    weeklyWindowStart: now0(), weeklyUsedUsd: 5,
  }

  function expectOneRefusedRow(reason: string) {
    expect(usageEvents).toHaveLength(1)
    const row = usageEvents[0]!
    expect(row.billedUsd).toBe(0)
    expect(row.rawUsd).toBe(3)
    expect(row.source).toBe('refused')
    expect(row.balanceBefore).toBe(0)
    expect(row.balanceAfter).toBe(0)
    expect(row.actionMetadata.refused).toBe(true)
    expect(row.actionMetadata.refusalReason).toBe(reason)
    expect(row.actionMetadata.attemptedBilledUsd).toBe(3)
  }

  it('usage_limit_reached leaves one $0 row with the real cost', async () => {
    wallets.set('w1', freshWallet(exhaustedFree))
    const before = wallets.get('w1')!
    const r = await billing.consumeUsage(debit({ actionMetadata: { model: 'sonnet' } }))
    expect(r.success).toBe(false)
    expect(r.reason).toBe('usage_limit_reached')
    expectOneRefusedRow('usage_limit_reached')
    // The caller's own metadata rides along, so the row is attributable.
    expect(usageEvents[0]!.actionMetadata.model).toBe('sonnet')
    // Nothing charged and nothing moved, so the refusal is not a debit.
    expect(before.fiveHourUsedUsd).toBe(0.5)
    expect(before.weeklyUsedUsd).toBe(2)
    expect(before.overageAccumulatedUsd).toBe(0)
  })

  it('overage_requires_paid_plan leaves a row', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet({ ...exhaustedPro, overageEnabled: true }))
    const r = await billing.consumeUsage(debit())
    expect(r.reason).toBe('overage_requires_paid_plan')
    expectOneRefusedRow('overage_requires_paid_plan')
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(0)
    // A trial's toggle stays on: it switches on by itself after payment.
    expect(wallets.get('w1')!.overageEnabled).toBe(true)
  })

  it('overage_cap_reached leaves a row', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({
      ...exhaustedPro,
      overageEnabled: true,
      overageHardLimitUsd: 25,
      overageAccumulatedUsd: 25,
      overagePaidBlocks: 1, // the first block was prepaid (§E)
    }))
    const r = await billing.consumeUsage(debit())
    expect(r.reason).toBe('overage_cap_reached')
    expectOneRefusedRow('overage_cap_reached')
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(25)
  })

  it('overage_payment_pending leaves a row', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({
      ...exhaustedPro,
      overageEnabled: true,
      overageOutstandingInvoiceId: 'in_open',
    }))
    const r = await billing.consumeUsage(debit())
    expect(r.reason).toBe('overage_payment_pending')
    expectOneRefusedRow('overage_payment_pending')
  })

  it('entitlement_expired leaves a row and still heals the stale overage flag', async () => {
    // Overage on, but no paid entitlement behind it (free workspace).
    wallets.set('w1', freshWallet({ ...exhaustedFree, overageEnabled: true }))
    const r = await billing.consumeUsage(debit())
    expect(r.reason).toBe('entitlement_expired')
    expectOneRefusedRow('entitlement_expired')
    expect(wallets.get('w1')!.overageEnabled).toBe(false)
  })

  it('a signup trust hold leaves a row', async () => {
    trustHold = 'account_review_required'
    wallets.set('w1', freshWallet(exhaustedFree))
    const r = await billing.consumeUsage(debit())
    expect(r.success).toBe(false)
    expect(r.reason).toBe('account_review_required')
    expectOneRefusedRow('account_review_required')
  })

  it('a workspace with no wallet leaves a row', async () => {
    const origCreate = prismaApi.usageWallet.create
    prismaApi.usageWallet.create = async () => {
      const err: any = new Error('Foreign key constraint violated')
      err.code = 'P2003'
      throw err
    }
    try {
      const r = await billing.consumeUsage(debit())
      expect(r.success).toBe(false)
      expect(r.error).toContain('No usage wallet')
      expectOneRefusedRow('usage_limit_reached')
      expect(usageEvents[0]!.actionMetadata.refusalDetail).toBe('no_usage_wallet')
    } finally {
      prismaApi.usageWallet.create = origCreate
    }
  })
})

describe('the gate and the debit agree: an admitted call is debited (SHO-599)', () => {
  const call = (billedUsd = 3) => ({
    workspaceId: 'w1',
    projectId: null,
    memberId: 'u1',
    actionType: 'ai_proxy_completion' as const,
    rawUsd: billedUsd,
    billedUsd,
  })

  // Pro limits are $1.60 / 5h and $4 / week, so this leaves $0.40 of room in
  // both windows — the state that used to admit a $3 call and then refuse it.
  const almostFull = {
    overageEnabled: true,
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 1.2,
    weeklyWindowStart: now0(), weeklyUsedUsd: 3.6,
  }

  it('the last window room absorbs the whole call, then the gate refuses', async () => {
    setTrialPlan('pro') // paid tier whose card has never been charged
    wallets.set('w1', freshWallet(almostFull))
    expect((await billing.checkUsageBalance('w1')).ok).toBe(true)

    const first = await billing.consumeUsage(call(3))
    expect(first.success).toBe(true)
    expect(first.source).toBe('window')
    const w = wallets.get('w1')!
    expect(w.fiveHourUsedUsd).toBeCloseTo(4.2, 10)
    expect(w.weeklyUsedUsd).toBeCloseTo(6.6, 10)
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]!.source).toBe('window')
    expect(usageEvents[0]!.billedUsd).toBe(3)

    // The loop is closed: the next gate call sees no room and says why.
    expect(await billing.checkUsageBalance('w1')).toEqual({
      ok: false,
      reason: 'overage_requires_paid_plan',
    })

    // A third call has no room to absorb, so it is refused — and recorded.
    const third = await billing.consumeUsage(call(3))
    expect(third.success).toBe(false)
    expect(third.reason).toBe('overage_requires_paid_plan')
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents[1]!.source).toBe('refused')
    expect(usageEvents[1]!.rawUsd).toBe(3)
    // Still no further movement.
    expect(wallets.get('w1')!.fiveHourUsedUsd).toBeCloseTo(4.2, 10)
  })

  it('a call that fits keeps the plain window path', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet())
    const r = await billing.consumeUsage(call(0.5))
    expect(r.success).toBe(true)
    expect(r.source).toBe('window')
    expect(wallets.get('w1')!.fiveHourUsedUsd).toBeCloseTo(0.5, 10)
  })
})

// ============================================================================
// The same agreement on the overage-blocked path (SHO-747)
//
// `checkUsageBalance` returns on `windowRoom >= $0.001` *before* it looks at
// overage. The debit used to reach the overage branch first and refuse there,
// leaving the counters untouched — so a workspace with a fraction of a cent of
// window room and a consumed overage cap was admitted and refused on every
// call forever (~5,500 times, ~$37 of unbilled provider spend).
// ============================================================================
describe('the gate and the debit agree when overage is blocked (SHO-747)', () => {
  const call = (billedUsd = 0.02) => ({
    workspaceId: 'w1',
    projectId: null,
    memberId: 'u1',
    actionType: 'ai_proxy_completion' as const,
    rawUsd: billedUsd,
    billedUsd,
  })

  // Pro limits are $1.96 / 5h and $4.90 / week. Leave `room` in both windows.
  const withRoom = (room: number) => ({
    overageEnabled: true,
    overageHardLimitUsd: 25,
    overageAccumulatedUsd: 25, // the cap is consumed
    overageBilledUsd: 25,      // and fully invoiced, so nothing is pending
    overagePaidBlocks: 1,      // the first block was prepaid (§E)
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 1.96 - room,
    weeklyWindowStart: now0(), weeklyUsedUsd: 4.9 - room,
  })

  // Eligible account whose first block is still prepaid (§E), with `room` left
  // in both windows: the debit's overage branch blocks with
  // `overage_payment_pending` rather than accruing.
  const withPrepayPending = (room: number) => ({
    overageEnabled: true,
    overageHardLimitUsd: 25,
    overageAccumulatedUsd: 0,
    overagePaidBlocks: 0,
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 1.96 - room,
    weeklyWindowStart: now0(), weeklyUsedUsd: 4.9 - room,
  })

  /** `chargeOverageBlocks`/`armOveragePrepay` are fire-and-forget: let them run. */
  async function settleBillingSideEffects(method = 'invoices.create') {
    for (let i = 0; i < 20 && !stripeCalls.some((c) => c.method === method); i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
  }

  it('a call admitted on $0.0015 of room is charged to the window, and the loop ends', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(withRoom(0.0015)))
    expect((await billing.checkUsageBalance('w1')).ok).toBe(true)

    const first = await billing.consumeUsage(call())
    expect(first.success).toBe(true)
    expect(first.source).toBe('window')
    // Charged in full, past the plan limit, and no `refused` row.
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]!.source).toBe('window')
    expect(usageEvents[0]!.billedUsd).toBe(0.02)
    const w = wallets.get('w1')!
    expect(w.fiveHourUsedUsd).toBeCloseTo(1.9785, 10)
    expect(w.weeklyUsedUsd).toBeCloseTo(4.9185, 10)
    expect(w.overageAccumulatedUsd).toBe(25)

    // The loop is closed: no room is left, so the gate refuses instead of
    // admitting a call the debit would refuse again.
    expect((await billing.checkUsageBalance('w1')).ok).toBe(false)
  })

  it('overage_payment_pending is absorbed by the window the same way', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(withPrepayPending(0.0015)))
    expect((await billing.checkUsageBalance('w1')).ok).toBe(true)

    const r = await billing.consumeUsage(call())
    expect(r.success).toBe(true)
    expect(r.source).toBe('window')
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]!.source).toBe('window')
    expect(wallets.get('w1')!.fiveHourUsedUsd).toBeCloseTo(1.9785, 10)
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(0)
    await settleBillingSideEffects()
  })

  it('the absorbed prepay-pending call still arms the first block, and nothing accrues until it is paid', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(withPrepayPending(0.0015)))

    const r = await billing.consumeUsage(call())
    expect(r.success).toBe(true)
    expect(r.source).toBe('window')
    // The refusal that used to arm the first prepaid block never happened, so
    // the success path must raise it — the block has to exist before any
    // overage accrues (§E).
    await settleBillingSideEffects()
    expect(stripeCalls.find((c) => c.method === 'invoiceItems.create')?.args[0].amount).toBe(2500)
    expect(stripeCalls.find((c) => c.method === 'invoices.create')?.args[0].metadata)
      .toMatchObject({ kind: 'overage_block', reason: 'prepay' })

    const w = wallets.get('w1')!
    expect(w.overageBilledUsd).toBe(25)              // billed ahead of use
    expect(w.overageOutstandingInvoiceId).toBe('in_1') // unpaid, so held
    expect(w.overageAccumulatedUsd).toBe(0)          // and nothing accrued
  })

  it('below the gate minimum both refuse, and the provider spend is still recorded', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(withRoom(0.0004)))
    // The gate refuses too — this is the state where a refusal is honest.
    expect(await billing.checkUsageBalance('w1')).toEqual({
      ok: false,
      reason: 'overage_cap_reached',
    })

    const r = await billing.consumeUsage(call())
    expect(r.success).toBe(false)
    expect(r.reason).toBe('overage_cap_reached')
    // SHO-599's ledger rule still holds on this path.
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]!.source).toBe('refused')
    expect(usageEvents[0]!.billedUsd).toBe(0)
    expect(usageEvents[0]!.rawUsd).toBe(0.02)
    expect(usageEvents[0]!.actionMetadata.refusalReason).toBe('overage_cap_reached')
    // Nothing moved.
    expect(wallets.get('w1')!.fiveHourUsedUsd).toBeCloseTo(1.9596, 10)
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(25)
  })

  it('overage that can carry the call still accrues to overage, not the window', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({
      overageEnabled: true,
      overageHardLimitUsd: 25,
      overageAccumulatedUsd: 0,
      overagePaidBlocks: 1,
      fiveHourWindowStart: now0(), fiveHourUsedUsd: 1.96, // fully exhausted
      weeklyWindowStart: now0(), weeklyUsedUsd: 4.9,
    }))

    const r = await billing.consumeUsage(call())
    expect(r.success).toBe(true)
    expect(r.source).toBe('overage')
    const w = wallets.get('w1')!
    expect(w.overageAccumulatedUsd).toBeCloseTo(0.02, 10)
    expect(w.fiveHourUsedUsd).toBe(1.96)
    expect(w.weeklyUsedUsd).toBe(4.9)
  })
})

// ============================================================================
// Overage eligibility (SHO-694)
//
// One predicate decides whether a workspace may spend overage: an `active`
// (not trialing) subscription, a card that has paid a real invoice, a payment
// method on file, and no invoiced-but-unpaid block.
// ============================================================================
describe('resolveOverageEligibility (SHO-694)', () => {
  const setSub = (over: Partial<Sub>) => {
    subs.set('w1', [{
      id: 's1', workspaceId: 'w1', stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1',
      planId: 'pro', seats: 1, status: 'active', billingInterval: 'monthly',
      currentPeriodStart: today, currentPeriodEnd: today, cancelAtPeriodEnd: false,
      createdAt: today, firstPaidAt: today,
      ...over,
    }])
  }

  it('is eligible for an active subscription that paid and has a card on file', async () => {
    setSub({})
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: true, reason: null, prepayBlock: true })
  })

  it('blocks a trialing subscription even when its card has paid before', async () => {
    setSub({ status: 'trialing', firstPaidAt: today })
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: false, reason: 'trialing', prepayBlock: false })
  })

  it('blocks an active subscription that has never paid an invoice', async () => {
    setSub({ firstPaidAt: null })
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: false, reason: 'no_paid_invoice', prepayBlock: false })
  })

  it('blocks an active, paid subscription with no payment method on sub or customer', async () => {
    setSub({})
    stripeSubDefaultPaymentMethod = null
    stripeCustomerDefaultPaymentMethod = null
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: false, reason: 'no_payment_method', prepayBlock: false })
  })

  it('falls back to the customer default payment method', async () => {
    setSub({})
    stripeSubDefaultPaymentMethod = null
    stripeCustomerDefaultPaymentMethod = 'pm_customer'
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: true, reason: null, prepayBlock: true })
  })

  it('fails closed when Stripe cannot be read', async () => {
    setSub({})
    stripeSubscriptionsRetrieve = async () => { throw new Error('stripe down') }
    stripeCustomersRetrieve = async () => { throw new Error('stripe down') }
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: false, reason: 'no_payment_method', prepayBlock: false })
  })

  it('blocks while an overage invoice is outstanding, before checking the card', async () => {
    setSub({})
    wallets.set('w1', freshWallet({ overageEnabled: true, overageOutstandingInvoiceId: 'in_open', overageOutstandingUsd: 25 }))
    const before = stripeCalls.length
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: false, reason: 'unpaid_overage_invoice', prepayBlock: false })
    expect(stripeCalls.length).toBe(before)
  })

  it('keeps a grant-only workspace eligible (it is capped separately)', async () => {
    grants.set('w1', [{ id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0, planId: 'pro', startsAt: today, expiresAt: null }])
    // No subscription, no card: eligible, but never prepaid — nothing to charge.
    expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: true, reason: null, prepayBlock: false })
  })

  it('is eligible on desktop (local mode) and makes no Stripe call', async () => {
    setSub({ status: 'trialing', firstPaidAt: null })
    process.env.SHOGO_LOCAL_MODE = 'true'
    try {
      const before = stripeCalls.length
      expect(await billing.resolveOverageEligibility('w1')).toEqual({ eligible: true, reason: null, prepayBlock: false })
      expect(stripeCalls.length).toBe(before)
    } finally {
      delete process.env.SHOGO_LOCAL_MODE
    }
  })
})

describe('setUsageBasedPricing eligibility gate (SHO-694)', () => {
  it('refuses to turn overage on for a trialing workspace, with the reason', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet())
    const err = await billing.setUsageBasedPricing('w1', { overageEnabled: true }).catch((e) => e)
    expect(err).toBeInstanceOf(billing.OverageRequiresPaidPlanError)
    expect(err.reason).toBe('trialing')
    expect(wallets.get('w1')?.overageEnabled).toBe(false)
  })

  it('refuses to turn it on when no payment method is on file', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet())
    stripeSubDefaultPaymentMethod = null
    const err = await billing.setUsageBasedPricing('w1', { overageEnabled: true }).catch((e) => e)
    expect(err).toBeInstanceOf(billing.OverageRequiresPaidPlanError)
    expect(err.reason).toBe('no_payment_method')
  })

  it('still edits the cap while overage is already on, even when the account is not eligible', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet({ overageEnabled: true, overageHardLimitUsd: 10 }))
    await billing.setUsageBasedPricing('w1', { overageEnabled: true, overageHardLimitUsd: 40 })
    expect(wallets.get('w1')?.overageHardLimitUsd).toBe(40)
  })

  it('still turns it off for an ineligible workspace', async () => {
    setTrialPlan('pro')
    wallets.set('w1', freshWallet({ overageEnabled: true }))
    const w = await billing.setUsageBasedPricing('w1', { overageEnabled: false })
    expect(w.overageEnabled).toBe(false)
  })
})

describe('reconcileOutstandingOverage keeps the hold on a default (SHO-694)', () => {
  it('does not release a voided invoice', async () => {
    wallets.set('w1', freshWallet({ overageOutstandingInvoiceId: 'in_void', overageOutstandingUsd: 25 }))
    stripeInvoiceStatus = 'void'
    expect(await billing.reconcileOutstandingOverage('w1', 'in_void')).toBe(false)
    expect(wallets.get('w1')?.overageOutstandingInvoiceId).toBe('in_void')
  })

  it('does not release an uncollectible invoice', async () => {
    // A distinct workspace per case: the reconcile is throttled per workspace.
    wallets.set('w2', freshWallet({ workspaceId: 'w2', overageOutstandingInvoiceId: 'in_bad', overageOutstandingUsd: 25 }))
    stripeInvoiceStatus = 'uncollectible'
    expect(await billing.reconcileOutstandingOverage('w2', 'in_bad')).toBe(false)
    expect(wallets.get('w2')?.overageOutstandingInvoiceId).toBe('in_bad')
  })

  it('still clears the hold when Stripe says the invoice was paid', async () => {
    wallets.set('w3', freshWallet({ workspaceId: 'w3', overageOutstandingInvoiceId: 'in_paid', overageOutstandingUsd: 25 }))
    stripeInvoiceStatus = 'paid'
    expect(await billing.reconcileOutstandingOverage('w3', 'in_paid')).toBe(true)
    expect(wallets.get('w3')?.overageOutstandingInvoiceId).toBeNull()
  })
})

// ============================================================================
// overage prepay — the first block is billed before it is used (SHO-694 §E)
// ============================================================================
describe('overage prepay (SHO-694)', () => {
  const exhaustedWindows = {
    overageEnabled: true,
    overageHardLimitUsd: null,
    overagePaidBlocks: 0,
    fiveHourWindowStart: now0(), fiveHourUsedUsd: 50,
    weeklyWindowStart: now0(), weeklyUsedUsd: 50,
  }
  const debit = {
    workspaceId: 'w1', projectId: null, memberId: 'u1',
    actionType: 'chat_message', billedUsd: 5,
  }
  /** A card that goes through: the invoice totals one block and settles. */
  function cardSettles(totalCents = 2500) {
    stripeFinalizeTotal = totalCents
    stripeInvoicePaySettles = true
  }

  it('raises and pays the first $25 block, then admits the request', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(exhaustedWindows))
    cardSettles()

    expect(await billing.checkUsageBalance('w1', 1)).toEqual({ ok: true })

    const create = stripeCalls.find((c) => c.method === 'invoices.create')
    expect(create?.args[0].metadata).toMatchObject({ kind: 'overage_block', reason: 'prepay' })
    const item = stripeCalls.find((c) => c.method === 'invoiceItems.create')
    expect(item?.args[0].amount).toBe(2500)

    const w = wallets.get('w1')!
    // Billed ahead of use, and the paid block advances the trust ladder.
    expect(w.overageBilledUsd).toBe(25)
    expect(w.overageAccumulatedUsd).toBe(0)
    expect(w.overagePaidBlocks).toBe(1)
    expect(w.overageOutstandingInvoiceId).toBeNull()
  })

  it('refuses with overage_payment_pending when the prepay is not paid, and accrues nothing', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(exhaustedWindows))

    expect(await billing.checkUsageBalance('w1', 1)).toEqual({
      ok: false,
      reason: 'overage_payment_pending',
    })

    const w = wallets.get('w1')!
    expect(w.overageAccumulatedUsd).toBe(0)
    expect(w.overageBilledUsd).toBe(25)
    // The hold stays until the webhook sees the payment.
    expect(w.overageOutstandingInvoiceId).toBe('in_1')
    expect(w.overageOutstandingUsd).toBe(25)
  })

  it('prepays only the cap room when the cap is below one block', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({ ...exhaustedWindows, overageHardLimitUsd: 10 }))
    cardSettles(1000)

    expect(await billing.checkUsageBalance('w1', 1)).toEqual({ ok: true })

    const item = stripeCalls.find((c) => c.method === 'invoiceItems.create')
    expect(item?.args[0].amount).toBe(1000)
    const w = wallets.get('w1')!
    expect(w.overageBilledUsd).toBe(10)
    // A partial prepay is not a full block, so the ladder does not advance.
    expect(w.overagePaidBlocks).toBe(0)
  })

  it('refuses overage_cap_reached and raises no invoice when the cap is zero', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({ ...exhaustedWindows, overageHardLimitUsd: 0 }))

    expect(await billing.checkUsageBalance('w1', 1)).toEqual({
      ok: false,
      reason: 'overage_cap_reached',
    })
    // Eligibility still asks Stripe for the card; nothing is invoiced.
    expect(stripeCalls.some((c) => c.method === 'invoices.create')).toBe(false)
    expect(wallets.get('w1')!.overageBilledUsd).toBe(0)
  })

  it('does not accrue overage from a debit while the prepay is outstanding', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet(exhaustedWindows))

    const r = await billing.consumeUsage(debit)

    expect(r.success).toBe(false)
    expect(r.reason).toBe('overage_payment_pending')
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(0)
    // The debit path never invoices: only the preflight does.
    expect(stripeCalls.some((c) => c.method === 'invoices.create')).toBe(false)
  })

  it('leaves a grant-only workspace post-paid (no card to charge in advance)', async () => {
    grants.set('w1', [{
      id: 'g', workspaceId: 'w1', freeSeats: 1, monthlyIncludedUsd: 0,
      planId: 'pro', startsAt: today, expiresAt: null,
    }])
    wallets.set('w1', freshWallet({ ...exhaustedWindows, overageHardLimitUsd: 100 }))
    const before = stripeCalls.length

    expect(await billing.checkUsageBalance('w1', 1)).toEqual({ ok: true })
    expect(stripeCalls.length).toBe(before)
    expect(wallets.get('w1')!.overageBilledUsd).toBe(0)

    const r = await billing.consumeUsage(debit)
    expect(r.success).toBe(true)
    expect(r.source).toBe('overage')
  })

  it('carries prepaid credit across a period and invoices nothing while it lasts', async () => {
    // $25 prepaid, $10 of it used: the $15 left is credit, not a debt.
    wallets.set('w1', freshWallet({
      ...exhaustedWindows, overagePaidBlocks: 1,
      overageBilledUsd: 25, overageAccumulatedUsd: 10,
    }))
    await billing.allocateMonthlyIncluded('w1', 'pro', 1)
    expect(wallets.get('w1')!.overageBilledUsd).toBe(15)
    expect(wallets.get('w1')!.overageAccumulatedUsd).toBe(0)

    // The subscription ends with credit left: nothing is owed, so nothing is
    // invoiced for the remainder.
    const before = stripeCalls.length
    expect(await billing.chargeOverageBlocks('w1', { reason: 'final' })).toBe(0)
    expect(stripeCalls.length).toBe(before)
  })

  it('reports overagePrepayRequired only until the first block is paid', async () => {
    setPlan('pro')
    wallets.set('w1', freshWallet({ ...exhaustedWindows }))
    expect(await billing.getOverageStatus('w1')).toMatchObject({ overagePrepayRequired: true })

    wallets.set('w1', freshWallet({ ...exhaustedWindows, overagePaidBlocks: 1 }))
    expect(await billing.getOverageStatus('w1')).toMatchObject({ overagePrepayRequired: false })
  })
})

// ============================================================================
// A trial workspace pays for one seat until its first invoice (SHO-693 §D)
// ============================================================================

describe('trial seats (SHO-693)', () => {
  function seedTrialWorkspace(): string[] {
    setTrialPlan('business', 3, 'w1')
    wallets.set('w1', freshWallet())
    members.push({ workspaceId: 'w1', userId: 'w1_u1', projectId: null, role: 'owner', createdAt: new Date(0) })
    members.push({ workspaceId: 'w1', userId: 'w1_u2', projectId: null, role: 'member', createdAt: new Date(1) })
    members.push({ workspaceId: 'w1', userId: 'w1_u3', projectId: null, role: 'member', createdAt: new Date(2) })
    trialRedemptions.push({ workspaceId: 'w1', userId: 'w1_u1' })
    return ['w1_u1', 'w1_u2', 'w1_u3']
  }

  it('only the redeemer uses allowance; the other members are told why (AC9)', async () => {
    seedTrialWorkspace()

    expect((await billing.checkUsageBalance('w1', 0.01, 'w1_u1')).ok).toBe(true)
    expect(await billing.checkUsageBalance('w1', 0.01, 'w1_u2')).toEqual({
      ok: false,
      reason: 'trial_seat_pending',
    })
    expect(await billing.checkUsageBalance('w1', 0.01, 'w1_u3')).toEqual({
      ok: false,
      reason: 'trial_seat_pending',
    })
  })

  it('the client gets the written message, not a generic limit', async () => {
    seedTrialWorkspace()
    const payload = billing.usageLimitErrorPayload('trial_seat_pending')
    expect(payload.code).toBe('trial_seat_pending')
    expect(payload.message).toBe("Teammates' AI usage starts with your first payment.")
  })

  it('a seatless (`system`) request on a trial is never refused for a seat', async () => {
    seedTrialWorkspace()
    expect((await billing.checkUsageBalance('w1', 0.01)).ok).toBe(true)
  })

  it('after the first paid invoice every member gets their own seat back (AC9)', async () => {
    const userIds = seedTrialWorkspace()
    // invoice.payment_succeeded stamps `firstPaidAt` and the row goes active.
    const sub = subs.get('w1')![0]
    sub.firstPaidAt = new Date()
    sub.status = 'active'

    for (const userId of userIds) {
      expect((await billing.checkUsageBalance('w1', 0.01, userId)).ok).toBe(true)
    }
  })

  it('a trialing subscription pools one seat, not its seat count', async () => {
    wallets.set('w1', freshWallet())
    setPlan('business', 4)
    const paid = await billing.getUsageWindows('w1')
    setTrialPlan('business', 4)
    const trialing = await billing.getUsageWindows('w1')

    expect(trialing.weekly.limitUsd).toBeCloseTo(paid.weekly.limitUsd! / 4, 6)
    expect(trialing.fiveHour.limitUsd).toBeCloseTo(paid.fiveHour.limitUsd! / 4, 6)
  })

  it('an active subscription with no first paid invoice keeps its per-seat pool (qa-sho343)', async () => {
    // A comp, a manually created Stripe sub or a missed
    // `invoice.payment_succeeded` leaves an `active` row with no `firstPaidAt`.
    // Only `trialing` and never-paid `past_due` are trials: this workspace pays.
    wallets.set('w1', freshWallet())
    setPlan('business', 5)
    const paid = await billing.getUsageWindows('w1')
    subs.get('w1')![0].firstPaidAt = null
    const comp = await billing.getUsageWindows('w1')

    expect(comp.weekly.limitUsd).toBeCloseTo(paid.weekly.limitUsd!, 6)
    expect(comp.fiveHour.limitUsd).toBeCloseTo(paid.fiveHour.limitUsd!, 6)
  })
})
// ============================================================================
// SHO-697 — the disk spend pre-flight asks the workspace that actually pays
//
// A sub-team has no wallet of its own; it pools its parent's. The old pre-flight
// read `getUsdBalance(child)` — always $0 — so a child of an Enterprise workspace
// was refused extra disk with 402 `usage_limit_reached`. These tests pin the two
// facts that fix it: the balance is resolved through the billing workspace, and
// the gate is one day's accrual, not a month's.
// ============================================================================
describe('diskSpendPreflight (SHO-697)', () => {

  /** A parent workspace and a child that pools its billing. */
  function seedFamily(parentPlan: string | null, walletOver: Partial<Wallet> = {}) {
    workspaces.set('parent', { id: 'parent', name: 'Acme Enterprises', slug: 'acme-ent' })
    workspaces.set('child', { id: 'child', name: 'Nada', slug: 'nada', parentWorkspaceId: 'parent' })
    if (parentPlan) setPlan(parentPlan, 1, 'parent')
    // The wallet lives on the parent. The child has none — that was the bug.
    wallets.set('parent', { ...freshWallet(walletOver), workspaceId: 'parent' })
  }

  it('lets a child of an uncapped Enterprise workspace buy 80 GiB of disk', async () => {
    seedFamily('enterprise')
    const check = await diskSpendPreflight('child', { fromGiB: 20, toGiB: 100, instanceSize: 'micro' })
    expect(check.ok).toBe(true)
    expect(check.billingWorkspaceId).toBe('parent')
    expect(check.billingWorkspaceName).toBe('Acme Enterprises')
    // The monthly delta is still reported for the panel ($0.15 × 80).
    expect(check.requiredUsd).toBe(12)
  })

  it('lets a child of a paid plan with usage-based pricing on spend past included usage', async () => {
    seedFamily('pro', {
      overageEnabled: true,
      overageHardLimitUsd: null,
      overagePaidBlocks: 1,
      fiveHourWindowStart: now0(),
      fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(),
      weeklyUsedUsd: 500,
    })
    const check = await diskSpendPreflight('child', { fromGiB: 20, toGiB: 100, instanceSize: 'micro' })
    expect(check.ok).toBe(true)
  })

  it('refuses at the spend cap with the cap message, never "add funds or upgrade"', async () => {
    seedFamily('pro', {
      overageEnabled: true,
      overageHardLimitUsd: 10,
      overageAccumulatedUsd: 10,
      overagePaidBlocks: 1,
      fiveHourWindowStart: now0(),
      fiveHourUsedUsd: 50,
      weeklyWindowStart: now0(),
      weeklyUsedUsd: 500,
    })
    const check = await diskSpendPreflight('child', { fromGiB: 20, toGiB: 100, instanceSize: 'micro' })
    expect(check.ok).toBe(false)
    if (check.ok) return
    expect(check.code).toBe('overage_cap_reached')
    expect(check.message).toMatch(/spend limit/i)
    expect(check.message).not.toMatch(/add funds|upgrade/i)
    // The paying workspace is named, so nobody hunts for the right Billing page.
    expect(check.message).toContain('Acme Enterprises')
    expect(check.requiredUsd).toBe(12)
  })

  it('gates on one day of accrual, not a month', async () => {
    const limits = getWindowLimitsForPlan('pro')!
    // $0.50 of room in the 5-hour window: more than one day of the 80 GiB delta
    // (~$0.39), far less than a month of it ($12).
    seedFamily('pro', {
      overageEnabled: false,
      fiveHourWindowStart: now0(),
      fiveHourUsedUsd: limits.fiveHourUsd - 0.5,
      weeklyWindowStart: now0(),
      weeklyUsedUsd: 0,
    })
    expect(diskAddonDailyUsd(80)).toBeLessThan(0.5)
    const check = await diskSpendPreflight('child', { fromGiB: 20, toGiB: 100, instanceSize: 'micro' })
    expect(check.ok).toBe(true)
  })

  it('is free (no wallet at all) inside the tier included GiB', async () => {
    seedFamily(null)
    wallets.delete('parent')
    const check = await diskSpendPreflight('child', { fromGiB: 20, toGiB: 40, instanceSize: 'medium' })
    expect(check.ok).toBe(true)
    expect(check.requiredUsd).toBe(0)
  })
})

// ============================================================================
// A Personal workspace is not a billing entity (Dec 2026)
//
// Sign-up gives every cloud account one Team workspace and one Personal space
// (auth.ts). The plan, seats and usage wallet belong to the Team; Personal uses
// whatever billing its owner has. Before this, checkout billed whichever space
// was open, so a buyer who upgraded from Personal paid for a plan their Team
// workspace could not see: they were shown Free where their projects live, hit
// the cap, and started a second checkout. Two of the three India ₹99 buyers did
// exactly that.
// ============================================================================
describe('a Personal workspace bills to the owner\'s Team workspace', () => {
  const PERSONAL = 'personal-1'
  const TEAM = 'team-1'

  function setupAccount(opts: { withTeam?: boolean } = {}) {
    const withTeam = opts.withTeam ?? true
    workspaces.set(PERSONAL, {
      id: PERSONAL, name: 'Personal', slug: 'personal-1',
      kind: 'personal', personalOwnerId: 'u1', parentWorkspaceId: null,
    })
    members.push({ workspaceId: PERSONAL, userId: 'u1', projectId: null, role: 'owner' } as any)
    if (withTeam) {
      workspaces.set(TEAM, { id: TEAM, name: "Krishe's Workspace", slug: 'team-1', kind: 'team', parentWorkspaceId: null })
      members.push({ workspaceId: TEAM, userId: 'u1', projectId: null, role: 'owner' } as any)
    }
  }

  it('sends a free account\'s Personal space to its Team space, so both share one wallet', async () => {
    setupAccount()
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
  })

  it('reads the Team plan from the Personal space', async () => {
    setupAccount()
    setPlan('basic', 1, TEAM)
    expect(await billing.getEffectivePlanId(PERSONAL)).toBe('basic')
  })

  it('provisions the Team workspace when the upgrade is started from Personal', async () => {
    setupAccount()
    // Checkout keys eligibility, the Stripe customer, metadata.workspaceId and
    // the already_subscribed guard off this value, so this is the workspace the
    // subscription is written to.
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
    setPlan('basic', 1, TEAM)
    // ...and a second purchase from Personal is then refused, not duplicated.
    expect(await billing.getEffectivePlanId(PERSONAL)).toBe('basic')
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
  })

  it('keeps serving a subscription bought on Personal before this change (until the backfill moves it)', async () => {
    setupAccount()
    setPlan('basic', 1, PERSONAL)
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(PERSONAL)
    expect(await billing.getEffectivePlanId(PERSONAL)).toBe('basic')
  })

  it('follows the Team again once the backfill has moved that subscription', async () => {
    setupAccount()
    setPlan('basic', 1, PERSONAL)
    // backfill-personal-subscriptions.ts moves the row to the Team
    subs.set(TEAM, subs.get(PERSONAL)!)
    subs.get(TEAM)![0].workspaceId = TEAM
    subs.delete(PERSONAL)
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
    expect(await billing.getEffectivePlanId(PERSONAL)).toBe('basic')
  })

  it('does not let a canceled Personal subscription keep the space billable', async () => {
    setupAccount()
    setPlan('basic', 1, PERSONAL)
    subs.get(PERSONAL)![0].status = 'canceled'
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
  })

  it('prefers the Team plan when both spaces somehow carry one', async () => {
    setupAccount()
    setPlan('basic', 1, PERSONAL)
    setPlan('business', 1, TEAM)
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
    expect(await billing.getEffectivePlanId(PERSONAL)).toBe('business')
  })

  it('leaves a Personal space alone when its owner has no Team workspace', async () => {
    setupAccount({ withTeam: false })
    setPlan('basic', 1, PERSONAL)
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(PERSONAL)
  })

  it('only ever reaches the owner\'s own Team space, never someone else\'s', async () => {
    setupAccount()
    workspaces.set('personal-2', {
      id: 'personal-2', name: 'Personal', slug: 'personal-2',
      kind: 'personal', personalOwnerId: 'u2', parentWorkspaceId: null,
    })
    members.push({ workspaceId: 'personal-2', userId: 'u2', projectId: null, role: 'owner' } as any)
    setPlan('business', 1, TEAM)
    // u2 has no team of their own, so they must not inherit u1's plan.
    expect(await billing.resolveBillingWorkspaceId('personal-2')).toBe('personal-2')
  })

  it('picks the owner\'s first Team workspace when they somehow own two', async () => {
    setupAccount()
    workspaces.set('team-2', { id: 'team-2', name: 'Side project', slug: 'team-2', kind: 'team', parentWorkspaceId: null })
    members.push({ workspaceId: 'team-2', userId: 'u1', projectId: null, role: 'owner' } as any)
    setPlan('basic', 1, TEAM)
    expect(await billing.resolveBillingWorkspaceId(PERSONAL)).toBe(TEAM)
  })

  it('still pools a child workspace on its parent, Personal or not', async () => {
    setupAccount()
    workspaces.set('child-1', { id: 'child-1', name: 'Child', slug: 'child-1', kind: 'team', parentWorkspaceId: TEAM })
    expect(await billing.resolveBillingWorkspaceId('child-1')).toBe(TEAM)
  })
})

describe('a desktop-hosted Team workspace is not a billing source', () => {
  it('does not send a Personal space to a Team space hosted on it', async () => {
    // A desktop user's cloud workspace is their Personal one, and their only
    // Team workspace is hosted on that desktop. Following Personal -> hosted
    // would point the two at each other forever (hosted already bills to its
    // host), so Personal must stay put — the SHO-689 shape.
    workspaces.set('personal-d', {
      id: 'personal-d', name: 'Personal', slug: 'personal-d',
      kind: 'personal', personalOwnerId: 'u9', parentWorkspaceId: null,
    })
    members.push({ workspaceId: 'personal-d', userId: 'u9', projectId: null, role: 'owner' } as any)
    workspaces.set('hosted-team', {
      id: 'hosted-team', name: 'Desktop', slug: 'hosted-team',
      kind: 'team', parentWorkspaceId: null, hostInstanceId: 'inst-1',
    })
    members.push({ workspaceId: 'hosted-team', userId: 'u9', projectId: null, role: 'owner' } as any)

    expect(await billing.resolveBillingWorkspaceId('personal-d')).toBe('personal-d')
  })
})
