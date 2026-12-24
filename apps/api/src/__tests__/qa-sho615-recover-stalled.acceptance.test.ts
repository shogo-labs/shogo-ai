// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-615 (growth §0 card 4/5): recover users who stall.
 *
 * The dev's unit tests fake the database. This one runs the real services
 * against a real SQLite file built by replaying the desktop migration history
 * (`helpers/channels-test-db`), so what is proven here is the behaviour an
 * acceptance criterion actually names:
 *
 *   1. A `checkout.session.expired` webhook payload sends exactly one recovery
 *      email (Stripe's resume URL, else the billing fallback) and a retry or a
 *      second session for the same plan sends none — dedupe rides the real
 *      primary key.
 *   2. A signup 24h past signup with no project gets the nudge once, quoting the
 *      idea typed in onboarding and linking back to that chat session.
 *   3. The signed one-click unsubscribe really writes `lifecycleEmailOptOutAt`
 *      through the real route + prisma, and every lifecycle email then skips
 *      that person — while the build-ready / credits-reset copy carries the
 *      signed link instead of the old `/settings/account` preferences URL.
 *   4. A paid checkout leaves `payment_method_types` unset (dynamic methods:
 *      Link, Apple Pay, Google Pay), and a trial takes a card or Link with
 *      risk-based 3DS (G10 default, relaxed for trials by SHO-709 §A).
 *   5. With email not configured (local mode) the sweep short-circuits before
 *      any query and writes no ledger rows.
 *
 * Only the email transport is faked: `@shogo-ai/sdk/email/server` is replaced by
 * a recorder so no SMTP/SES call ever leaves this process. Push is the real
 * implementation (a user with no registered device is a no-op).
 *
 * Run one file per invocation (how CI runs apps/api):
 *   bun ../../scripts/run-tests-isolated.ts . --roots src/__tests__
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test'
import { rmSync } from 'fs'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

process.env.BETTER_AUTH_SECRET ||= 'qa-sho615-acceptance-secret'
process.env.APP_URL = 'https://app.shogo.test'

const HOUR = 60 * 60 * 1000
const NOW = new Date('2026-11-29T12:00:00.000Z')

// ─── email transport: a recorder, never a network call ───────────────────
interface SentEmail {
  template: string
  to: string
  data: Record<string, any>
  headers?: Record<string, string>
}
const sent: SentEmail[] = []
let emailConfigured = true
let failNextSend = false

const fakeEmailService = {
  isConfigured: () => emailConfigured,
  sendTemplate: async (params: any) => {
    if (failNextSend) {
      failNextSend = false
      return { success: false, error: 'smtp down' }
    }
    sent.push({ template: params.template, to: params.to, data: params.data ?? {}, headers: params.headers })
    return { success: true }
  },
  send: async () => ({ success: true }),
}

mock.module('@shogo-ai/sdk/email/server', () => ({
  createEmail: () => fakeEmailService,
  createEmailOptional: () => fakeEmailService,
}))

// ─── real modules (own prisma handle; lib/prisma points at the same file) ─
const { createPrismaClient } = await import('../lib/create-prisma-client')
const db: any = await createPrismaClient()
const { handleCheckoutSessionExpired } = await import('../services/abandoned-checkout.service')
const { runLifecycleNurture } = await import('../jobs/lifecycle-nurture')
const { unsubscribeUrl } = await import('../lib/lifecycle-email')
const { emailUnsubscribeRoutes } = await import('../routes/email-unsubscribe')
const { notifyBuildReady, notifyCreditsReset } = await import('../lib/lifecycle-notifications')
const trialService = await import('../services/trial.service')

beforeAll(() => setSystemTime(NOW))

afterAll(async () => {
  setSystemTime()
  await db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  sent.length = 0
  emailConfigured = true
  failNextSend = false
  await db.lifecycleEmailSend.deleteMany({})
  await db.notification.deleteMany({})
  await db.chatMessage.deleteMany({})
  await db.chatSession.deleteMany({})
  await db.subscription.deleteMany({})
  await db.project.deleteMany({})
  await db.user.deleteMany({})
})

async function mkUser(opts: { ageHours?: number; optOut?: Date | null } = {}) {
  const id = crypto.randomUUID()
  return db.user.create({
    data: {
      name: 'QA',
      email: `qa-${id}@example.test`,
      createdAt: new Date(NOW.getTime() - (opts.ageHours ?? 0) * HOUR),
      lifecycleEmailOptOutAt: opts.optOut ?? null,
    },
  })
}

async function mkWorkspace() {
  const suffix = crypto.randomUUID().slice(0, 8)
  return db.workspace.create({ data: { name: 'QA ws', slug: `qa-ws-${suffix}`, kind: 'team' } })
}

function expiredSession(overrides: Record<string, any> = {}): any {
  return {
    id: `cs_${crypto.randomUUID()}`,
    mode: 'subscription',
    metadata: { workspaceId: 'ws-1', planId: 'business', billingInterval: 'monthly', seats: '1' },
    customer_email: null,
    customer_details: null,
    after_expiration: null,
    ...overrides,
  }
}

describe('SHO-615 AC1 — abandoned checkout sends one recovery email per person per plan', () => {
  test('the expired session sends one email with the Stripe resume link; a retry sends none', async () => {
    const user = await mkUser()
    const recoveryUrl = 'https://checkout.stripe.com/c/pay/cs_recovered_123'
    const session = expiredSession({
      metadata: { workspaceId: 'ws-1', planId: 'business', billingInterval: 'annual', seats: '1', userId: user.id },
      after_expiration: { recovery: { enabled: true, url: recoveryUrl } },
    })

    expect(await handleCheckoutSessionExpired(session)).toEqual({ sent: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].template).toBe('abandoned-checkout')
    expect(sent[0].to).toBe(user.email)
    expect(sent[0].data).toMatchObject({ planName: 'Business', intervalLabel: 'annual', offerNoun: 'upgrade', resumeUrl: recoveryUrl })
    // AC3: the List-Unsubscribe header is the signed one-click link, not a page.
    expect(sent[0].headers?.['List-Unsubscribe']).toBe(`<${unsubscribeUrl(user.id)}>`)
    expect(sent[0].headers?.['List-Unsubscribe']).not.toContain('/settings/account')
    expect(sent[0].headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

    // Webhook redelivery of the same event.
    expect(await handleCheckoutSessionExpired(session)).toEqual({ sent: false, reason: 'already_sent' })
    // A second expired session for the same plan.
    expect(await handleCheckoutSessionExpired(expiredSession({
      metadata: { ...session.metadata },
    }))).toEqual({ sent: false, reason: 'already_sent' })

    expect(sent).toHaveLength(1)
    expect(await db.lifecycleEmailSend.count({ where: { userId: user.id } })).toBe(1)
  })

  test('a different plan for the same person sends a second email, once', async () => {
    const user = await mkUser()
    const meta = { workspaceId: 'ws-1', billingInterval: 'monthly', seats: '1', userId: user.id }

    await handleCheckoutSessionExpired(expiredSession({ metadata: { ...meta, planId: 'business' } }))
    await handleCheckoutSessionExpired(expiredSession({ metadata: { ...meta, planId: 'basic' } }))
    await handleCheckoutSessionExpired(expiredSession({ metadata: { ...meta, planId: 'basic' } }))

    expect(sent.map((s) => s.data.planName)).toEqual(['Business', 'Basic'])
    expect(await db.lifecycleEmailSend.count({ where: { userId: user.id } })).toBe(2)
  })

  test('without a Stripe recovery URL the email falls back to the billing page', async () => {
    const user = await mkUser()
    await handleCheckoutSessionExpired(expiredSession({
      metadata: { workspaceId: 'ws-9', planId: 'pro', billingInterval: 'monthly', seats: '1', userId: user.id },
    }))
    expect(sent[0].data.resumeUrl).toBe('https://app.shogo.test/billing?workspace=ws-9')
  })

  test('a workspace that is already subscribed gets nothing', async () => {
    const user = await mkUser()
    const workspace = await mkWorkspace()
    await db.subscription.create({
      data: {
        workspaceId: workspace.id,
        stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
        stripeCustomerId: `cus_${crypto.randomUUID()}`,
        planId: 'business',
        status: 'active',
        billingInterval: 'monthly',
        currentPeriodStart: NOW,
        currentPeriodEnd: new Date(NOW.getTime() + 30 * 24 * HOUR),
      },
    })

    const out = await handleCheckoutSessionExpired(expiredSession({
      metadata: { workspaceId: workspace.id, planId: 'business', billingInterval: 'monthly', seats: '1', userId: user.id },
    }))
    expect(out).toEqual({ sent: false, reason: 'already_subscribed' })
    expect(sent).toHaveLength(0)
    expect(await db.lifecycleEmailSend.count({ where: { userId: user.id } })).toBe(0)
  })

  test('a payment-mode session and an opted-out person both send nothing', async () => {
    const user = await mkUser({ optOut: new Date(NOW) })
    const meta = { workspaceId: 'ws-1', planId: 'business', billingInterval: 'monthly', seats: '1', userId: user.id }

    expect(await handleCheckoutSessionExpired(expiredSession({ mode: 'payment', metadata: { ...meta } })))
      .toEqual({ sent: false, reason: 'not_subscription' })
    expect(await handleCheckoutSessionExpired(expiredSession({ metadata: { ...meta } })))
      .toEqual({ sent: false, reason: 'not_allowed' })
    expect(sent).toHaveLength(0)
    expect(await db.lifecycleEmailSend.count({})).toBe(0)
  })
})

describe('SHO-615 AC2 — the 24h no-project nudge is once, and quotes the idea', () => {
  test('a 25h-old signup with no project is nudged once, quoting their onboarding idea', async () => {
    const user = await mkUser({ ageHours: 25 })
    const workspace = await mkWorkspace()
    const session = await db.chatSession.create({
      data: {
        inferredName: 'A CRM for my bakery',
        contextType: 'workspace',
        workspaceId: workspace.id,
        createdByUserId: user.id,
      },
    })
    await db.chatMessage.create({
      data: {
        sessionId: session.id,
        role: 'user',
        content: '::Build Brief::\nA CRM for my bakery\n\n---\nBuild a first working version of this in this turn.',
      },
    })

    const first = await runLifecycleNurture({ now: NOW })
    expect(first).toMatchObject({ candidates: 1, sent: 1, failed: 0 })
    expect(sent).toHaveLength(1)
    expect(sent[0].template).toBe('first-build-nudge')
    expect(sent[0].data.prompt).toBe('A CRM for my bakery')
    expect(sent[0].data.continueUrl).toBe(`https://app.shogo.test/agent?chatSessionId=${session.id}`)
    expect(sent[0].headers?.['List-Unsubscribe']).toBe(`<${unsubscribeUrl(user.id)}>`)

    const second = await runLifecycleNurture({ now: NOW })
    expect(second).toMatchObject({ sent: 0, skipped: 1 })
    expect(sent).toHaveLength(1)
    expect(await db.lifecycleEmailSend.count({ where: { userId: user.id, kind: 'no_project_24h' } })).toBe(1)
  })

  test('someone who built, someone too new and someone too old are all left alone', async () => {
    const built = await mkUser({ ageHours: 25 })
    const workspace = await mkWorkspace()
    await db.project.create({ data: { name: 'Built it', workspaceId: workspace.id, createdBy: built.id } })
    await mkUser({ ageHours: 20 })
    await mkUser({ ageHours: 80 })

    const out = await runLifecycleNurture({ now: NOW })
    expect(out).toMatchObject({ sent: 0 })
    expect(sent).toHaveLength(0)
    expect(await db.lifecycleEmailSend.count({})).toBe(0)
  })

  test('with no onboarding chat the examples variant goes out', async () => {
    await mkUser({ ageHours: 25 })
    await runLifecycleNurture({ now: NOW })
    expect(sent).toHaveLength(1)
    expect(sent[0].template).toBe('first-build-nudge-examples')
    expect(sent[0].data.example1).toBeTruthy()
    expect(sent[0].data.continueUrl).toBe('https://app.shogo.test')
  })

  test('a failed send hands the claim back, so the next run retries', async () => {
    await mkUser({ ageHours: 25 })
    failNextSend = true

    expect(await runLifecycleNurture({ now: NOW })).toMatchObject({ sent: 0, failed: 1 })
    expect(await db.lifecycleEmailSend.count({})).toBe(0)

    expect(await runLifecycleNurture({ now: NOW })).toMatchObject({ sent: 1 })
    expect(sent).toHaveLength(1)
  })
})

describe('SHO-615 AC3 — one-click unsubscribe really opts the person out', () => {
  function paramsFor(userId: string) {
    const url = new URL(unsubscribeUrl(userId))
    return { u: url.searchParams.get('u') ?? '', t: url.searchParams.get('t') ?? '' }
  }

  function call(path: string, init?: RequestInit) {
    return emailUnsubscribeRoutes().request(`http://localhost${path}`, init)
  }

  test('GET changes nothing; POST writes the opt-out through the real route', async () => {
    const user = await mkUser()
    const { u, t } = paramsFor(user.id)
    const qs = `?u=${encodeURIComponent(u)}&t=${encodeURIComponent(t)}`

    expect((await call(`/unsubscribe${qs}`)).status).toBe(200)
    expect((await db.user.findUnique({ where: { id: user.id } })).lifecycleEmailOptOutAt).toBeNull()

    expect((await call(`/unsubscribe${qs}`, { method: 'POST' })).status).toBe(200)
    expect((await db.user.findUnique({ where: { id: user.id } })).lifecycleEmailOptOutAt).toBeInstanceOf(Date)
  })

  test('a forged token is a 400 and writes nothing', async () => {
    const user = await mkUser()
    const { u } = paramsFor(user.id)
    const res = await call(`/unsubscribe?u=${encodeURIComponent(u)}&t=forged`, { method: 'POST' })
    expect(res.status).toBe(400)
    expect((await db.user.findUnique({ where: { id: user.id } })).lifecycleEmailOptOutAt).toBeNull()
  })

  test('after unsubscribing, none of the four lifecycle emails go out — push still does', async () => {
    const user = await mkUser({ ageHours: 25 })
    const workspace = await mkWorkspace()
    const { u, t } = paramsFor(user.id)
    await call(`/unsubscribe?u=${encodeURIComponent(u)}&t=${encodeURIComponent(t)}`, { method: 'POST' })
    sent.length = 0

    // 1. abandoned checkout
    expect(await handleCheckoutSessionExpired(expiredSession({
      metadata: { workspaceId: 'ws-1', planId: 'business', billingInterval: 'monthly', seats: '1', userId: user.id },
    }))).toEqual({ sent: false, reason: 'not_allowed' })
    // 2. the nudge
    expect(await runLifecycleNurture({ now: NOW })).toMatchObject({ sent: 0 })
    // 3 + 4. build-ready and credits-reset: email suppressed, push unaffected.
    await expect(notifyBuildReady({
      userId: user.id,
      workspaceId: workspace.id,
      chatSessionId: 'sess-1',
      projectId: 'proj-1',
      projectName: 'QA project',
      summary: 'Built it',
      userAway: true,
    })).resolves.toEqual({ pushed: true, emailed: false })
    await notifyCreditsReset({
      userId: user.id,
      workspaceId: workspace.id,
      projectId: 'proj-1',
      projectName: 'QA project',
      resetAt: new Date(NOW.getTime() + HOUR),
    })

    expect(sent).toHaveLength(0)
  })

  test('build-ready and credits-reset carry the signed link, not /settings/account', async () => {
    const user = await mkUser({ ageHours: 25 })
    const workspace = await mkWorkspace()

    await expect(notifyBuildReady({
      userId: user.id,
      workspaceId: workspace.id,
      chatSessionId: 'sess-2',
      projectId: 'proj-2',
      projectName: 'QA project',
      summary: 'Built it',
      userAway: true,
    })).resolves.toEqual({ pushed: true, emailed: true })

    await notifyCreditsReset({
      userId: user.id,
      workspaceId: workspace.id,
      projectId: 'proj-2',
      projectName: 'QA project',
      resetAt: new Date(NOW.getTime() + HOUR),
    })

    const templates = sent.map((s) => s.template).sort()
    expect(templates).toEqual(['build-ready', 'credits-reset'])
    for (const mail of sent) {
      expect(mail.headers?.['List-Unsubscribe']).toBe(`<${unsubscribeUrl(user.id)}>`)
      expect(mail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    }
  })
})

describe('SHO-615 AC4 — Link stays on for paid checkouts (G10)', () => {
  test('a paid checkout sets no payment_method_types, so dynamic methods stay on', async () => {
    const paid = await trialService.buildCheckoutTrialFields({
      trialMode: 'declined',
      userId: 'u-paid',
      workspaceId: 'ws-paid',
      planId: 'business',
      metadata: { workspaceId: 'ws-paid', planId: 'business', billingInterval: 'monthly', seats: '1', userId: 'u-paid' },
      affiliate: {},
    })
    expect('payment_method_types' in paid).toBe(false)
    expect(paid.payment_method_collection).toBeUndefined()
    expect(paid.metadata.userId).toBe('u-paid')
  })

  test('a trial takes a card or Link with risk-based 3DS (SHO-709 §A)', () => {
    const trial = trialService.trialCheckoutParams(7, { workspaceId: 'ws-1' })
    expect(trial.payment_method_types).toEqual(['card', 'link'])
    expect(trial.payment_method_options).toEqual({ card: { request_three_d_secure: 'automatic' } })
    expect(trial.billing_address_collection).toBe('required')
    expect(trial.metadata?.trial).toBe('true')
  })
})

describe('SHO-615 AC5 — local mode: no email, no ledger rows', () => {
  test('with email unconfigured the sweep short-circuits and the webhook writes nothing', async () => {
    emailConfigured = false
    const user = await mkUser({ ageHours: 25 })

    expect(await runLifecycleNurture({ now: NOW })).toEqual({ skipped: 'email_not_configured' })
    expect(await handleCheckoutSessionExpired(expiredSession({
      metadata: { workspaceId: 'ws-1', planId: 'business', billingInterval: 'monthly', seats: '1', userId: user.id },
    }))).toEqual({ sent: false, reason: 'not_allowed' })

    expect(sent).toHaveLength(0)
    expect(await db.lifecycleEmailSend.count({})).toBe(0)
  })
})
