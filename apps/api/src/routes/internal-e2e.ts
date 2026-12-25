// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Internal E2E Bootstrap Routes
 *
 * Purpose: the hosted Playwright suite (`e2e/staging/*.test.ts`) drives
 * Stripe hosted Checkout with the test card `4242424242424242` to
 * upgrade a workspace to Pro. Live Stripe rejects test cards, so
 * against production those tests can't complete without a real card.
 *
 * Rather than automating a real Stripe payment, this module exposes a
 * narrow backdoor that directly mutates the DB state as if the
 * Stripe webhook had already fired. The endpoint:
 *   - Accepts `{ workspaceId, planId, seats, billingInterval }`.
 *   - Creates/updates the `Subscription`, `BillingAccount`, and
 *     `UsageWallet` rows using the existing billing-service helpers
 *     (`syncFromStripe`, `upsertBillingAccount`,
 *     `allocateMonthlyIncluded`). Result is indistinguishable from a
 *     real Pro upgrade at the data layer.
 *
 * GUARDRAILS — this endpoint is gated by three independent checks:
 *   1. `NODE_ENV !== 'production'` OR `SHOGO_E2E_BOOTSTRAP_ENABLED=1`.
 *      Production overlays MUST NOT set the override unless they are
 *      intentionally hosting e2e runs.
 *   2. A shared secret header `x-e2e-bootstrap-secret` that must
 *      match `SHOGO_E2E_BOOTSTRAP_SECRET`. If the secret is unset, the
 *      endpoint always returns 503.
 *   3. Created subscription IDs are namespaced with an `e2e_bootstrap_`
 *      prefix so they are trivially distinguishable from real Stripe
 *      IDs in audit logs and metrics.
 *
 * Route is mounted at `/api/internal/e2e/*`, which shares the same
 * auth-skip middleware as other `/api/internal/*` routes.
 */

import { Hono } from 'hono'
import {
  syncFromStripe,
  upsertBillingAccount,
  allocateMonthlyIncluded,
  getSubscription,
  getUsageWallet,
  allocateFreeWallet,
} from '../services/billing.service'
import { releaseSignupCreditOnVerification } from '../services/signup-credit.service'
import {
  availableShogoCredit,
  grantedShogoCreditUsd,
  soonestShogoCreditExpiry,
} from '../services/shogo-credit.service'
import {
  E2E_BOOTSTRAP_HEADER,
  e2eBootstrapEnabled as bootstrapEnabled,
  e2eBootstrapSecretMatches as secretMatches,
} from '../lib/e2e-bootstrap-secret'
import { prisma, SubscriptionStatus, BillingInterval } from '../lib/prisma'
import { deleteE2eTestUsers, isE2eTestEmail } from '../services/e2e-test-accounts'
import { probeNativeProviderCredentials } from '../services/provider-credentials.service'
import { downgradeToMicro, syncInstanceFromStripe } from '../services/instance.service'
import { INSTANCE_SIZE_ORDER, type InstanceSizeName } from '../config/instance-sizes'

const app = new Hono()

const ALLOWED_PLANS = new Set(['basic', 'pro', 'business'])
const ALLOWED_INTERVALS = new Set<BillingInterval>(['monthly', 'annual'])

/**
 * Resolve the target workspace: `workspaceId` directly, or the team workspace
 * of an `e2e-*@mailnull.com` user (restricted to that shape so the backdoor
 * can't upgrade arbitrary real users even if the secret leaked).
 */
