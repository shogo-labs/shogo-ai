// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-697 QA — the disk PUT asks the workspace that PAYS, through the real
 * routes on a real database.
 *
 * The dev's `diskSpendPreflight` tests prove the helper resolves a child to its
 * parent's wallet. What they cannot see is whether `server.ts` still asks the
 * old question: the reported 402 (`getUsdBalance(child)` → always $0 for a
 * sub-team) lived in the two route handlers, and a route that kept that call
 * would leave every service test green.
 *
 * So this boots the real cloud `server.ts`, seeds the Nada shape — an Enterprise
 * parent with the wallet, a child with none — and PUTs the disk as the child's
 * owner. On `main` the same request is a 402 `usage_limit_reached`.
 *
 * Covered:
 *  - AC1 a child of an uncapped Enterprise parent: the project drive and the
 *    workspace runtime drive both grow to 100 GiB, the response names the payer,
 *    and the daily job charges the PARENT's wallet (the child has none);
 *  - AC2 a child of a paid plan at its spend cap is refused 402 with the
 *    spend-limit message — never "add funds or upgrade";
 *  - AC3 the gate is one day's accrual: a wallet with a day's room but not a
 *    month's still passes;
 *  - AC8 auto-grow is owner/admin only, and turning it off is a real column.
 *
 * Run: bun test ./src/__tests__/qa-sho697-disk-payer.acceptance.test.ts
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite Prisma client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (billing, plans, spend pre-flight).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE

process.env.STRIPE_SECRET_KEY = 'sk_test_sho697'
process.env.BETTER_AUTH_SECRET = 'sho697-e2e-secret-0123456789abcdef0123'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3997'
process.env.APP_URL = 'http://127.0.0.1:3997'

/** Stripe is only asked one question here: is there a card on file? */
class StripeStub {
  subscriptions = {
    retrieve: async () => ({ default_payment_method: 'pm_sho697' }),
  }
  customers = {
    retrieve: async () => ({ invoice_settings: { default_payment_method: 'pm_sho697' } }),
  }
  invoices = {
    create: async () => ({ id: 'in_sho697', status: 'open' }),
    finalizeInvoice: async () => ({ id: 'in_sho697', status: 'open' }),
    retrieve: async () => ({ id: 'in_sho697', status: 'paid' }),
  }
}

mock.module('stripe', () => ({ default: StripeStub }))

// Only Better Auth's session lookup is stubbed: `x-test-user` names the signed-in
// user, so `authMiddleware` resolves a real session principal and every
// membership check below runs against the real database.
mock.module('../auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get('x-test-user')
        if (!id) return null
        return { user: { id, email: `${id}@example.com`, name: id }, session: { id: `s-${id}` } }
      },
    },
    handler: () => new Response('not found', { status: 404 }),
  },
  parseCookieHeader: (header: string, name: string) => {
    if (!header) return null
    for (const part of header.split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0) continue
      if (part.slice(0, eq).trim() !== name) continue
      return decodeURIComponent(part.slice(eq + 1).trim())
    }
    return null
  },
}))

const server = (await import('../server')).default as any
const db = prisma as any

const BASE = 'http://127.0.0.1:3997'

