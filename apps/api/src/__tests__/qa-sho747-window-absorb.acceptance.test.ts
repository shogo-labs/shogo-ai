// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-747: a call the balance gate admits on a fraction of a
 * cent of window room is debited, not refused, when overage is blocked.
 *
 * The bug: `checkUsageBalance` returns on `windowRoom >= USAGE_GATE_MINIMUM_USD`
 * *before* it looks at overage, while the debit reached the overage branch
 * first and refused with `overage_cap_reached`. A refusal moves no counter, so
 * every following call was admitted on the same room and refused again (~5,500
 * times for one Pro workspace, ~$37 of provider spend metered as `refused` and
 * never billed).
 *
 * These drive the real `billing.service` against a real desktop-mode SQLite
 * database replayed from the migration history — a Pro **grant** (a license
 * key, no card: the shape the bug was found on), so what is asserted is a real
 * `usage_events` row and the real per-seat counters, not a prisma double:
 *
 *   AC1  overage enabled and its cap fully consumed, $0.0015 of room in both
 *        windows, a $0.02 call: the gate admits it, the debit charges the whole
 *        call to the window (past the plan limit) and writes no `refused` row.
 *   AC2  the same call again: the gate refuses now that the absorb left no room
 *        — the admit-then-refuse loop is gone.
 *   AC3  `overage_payment_pending` (card-backed, first block still prepaid) with
 *        room at or above the gate's minimum is charged to the window too.
 *   AC4  below the gate's minimum ($0.0004) both refuse `overage_cap_reached`,
 *        and the SHO-599 `refused` row still carries the real provider cost.
 *   AC5  overage that can carry the call still accrues to overage, not the
 *        window (unchanged behaviour).
 *
 * Run one file per invocation (how CI runs apps/api, via run-tests-isolated):
 *   bun --no-env-file --conditions=development test src/__tests__/qa-sho747-window-absorb.acceptance.test.ts
 */

import { afterAll, describe, expect, mock, test } from 'bun:test'
import { rmSync } from 'fs'
import { setupChannelsTestDb } from './helpers/channels-test-db'

// The card-on-file lookup and the cap invoice are the only vendor calls on this
// path; everything else (the gate, the debit, the counters, the ledger) is the
// real service.
const invoiced: Array<{ amountCents: number; reason?: string }> = []
let invoiceSeq = 0

class FakeStripe {
  subscriptions = {
    retrieve: async () => ({ default_payment_method: 'pm_qa_sho747' }),
  }
  customers = {
    retrieve: async () => ({ invoice_settings: { default_payment_method: 'pm_qa_sho747' } }),
  }
  invoices = {
    create: async (params: any) => ({ id: `in_qa_sho747_${++invoiceSeq}`, ...params }),
    finalizeInvoice: async (id: string) => ({ id, status: 'open' }),
    pay: async (id: string) => ({ id, status: 'paid' }),
  }
  invoiceItems = {
    create: async (params: any) => {
      invoiced.push({ amountCents: params.amount, reason: params.metadata?.reason })
      return { id: `ii_qa_sho747_${invoiceSeq}`, ...params }
    },
  }
}
mock.module('stripe', () => ({ default: FakeStripe }))

const { dir } = setupChannelsTestDb()

const { prisma: db } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE
// A key must be present or `resolvePaymentMethodOnFile` short-circuits to
// "no card" before it ever asks Stripe; the class above is what answers.
process.env.STRIPE_SECRET_KEY = 'sk_test_qa_sho747'

const billing = await import('../services/billing.service')

/** `ROLLING_WINDOW_LIMITS.pro`, per seat. */
const PRO_FIVE_HOUR_USD = 1.96
const PRO_WEEKLY_USD = 4.9
const OVERAGE_CAP_USD = 25

interface World {
  workspaceId: string
  userId: string
}

/**
 * A Pro workspace on a grant (no card, no subscription) — the Yo_Yo_Editz
 * shape — with `room` of USD left in both of the owner's rolling windows.
 */