async function resolveE2eWorkspaceId(body: {
  workspaceId?: string
  userEmail?: string
}): Promise<{ workspaceId: string } | { status: 400 | 404; body: Record<string, unknown> }> {
  const direct = body.workspaceId?.trim()
  if (direct) return { workspaceId: direct }
  const email = body.userEmail?.trim().toLowerCase()
  if (!email) {
    return { status: 400, body: { ok: false, error: 'workspaceId_or_userEmail_required' } }
  }
  if (!isE2eTestEmail(email)) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'userEmail_must_be_e2e_address',
        message: 'userEmail lookup is restricted to e2e-*@mailnull.com addresses.',
      },
    }
  }
  // Onboarding gives every user a personal space AND a team workspace, and
  // projects (and so every Pro spec) live in the team one.
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      members: {
        where: { workspaceId: { not: null }, projectId: null },
        select: { workspaceId: true, workspace: { select: { kind: true } } },
        orderBy: { createdAt: 'asc' },
      },
    },
  })
  const members = user?.members ?? []
  const wid = (members.find((m) => m.workspace?.kind === 'team') ?? members[0])?.workspaceId ?? null
  if (!wid) return { status: 404, body: { ok: false, error: 'workspace_not_found_for_user', email } }
  return { workspaceId: wid }
}

/**
 * POST /api/internal/e2e/bootstrap-subscription
 *
 * Body (one of `workspaceId` or `userEmail` required):
 *   {
 *     workspaceId?: string              // direct target workspace
 *     userEmail?: string                // resolve first workspace for this user
 *                                         //   (must be an e2e-*@mailnull.com address)
 *     planId: 'basic'|'pro'|'business'
 *     seats?: number                    // default 1
 *     billingInterval?: 'monthly'|'annual' (default monthly)
 *     daysUntilPeriodEnd?: number       // default 30
 *   }
 *
 * Returns:
 *   { ok: true, workspaceId, subscription, wallet }
 */
app.post('/bootstrap-subscription', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json(
      {
        ok: false,
        error: 'e2e_bootstrap_disabled',
        message:
          'Set SHOGO_E2E_BOOTSTRAP_ENABLED=1 (non-prod) to enable this endpoint.',
      },
      503,
    )
  }

  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    // Intentionally generic message — no hint that the env var exists.
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  let body: {
    workspaceId?: string
    userEmail?: string
    planId?: string
    seats?: number
    billingInterval?: BillingInterval
    daysUntilPeriodEnd?: number
    status?: 'active' | 'trialing'
  }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }

  const planId = body.planId?.trim() ?? 'pro'
  const seats = Math.max(1, Math.floor(body.seats ?? 1))
  const billingInterval: BillingInterval =
    body.billingInterval && ALLOWED_INTERVALS.has(body.billingInterval)
      ? body.billingInterval
      : 'monthly'
  const daysUntilPeriodEnd = Math.max(
    1,
    Math.min(365, Math.floor(body.daysUntilPeriodEnd ?? 30)),
  )

  if (!ALLOWED_PLANS.has(planId)) {
    return c.json(
      { ok: false, error: 'invalid_planId', allowed: [...ALLOWED_PLANS] },
      400,
    )
  }

  const resolved = await resolveE2eWorkspaceId(body)
  if (!('workspaceId' in resolved)) return c.json(resolved.body, resolved.status)
  const workspaceId = resolved.workspaceId

  const now = new Date()
  const periodEnd = new Date(now.getTime() + daysUntilPeriodEnd * 24 * 60 * 60 * 1000)

  // Use an `e2e_bootstrap_` prefix so these rows are trivially
  // identifiable in Stripe webhook deduping logic and any analytics
  // slicing. The cleanup script can also use the prefix to find
  // stray test subscriptions.
  const stripeCustomerId = `e2e_bootstrap_cus_${workspaceId}`
  const stripeSubscriptionId = `e2e_bootstrap_sub_${workspaceId}_${Date.now()}`

  try {
    await upsertBillingAccount(workspaceId, { stripeCustomerId })

    const subscription = await syncFromStripe({
      workspaceId,
      stripeCustomerId,
      stripeSubscriptionId,
      planId,
      seats,
      billingInterval,
      status: body.status === 'trialing' ? SubscriptionStatus.trialing : SubscriptionStatus.active,
      currentPeriodStart: now,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
    })

    // A trial has no paid invoice yet, so the monthly allowance waits for
    // the first paid cycle (invoice.payment_succeeded). Trialing users get the
    // free wallet only, matching the real webhook path.
    const wallet =
      body.status === 'trialing'
        ? await allocateFreeWallet(workspaceId)
        : await allocateMonthlyIncluded(workspaceId, planId, seats)

    // eslint-disable-next-line no-console
    console.info(
      '[e2e-bootstrap] upgraded workspace',
      JSON.stringify({
        workspaceId,
        planId,
        seats,
        billingInterval,
        subscriptionId: stripeSubscriptionId,
      }),
    )

    return c.json({ ok: true, workspaceId, subscription, wallet })
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.error('[e2e-bootstrap] failed', err)
    return c.json(
      { ok: false, error: 'bootstrap_failed', message: err?.message ?? 'unknown' },
      500,
    )
  }
})

