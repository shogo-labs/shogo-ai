// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Admin Analytics Routes
 *
 * Custom admin endpoints for platform-wide analytics.
 * CRUD operations for all models are handled by the auto-generated
 * admin-routes.ts (via createAdminRoutes in the SDK).
 *
 * Mounted at /api/admin/* alongside the generated admin CRUD routes.
 */

import { Hono } from 'hono'
import { requireSuperAdmin } from '../middleware/super-admin'
import { requireAdminScope, requireAnyScope } from '../middleware/admin-access'
import { ADMIN_SCOPES, isAdminScope, normalizeAdminScopes, type AdminScope } from '../lib/admin-scopes'
import { authMiddleware, requireAuth } from '../middleware/auth'
import * as analytics from '../services/analytics.service'
import type { AnalyticsPeriod } from '../services/analytics.service'
import { resolveModelLabel, resolveModelLabels } from '../services/model-registry.service'
import {
  getContentSettings,
  setContentSettings,
  getEnsembleDataTokenInfo,
  setEnsembleDataToken,
  type ContentSettingsPatch,
} from '../services/affiliate-content-settings.service'
import { payoutAffiliate, type PayoutAffiliateResult } from '../services/affiliate.service'
import { introOfferReport, istDayWindow } from '../services/intro-offer-report.service'
import { STRIPE_API_VERSION } from '../lib/stripe-helpers'
import Stripe from 'stripe'
import {
  adminSetSocialAccount,
  ContentAffiliateError,
  contentErrorStatus,
  getContentAnalytics,
} from '../services/affiliate-content.service'
import { prisma } from '../lib/prisma'
import * as storageService from '../services/storage.service'
import { RAW_REGION_ID } from '../lib/region'
import { withStaleWhileRevalidate } from '../lib/analytics-cache'
import {
  buildWeeklyConversions,
  reconciliationWindowStart,
  type DatedFact,
} from '../lib/conversion-reconciliation'

/** Human-readable message for a failed {@link payoutAffiliate} outcome. */
function payoutReasonMessage(reason: Extract<PayoutAffiliateResult, { ok: false }>['reason']): string {
  switch (reason) {
    case 'nothing_owed':
      return 'No approved, unpaid commissions to pay out.'
    case 'below_minimum':
      return 'Owed amount is below the payout minimum.'
    case 'unverified_payout':
      return 'Payout setup is not verified for this creator.'
    case 'stripe_unavailable':
      return 'Stripe is not configured on this deployment.'
    case 'local_mode':
      return 'Payouts run on the cloud, not in local mode.'
    case 'failed':
    default:
      return 'Payout failed.'
  }
}

// ============================================================================
// Admin Analytics Routes
// ============================================================================