async function seedWorld(opts: {
  room: number
  /** Card-backed subscription, so the first overage block is still prepaid. */
  cardBacked?: boolean
  /** Overrides applied to the wallet after the overage-blocked defaults. */
  wallet?: Record<string, unknown>
}): Promise<World> {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: { name: 'owner', email: `owner-${suffix}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: 'Yo Yo Editz', slug: `yoyo-${suffix}`, kind: 'team' },
  })
  const now = new Date()
  await db.member.create({
    data: {
      userId: user.id,
      workspaceId: workspace.id,
      role: 'owner',
      fiveHourWindowStart: now,
      fiveHourUsedUsd: PRO_FIVE_HOUR_USD - opts.room,
      weeklyWindowStart: now,
      weeklyUsedUsd: PRO_WEEKLY_USD - opts.room,
    },
  })
  await db.workspaceGrant.create({
    data: { workspaceId: workspace.id, planId: 'pro', freeSeats: 1, monthlyIncludedUsd: 0 },
  })
  if (opts.cardBacked) {
    await db.subscription.create({
      data: {
        workspaceId: workspace.id,
        stripeSubscriptionId: `sub_${suffix}`,
        stripeCustomerId: `cus_${suffix}`,
        planId: 'pro',
        seats: 1,
        status: 'active',
        billingInterval: 'monthly',
        currentPeriodStart: now,
        currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
        firstPaidAt: now,
      },
    })
  }
  await db.usageWallet.create({
    data: {
      workspaceId: workspace.id,
      overageEnabled: true,
      overageHardLimitUsd: OVERAGE_CAP_USD,
      // Cap fully consumed and fully invoiced: the branch refuses on the cap,
      // not on an unpaid invoice.
      overageAccumulatedUsd: OVERAGE_CAP_USD,
      overageBilledUsd: OVERAGE_CAP_USD,
      overagePaidBlocks: 1,
      anniversaryDay: now.getUTCDate(),
      lastDailyReset: now,
      lastMonthlyReset: now,
      ...(opts.wallet ?? {}),
    },
  })
  return { workspaceId: workspace.id, userId: user.id }
}

/** One metered model call, as the AI proxy debits it. */
function call(world: World, billedUsd = 0.02) {
  return {
    workspaceId: world.workspaceId,
    projectId: null,
    memberId: world.userId,
    actionType: 'ai_proxy_completion',
    rawUsd: billedUsd,
    billedUsd,
  } as any
}

async function ledger(workspaceId: string) {
  return db.usageEvent.findMany({ where: { workspaceId }, orderBy: { createdAt: 'asc' } })
}

async function windows(world: World) {
  const member = await db.member.findFirstOrThrow({
    where: { userId: world.userId, workspaceId: world.workspaceId, projectId: null },
  })
  const wallet = await db.usageWallet.findUniqueOrThrow({ where: { workspaceId: world.workspaceId } })
  return { member, wallet }
}

afterAll(async () => {
  await (db as any).$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

describe('AC1/AC2: a call admitted on $0.0015 of room is charged to the window, and the loop ends', () => {
  test('the debit absorbs the call past the limit and writes no refused row', async () => {
    const world = await seedWorld({ room: 0.0015 })

    expect(await billing.checkUsageBalance(world.workspaceId, 0.001, world.userId)).toEqual({ ok: true })

    const first = await billing.consumeUsage(call(world))
    expect(first.success).toBe(true)
    expect(first.source).toBe('window')

    const rows = await ledger(world.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].source).toBe('window')
    expect(rows[0].billedUsd).toBeCloseTo(0.02, 10)
    expect(rows[0].rawUsd).toBeCloseTo(0.02, 10)
    expect(rows.some((r: any) => r.source === 'refused')).toBe(false)

    // Charged in full, past the plan limit, on the seat's own counters.
    const { member, wallet } = await windows(world)
    expect(member.fiveHourUsedUsd).toBeCloseTo(PRO_FIVE_HOUR_USD + 0.0185, 10)
    expect(member.weeklyUsedUsd).toBeCloseTo(PRO_WEEKLY_USD + 0.0185, 10)
    expect(member.fiveHourUsedUsd).toBeGreaterThan(PRO_FIVE_HOUR_USD)
    // Nothing accrued to overage, and the cap is untouched.
    expect(wallet.overageAccumulatedUsd).toBe(OVERAGE_CAP_USD)

    // AC2: no room is left, so the gate refuses instead of admitting a call the
    // debit would refuse again.
    const second = await billing.checkUsageBalance(world.workspaceId, 0.001, world.userId)
    expect(second.ok).toBe(false)
    expect(second.reason).toBe('overage_cap_reached')
    // And a second debit is refused rather than silently absorbed again.
    const refused = await billing.consumeUsage(call(world))
    expect(refused.success).toBe(false)
    expect(refused.reason).toBe('overage_cap_reached')
  })
})

describe('AC3: overage_payment_pending is absorbed by the window the same way', () => {
  test('a card-backed account whose first block is still prepaid charges the window', async () => {
    // overagePaidBlocks 0 with a card on file is the prepay state: the debit's
    // overage branch blocks with `overage_payment_pending`.
    const world = await seedWorld({
      room: 0.0015,
      cardBacked: true,
      wallet: { overageAccumulatedUsd: 0, overageBilledUsd: 0, overagePaidBlocks: 0 },
    })

    // The state under test, pinned: eligible, and the first block still has to
    // be prepaid — which is exactly what makes the debit block this call.
    expect(await billing.resolveOverageEligibility(world.workspaceId)).toEqual({
      eligible: true,
      reason: null,
      prepayBlock: true,
    })
    expect((await billing.checkUsageBalance(world.workspaceId, 0.001, world.userId)).ok).toBe(true)

    const result = await billing.consumeUsage(call(world))
    expect(result.success).toBe(true)
    expect(result.source).toBe('window')

    const rows = await ledger(world.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].source).toBe('window')
    expect(rows[0].billedUsd).toBeCloseTo(0.02, 10)
    expect(rows.some((r: any) => r.source === 'refused')).toBe(false)

    const { member, wallet } = await windows(world)
    expect(member.fiveHourUsedUsd).toBeCloseTo(PRO_FIVE_HOUR_USD + 0.0185, 10)
    expect(wallet.overageAccumulatedUsd).toBe(0)
  })
})

describe('AC4: below the gate minimum nothing changes', () => {
  test('both refuse overage_cap_reached and the real provider cost is still recorded', async () => {
    const world = await seedWorld({ room: 0.0004 })

    const gate = await billing.checkUsageBalance(world.workspaceId, 0.001, world.userId)
    expect(gate.ok).toBe(false)
    expect(gate.reason).toBe('overage_cap_reached')

    const result = await billing.consumeUsage(call(world))
    expect(result.success).toBe(false)
    expect(result.reason).toBe('overage_cap_reached')

    // SHO-599's ledger rule: the provider spend we paid is on the row.
    const rows = await ledger(world.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].source).toBe('refused')
    expect(rows[0].billedUsd).toBe(0)
    expect(rows[0].rawUsd).toBeCloseTo(0.02, 10)
    expect((rows[0].actionMetadata as any).refusalReason).toBe('overage_cap_reached')

    // Nothing moved.
    const { member, wallet } = await windows(world)
    expect(member.fiveHourUsedUsd).toBeCloseTo(PRO_FIVE_HOUR_USD - 0.0004, 10)
    expect(wallet.overageAccumulatedUsd).toBe(OVERAGE_CAP_USD)
  })
})

describe('AC5: overage with room still accrues to overage', () => {
  test('a call the overage cap can carry never touches the window', async () => {
    const world = await seedWorld({
      room: 0,
      wallet: { overageAccumulatedUsd: 0, overageBilledUsd: 0, overagePaidBlocks: 1 },
    })

    expect((await billing.checkUsageBalance(world.workspaceId, 0.001, world.userId)).ok).toBe(true)

    const result = await billing.consumeUsage(call(world))
    expect(result.success).toBe(true)
    expect(result.source).toBe('overage')

    const { member, wallet } = await windows(world)
    expect(wallet.overageAccumulatedUsd).toBeCloseTo(0.02, 10)
    expect(member.fiveHourUsedUsd).toBeCloseTo(PRO_FIVE_HOUR_USD, 10)
    expect(member.weeklyUsedUsd).toBeCloseTo(PRO_WEEKLY_USD, 10)
  })
})

describe('§E: the absorbed cap still invoices what is unbilled', () => {
  test('a call absorbed while the cap is reached raises the cap invoice', async () => {
    invoiced.length = 0
    const world = await seedWorld({
      room: 0.0015,
      cardBacked: true,
      wallet: {
        // The cap is reached with $0.50 of it still unbilled. Refusing the call
        // used to invoice that remainder, and the absorb deleted that refusal —
        // so without the carry-out nothing ever bills it.
        overageAccumulatedUsd: OVERAGE_CAP_USD,
        overageBilledUsd: OVERAGE_CAP_USD - 0.5,
        overagePaidBlocks: 1,
      },
    })
    expect((await billing.resolveOverageEligibility(world.workspaceId)).eligible).toBe(true)

    const result = await billing.consumeUsage(call(world))
    expect(result.success).toBe(true)
    expect(result.source).toBe('window')

    // The charge is fire-and-forget off the debit, so wait for the wallet to
    // record it — the last thing the invoice path writes.
    let billed = 0
    for (let i = 0; i < 40; i++) {
      billed = (await windows(world)).wallet.overageBilledUsd
      if (billed >= OVERAGE_CAP_USD - 1e-9) break
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(invoiced).toHaveLength(1)
    expect(invoiced[0].amountCents).toBe(50)
    expect(invoiced[0].reason).toBe('cap')
    // The remainder is billed rather than carried forward at the cap.
    expect(billed).toBeCloseTo(OVERAGE_CAP_USD, 10)
  })
})