/**
 * POST /api/internal/e2e/bootstrap-instance
 *
 * Body: { workspaceId?: string, userEmail?: string, instanceSize: 'micro'|'small'|'medium'|'large'|'xlarge' }
 *
 * Sets the workspace's compute tier as if the instance checkout webhook had
 * fired (`syncInstanceFromStripe`, ids prefixed `e2e_bootstrap_`); `micro`
 * goes through `downgradeToMicro`. The machine-size e2e uses it to reach a
 * tier that allows a bigger machine. Same three guardrails as the
 * subscription backdoor.
 */
app.post('/bootstrap-instance', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }
  let body: { workspaceId?: string; userEmail?: string; instanceSize?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }
  const instanceSize = body.instanceSize?.trim() as InstanceSizeName | undefined
  if (!instanceSize || !INSTANCE_SIZE_ORDER.includes(instanceSize)) {
    return c.json({ ok: false, error: 'invalid_instanceSize', allowed: INSTANCE_SIZE_ORDER }, 400)
  }
  const resolved = await resolveE2eWorkspaceId(body)
  if (!('workspaceId' in resolved)) return c.json(resolved.body, resolved.status)
  const { workspaceId } = resolved

  try {
    if (instanceSize === 'micro') {
      await downgradeToMicro(workspaceId)
    } else {
      const now = new Date()
      await syncInstanceFromStripe(
        workspaceId,
        `e2e_bootstrap_isub_${workspaceId}_${Date.now()}`,
        `e2e_bootstrap_cus_${workspaceId}`,
        instanceSize,
        SubscriptionStatus.active,
        'monthly',
        now,
        new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      )
    }
    // eslint-disable-next-line no-console
    console.info('[e2e-bootstrap] set instance size', JSON.stringify({ workspaceId, instanceSize }))
    return c.json({ ok: true, workspaceId, instanceSize })
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.error('[e2e-bootstrap] bootstrap-instance failed', err)
    return c.json({ ok: false, error: 'bootstrap_failed', message: err?.message ?? 'unknown' }, 500)
  }
})

/**
 * POST /api/internal/e2e/suspend-runtime
 *
 * Body: { projectId: string }
 *
 * Suspends the project's runtime through the substrate router
 * (metal → snapshot suspend, Knative → scale-to-zero). Non-destructive and
 * fully resumable: the next open exercises the real reopen/resume path.
 *
 * Used by the reopen-existing-project e2e to force a *fresh* runtime
 * deterministically — a plain page reload re-attaches to the still-warm VM
 * and would never catch a hydration/reopen regression, and the natural
 * idle-suspend reaper is 30 min away. Gated by the same three guardrails as
 * the subscription backdoor.
 */
app.post('/suspend-runtime', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  let body: { projectId?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }
  const projectId = body.projectId?.trim()
  if (!projectId) {
    return c.json({ ok: false, error: 'projectId_required' }, 400)
  }

  try {
    const { getProjectSubstrate } = await import('../lib/substrate')
    const substrate = await getProjectSubstrate(projectId)
    let result: { suspended: boolean; busy: boolean } | undefined
    if (substrate.kind === 'metal') {
      result = await (substrate as import('../lib/substrate/metal-substrate').MetalSubstrate).suspend(projectId)
    } else {
      await substrate.stop(projectId)
    }
    // eslint-disable-next-line no-console
    console.info(
      '[e2e-bootstrap] suspended runtime',
      JSON.stringify({ projectId, substrate: substrate.kind, ...result }),
    )
    return c.json({ ok: true, projectId, substrate: substrate.kind, ...result })
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.error('[e2e-bootstrap] suspend-runtime failed', err)
    return c.json(
      { ok: false, error: 'suspend_failed', message: err?.message ?? 'unknown' },
      500,
    )
  }
})