function asUser(userId: string, path: string, init: RequestInit = {}) {
  return new Request(`${BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-test-user': userId,
      ...(init.headers ?? {}),
    },
  })
}

const put = (userId: string, path: string, body: unknown) =>
  server.fetch(asUser(userId, path, { method: 'PUT', body: JSON.stringify(body) }))

interface Family {
  owner: { id: string }
  member: { id: string }
  parent: { id: string }
  child: { id: string }
  projectId: string
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The reported shape: an Enterprise parent holds the subscription and the
 * wallet; the child (`Nada`) has neither and pools the parent's.
 */
async function seedFamily(opts: {
  parentPlan: 'enterprise' | 'pro'
  wallet?: Record<string, unknown> | null
  member?: boolean
}): Promise<Family> {
  const suffix = crypto.randomUUID().slice(0, 8)
  const mkUser = (name: string) =>
    db.user.create({ data: { name: `${name}-${suffix}`, email: `${name}-${suffix}@example.com` } })
  const owner = await mkUser('owner')
  const member = await mkUser('member')

  const parent = await db.workspace.create({
    data: { name: `Acme Enterprises ${suffix}`, slug: `acme-${suffix}`, kind: 'team' },
  })
  const child = await db.workspace.create({
    data: {
      name: `Nada ${suffix}`,
      slug: `nada-${suffix}`,
      kind: 'team',
      parentWorkspaceId: parent.id,
    },
  })

  await db.member.create({ data: { userId: owner.id, workspaceId: parent.id, role: 'owner', projectId: null } })
  await db.member.create({ data: { userId: owner.id, workspaceId: child.id, role: 'owner', projectId: null } })
  if (opts.member !== false) {
    await db.member.create({
      data: { userId: member.id, workspaceId: child.id, role: 'member', projectId: null },
    })
  }

  await db.subscription.create({
    data: {
      workspaceId: parent.id,
      stripeSubscriptionId: `sub_${suffix}`,
      stripeCustomerId: `cus_${suffix}`,
      planId: opts.parentPlan,
      seats: 1,
      status: 'active',
      billingInterval: 'monthly',
      // Relative to the clock the route reads: a seeded 2026-03-01 period ages
      // out and turns a green suite red once the period end passes.
      currentPeriodStart: new Date(Date.now() - 10 * DAY_MS),
      currentPeriodEnd: new Date(Date.now() + 20 * DAY_MS),
      cancelAtPeriodEnd: false,
      firstPaidAt: new Date(Date.now() - 10 * DAY_MS),
    },
  })

  // The wallet lives on the PARENT. The child has none — that was the bug.
  if (opts.wallet !== null) {
    await db.usageWallet.create({
      data: {
        workspaceId: parent.id,
        monthlyIncludedUsd: 1000,
        dailyIncludedUsd: 100,
        monthlyIncludedAllocationUsd: 1000,
        anniversaryDay: 1,
        lastDailyReset: new Date(),
        lastMonthlyReset: new Date(Date.now() - DAY_MS),
        ...(opts.wallet ?? {}),
      },
    })
  }

  const project = await db.project.create({
    data: { name: `Nada site ${suffix}`, workspaceId: child.id },
  })

  return { owner, member, parent, child, projectId: project.id }
}

beforeEach(() => {
  // A cap that is reached is per-workspace; nothing here is asserted on it.
})

afterAll(async () => {
  await db.$disconnect?.()
})

describe('SHO-697 AC1 — a sub-team of an Enterprise workspace can buy disk', () => {
  test('the project drive grows to 100 GiB and names the paying workspace', async () => {
    const { owner, parent, child, projectId } = await seedFamily({ parentPlan: 'enterprise' })

    const res = await put(owner.id, `/api/projects/${projectId}/disk`, { sizeGiB: 100 })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.requestedGiB).toBe(100)
    // The bill lands on the parent, and the panel says so.
    expect(body.billedTo).toEqual({ workspaceId: parent.id, name: expect.any(String) })
    expect(body.buyBlockedReason).toBeUndefined()

    const project = await db.project.findUnique({ where: { id: projectId } })
    expect(project.workspaceDiskGiB).toBe(100)
    // The child still has no wallet of its own: the fix is the resolution, not
    // a wallet created for the sub-team.
    expect(await db.usageWallet.findUnique({ where: { workspaceId: child.id } })).toBeNull()
  })

  test('the workspace runtime drive grows to 100 GiB too', async () => {
    const { owner, parent, child } = await seedFamily({ parentPlan: 'enterprise' })

    const res = await put(owner.id, `/api/workspaces/${child.id}/disk`, { sizeGiB: 100 })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.requestedGiB).toBe(100)
    expect(body.billedTo.workspaceId).toBe(parent.id)

    const ws = await db.workspace.findUnique({ where: { id: child.id } })
    expect(ws.runtimeDiskGiB).toBe(100)
  })

  test('the daily add-on job charges the parent, not the child', async () => {
    const { owner, parent, child, projectId } = await seedFamily({ parentPlan: 'enterprise' })
    const res = await put(owner.id, `/api/projects/${projectId}/disk`, { sizeGiB: 100 })
    expect(res.status).toBe(200)

    const { runDiskAddonDaily } = await import('../jobs/disk-addon-daily')
    // Today: the seeded period is active around the real clock, and a fresh
    // database has not claimed this day yet.
    const summary = await runDiskAddonDaily(new Date())
    expect(summary.charged).toBeGreaterThan(0)

    // The debit lands on the family's payer: the parent.
    const event = await db.usageEvent.findFirst({
      where: { workspaceId: parent.id, actionType: 'disk_addon' },
      orderBy: { createdAt: 'desc' },
    })
    expect(event).not.toBeNull()
    expect(event.workspaceId).toBe(parent.id)
    expect(await db.usageWallet.findUnique({ where: { workspaceId: child.id } })).toBeNull()
    expect((await db.workspace.findUnique({ where: { id: child.id } })).diskAddonBilledThrough).toBeNull()
  })
})

describe('SHO-697 AC2/AC3 — the refusal is the real reason, on one day of accrual', () => {
  test('a wallet with one day of room but not a month still passes', async () => {
    // $0.50 of included left: more than a day of 80 GiB (~$0.39), far less than
    // the month ($12) the old pre-flight demanded.
    const { owner, projectId } = await seedFamily({
      parentPlan: 'pro',
      wallet: { monthlyIncludedUsd: 0.5, dailyIncludedUsd: 0.5, monthlyIncludedAllocationUsd: 0.5, overageEnabled: false },
    })

    const res = await put(owner.id, `/api/projects/${projectId}/disk`, { sizeGiB: 100 })
    expect(res.status).toBe(200)
  })

  test('a spend cap that is reached is a 402 naming the cap, never "add funds or upgrade"', async () => {
    const { owner, projectId } = await seedFamily({
      parentPlan: 'pro',
      wallet: {
        monthlyIncludedUsd: 0,
        dailyIncludedUsd: 0,
        monthlyIncludedAllocationUsd: 0,
        overageEnabled: true,
        overageHardLimitUsd: 25,
        overageAccumulatedUsd: 25,
        overageBilledUsd: 25,
        overagePaidBlocks: 1,
        fiveHourWindowStart: new Date(),
        fiveHourUsedUsd: 100,
        weeklyWindowStart: new Date(),
        weeklyUsedUsd: 1000,
      },
    })

    const res = await put(owner.id, `/api/projects/${projectId}/disk`, { sizeGiB: 100 })
    const body = await res.json()

    expect(res.status).toBe(402)
    expect(body.error.code).toBe('overage_cap_reached')
    expect(body.error.message).toMatch(/spend limit/i)
    expect(body.error.message).not.toMatch(/add funds|upgrade/i)
    // The monthly delta is still reported for the panel.
    expect(body.error.requiredUsd).toBe(12)

    const project = await db.project.findUnique({ where: { id: projectId } })
    expect(project.workspaceDiskGiB).not.toBe(100)
  })
})

describe('SHO-697 AC8 — the auto-grow switch is a spend decision', () => {
  test('a plain member cannot change it; the owner can', async () => {
    const { owner, member, child } = await seedFamily({ parentPlan: 'enterprise' })

    const denied = await put(member.id, `/api/workspaces/${child.id}/disk`, { autoGrow: false })
    expect(denied.status).toBe(403)

    const allowed = await put(owner.id, `/api/workspaces/${child.id}/disk`, { autoGrow: false })
    expect(allowed.status).toBe(200)
    expect((await allowed.json()).autoGrow).toBe(false)
    expect((await db.workspace.findUnique({ where: { id: child.id } })).diskAutoGrow).toBe(false)
  })

  test('a max below the size in force is refused, not silently clamped', async () => {
    const { owner, child } = await seedFamily({ parentPlan: 'enterprise' })
    const res = await put(owner.id, `/api/workspaces/${child.id}/disk`, { autoGrowMaxGiB: 5 })
    expect(res.status).toBe(422)
    expect((await res.json()).error.code).toBe('cannot_shrink')
  })

  test('the GET panel reports the switch and who pays', async () => {
    const { owner, parent, child } = await seedFamily({ parentPlan: 'enterprise' })
    const res = await server.fetch(asUser(owner.id, `/api/workspaces/${child.id}/disk`))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.autoGrow).toBe(true)
    expect(body.autoGrowMaxGiB).toBeNull()
    expect(body.lastGrewAt).toBeNull()
    expect(body.billedTo.workspaceId).toBe(parent.id)
  })
})

describe('SHO-697 AC9 — local mode grows nothing', () => {
  test('the internal route answers disabled and writes no column', async () => {
    const { child, projectId } = await seedFamily({ parentPlan: 'enterprise' })
    const before = await db.project.findUnique({ where: { id: projectId } })
    const { deriveWorkspaceRuntimeToken } = await import('../lib/workspace-runtime-token')
    const token = deriveWorkspaceRuntimeToken(child.id)

    process.env.SHOGO_LOCAL_MODE = 'true'
    try {
      const res = await server.fetch(
        new Request(`${BASE}/api/internal/runtime/disk/auto-grow`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-runtime-token': token },
          body: JSON.stringify({ usedBytes: 19 * 1024 ** 3, totalBytes: 20 * 1024 ** 3, enospc: true }),
        }),
      )
      const body = await res.json()
      // The cloud service is never even loaded on a desktop install.
      expect(res.status).toBe(200)
      expect(body).toMatchObject({ grew: false, reason: 'disabled' })
    } finally {
      delete process.env.SHOGO_LOCAL_MODE
    }

    const after = await db.project.findUnique({ where: { id: projectId } })
    expect(after.workspaceDiskGiB).toBe(before.workspaceDiskGiB)
    expect(after.diskAutoGrewAt).toBeNull()
  })
})