export function adminRoutes(): Hono {
  const router = new Hono()

  // All admin routes require authentication.
  router.use('*', authMiddleware)
  router.use('*', requireAuth)

  // Scoped authorization. A super_admin passes every check (see
  // requireAdminScope); partial admins pass only the scopes they hold.
  //
  // Sensitive surfaces stay super_admin-only. These are registered *before*
  // the broad '/analytics/*' scope gate so they short-circuit first: a
  // scoped analytics admin hitting infra is rejected by requireSuperAdmin
  // rather than slipping through the analytics:read gate.
  router.use('/analytics/infra-current', requireSuperAdmin)
  router.use('/analytics/infra-history', requireSuperAdmin)
  router.use('/heartbeats', requireSuperAdmin)
  // Fleet compute metering (SHO-424). Super-admin only: it exposes every
  // workspace's running hours and what the platform pays for them.
  router.use('/compute', requireSuperAdmin)
  router.use('/heartbeats/*', requireSuperAdmin)
  // Which checkout a "Start trial" opens in India and whether people pay in it
  // (SHO-727). Super-admin only, and registered before the broad
  // '/analytics/*' scope gate so a scoped analytics admin cannot read it.
  router.use('/analytics/intro-offer-report', requireSuperAdmin)
  // Affiliate program management (creator approval, rate/CPM overrides,
  // payouts) is delegable to the creators:write scope. Must also be deferred
  // by requireSuperAdminUnlessScoped (see middleware/admin-access.ts
  // isScopeGatedAdminPath) so the generated CRUD router's blanket super-admin
  // gate doesn't 403 scoped admins first.
  router.use('/affiliates/*', requireAdminScope('creators:write'))

  // Assigning admin scopes to a user is itself a privileged action — keep it
  // super_admin-only so partial admins cannot escalate their own access.
  router.use('/users/:id/admin-access', requireSuperAdmin)

  // Delegable surfaces, gated by granular scopes. '/creators' is the exact
  // list path; '/creators/*' covers the per-creator profile detail. Viewable
  // by creators:read and creators:write (write holders manage creators from
  // the same profile page). Both must also be deferred by
  // requireSuperAdminUnlessScoped (see middleware/admin-access.ts
  // isScopeGatedAdminPath) so the generated CRUD router's blanket super-admin
  // gate doesn't 403 scoped admins first.
  router.use('/creators', requireAnyScope('creators:read', 'creators:write'))
  router.use('/creators/*', requireAnyScope('creators:read', 'creators:write'))

  // Analytics is split across two pages with independent scopes. The broad
  // entry gate admits any analytics-type scope (so shared endpoints used by
  // the dashboard — overview, growth, active-users, usage-summary — stay
  // reachable). The narrower per-path gates below then restrict page-specific
  // endpoints to the matching scope. `analytics:read` is an umbrella that
  // passes every gate; super_admin always passes.
  router.use('/analytics/*', requireAnyScope('analytics:read', 'marketing:read', 'ai:read'))

  // Marketing-only analytics endpoints.
  for (const p of [
    '/analytics/funnel',
    '/analytics/first-72h-cohorts',
    '/analytics/user-activity',
    '/analytics/template-engagement',
    '/analytics/source-breakdown',
    '/analytics/active-users-timeseries',
    '/analytics/activity-timeseries',
    '/analytics/ai-digest',
    '/analytics/ai-digest/*',
    '/conversions',
    '/conversions/*',
  ]) {
    router.use(p, requireAnyScope('analytics:read', 'marketing:read'))
  }

  // AI / engineering-only analytics endpoints.
  for (const p of [
    '/analytics/spend-timeseries',
    '/analytics/quality-timeseries',
    '/analytics/workspace-activity',
    '/analytics/tool-calls',
    '/analytics/chat',
    '/analytics/usage',
    '/analytics/usage-log',
    '/analytics/projects',
    '/analytics/billing',
  ]) {
    router.use(p, requireAnyScope('analytics:read', 'ai:read'))
  }

  /**
   * Platform-scope admin analytics (SHO-311), served stale-while-revalidate
   * from one cache shared by every API pod.
   *
   * These are the most expensive reads on the platform (a cold answer scans a
   * month of tables tens of GB wide, 10–50 s in production), and their answer
   * only changes when the rows underneath do. An answer up to five minutes old
   * is served as is; one up to an hour old is served at once while a single
   * background refresh replaces it; only a key nobody asked for in the last
   * hour makes the caller wait for the scan. The key carries every query param
   * that changes the result (`shape`).
   *
   * Deliberately not applied to `/analytics/usage-log` (a live log), the AI
   * digest generation, or the infra snapshot reads.
   */
  const ANALYTICS_FRESH_MS = 5 * 60_000
  const ANALYTICS_MAX_STALE_MS = 60 * 60_000
  const cachedAnalytics = <T>(shape: string, params: string, load: () => Promise<T>): Promise<T> =>
    withStaleWhileRevalidate(
      `platform|all|admin:${shape}|${params}`,
      { freshMs: ANALYTICS_FRESH_MS, maxStaleMs: ANALYTICS_MAX_STALE_MS },
      load,
    )

  // --------------------------------------------------------------------------
  // Platform Analytics (scope-free = platform-wide)
  // --------------------------------------------------------------------------

  /**
   * GET /analytics/intro-offer-report?offer=india_intro&country=IN&from=YYYY-MM-DD&to=YYYY-MM-DD
   *
   * Opens → paid → UPI vs card per IST day for one intro offer, plus the same
   * length of time immediately before it for card trials from that country
   * (SHO-727). The readout that decides "put the effort into onboarding" vs
   * "look at Razorpay" comes from this. Same service as
   * `apps/api/scripts/intro-offer-report.ts`.
   */
  router.get('/analytics/intro-offer-report', async (c) => {
    const offer = (c.req.query('offer') ?? 'india_intro').trim()
    const country = (c.req.query('country') ?? 'IN').trim().toUpperCase()
    const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const fromYmd = c.req.query('from') ?? today
    const toYmd = c.req.query('to') ?? today
    if (!process.env.STRIPE_SECRET_KEY) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }
    // Both dates are inclusive IST calendar days; the service takes a
    // half-open instant range.
    let window: { from: Date; to: Date }
    try {
      window = istDayWindow(fromYmd, toYmd)
    } catch (error: any) {
      return c.json({ error: { code: 'invalid_window', message: error.message } }, 400)
    }
    try {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION })
      const report = await introOfferReport({ stripe, prisma, offer, country, ...window })
      return c.json({ ok: true, ...report })
    } catch (error: any) {
      return c.json({ error: { code: 'report_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /conversions/weekly?weeks=8 — ad conversions, one row per ISO week
   * (SHO-635).
   *
   * Answers "did the ad platforms see what we charged for?" without exporting
   * anything: per week, the accounts created, the attribution rows written (the
   * `CompleteRegistration` cohort), trials started, subscriptions whose first
   * payment landed, first typed messages (`Activated`), 5 typed messages inside
   * 24h (`Engaged`) and a typed message 20h–7d after sign-up (`Returned`) —
   * each with the count that carried an `fbc`. Counts only: no email, no id, no
   * PII. `Engaged` / `Returned` exist so Russell can check the ~100/wk and
   * ~60/wk volumes SHO-708 was planned from against what Meta received.
   *
   * Gated by `marketing:read` (super_admin passes everything), so the ads agent
   * reads it with a `shogo_sk_*` key minted by an admin.
   */
  router.get('/conversions/weekly', async (c) => {
    const requested = Number(c.req.query('weeks') ?? 8)
    const weeks = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 8
    const now = new Date()
    const since = reconciliationWindowStart(weeks, now)

    try {
      const [users, signups, trials, subscriptions, activations, engagements, returns] = await Promise.all([
        prisma.user.findMany({
          where: { createdAt: { gte: since } },
          select: { id: true, createdAt: true },
        }),
        prisma.signupAttribution.findMany({
          where: { createdAt: { gte: since } },
          select: { userId: true, createdAt: true, fbc: true },
        }),
        prisma.trialRedemption.findMany({
          where: { createdAt: { gte: since } },
          select: { userId: true, createdAt: true, status: true },
        }),
        prisma.subscription.findMany({
          where: { firstPaidAt: { gte: since } },
          select: { workspaceId: true, firstPaidAt: true },
        }),
        prisma.signupAttribution.findMany({
          where: { activatedAt: { gte: since } },
          select: { userId: true, activatedAt: true, fbc: true },
        }),
        // The two early signals (SHO-708): 5 typed messages inside 24h, and a
        // typed message 20h–7d after sign-up. Counted from their claims, so a
        // week's number is exactly what Meta was sent.
        prisma.signupAttribution.findMany({
          where: { engagedAt: { gte: since } },
          select: { userId: true, engagedAt: true, fbc: true },
        }),
        prisma.signupAttribution.findMany({
          where: { returnedAt: { gte: since } },
          select: { userId: true, returnedAt: true, fbc: true },
        }),
      ])

      // `fbc` lives on the person, so every count joins back to it: a purchase
      // is worth counting with its click id or it is invisible to Meta.
      const ownerByWorkspace = new Map<string, string>()
      if (subscriptions.length > 0) {
        const owners = await prisma.member.findMany({
          where: {
            workspaceId: { in: subscriptions.map((sub) => sub.workspaceId) },
            projectId: null,
            role: 'owner',
          },
          select: { workspaceId: true, userId: true },
        })
        // `workspaceId` is nullable on Member; a row without one owns nothing.
        for (const owner of owners) {
          if (owner.workspaceId) ownerByWorkspace.set(owner.workspaceId, owner.userId)
        }
      }

      const wanted = new Set<string>(users.map((user) => user.id))
      for (const signup of signups) wanted.add(signup.userId)
      for (const owner of ownerByWorkspace.values()) wanted.add(owner)
      const fbcByUser = new Map<string, string | null>()
      if (wanted.size > 0) {
        const rows = await prisma.signupAttribution.findMany({
          where: { userId: { in: [...wanted] } },
          select: { userId: true, fbc: true },
        })
        for (const row of rows) fbcByUser.set(row.userId, row.fbc)
      }

      const withFbc = (userId: string | null | undefined, at: Date | null): DatedFact | null =>
        at ? { at, fbc: userId ? fbcByUser.get(userId) ?? null : null } : null

      const paidSubscriptions = subscriptions
        .map((sub) => withFbc(ownerByWorkspace.get(sub.workspaceId), sub.firstPaidAt))
        .filter((fact): fact is DatedFact => fact !== null)

      const data = buildWeeklyConversions({
        users: users.map((user) => ({ at: user.createdAt, fbc: fbcByUser.get(user.id) ?? null })),
        signups: signups.map((signup) => ({ at: signup.createdAt, fbc: signup.fbc })),
        // A blocked trial is not a trial: the card was refused, nothing started.
        trials: trials
          .filter((trial) => !trial.status.startsWith('blocked'))
          .map((trial) => ({ at: trial.createdAt, fbc: fbcByUser.get(trial.userId) ?? null })),
        paidSubscriptions,
        activations: activations
          .map((activation) => withFbc(activation.userId, activation.activatedAt))
          .filter((fact): fact is DatedFact => fact !== null),
        engaged: engagements
          .map((engagement) => withFbc(engagement.userId, engagement.engagedAt))
          .filter((fact): fact is DatedFact => fact !== null),
        returned: returns
          .map((row) => withFbc(row.userId, row.returnedAt))
          .filter((fact): fact is DatedFact => fact !== null),
      }, weeks, now)

      return c.json({ ok: true, weeks, from: since.toISOString(), data })
    } catch (error: any) {
      console.error('[Admin] weekly conversions error:', error?.message ?? error)
      return c.json({ error: { code: 'conversions_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/overview - Platform overview stats
   */
  router.get('/analytics/overview', async (c) => {
    try {
      const data = await cachedAnalytics('overview', '', () => analytics.getOverviewStats())
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics overview error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/growth - Growth time series
   */
  router.get('/analytics/growth', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics('growth', `period=${period}`, () => analytics.getGrowthTimeSeries({}, period))
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics growth error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/usage - Usage/spend analytics
   */
  router.get('/analytics/usage', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics('usage', `period=${period}`, () => analytics.getUsageAnalytics({}, period))
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics usage error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/active-users - Active user metrics
   */
  router.get('/analytics/active-users', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics('active-users', `period=${period}`, () => analytics.getActiveUsers({}, period))
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics active users error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/channels - Workspace channel usage over the last 7 days
   */
  router.get('/analytics/channels', async (c) => {
    try {
      const { listChannelMetricsOverview } = await import('../services/conversation-metrics')
      const limit = Number(new URL(c.req.url).searchParams.get('limit') || '50')
      const data = await listChannelMetricsOverview({ limit: Number.isFinite(limit) ? limit : 50 })
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics channels error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/desktop-installs - Signed-in desktop install metrics
   */
  router.get('/analytics/desktop-installs', async (c) => {
    try {
      const data = await analytics.getDesktopInstalls()
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics desktop installs error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/app-installs - Signed-in desktop and mobile install metrics
   */
  router.get('/analytics/app-installs', async (c) => {
    try {
      const data = await analytics.getAppInstalls()
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics app installs error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/app-versions - OS × version matrix + daily adoption
   *
   * Same normalisation the admin card renders (one OS per platform spelling,
   * CLI keys kept out of the desktop segment), plus the per-day adoption series
   * from `device_version_events` that `api_keys` cannot provide.
   */
  router.get('/analytics/app-versions', async (c) => {
    try {
      const rawDays = Number(new URL(c.req.url).searchParams.get('days') || '30')
      const data = await analytics.getAppVersions({
        days: Number.isFinite(rawDays) ? rawDays : 30,
      })
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics app versions error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/devices-timeseries - Devices active per day
   *
   * `/analytics/devices` answers "which machines are alive now" from each key's
   * last heartbeat; this answers "how many were alive on each day" from the
   * `device_active_days` rows the touch path writes. `trackingSince` is the
   * earliest day in the table, so the caller can avoid drawing a fake flat zero
   * before it started.
   */
  router.get('/analytics/devices-timeseries', async (c) => {
    try {
      const rawDays = Number(new URL(c.req.url).searchParams.get('days') || '30')
      const data = await analytics.getDeviceActivityTimeseries({
        days: Number.isFinite(rawDays) ? rawDays : 30,
      })
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics devices timeseries error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/devices - Per-device activity list (online badge, version, idle)
   *
   * `app-installs` answers "how many devices"; this answers "which ones". Each
   * row is one machine with its last heartbeat, so `online` means a heartbeat
   * inside the last `ONLINE_WINDOW_MINUTES` — the desktop pings every 5 minutes
   * while it runs, mobile only on foreground.
   */
  router.get('/analytics/devices', async (c) => {
    try {
      const params = new URL(c.req.url).searchParams
      const rawDays = Number(params.get('days') || '30')
      const rawLimit = Number(params.get('limit') || '500')
      const dormant = (params.get('dormant') || '').toLowerCase()
      const rawClient = params.get('client')
      const data = await analytics.getActiveDevices({
        days: Number.isFinite(rawDays) ? rawDays : 30,
        limit: Number.isFinite(rawLimit) ? rawLimit : 500,
        includeDormant: ['1', 'true', 'yes'].includes(dormant),
        client:
          rawClient === 'desktop' || rawClient === 'cli' || rawClient === 'unknown'
            ? rawClient
            : undefined,
      })
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics devices error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/chat - Chat activity analytics
   */
  router.get('/analytics/chat', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics('chat', `period=${period}`, () => analytics.getChatAnalytics({}, period))
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics chat error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/projects - Project distribution analytics
   */
  router.get('/analytics/projects', async (c) => {
    try {
      const data = await analytics.getProjectAnalytics()
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics projects error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/billing - Billing/revenue analytics
   */
  router.get('/analytics/billing', async (c) => {
    try {
      const data = await analytics.getBillingAnalytics()
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Analytics billing error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/usage-log - Paginated AI proxy usage event log
   */
  router.get('/analytics/usage-log', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const page = parseInt(url.searchParams.get('page') || '1', 10)
      const limit = parseInt(url.searchParams.get('limit') || '50', 10)
      const userId = url.searchParams.get('userId') || undefined
      const model = url.searchParams.get('model') || undefined

      const data = await analytics.getUsageLog({}, period, { page, limit, userId, model })
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Usage log error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/usage-summary - Aggregated usage by user + model
   */
  router.get('/analytics/usage-summary', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const page = parseInt(url.searchParams.get('page') || '1', 10)
      const limit = parseInt(url.searchParams.get('limit') || '25', 10)
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'usage-summary',
        `period=${period}&page=${page}&limit=${limit}&excludeInternal=${excludeInternal}`,
        () => analytics.getUsageSummary({}, period, { page, limit, excludeInternal }),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Usage summary error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/spend-timeseries - Daily consumption grouped by
   * model / workspace / user / source (stacked-area chart).
   */
  router.get('/analytics/spend-timeseries', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const fromIso = url.searchParams.get('from') || undefined
      const toIso = url.searchParams.get('to') || undefined
      const groupBy = (url.searchParams.get('groupBy') || 'model') as 'model' | 'workspace' | 'user' | 'source'
      const metric = (url.searchParams.get('metric') || 'spend') as 'spend' | 'tokens' | 'requests'
      const topN = parseInt(url.searchParams.get('topN') || '8', 10)

      const data = await cachedAnalytics(
        'spend-timeseries',
        `period=${period}&from=${fromIso ?? ''}&to=${toIso ?? ''}&groupBy=${groupBy}&metric=${metric}&topN=${topN}`,
        () => analytics.getSpendTimeseries({}, period, { fromIso, toIso, groupBy, metric, topN }),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Spend timeseries error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/activity-timeseries - Combined daily activity metrics
   * (new users / workspaces / projects, messages, sessions, tool calls).
   */
  router.get('/analytics/activity-timeseries', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics('activity-timeseries', `period=${period}`, () => analytics.getActivityTimeseries({}, period))
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Activity timeseries error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/active-users-timeseries - Daily rolling DAU/WAU/MAU.
   */
  router.get('/analytics/active-users-timeseries', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics(
        'active-users-timeseries',
        `period=${period}`,
        () => analytics.getActiveUsersTimeseries({}, period),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Active users timeseries error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/quality-timeseries - Daily cache hit ratio, unit economics,
   * and agent quality rates.
   */
  router.get('/analytics/quality-timeseries', async (c) => {
    try {
      const period = (new URL(c.req.url).searchParams.get('period') || '30d') as AnalyticsPeriod
      const data = await cachedAnalytics('quality-timeseries', `period=${period}`, () => analytics.getQualityTimeseries({}, period))
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Quality timeseries error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/tool-calls - Tool-call usage and success-rate analytics.
   */
  router.get('/analytics/tool-calls', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const page = parseInt(url.searchParams.get('page') || '1', 10)
      const limit = parseInt(url.searchParams.get('limit') || '10', 10)
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'tool-calls',
        `period=${period}&page=${page}&limit=${limit}&excludeInternal=${excludeInternal}`,
        () => analytics.getToolCallAnalytics({}, period, { excludeInternal, page, limit }),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Tool calls analytics error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /analytics/workspace-activity - Paginated per-workspace activity table.
   */
  router.get('/analytics/workspace-activity', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const page = parseInt(url.searchParams.get('page') || '1', 10)
      const limit = parseInt(url.searchParams.get('limit') || '20', 10)
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'workspace-activity',
        `period=${period}&page=${page}&limit=${limit}&excludeInternal=${excludeInternal}`,
        () => analytics.getWorkspaceActivityTable(period, { page, limit, excludeInternal }),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Workspace activity error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Infrastructure Metrics (backed by InfraSnapshot table)
  // --------------------------------------------------------------------------

  /**
   * GET /analytics/infra-current - Latest snapshot + live warm pool status
   */
  /**
   * Fleet VM compute (SHO-424): hours by state and cause, billable vs platform
   * overhead, the top workspaces, month-to-date revenue (shadow or real)
   * against the host bill, and the meter-coverage reconciliation line.
   */
  router.get('/compute', async (c) => {
    try {
      const { adminComputeSummary } = await import('./compute-usage')
      const data = await adminComputeSummary()
      // `{ ok, data }` like the rest of this router — the admin app's
      // fetchAdminJson unwraps `.data`.
      return c.json({ ok: true, data })
    } catch (err: any) {
      console.error('[Admin] compute summary failed:', err)
      return c.json({ error: { code: 'internal_error', message: err?.message ?? 'failed' } }, 500)
    }
  })

  router.get('/analytics/infra-current', async (c) => {
    try {
      const latest = await prisma.infraSnapshot.findFirst({
        orderBy: { timestamp: 'desc' },
      })

      let live = null
      try {
        const { getWarmPoolController } = await import('../lib/warm-pool-controller')
        const controller = getWarmPoolController()
        const extended = await controller.getExtendedStatus()
        live = {
          cluster: extended.cluster,
          pool: {
            enabled: extended.enabled,
            available: extended.available,
            assigned: extended.assigned,
            targetSize: extended.targetSize,
          },
          gcStats: extended.gcStats,
        }
      } catch {
        // Not running in K8s — live data unavailable
      }

      return c.json({ ok: true, data: { snapshot: latest, live } })
    } catch (error: any) {
      console.error('[Admin] Infra current error:', error)
      return c.json({ error: { code: 'infra_failed', message: error.message } }, 500)
    }
  })

  type InfraPeriod = '1h' | '6h' | '24h' | '7d' | '30d'

  const infraPeriodMs: Record<InfraPeriod, number> = {
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  }

  /**
   * GET /analytics/infra-history - Time-series infrastructure snapshots
   */
  router.get('/analytics/infra-history', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '24h') as InfraPeriod
      const ms = infraPeriodMs[period] ?? infraPeriodMs['24h']
      const since = new Date(Date.now() - ms)

      // Scope to snapshots THIS region wrote. `infra_snapshots` is replicated to
      // every region via the bidirectional logical-replication mesh (see
      // docs/oci-multi-region-production-guide.md), so an unscoped query
      // returns the blended history of every region no matter which one is
      // asked — the Infrastructure page's region selector picked a peer but
      // got back the exact same global chart every region gets. Rows written
      // before the `region` column existed have no tag; include those too so
      // history doesn't go blank for the retention window right after this
      // migration ships. In single-region/local mode (RAW_REGION_ID null)
      // this stays unscoped, matching the previous behavior.
      const where =
        RAW_REGION_ID != null
          ? { timestamp: { gte: since }, OR: [{ region: RAW_REGION_ID }, { region: null }] }
          : { timestamp: { gte: since } }

      const snapshots = await prisma.infraSnapshot.findMany({
        where,
        orderBy: { timestamp: 'asc' },
        select: {
          timestamp: true,
          totalNodes: true,
          asgDesired: true,
          totalPodSlots: true,
          usedPodSlots: true,
          totalCpuMillis: true,
          usedCpuMillis: true,
          limitCpuMillis: true,
          warmAvailable: true,
          warmTarget: true,
          warmAssigned: true,
          totalProjects: true,
          readyProjects: true,
          runningProjects: true,
          scaledToZero: true,
        },
      })

      return c.json({ ok: true, data: snapshots })
    } catch (error: any) {
      console.error('[Admin] Infra history error:', error)
      return c.json({ error: { code: 'infra_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // User Funnel
  // --------------------------------------------------------------------------

  router.get('/analytics/funnel', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'funnel',
        `period=${period}&excludeInternal=${excludeInternal}`,
        () => analytics.getUserFunnel(period, excludeInternal),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Funnel error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // First-72-hours cohorts (SHO-703)
  // --------------------------------------------------------------------------

  /**
   * GET /analytics/first-72h-cohorts?period=90d&excludeInternal=true&inactiveDays=14
   *
   * What paying, churned and active-free signups did inside their first 72h —
   * aggregates only, so the ads agent can target the behaviour that predicts
   * conversion without ever seeing an email, id or name. `analytics:read`
   * passes the marketing gate (`ai:read` does not).
   */
  router.get('/analytics/first-72h-cohorts', async (c) => {
    const url = new URL(c.req.url)

    const rawPeriod = url.searchParams.get('period') ?? '90d'
    if (!analytics.isAnalyticsPeriod(rawPeriod)) {
      return c.json({ error: { code: 'invalid_period', message: `period must be one of ${analytics.ANALYTICS_PERIODS.join(', ')}` } }, 400)
    }

    const rawInactiveDays = url.searchParams.get('inactiveDays') ?? '14'
    const inactiveDays = Number(rawInactiveDays)
    if (!/^\d+$/.test(rawInactiveDays) || inactiveDays < 1 || inactiveDays > 90) {
      return c.json({ error: { code: 'invalid_inactive_days', message: 'inactiveDays must be an integer from 1 to 90' } }, 400)
    }

    const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'

    try {
      const data = await cachedAnalytics(
        'first-72h-cohorts',
        `period=${rawPeriod}&excludeInternal=${excludeInternal}&inactiveDays=${inactiveDays}`,
        () => analytics.getFirst72hCohorts(rawPeriod, { excludeInternal, inactiveDays }),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] First-72h cohorts error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // User Activity Table
  // --------------------------------------------------------------------------

  router.get('/analytics/user-activity', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const page = parseInt(url.searchParams.get('page') || '1', 10)
      const limit = parseInt(url.searchParams.get('limit') || '20', 10)
      const sort = url.searchParams.get('sort') || undefined
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'user-activity',
        `period=${period}&page=${page}&limit=${limit}&sort=${sort ?? ''}&excludeInternal=${excludeInternal}`,
        () => analytics.getUserActivityTable(period, { page, limit, sort, excludeInternal }),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] User activity error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Template Engagement
  // --------------------------------------------------------------------------

  router.get('/analytics/template-engagement', async (c) => {
    try {
      const url = new URL(c.req.url)
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'template-engagement',
        `excludeInternal=${excludeInternal}`,
        () => analytics.getTemplateEngagement(excludeInternal),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Template engagement error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Source Breakdown
  // --------------------------------------------------------------------------

  router.get('/analytics/source-breakdown', async (c) => {
    try {
      const url = new URL(c.req.url)
      const period = (url.searchParams.get('period') || '30d') as AnalyticsPeriod
      const excludeInternal = url.searchParams.get('excludeInternal') !== 'false'
      const data = await cachedAnalytics(
        'source-breakdown',
        `period=${period}&excludeInternal=${excludeInternal}`,
        () => analytics.getSourceBreakdown(period, excludeInternal),
      )
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Source breakdown error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // AI Digest
  // --------------------------------------------------------------------------

  router.get('/analytics/ai-digest', async (c) => {
    try {
      const url = new URL(c.req.url)
      const dateStr = url.searchParams.get('date')
      const where = dateStr
        ? { date: new Date(dateStr), period: '24h' }
        : { period: '24h' }
      const digest = await prisma.analyticsDigest.findFirst({
        where,
        orderBy: { date: 'desc' },
      })
      return c.json({ ok: true, data: digest })
    } catch (error: any) {
      console.error('[Admin] AI digest error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  router.get('/analytics/ai-digest/list', async (c) => {
    try {
      const url = new URL(c.req.url)
      const limit = parseInt(url.searchParams.get('limit') || '7', 10)
      const digests = await prisma.analyticsDigest.findMany({
        where: { period: '24h' },
        orderBy: { date: 'desc' },
        take: Math.min(limit, 90),
        select: {
          id: true,
          date: true,
          funnelSignups: true,
          funnelEngaged: true,
          activeUsers: true,
          totalMessages: true,
          messagesAnalyzed: true,
          createdAt: true,
        },
      })
      return c.json({ ok: true, data: digests })
    } catch (error: any) {
      console.error('[Admin] AI digest list error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  router.post('/analytics/ai-digest/generate', async (c) => {
    try {
      const { generateDigest } = await import('../lib/analytics-digest-collector')
      const digest = await generateDigest(prisma)
      return c.json({ ok: true, data: digest })
    } catch (error: any) {
      console.error('[Admin] AI digest generate error:', error)
      return c.json({ error: { code: 'analytics_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Heartbeats — observability + control of the autonomous-agent scheduler
  //
  // Note: the scheduler is per-API-process state (running flag, paused flag,
  // circuit-breaker map, tick counters). In multi-pod production deployments
  // each pod has its own scheduler instance, so pause/resume and stats only
  // reflect the API pod that handled the request. The DB-backed AgentConfig
  // edits below are global.
  // --------------------------------------------------------------------------

  /**
   * GET /heartbeats/overview - Scheduler health + aggregate counts.
   */
  router.get('/heartbeats/overview', async (c) => {
    try {
      const { getActiveHeartbeatScheduler, getSchedulerKind } = await import('../lib/admin-heartbeat')
      const scheduler = await getActiveHeartbeatScheduler()
      const stats = scheduler.getStats()
      const breaker = scheduler.getBreakerSnapshot()

      const [enabledCount, totalCount, dueNow] = await Promise.all([
        prisma.agentConfig.count({ where: { heartbeatEnabled: true } }),
        prisma.agentConfig.count(),
        prisma.agentConfig.count({
          where: {
            heartbeatEnabled: true,
            nextHeartbeatAt: { lte: new Date() },
          },
        }),
      ])

      // Hydrate breaker snapshot with project + workspace names for display.
      let backoff: Array<{
        projectId: string
        projectName: string | null
        workspaceName: string | null
        count: number
        backoffUntil: number
      }> = []
      if (breaker.length > 0) {
        const projects = await prisma.project.findMany({
          where: { id: { in: breaker.map((b) => b.projectId) } },
          select: { id: true, name: true, workspace: { select: { name: true } } },
        })
        const byId = new Map(projects.map((p) => [p.id, p]))
        backoff = breaker
          .map((b) => ({
            projectId: b.projectId,
            projectName: byId.get(b.projectId)?.name ?? null,
            workspaceName: byId.get(b.projectId)?.workspace?.name ?? null,
            count: b.count,
            backoffUntil: b.backoffUntil,
          }))
          .sort((a, b) => b.count - a.count)
      }

      return c.json({
        ok: true,
        data: {
          kind: getSchedulerKind(),
          stats,
          counts: {
            enabled: enabledCount,
            total: totalCount,
            dueNow,
            inBackoff: breaker.length,
          },
          backoff,
        },
      })
    } catch (error: any) {
      console.error('[Admin] Heartbeats overview error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /heartbeats - Paginated list of agent configs with breaker state.
   *
   * Query params:
   *   - page (default 1)
   *   - pageSize (default 50, max 200)
   *   - search (matches project or workspace name, case-insensitive)
   *   - enabledOnly=true
   *   - dueWithinSec=N (only configs whose nextHeartbeatAt <= now + N seconds)
   *   - inBackoff=true (intersects with current circuit-breaker snapshot)
   *   - sort=nextHeartbeatAt|lastHeartbeatAt|projectName (default nextHeartbeatAt)
   */
  router.get('/heartbeats', async (c) => {
    try {
      const url = new URL(c.req.url)
      const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10))
      const pageSize = Math.min(
        200,
        Math.max(1, parseInt(url.searchParams.get('pageSize') || '50', 10))
      )
      const search = url.searchParams.get('search')?.trim() || ''
      const enabledOnly = url.searchParams.get('enabledOnly') === 'true'
      const dueWithinSec = parseInt(url.searchParams.get('dueWithinSec') || '', 10)
      const inBackoffFilter = url.searchParams.get('inBackoff') === 'true'
      const sortKey = url.searchParams.get('sort') || 'nextHeartbeatAt'

      const { getActiveHeartbeatScheduler } = await import('../lib/admin-heartbeat')
      const scheduler = await getActiveHeartbeatScheduler()
      const breaker = scheduler.getBreakerSnapshot()
      const breakerById = new Map(breaker.map((b) => [b.projectId, b]))

      const where: any = {}
      if (enabledOnly) where.heartbeatEnabled = true
      if (Number.isFinite(dueWithinSec)) {
        where.nextHeartbeatAt = { lte: new Date(Date.now() + dueWithinSec * 1000) }
      }
      if (inBackoffFilter) {
        if (breaker.length === 0) {
          return c.json({
            ok: true,
            data: { rows: [], page, pageSize, total: 0 },
          })
        }
        where.projectId = { in: breaker.map((b) => b.projectId) }
      }
      if (search) {
        where.project = {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { workspace: { name: { contains: search, mode: 'insensitive' } } },
          ],
        }
      }

      let orderBy: any
      switch (sortKey) {
        case 'lastHeartbeatAt':
          orderBy = { lastHeartbeatAt: 'desc' }
          break
        case 'projectName':
          orderBy = { project: { name: 'asc' } }
          break
        case 'nextHeartbeatAt':
        default:
          orderBy = { nextHeartbeatAt: 'asc' }
          break
      }

      const [total, rows] = await Promise.all([
        prisma.agentConfig.count({ where }),
        prisma.agentConfig.findMany({
          where,
          orderBy,
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: {
            id: true,
            projectId: true,
            heartbeatEnabled: true,
            heartbeatInterval: true,
            nextHeartbeatAt: true,
            lastHeartbeatAt: true,
            quietHoursStart: true,
            quietHoursEnd: true,
            quietHoursTimezone: true,
            modelProvider: true,
            modelName: true,
            updatedAt: true,
            project: {
              select: {
                id: true,
                name: true,
                workspaceId: true,
                workspace: { select: { id: true, name: true, slug: true } },
              },
            },
          },
        }),
      ])

      // agent_configs.modelName is an opaque UUID for DB models post catalog-uuid
      // migration; resolve display labels (id kept intact for the model picker).
      const modelLabels = await resolveModelLabels(
        rows.map((r) => r.modelName).filter((m): m is string => !!m),
      )
      const enriched = rows.map((row) => {
        const b = breakerById.get(row.projectId)
        return {
          ...row,
          modelLabel: row.modelName ? (modelLabels.get(row.modelName) ?? row.modelName) : null,
          breaker: b ? { count: b.count, backoffUntil: b.backoffUntil } : null,
        }
      })

      return c.json({
        ok: true,
        data: { rows: enriched, page, pageSize, total },
      })
    } catch (error: any) {
      console.error('[Admin] Heartbeats list error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /heartbeats/scheduler/pause - Pause the in-process scheduler tick loop.
   * Effect is local to this API instance only (see file header note).
   */
  router.post('/heartbeats/scheduler/pause', async (c) => {
    try {
      const { getActiveHeartbeatScheduler } = await import('../lib/admin-heartbeat')
      const scheduler = await getActiveHeartbeatScheduler()
      scheduler.pause()
      return c.json({ ok: true, data: { paused: scheduler.isPaused() } })
    } catch (error: any) {
      console.error('[Admin] Heartbeats pause error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /heartbeats/scheduler/resume - Resume the in-process scheduler.
   */
  router.post('/heartbeats/scheduler/resume', async (c) => {
    try {
      const { getActiveHeartbeatScheduler } = await import('../lib/admin-heartbeat')
      const scheduler = await getActiveHeartbeatScheduler()
      scheduler.resume()
      return c.json({ ok: true, data: { paused: scheduler.isPaused() } })
    } catch (error: any) {
      console.error('[Admin] Heartbeats resume error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /heartbeats/projects/:projectId/trigger - Force-fire a heartbeat now.
   */
  router.post('/heartbeats/projects/:projectId/trigger', async (c) => {
    const projectId = c.req.param('projectId')
    try {
      const config = await prisma.agentConfig.findUnique({ where: { projectId } })
      if (!config) {
        return c.json({ error: { code: 'not_found', message: 'Agent config not found' } }, 404)
      }
      const { getActiveHeartbeatScheduler } = await import('../lib/admin-heartbeat')
      const scheduler = await getActiveHeartbeatScheduler()
      const result = await scheduler.triggerNow(projectId)
      return c.json({ ok: true, data: result })
    } catch (error: any) {
      console.error('[Admin] Heartbeats trigger error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  /**
   * PATCH /heartbeats/projects/:projectId - Admin override for AgentConfig
   * heartbeat fields. Bypasses the paid-plan gate enforced on the user-facing
   * route; recomputes nextHeartbeatAt with jitter when enabling or when the
   * interval changes.
   */
  router.patch('/heartbeats/projects/:projectId', async (c) => {
    const projectId = c.req.param('projectId')
    try {
      const body = await c.req.json()
      const { updateHeartbeatConfig, HeartbeatConfigError } = await import('../services/heartbeat-config.service')
      let updated: any
      try {
        ;({ config: updated } = await updateHeartbeatConfig(
          projectId,
          {
            heartbeatEnabled: typeof body.heartbeatEnabled === 'boolean' ? body.heartbeatEnabled : undefined,
            heartbeatInterval: typeof body.heartbeatInterval === 'number' ? body.heartbeatInterval : undefined,
            quietHoursStart: body.quietHoursStart,
            quietHoursEnd: body.quietHoursEnd,
            quietHoursTimezone: body.quietHoursTimezone,
          },
          // Admin override: bypasses the paid-plan gate and is not the
          // user's own "first heartbeat" milestone.
          { enforcePaywall: false, strictInterval: true, trackFirstEnable: false },
        ))
      } catch (err) {
        if (err instanceof HeartbeatConfigError) {
          if (err.code === 'invalid_interval') {
            return c.json(
              { error: { code: 'invalid_interval', message: 'heartbeatInterval must be >= 60 seconds' } },
              400,
            )
          }
          if (err.code === 'not_found') {
            return c.json({ error: { code: 'not_found', message: 'Agent config not found' } }, 404)
          }
        }
        throw err
      }

      return c.json({
        ok: true,
        data: {
          id: updated.id,
          projectId: updated.projectId,
          heartbeatEnabled: updated.heartbeatEnabled,
          heartbeatInterval: updated.heartbeatInterval,
          nextHeartbeatAt: updated.nextHeartbeatAt,
          lastHeartbeatAt: updated.lastHeartbeatAt,
          quietHoursStart: updated.quietHoursStart,
          quietHoursEnd: updated.quietHoursEnd,
          quietHoursTimezone: updated.quietHoursTimezone,
          modelProvider: updated.modelProvider,
          modelName: updated.modelName,
          modelLabel: updated.modelName ? await resolveModelLabel(updated.modelName) : null,
        },
      })
    } catch (error: any) {
      console.error('[Admin] Heartbeats patch error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /heartbeats/projects/:projectId/clear-failures - Reset the in-memory
   * circuit breaker entry for one project so it leaves backoff on the next tick.
   */
  router.post('/heartbeats/projects/:projectId/clear-failures', async (c) => {
    const projectId = c.req.param('projectId')
    try {
      const { getActiveHeartbeatScheduler } = await import('../lib/admin-heartbeat')
      const scheduler = await getActiveHeartbeatScheduler()
      scheduler.clearFailures(projectId)
      return c.json({ ok: true })
    } catch (error: any) {
      console.error('[Admin] Heartbeats clear-failures error:', error)
      return c.json({ error: { code: 'heartbeats_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Affiliate management
  // --------------------------------------------------------------------------

  /**
   * PATCH /affiliates/:id - Set or clear an affiliate's per-affiliate
   * commission-rate override. `commissionRateBps` is in basis points
   * (2000 = 20.00%), range 0..10000 (0%..100%). Pass `null` to clear the
   * override and fall back to the per-level `AffiliateCommissionTier` rate.
   *
   * The override only affects the affiliate's direct (L1) referral
   * commissions, applied as a flat rate (the tier's durationDays window and
   * secondaryRateBps step-down are bypassed). See
   * apps/api/src/services/affiliate.service.ts:recordCommissionsForInvoice.
   */
  router.patch('/affiliates/:id', async (c) => {
    const id = c.req.param('id')
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    }

    // All overrides are optional; only the fields present in the body are
    // touched. `commissionRateBps` is the referral-commission override (bps,
    // 0..10000); `contentCpmCents` is the per-creator content-CPM override
    // (cents per 1,000 views, >= 0); `contentPerVideoCapCents` is the
    // per-creator per-video lifetime earnings cap (cents, >= 1). Pass null on
    // any to clear it and fall back to the platform default.
    const data: {
      commissionRateBps?: number | null
      contentCpmCents?: number | null
      contentPerVideoCapCents?: number | null
    } = {}

    if ('commissionRateBps' in body) {
      const raw = body.commissionRateBps
      if (raw === null) {
        data.commissionRateBps = null
      } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 10000) {
        data.commissionRateBps = raw
      } else {
        return c.json(
          {
            error: {
              code: 'invalid_rate',
              message: 'commissionRateBps must be null or an integer between 0 and 10000 (basis points)',
            },
          },
          400,
        )
      }
    }

    if ('contentCpmCents' in body) {
      const raw = body.contentCpmCents
      if (raw === null) {
        data.contentCpmCents = null
      } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
        data.contentCpmCents = raw
      } else {
        return c.json(
          {
            error: {
              code: 'invalid_cpm',
              message: 'contentCpmCents must be null or a non-negative integer (cents per 1,000 views)',
            },
          },
          400,
        )
      }
    }

    if ('contentPerVideoCapCents' in body) {
      const raw = body.contentPerVideoCapCents
      if (raw === null) {
        data.contentPerVideoCapCents = null
      } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
        data.contentPerVideoCapCents = raw
      } else {
        return c.json(
          {
            error: {
              code: 'invalid_cap',
              message:
                'contentPerVideoCapCents must be null or a positive integer (lifetime cents earnable per video)',
            },
          },
          400,
        )
      }
    }

    if (Object.keys(data).length === 0) {
      return c.json(
        {
          error: {
            code: 'bad_request',
            message:
              'Provide commissionRateBps, contentCpmCents, and/or contentPerVideoCapCents (number or null).',
          },
        },
        400,
      )
    }

    try {
      const existing = await prisma.affiliate.findUnique({ where: { id }, select: { id: true } })
      if (!existing) {
        return c.json({ error: { code: 'affiliate_not_found', message: 'Affiliate not found' } }, 404)
      }
      const updated = await prisma.affiliate.update({
        where: { id },
        data,
        select: {
          id: true,
          userId: true,
          code: true,
          status: true,
          commissionRateBps: true,
          contentCpmCents: true,
          contentPerVideoCapCents: true,
        },
      })
      return c.json({ ok: true, affiliate: updated })
    } catch (error: any) {
      console.error('[Admin] Affiliate rate patch error:', error)
      return c.json({ error: { code: 'affiliate_update_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /affiliates/:id/content-application — approve or reject a creator's
   * application to the video-creator (content CPM) program. Approval is the
   * gate for BOTH earning (the hourly poller only accrues for approved
   * creators) AND payout of content commissions, so rejecting/revoking here
   * immediately stops further accrual.
   *
   * Body: { action: 'approve' | 'reject', reason?: string, contentCpmCents?: number | null, contentPerVideoCapCents?: number | null }
   * On approve, an optional `contentCpmCents` sets the per-creator CPM (cents
   * per 1,000 views) and an optional `contentPerVideoCapCents` sets the
   * per-creator per-video lifetime earnings cap (cents); null clears either
   * override (platform default applies).
   */
  router.post('/affiliates/:id/content-application', async (c) => {
    const id = c.req.param('id')
    const auth = c.get('auth')
    const reviewerId = auth?.userId ?? null
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    }
    const action = body?.action
    if (action !== 'approve' && action !== 'reject') {
      return c.json(
        { error: { code: 'bad_request', message: "action must be 'approve' or 'reject'" } },
        400,
      )
    }
    const reason =
      action === 'reject' && typeof body?.reason === 'string' ? body.reason.slice(0, 500) : null

    // On approval, the admin may set the creator's per-creator CPM in the same
    // action (cents per 1,000 views). Omitted => leave CPM untouched; explicit
    // null => clear the override so the creator falls back to platform default.
    let cpmProvided = false
    let cpmValue: number | null = null
    if (action === 'approve' && 'contentCpmCents' in body) {
      cpmProvided = true
      const raw = body.contentCpmCents
      if (raw === null) {
        cpmValue = null
      } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
        cpmValue = raw
      } else {
        return c.json(
          {
            error: {
              code: 'invalid_cpm',
              message: 'contentCpmCents must be null or a non-negative integer (cents per 1,000 views)',
            },
          },
          400,
        )
      }
    }

    // Optional per-video lifetime earnings cap (cents). Omitted => leave
    // untouched; null => clear the override (platform default applies).
    let capProvided = false
    let capValue: number | null = null
    if (action === 'approve' && 'contentPerVideoCapCents' in body) {
      capProvided = true
      const raw = body.contentPerVideoCapCents
      if (raw === null) {
        capValue = null
      } else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
        capValue = raw
      } else {
        return c.json(
          {
            error: {
              code: 'invalid_cap',
              message:
                'contentPerVideoCapCents must be null or a positive integer (lifetime cents earnable per video)',
            },
          },
          400,
        )
      }
    }

    try {
      const existing = await prisma.affiliate.findUnique({
        where: { id },
        select: { id: true },
      })
      if (!existing) {
        return c.json({ error: { code: 'affiliate_not_found', message: 'Affiliate not found' } }, 404)
      }
      const updated = await prisma.affiliate.update({
        where: { id },
        data: {
          contentProgramStatus: action === 'approve' ? 'approved' : 'rejected',
          contentReviewedAt: new Date(),
          contentReviewedBy: reviewerId,
          contentRejectionReason: reason,
          ...(cpmProvided ? { contentCpmCents: cpmValue } : {}),
          ...(capProvided ? { contentPerVideoCapCents: capValue } : {}),
        },
        select: {
          id: true,
          contentProgramStatus: true,
          contentReviewedAt: true,
          contentReviewedBy: true,
          contentRejectionReason: true,
          contentCpmCents: true,
          contentPerVideoCapCents: true,
        },
      })
      return c.json({ ok: true, affiliate: updated })
    } catch (error: any) {
      console.error('[Admin] content-application error:', error)
      return c.json({ error: { code: 'affiliate_update_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /affiliates/:id/social-accounts — attach a social handle to an
   * affiliate and mark it verified WITHOUT the self-serve bio-code check.
   * For operator-confirmed creators (ownership verified out of band).
   *
   * Body: { platform: 'instagram' | 'tiktok', handle: string, verified?: boolean }
   * `verified` defaults to true; pass false to attach the handle in the
   * `pending` state (the affiliate still has to run the bio-code flow).
   */
  router.post('/affiliates/:id/social-accounts', async (c) => {
    const id = c.req.param('id')
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    }

    const platform = body?.platform
    const handle = body?.handle
    if (typeof platform !== 'string' || typeof handle !== 'string') {
      return c.json(
        { error: { code: 'bad_request', message: 'platform and handle are required strings' } },
        400,
      )
    }
    const verified = body?.verified === undefined ? true : Boolean(body.verified)

    try {
      const account = await adminSetSocialAccount(id, platform, handle, { verified })
      return c.json({ ok: true, account })
    } catch (error: any) {
      if (error instanceof ContentAffiliateError) {
        return c.json(
          { error: { code: error.code, message: error.message } },
          contentErrorStatus(error.code) as any,
        )
      }
      console.error('[Admin] set social account error:', error)
      return c.json({ error: { code: 'social_account_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /affiliates/:id/content/analytics — per-video stats + a daily
   * performance time series for a creator's connected content. Optional
   * `from`/`to` ISO query params bound the window (default: last 7 days).
   */
  router.get('/affiliates/:id/content/analytics', async (c) => {
    const id = c.req.param('id')
    const parse = (raw: string | undefined): Date | undefined => {
      if (!raw) return undefined
      const d = new Date(raw)
      return Number.isNaN(d.getTime()) ? undefined : d
    }
    try {
      const analytics = await getContentAnalytics(id, {
        from: parse(c.req.query('from')),
        to: parse(c.req.query('to')),
      })
      return c.json({ ok: true, analytics })
    } catch (error: any) {
      console.error('[Admin] content analytics error:', error)
      return c.json({ error: { code: 'content_analytics_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /affiliates/payouts/owed — affiliates with approved, unpaid
   * commissions (money an admin can release). Powers the admin payout queue.
   * Payouts are never automatic; an admin must trigger each one.
   */
  router.get('/affiliates/payouts/owed', async (c) => {
    try {
      const groups: any[] = await prisma.affiliateCommission.groupBy({
        by: ['affiliateId'],
        where: { status: 'approved', payoutId: null },
        _sum: { amountCents: true },
      })
      const ids = groups.map((g) => g.affiliateId)
      if (ids.length === 0) return c.json({ items: [] })
      const owedById = new Map<string, number>(
        groups.map((g) => [g.affiliateId, g._sum?.amountCents ?? 0]),
      )

      const affiliates = await prisma.affiliate.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          userId: true,
          code: true,
          payoutStatus: true,
          stripeCustomAccountId: true,
          user: { select: { email: true, name: true } },
        },
      })
      const items = affiliates
        .map((a) => ({
          affiliateId: a.id,
          userId: a.userId,
          code: a.code,
          email: a.user?.email ?? null,
          name: a.user?.name ?? null,
          payoutStatus: a.payoutStatus,
          payoutReady: Boolean(a.stripeCustomAccountId) && a.payoutStatus === 'verified',
          owedCents: owedById.get(a.id) ?? 0,
        }))
        .sort((x, y) => y.owedCents - x.owedCents)
      return c.json({ items })
    } catch (error: any) {
      console.error('[Admin] payouts/owed error:', error)
      return c.json({ error: { code: 'affiliate_owed_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /affiliates/:id/payout — manually release a single affiliate's
   * approved, unpaid commissions via Stripe Connect. This is the ONLY way a
   * payout happens (there is no payout cron). Ignores the batch minimum since
   * the admin is explicitly choosing to pay.
   */
  router.post('/affiliates/:id/payout', async (c) => {
    const id = c.req.param('id')
    try {
      const existing = await prisma.affiliate.findUnique({ where: { id }, select: { id: true } })
      if (!existing) {
        return c.json({ error: { code: 'affiliate_not_found', message: 'Affiliate not found' } }, 404)
      }
      const result = await payoutAffiliate(id)
      if (result.ok) {
        return c.json({ ok: true, paidCents: result.paidCents, payoutId: result.payoutId })
      }
      const status =
        result.reason === 'nothing_owed' || result.reason === 'below_minimum'
          ? 400
          : result.reason === 'unverified_payout' || result.reason === 'local_mode'
            ? 409
            : result.reason === 'stripe_unavailable'
              ? 503
              : 500
      return c.json(
        {
          error: {
            code: result.reason,
            message: result.message ?? payoutReasonMessage(result.reason),
            owedCents: result.owedCents,
          },
        },
        status,
      )
    } catch (error: any) {
      console.error('[Admin] affiliate payout error:', error)
      return c.json({ error: { code: 'affiliate_payout_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Creator Stats (creators:read scope)
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // Admin access assignment (super_admin only — see gate above)
  // --------------------------------------------------------------------------

  /**
   * GET /admin-scopes - The catalog of assignable admin scopes (for building
   * the assignment UI).
   */
  router.get('/admin-scopes', async (c) => {
    return c.json({ ok: true, data: ADMIN_SCOPES })
  })

  /**
   * PATCH /users/:id/admin-access - Set a user's granular admin scopes.
   * Body: { scopes: string[] }. Scopes are validated against the catalog;
   * an empty array revokes all partial admin access. A user's platform
   * `role` (user vs super_admin) is managed separately.
   */
  router.patch('/users/:id/admin-access', async (c) => {
    const id = c.req.param('id')
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    }

    const raw = body?.scopes
    if (!Array.isArray(raw)) {
      return c.json(
        { error: { code: 'invalid_scopes', message: 'scopes must be an array of scope ids' } },
        400,
      )
    }
    const invalid = raw.filter((s: unknown) => !isAdminScope(s))
    if (invalid.length > 0) {
      return c.json(
        {
          error: {
            code: 'invalid_scopes',
            message: `Unknown scope(s): ${invalid.join(', ')}`,
          },
        },
        400,
      )
    }
    const scopes = [...new Set(raw as AdminScope[])]

    try {
      const existing = await prisma.user.findUnique({ where: { id }, select: { id: true } })
      if (!existing) {
        return c.json({ error: { code: 'user_not_found', message: 'User not found' } }, 404)
      }
      const updated = await prisma.user.update({
        where: { id },
        data: { adminScopes: scopes },
        select: { id: true, role: true, adminScopes: true },
      })
      return c.json({
        ok: true,
        data: {
          id: updated.id,
          role: updated.role,
          adminScopes: normalizeAdminScopes(updated.adminScopes),
        },
      })
    } catch (error: any) {
      console.error('[Admin] Set admin access error:', error)
      return c.json({ error: { code: 'admin_access_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /creators - Marketplace creators with denormalized marketplace metrics
   * joined to their lifetime platform usage spend.
   */
  router.get('/creators', async (c) => {
    try {
      const data = await analytics.getCreatorStats()
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Creator stats error:', error)
      return c.json({ error: { code: 'creators_failed', message: error.message } }, 500)
    }
  })

  /**
   * GET /creators/:userId - Full per-creator profile: marketplace stats,
   * published listings, lifetime platform spend, and (when enrolled) the
   * affiliate/commission 360. Keyed by the creator's userId. 404 when the
   * user has no CreatorProfile.
   */
  router.get('/creators/:userId', async (c) => {
    try {
      const userId = c.req.param('userId')
      const data = await analytics.getCreatorProfileDetail(userId)
      if (!data) {
        return c.json({ error: { code: 'not_found', message: 'Creator not found' } }, 404)
      }
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Creator profile error:', error)
      return c.json({ error: { code: 'creator_profile_failed', message: error.message } }, 500)
    }
  })

  // --------------------------------------------------------------------------
  // Affiliate content-CPM settings (super-admin; gated by /affiliate-content/*)
  //
  // The whole content-CPM feature (Instagram / TikTok view tracking) is
  // optional and DB-controlled here rather than via env vars. `enabled` is the
  // master toggle; the rest are the polling/payout knobs. The EnsembleData API
  // token is a secret, stored encrypted and surfaced only as a configured/mask
  // flag.
  // --------------------------------------------------------------------------

  /** GET /affiliate-content/settings — current settings + token status. */
  router.get('/affiliate-content/settings', async (c) => {
    const [settings, token] = await Promise.all([
      getContentSettings({ force: true }),
      getEnsembleDataTokenInfo(),
    ])
    return c.json({ ok: true, settings, ensembleDataToken: token })
  })

  /**
   * PUT /affiliate-content/settings — update any subset of the settings.
   * Numeric fields accept null to clear (revert to default). `ensembleDataToken`
   * (when present) is stored encrypted; pass '' or null to clear it.
   */
  router.put('/affiliate-content/settings', async (c) => {
    const auth = c.get('auth')
    const userId = auth?.userId || 'unknown'
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    }

    if (body?.provider !== undefined && body.provider !== 'ensembledata' && body.provider !== 'official') {
      return c.json(
        { error: { code: 'invalid_provider', message: "provider must be 'ensembledata' or 'official'" } },
        400,
      )
    }
    if (body?.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ error: { code: 'invalid_enabled', message: 'enabled must be a boolean' } }, 400)
    }

    const patch: ContentSettingsPatch = {}
    if (body?.enabled !== undefined) patch.enabled = body.enabled
    if (body?.provider !== undefined) patch.provider = body.provider
    for (const field of [
      'cpmCents',
      'cpmCentsInstagram',
      'cpmCentsTiktok',
      'holdDays',
      'postsPerAccount',
      'maxViewsPerPostPerRun',
      'perVideoCapCents',
      'minPollIntervalMinutes',
    ] as const) {
      if (body?.[field] !== undefined) patch[field] = body[field]
    }

    try {
      const settings = await setContentSettings(patch, userId)
      if (body?.ensembleDataToken !== undefined) {
        await setEnsembleDataToken(
          typeof body.ensembleDataToken === 'string' ? body.ensembleDataToken : null,
          userId,
        )
      }
      const token = await getEnsembleDataTokenInfo()
      return c.json({ ok: true, settings, ensembleDataToken: token })
    } catch (error: any) {
      console.error('[Admin] Affiliate content settings update error:', error)
      return c.json({ error: { code: 'settings_update_failed', message: error.message } }, 400)
    }
  })

  // --------------------------------------------------------------------------
  // Creator Stats (creators:read scope)
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // Admin access assignment (super_admin only — see gate above)
  // --------------------------------------------------------------------------

  /**
   * GET /admin-scopes - The catalog of assignable admin scopes (for building
   * the assignment UI).
   */
  router.get('/admin-scopes', async (c) => {
    return c.json({ ok: true, data: ADMIN_SCOPES })
  })

  /**
   * PATCH /users/:id/admin-access - Set a user's granular admin scopes.
   * Body: { scopes: string[] }. Scopes are validated against the catalog;
   * an empty array revokes all partial admin access. A user's platform
   * `role` (user vs super_admin) is managed separately.
   */
  router.patch('/users/:id/admin-access', async (c) => {
    const id = c.req.param('id')
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { code: 'bad_request', message: 'Invalid JSON body' } }, 400)
    }

    const raw = body?.scopes
    if (!Array.isArray(raw)) {
      return c.json(
        { error: { code: 'invalid_scopes', message: 'scopes must be an array of scope ids' } },
        400,
      )
    }
    const invalid = raw.filter((s: unknown) => !isAdminScope(s))
    if (invalid.length > 0) {
      return c.json(
        {
          error: {
            code: 'invalid_scopes',
            message: `Unknown scope(s): ${invalid.join(', ')}`,
          },
        },
        400,
      )
    }
    const scopes = [...new Set(raw as AdminScope[])]

    try {
      const existing = await prisma.user.findUnique({ where: { id }, select: { id: true } })
      if (!existing) {
        return c.json({ error: { code: 'user_not_found', message: 'User not found' } }, 404)
      }
      const updated = await prisma.user.update({
        where: { id },
        data: { adminScopes: scopes },
        select: { id: true, role: true, adminScopes: true },
      })
      return c.json({
        ok: true,
        data: {
          id: updated.id,
          role: updated.role,
          adminScopes: normalizeAdminScopes(updated.adminScopes),
        },
      })
    } catch (error: any) {
      console.error('[Admin] Set admin access error:', error)
      return c.json({ error: { code: 'admin_access_failed', message: error.message } }, 500)
    }
  })

  // ==========================================================================
  // Storage metering (SHO-423)
  //
  // Read-only views over `storage_usage` / `storage_usage_daily` — no S3 calls,
  // so opening the page never triggers a sweep. The blanket super_admin gate on
  // /api/admin/* applies; there is no delegable scope for storage.
  // ==========================================================================

  /**
   * GET /api/admin/storage
   *
   * Default (`view=platform`): platform totals by category, billable vs
   * overhead, top workspaces by bytes and by over-allowance bytes, month-to-date
   * shadow/real revenue, last pass time and the namespaces it could not measure.
   *
   * `?view=workspaces` — paged, searchable, sortable workspace list with each
   * workspace's storage numbers (the workspace directory's Storage column).
   *
   * `?workspaceId=<id>` — one workspace's breakdown + history, for the detail
   * page (same shape the workspace's own settings gets).
   */
  router.get('/storage', async (c) => {
    try {
      const url = new URL(c.req.url)
      const view = url.searchParams.get('view') || 'platform'
      const workspaceId = url.searchParams.get('workspaceId')

      if (workspaceId) {
        const storage = await storageService.getStorageUsage(workspaceId, { detail: true })
        if (!storage) {
          return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
        }
        return c.json({ ok: true, data: storage })
      }

      if (view === 'workspaces') {
        const data = await storageService.listWorkspaceStorage({
          page: parseInt(url.searchParams.get('page') || '1', 10),
          limit: parseInt(url.searchParams.get('limit') || '20', 10),
          search: url.searchParams.get('search') || undefined,
          instanceSize: url.searchParams.get('instanceSize') || undefined,
          sort: (url.searchParams.get('sort') as any) || 'bytes',
          order: (url.searchParams.get('order') as any) || 'desc',
        })
        return c.json({ ok: true, data })
      }

      const limit = parseInt(url.searchParams.get('limit') || '50', 10)
      const data = await storageService.getPlatformStorageSummary(Number.isFinite(limit) ? limit : 50)
      return c.json({ ok: true, data })
    } catch (error: any) {
      console.error('[Admin] Storage summary error:', error)
      return c.json({ error: { code: 'storage_failed', message: error.message } }, 500)
    }
  })

  /**
   * POST /api/admin/workspaces/:id/storage/recalculate
   *
   * Measure one workspace now. Skips the fleet pass's freshness gate (that is
   * the point) but takes the same advisory lock, so it cannot interleave with a
   * pass writing the same row.
   */
  router.post('/workspaces/:id/storage/recalculate', async (c) => {
    try {
      const workspaceId = c.req.param('id')
      const workspace = await prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true },
      })
      if (!workspace) {
        return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
      }

      const result = await storageService.recalculateWorkspaceStorageNow(workspaceId)
      if (result.status === 'locked') {
        return c.json(
          {
            error: {
              code: 'locked',
              message: 'A storage pass is already running; try again in a moment.',
            },
          },
          409,
        )
      }
      return c.json({ ok: true, data: result.measurement })
    } catch (error: any) {
      console.error('[Admin] Storage recalculate error:', error)
      return c.json({ error: { code: 'storage_failed', message: error.message } }, 500)
    }
  })

  return router
}

// ============================================================================
// User Attribution Route (separate from admin — authenticated users only)
// ============================================================================

type AttributionFields = {
  utmSource?: string | null
  utmMedium?: string | null
  utmCampaign?: string | null
  utmContent?: string | null
  utmTerm?: string | null
  referrer?: string | null
  landingPage?: string | null
  signupMethod?: string | null
  sourceTag?: string | null
  /** Click ids and Meta's cookies, stored by the server since SHO-611. */
  fbclid?: string | null
  gclid?: string | null
  fbc?: string | null
  fbp?: string | null
  posthogDistinctId?: string | null
}

/**
 * The patch for the client's late flush: only fields the signup-time row left
 * empty are written. `sourceTag` upgrades from `direct` (the fallback the
 * server records when a signup carried no cookies) to a real tag, and never
 * replaces one that already says where the user came from.
 */
export function enrichOnlyPatch(
  existing: AttributionFields | null,
  incoming: AttributionFields,
): AttributionFields {
  if (!existing) return {}
  const patch: AttributionFields = {}
  const fields: Array<keyof AttributionFields> = [
    'utmSource',
    'utmMedium',
    'utmCampaign',
    'utmContent',
    'utmTerm',
    'referrer',
    'landingPage',
    'signupMethod',
    'fbclid',
    'gclid',
    'fbc',
    'fbp',
    'posthogDistinctId',
  ]
  for (const field of fields) {
    const value = incoming[field]
    if (!existing[field] && value) patch[field] = value
  }
  const sourceTag = incoming.sourceTag
  if (sourceTag && sourceTag !== 'direct' && (!existing.sourceTag || existing.sourceTag === 'direct')) {
    patch.sourceTag = sourceTag
  }
  return patch
}

export function userAttributionRoute(): Hono {
  const router = new Hono()
  // IMPORTANT: scope to /users/me/* — not '*'. Hono mounts this router at
  // /api in server.ts via app.route('/api', userAttributionRoute()), and a
  // '*' middleware on a sub-router becomes part of the parent's middleware
  // chain for every /api/* path. That poisoned unrelated routers mounted
  // at the same prefix (e.g. /api/affiliates/lookup was rejected with 401
  // even though its publicPrefixes bypass returned next()). See
  // /tmp/test-attribution-pollution.ts for the minimal repro.
  router.use('/users/me/*', authMiddleware)
  router.use('/users/me/*', requireAuth)

  router.post('/users/me/attribution', async (c) => {
    try {
      // `authMiddleware` puts the session on the `auth` context var; nothing
      // sets `user`, so reading it made this endpoint 401 for every caller
      // (verified against staging — the client's enrich flush was a no-op).
      const userId = c.get('auth')?.userId
      if (!userId) return c.json({ error: 'unauthorized' }, 401)

      const body = await c.req.json()
      const sourceTag = analytics.deriveSourceTag({
        utmSource: body.utmSource,
        utmMedium: body.utmMedium,
        referrer: body.referrer,
        method: body.method,
      })

      await prisma.signupAttribution.upsert({
        where: { userId },
        create: {
          userId,
          utmSource: body.utmSource || null,
          utmMedium: body.utmMedium || null,
          utmCampaign: body.utmCampaign || null,
          utmContent: body.utmContent || null,
          utmTerm: body.utmTerm || null,
          referrer: body.referrer || null,
          landingPage: body.landingPage || null,
          signupMethod: body.method || null,
          sourceTag,
          fbclid: body.fbclid || null,
          gclid: body.gclid || null,
          fbc: body.fbc || null,
          fbp: body.fbp || null,
          posthogDistinctId: body.phDid || body.posthogDistinctId || null,
        },
        // Enrich only (SHO-258 §7): the server writes the row at signup, so this
        // endpoint fills in whatever the cookie did not carry and never clobbers
        // a value that was already recorded — an admin correction or a second
        // signup path must survive the client's late flush.
        update: enrichOnlyPatch(await prisma.signupAttribution.findUnique({
          where: { userId },
          select: {
            utmSource: true,
            utmMedium: true,
            utmCampaign: true,
            utmContent: true,
            utmTerm: true,
            referrer: true,
            landingPage: true,
            signupMethod: true,
            sourceTag: true,
            fbclid: true,
            gclid: true,
            fbc: true,
            fbp: true,
            posthogDistinctId: true,
          },
        }), {
          utmSource: body.utmSource,
          utmMedium: body.utmMedium,
          utmCampaign: body.utmCampaign,
          utmContent: body.utmContent,
          utmTerm: body.utmTerm,
          referrer: body.referrer,
          landingPage: body.landingPage,
          signupMethod: body.method,
          sourceTag,
          fbclid: body.fbclid,
          gclid: body.gclid,
          fbc: body.fbc,
          fbp: body.fbp,
          posthogDistinctId: body.phDid || body.posthogDistinctId,
        }),
      })

      return c.json({ ok: true })
    } catch (error: any) {
      console.error('[Attribution] Error:', error)
      return c.json({ error: { code: 'attribution_failed', message: error.message } }, 500)
    }
  })

  // A funnel claim opened by someone who is already signed in (SHO-683
  // follow-up). Sign-up reads the claim cookie only when an account is
  // created, so existing accounts were never credited to the funnel.
  router.post('/users/me/funnel-claim', async (c) => {
    const userId = c.get('auth')?.userId
    if (!userId) return c.json({ error: 'unauthorized' }, 401)
    const body = await c.req.json().catch(() => null)
    try {
      // Loaded on use: a static import pulls signup-attribution's dependencies
      // into this router's module graph, which breaks suites that mock them.
      const { recordFunnelClaim } = await import('../lib/signup-attribution')
      const result = await recordFunnelClaim(userId, body)
      if (result === 'invalid') {
        return c.json({ error: { code: 'invalid_funnel_claim', message: 'funnel and runId are required and must be valid' } }, 400)
      }
      return c.json({ ok: true, result })
    } catch (error: any) {
      console.error('[Attribution] funnel claim failed:', error)
      return c.json({ error: { code: 'funnel_claim_failed', message: error.message } }, 500)
    }
  })

  return router
}