/**
 * POST /api/internal/e2e/recycle-runtime
 *
 * Body: { projectId: string, force?: boolean }
 *
 * Runs the super-admin runtime recycle (lib/admin-runtime-recycle.ts): back up
 * everything from the live guest, stop without a snapshot, cold-boot, and wait
 * for the API server. Replies with the recycle's own status (200 recycled, 404
 * no metal runtime, 409 a backup failed and nothing was removed) and body.
 * Used by the runtime-recycle e2e to prove code and data survive. Gated by the
 * same three guardrails as the subscription backdoor.
 */
app.post('/recycle-runtime', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  let body: { projectId?: string; force?: boolean }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }
  const projectId = body.projectId?.trim()
  if (!projectId) {
    return c.json({ ok: false, error: 'projectId_required' }, 400)
  }

  try {
    const { recycleRuntimes, defaultRecycleDeps } = await import('../lib/admin-runtime-recycle')
    const result = await recycleRuntimes(
      { projectId, force: body.force === true, reason: 'e2e recycle-runtime' },
      { id: 'e2e-bootstrap' },
      await defaultRecycleDeps('e2e-bootstrap'),
    )
    return c.json(result.body, result.status as 200)
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.error('[e2e-bootstrap] recycle-runtime failed', err)
    return c.json(
      { ok: false, error: 'recycle_failed', message: err?.message ?? 'unknown' },
      500,
    )
  }
})

/**
 * POST /api/internal/e2e/verify-email
 *
 * Body: { userEmail: string } (must be e2e-*@mailnull.com)
 *
 * Marks the e2e user's email verified and runs the same release path as the
 * `afterEmailVerification` hook, so tests can exercise the $8 release without
 * reading an inbox. Gated by the same guardrails as the other e2e routes.
 */
app.post('/verify-email', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  let body: { userEmail?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }
  const email = body.userEmail?.trim().toLowerCase()
  if (!email || !isE2eTestEmail(email)) {
    return c.json({ ok: false, error: 'userEmail_must_be_e2e_address' }, 400)
  }

  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } })
  if (!user) return c.json({ ok: false, error: 'user_not_found' }, 404)

  await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } })
  const outcome = await releaseSignupCreditOnVerification({ userId: user.id })
  return c.json({ ok: true, userId: user.id, outcome })
})

/**
 * POST /api/internal/e2e/delete-test-user
 *
 * Body: { userEmail: string }   // must be an e2e-*@mailnull.com address
 *
 * Deletes the e2e user and every workspace only e2e users belong to, tearing
 * down each of their projects' runtimes first. Called by the Playwright
 * fixtures when a worker finishes, so test accounts never outlive their run.
 * An unknown email is a no-op (the run may have failed before signup).
 */
app.post('/delete-test-user', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  let body: { userEmail?: string }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }
  const email = body.userEmail?.trim().toLowerCase()
  if (!email || !isE2eTestEmail(email)) {
    return c.json({ ok: false, error: 'userEmail_must_be_e2e_address' }, 400)
  }

  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } })
  if (!user) return c.json({ ok: true, users: 0, workspaces: 0, projects: 0, failed: [] })

  try {
    const result = await deleteE2eTestUsers([user.id])
    return c.json({ ok: result.failed.length === 0, ...result }, result.failed.length ? 500 : 200)
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.error('[e2e-bootstrap] delete-test-user failed', err)
    return c.json({ ok: false, error: 'delete_failed', message: err?.message ?? 'unknown' }, 500)
  }
})

