// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
// test-clock: format-only — the billing period dates below are seeded and
// asserted as ISO strings; nothing here compares them against the current time.
/**
 * SHO-688 — deleting a workspace cancels its Stripe subscriptions first.
 *
 * Runs the real routes against a real SQLite database (desktop migrations
 * replayed): the cloud delete is the generated `DELETE /api/workspaces/:id`
 * with its `beforeDelete` hook, the desktop one is `local-workspaces.ts`, and
 * both mount the shared deletion-preview route. Stripe is a process-wide fake,
 * so a failing cancel is a failing cancel and nothing reaches the network.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Hono } from 'hono'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

// ─── Stripe double ──────────────────────────────────────────────────────────
const cancelCalls: Array<{ id: string; params: any }> = []
let cancelImpl: (id: string) => Promise<any> = async (id) => ({ id, status: 'canceled' })

mock.module('stripe', () => ({
  default: class FakeStripe {
    subscriptions = {
      cancel: async (id: string, params: any) => {
        cancelCalls.push({ id, params })
        return cancelImpl(id)
      },
      list: async () => ({ data: [], has_more: false }),
      retrieve: async (id: string) => ({ id, status: 'canceled' }),
    }
  },
}))

const { prisma } = await import('../lib/prisma')
const { createGeneratedRoutes } = await import('../generated/routes')
const { localWorkspaceRoutes } = await import('../routes/local-workspaces')
const { workspaceDeletionRoutes } = await import('../routes/workspace-deletion')
const billingService = await import('../services/billing.service')
const trialService = await import('../services/trial.service')

const db = prisma as any
const workspacesDir = mkdtempSync(join(tmpdir(), 'sho688-ws-'))

function authMiddleware() {
  return async (c: any, next: any) => {
    const userId = c.req.header('x-user')
    c.set('auth', { userId, isAuthenticated: !!userId } as never)
    await next()
  }
}

const cloudApp = new Hono()
cloudApp.use('*', authMiddleware())
cloudApp.route('/api/workspaces', workspaceDeletionRoutes({ includeFiles: false }))
cloudApp.route('/api', createGeneratedRoutes({ prisma }))

const desktopApp = new Hono()
desktopApp.use('*', authMiddleware())
desktopApp.route('/api/workspaces', workspaceDeletionRoutes({ workspacesDir }))
desktopApp.route('/api', localWorkspaceRoutes({ workspacesDir }))

const request = (app: Hono, path: string, userId: string | null, init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: { ...(userId ? { 'x-user': userId } : {}), ...(init.headers ?? {}) },
  })

// ─── Fixtures ───────────────────────────────────────────────────────────────
let owner = ''
let outsider = ''

const suffix = crypto.randomUUID().slice(0, 8)

async function makeWorkspace(over: Record<string, unknown> = {}) {
  const workspace = await db.workspace.create({
    data: {
      name: `Acme ${crypto.randomUUID().slice(0, 4)}`,
      slug: `acme-${crypto.randomUUID().slice(0, 10)}`,
      kind: 'team',
      ...over,
    },
  })
  await db.member.create({ data: { userId: owner, workspaceId: workspace.id, role: 'owner' } })
  return workspace
}

async function makePlanSubscription(workspaceId: string, over: Record<string, unknown> = {}) {
  return db.subscription.create({
    data: {
      workspaceId,
      stripeSubscriptionId: `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      stripeCustomerId: 'cus_test',
      planId: 'business',
      seats: 3,
      status: 'active',
      billingInterval: 'annual',
      currentPeriodStart: new Date('2026-12-03T00:00:00Z'),
      currentPeriodEnd: new Date('2027-12-03T00:00:00Z'),
      ...over,
    },
  })
}

beforeEach(async () => {
  cancelCalls.length = 0
  cancelImpl = async (id) => ({ id, status: 'canceled' })
  // Stripe is configured unless a test says otherwise (the desktop case).
  process.env.STRIPE_SECRET_KEY = 'sk_test_sho688'
})

afterAll(() => {
  // `setupChannelsTestDb` leaves the temp DB and its dir behind for inspection;
  // the Stripe flag must not leak into another file in the same process.
  delete process.env.STRIPE_SECRET_KEY
})

// The two users every test needs. Created once: `member` rows are per test.
if (!owner) {
  const ownerUser = await db.user.create({
    data: { name: 'owner', email: `sho688-owner-${suffix}@example.com` },
  })
  owner = ownerUser.id
  const outsiderUser = await db.user.create({
    data: { name: 'outsider', email: `sho688-outsider-${suffix}@example.com` },
  })
  outsider = outsiderUser.id
}

describe('cloud delete (generated route + workspace beforeDelete)', () => {
  test('cancels the Business annual once, then deletes the workspace and its rows', async () => {
    const workspace = await makeWorkspace()
    const subscription = await makePlanSubscription(workspace.id)

    const response = await request(cloudApp, `/api/workspaces/${workspace.id}`, owner, {
      method: 'DELETE',
    })

    expect(response.status).toBe(200)
    expect(cancelCalls).toHaveLength(1)
    expect(cancelCalls[0].id).toBe(subscription.stripeSubscriptionId)
    expect(cancelCalls[0].params).toMatchObject({
      prorate: false,
      invoice_now: false,
      cancellation_details: { comment: 'workspace_deleted' },
    })
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).toBeNull()
    expect(await db.subscription.findMany({ where: { workspaceId: workspace.id } })).toEqual([])
  })

  test('a failed cancel refuses the delete with 502 billing_cancel_failed and changes nothing', async () => {
    const workspace = await makeWorkspace()
    const subscription = await makePlanSubscription(workspace.id)
    cancelImpl = async () => {
      throw Object.assign(new Error('This card cannot be charged.'), { code: 'card_declined' })
    }

    const response = await request(cloudApp, `/api/workspaces/${workspace.id}`, owner, {
      method: 'DELETE',
    })

    expect(response.status).toBe(502)
    const body: any = await response.json()
    expect(body.error.code).toBe('billing_cancel_failed')
    expect(body.error.message).toContain('Business plan')
    expect(body.error.message).toContain('This card cannot be charged.')
    // Fail closed: the workspace and its row are still here.
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).not.toBeNull()
    const row = await db.subscription.findUnique({ where: { id: subscription.id } })
    expect(row.status).toBe('active')
  })

  test('deleting a child workspace cancels nothing and leaves the parent plan alone', async () => {
    const parent = await makeWorkspace()
    const parentSubscription = await makePlanSubscription(parent.id)
    const child = await makeWorkspace({ parentWorkspaceId: parent.id })

    const response = await request(cloudApp, `/api/workspaces/${child.id}`, owner, {
      method: 'DELETE',
    })

    expect(response.status).toBe(200)
    expect(cancelCalls).toEqual([])
    const row = await db.subscription.findUnique({ where: { id: parentSubscription.id } })
    expect(row.status).toBe('active')
    expect(await db.workspace.findUnique({ where: { id: parent.id } })).not.toBeNull()
  })

  test('an already-canceled subscription in Stripe counts as success', async () => {
    const workspace = await makeWorkspace()
    await makePlanSubscription(workspace.id)
    cancelImpl = async () => {
      throw Object.assign(new Error('No such subscription: sub_x'), { code: 'resource_missing' })
    }

    const response = await request(cloudApp, `/api/workspaces/${workspace.id}`, owner, {
      method: 'DELETE',
    })

    expect(response.status).toBe(200)
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).toBeNull()
  })

  test('a workspace with no subscriptions deletes exactly as before', async () => {
    const workspace = await makeWorkspace()
    const response = await request(cloudApp, `/api/workspaces/${workspace.id}`, owner, {
      method: 'DELETE',
    })
    expect(response.status).toBe(200)
    expect(cancelCalls).toEqual([])
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).toBeNull()
  })
})

describe('desktop delete (local-workspaces route)', () => {
  test('without a Stripe key a live subscription refuses the delete with 409 billing_active', async () => {
    const workspace = await makeWorkspace()
    await makeWorkspace() // a second owned workspace: the only-workspace guard is not what we test
    await makePlanSubscription(workspace.id)
    delete process.env.STRIPE_SECRET_KEY

    const response = await request(desktopApp, `/api/workspaces/${workspace.id}`, owner, {
      method: 'DELETE',
    })

    expect(response.status).toBe(409)
    const body: any = await response.json()
    expect(body.error.code).toBe('billing_active')
    expect(body.error.message).toContain('Business plan')
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).not.toBeNull()
    expect(cancelCalls).toEqual([])
  })

  test('with no live rows the desktop delete is unchanged', async () => {
    const workspace = await makeWorkspace()
    await makeWorkspace()
    delete process.env.STRIPE_SECRET_KEY

    const response = await request(desktopApp, `/api/workspaces/${workspace.id}`, owner, {
      method: 'DELETE',
    })

    expect(response.status).toBe(200)
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).toBeNull()
  })
})

describe('deletion preview', () => {
  test('answers on cloud (it used to 404) with the plan, interval, seats and renewal', async () => {
    const workspace = await makeWorkspace()
    await makePlanSubscription(workspace.id)

    const response = await request(cloudApp, `/api/workspaces/${workspace.id}/deletion-preview`, owner)

    expect(response.status).toBe(200)
    const body: any = await response.json()
    expect(body.ok).toBe(true)
    // Cloud has no workspace directories on this host: counts only, no paths.
    expect(body.preview.projects).toEqual([])
    expect(body.preview.removedDirs).toEqual([])
    expect(body.preview.billing.stripeConfigured).toBe(true)
    expect(body.preview.billing.subscriptions).toHaveLength(1)
    expect(body.preview.billing.subscriptions[0]).toMatchObject({
      kind: 'plan',
      label: 'Business plan',
      planId: 'business',
      billingInterval: 'annual',
      seats: 3,
      currentPeriodEnd: '2027-12-03T00:00:00.000Z',
    })
  })

  test('answers on desktop with the file part too', async () => {
    const workspace = await makeWorkspace()

    const response = await request(desktopApp, `/api/workspaces/${workspace.id}/deletion-preview`, owner)

    expect(response.status).toBe(200)
    const body: any = await response.json()
    expect(body.preview.workspaceId).toBe(workspace.id)
    expect(body.preview.billing).toEqual({ subscriptions: [], stripeConfigured: true })
  })

  test('outsiders get 403 on both surfaces', async () => {
    const workspace = await makeWorkspace()
    for (const app of [cloudApp, desktopApp]) {
      const response = await request(app, `/api/workspaces/${workspace.id}/deletion-preview`, outsider)
      expect(response.status).toBe(403)
    }
  })

  test('an unauthenticated request gets 401', async () => {
    const workspace = await makeWorkspace()
    const response = await request(cloudApp, `/api/workspaces/${workspace.id}/deletion-preview`, null)
    expect(response.status).toBe(401)
  })
})

describe('customer.subscription.deleted after the workspace is gone', () => {
  // `qa-sho688-webhook-after-delete.e2e.test.ts` posts a genuinely signed event
  // at the real `server.ts` and proves the 200 and the writes-or-not; this one
  // pins the individual steps the branch runs, in-process and cheaply.
  test('the handler’s steps are a clean no-op and write nothing', async () => {
    const workspace = await makeWorkspace()
    const subscription = await makePlanSubscription(workspace.id)
    await db.workspace.delete({ where: { id: workspace.id } })

    // 1. Mark the local row canceled — nothing to mark.
    const marked = await db.subscription.updateMany({
      where: { stripeSubscriptionId: subscription.stripeSubscriptionId, status: { not: 'canceled' } },
      data: { status: 'canceled', cancelAtPeriodEnd: false },
    })
    expect(marked.count).toBe(0)

    // 2. End the trial: `trialRedemption` is cloud-only (this DB replays the
    //    desktop schema), so that step is covered by
    //    `trial-ended-noop.test.ts` — it is a plain updateMany with no row.

    // 3. Final overage — the row that named the workspace is gone, so there is
    //    nothing to invoice and nothing to throw on.
    const invoiced = await billingService.chargeOverage(workspace.id, 'final')
    expect(invoiced).toBe(0)

    expect(await db.subscription.findMany({ where: { stripeSubscriptionId: subscription.stripeSubscriptionId } })).toEqual([])
  })
})

// `dir` is created by the helper for the SQLite file; keep a reference so the
// temp directory is not collected as unused.
void dir