/**
 * GET /api/internal/e2e/subscription-state
 *
 * Diagnostic endpoint — returns the current subscription + wallet for
 * a workspace so tests can assert state after bootstrapping.
 */
app.get('/subscription-state', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  const workspaceId = c.req.query('workspaceId')?.trim()
  if (!workspaceId) {
    return c.json({ ok: false, error: 'workspaceId_required' }, 400)
  }

  const [subscription, wallet] = await Promise.all([
    getSubscription(workspaceId),
    getUsageWallet(workspaceId),
  ])

  return c.json({ ok: true, subscription, wallet })
})

/**
 * GET /api/internal/e2e/signup-credit-state?userEmail=e2e-…@mailnull.com
 *
 * Read-only. Returns the e2e user's risk assessment and the promo credit on
 * their team workspace, so signup-credit and signup-risk specs can assert the
 * staged grant without reading the database. e2e addresses only.
 */
app.get('/signup-credit-state', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }

  const email = c.req.query('userEmail')?.trim().toLowerCase()
  if (!email || !email.startsWith('e2e-') || !email.endsWith('@mailnull.com')) {
    return c.json({ ok: false, error: 'userEmail_must_be_e2e_address' }, 400)
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      emailVerified: true,
      members: {
        where: { workspaceId: { not: null }, projectId: null },
        select: { workspaceId: true, workspace: { select: { kind: true } } },
        orderBy: { createdAt: 'asc' },
      },
    },
  })
  if (!user) return c.json({ ok: false, error: 'user_not_found' }, 404)

  const members = user.members
  const workspaceId =
    (members.find((m) => m.workspace?.kind === 'team') ?? members[0])?.workspaceId ?? null

  const [assessment, wallet] = await Promise.all([
    prisma.signupRiskAssessment.findUnique({
      where: { userId: user.id },
      select: {
        band: true,
        score: true,
        decision: true,
        signals: true,
        reviewDecision: true,
      },
    }),
    workspaceId ? getUsageWallet(workspaceId) : Promise.resolve(null),
  ])

  // Shogo credit (SHO-572): the balance lives in grants now. `promoCredit` is
  // the deprecated alias the staging e2e suites still read; both carry the same
  // numbers so a suite can assert either.
  const shogoCredit =
    workspaceId
      ? {
          availableUsd: await availableShogoCredit(prisma, workspaceId),
          expiresAt: await soonestShogoCreditExpiry(prisma, workspaceId),
          hoshiOnly: true,
          grantedUsd: await grantedShogoCreditUsd(prisma, workspaceId, 'signup'),
          // Stage is the wallet's idempotency marker, not a balance.
          stage: wallet?.promoCreditStage ?? 0,
        }
      : null

  return c.json({
    ok: true,
    userId: user.id,
    workspaceId,
    emailVerified: user.emailVerified,
    assessment,
    shogoCredit,
    promoCredit: shogoCredit,
  })
})

/**
 * GET /api/internal/e2e/provider-credentials
 *
 * Credential liveness for every native provider this deployment resolves, read
 * through the same resolver the AI proxy uses (SHO-742 §A). The hosted-e2e
 * `preflight`/`postrun` capacity probe calls it so a dead Anthropic/OpenAI key
 * is recorded as an environment fault instead of being attributed to the
 * product.
 *
 * Read-only, and it never returns a key or a mask — only
 * `{provider, configured, checked, ok, status}`. Gated by the same three
 * guardrails as the rest of this module: the env switch, the shared secret, and
 * (for a cloud deployment) `SHOGO_E2E_BOOTSTRAP_ENABLED`.
 */
app.get('/provider-credentials', async (c) => {
  if (!bootstrapEnabled()) {
    return c.json({ ok: false, error: 'e2e_bootstrap_disabled' }, 503)
  }
  if (!secretMatches(c.req.header(E2E_BOOTSTRAP_HEADER))) {
    return c.json({ ok: false, error: 'unauthorized' }, 401)
  }
  const providers = await probeNativeProviderCredentials()
  return c.json({ ok: true, providers })
})

export default app
