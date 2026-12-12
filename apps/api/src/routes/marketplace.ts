// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { Hono } from 'hono'
import { prisma, PricingModel, type Prisma } from '../lib/prisma'
import type { AuthContext } from '../middleware/auth'
import { authorize, can, denialResponse } from '../lib/authz'
import { requireMarketplaceFeature } from '../middleware/marketplace-feature'
import * as marketplaceService from '../services/marketplace.service'
import * as installService from '../services/marketplace-install.service'
import * as packService from '../services/marketplace-pack.service'
import * as systemApply from '../services/system-apply.service'
import * as grantsService from '../services/app-install-grants.service'
import { AppConsentError } from '../services/app-install-grants.service'
import { snapshotProjectWorkspace } from '../services/marketplace-manifest.service'
import * as snapshotStorage from '../services/marketplace-snapshot-storage.service'
import * as auditService from '../services/marketplace-audit.service'
import * as stripeConnect from '../services/stripe-connect.service'
import * as gamification from '../services/creator-gamification.service'
import * as creatorFollowService from '../services/creator-follow.service'
import { ensureLocalCreatorForFollow } from '../services/creator-follow.service'
import { hasWorkspaceAccess } from '../services/workspace.service'
import { getPackTemplate, packManifestOf, type PackTemplate } from '@shogo/agent-runtime/src/pack-templates'
import type { SystemManifest } from '@shogo/agent-runtime/src/system-manifest'
import { getShogoCloudUrl, getFrontendUrl } from '../lib/cloud-urls'
import {
  shouldSkipForwardedHeader,
  shouldSkipResponseHeader,
} from '../lib/proxy-headers'

const PRICING_MODELS = new Set<string>(['free', 'one_time', 'subscription'])
const LISTING_SORTS = new Set<string>(['popular', 'rating', 'newest', 'featured'])

function parseAnswers(v: unknown): Record<string, unknown> | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined
  try {
    const parsed = JSON.parse(v)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function getPackTemplateOr404(id: string) {
  const pack = getPackTemplate(id)
  return pack ?? null
}

/**
 * A built-in pack's manifest, parsed at the route boundary so everything
 * downstream (preview, apply, the schedule diff) reads a real
 * `SystemManifest` with its defaults filled in. A template that will not parse
 * is a server fault, so it answers `pack_invalid` instead of an unhandled 500.
 */
function packManifestOrError(pack: PackTemplate): { manifest: SystemManifest } | { error: string } {
  try {
    return { manifest: packManifestOf(pack) }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function appConsentErrorResponse(c: any, err: AppConsentError) {
  return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, err.status)
}

function parseIntParam(v: string | undefined, fallback: number): number {
  if (v == null || v === '') return fallback
  const n = parseInt(v, 10)
  return Number.isFinite(n) ? n : fallback
}

function parsePricingModel(v: string | undefined): PricingModel | undefined {
  if (v == null || v === '') return undefined
  return PRICING_MODELS.has(v) ? (v as PricingModel) : undefined
}

function parseSort(v: string | undefined): marketplaceService.ListingSort | undefined {
  if (v == null || v === '') return undefined
  return LISTING_SORTS.has(v) ? (v as marketplaceService.ListingSort) : undefined
}

function parseTags(v: string | undefined): string[] | undefined {
  if (v == null || v === '') return undefined
  const tags = v.split(',').map((s) => s.trim()).filter(Boolean)
  return tags.length > 0 ? tags : undefined
}

function parseCreatorIds(v: string | undefined): string[] | undefined {
  if (v == null || v === '') return undefined
  const ids = v.split(',').map((s) => s.trim()).filter(Boolean)
  return ids.length > 0 ? ids : undefined
}

export function marketplaceRoutes() {
  const app = new Hono()

  // Forward the current request to Shogo Cloud using the connected
  // `SHOGO_API_KEY` (local/desktop mode only). Shared by the local-mode
  // middleware's creator-surface and write-path branches below.
  const proxyToCloud = async (c: any): Promise<Response> => {
    const method = c.req.method
    const cloudKey = process.env.SHOGO_API_KEY
    const fullUrl = `${getShogoCloudUrl()}${c.req.path}${new URL(c.req.url).search}`
    const headers = new Headers()
    c.req.raw.headers.forEach((value: string, key: string) => {
      const lower = key.toLowerCase()
      if (shouldSkipForwardedHeader(lower)) return
      if (lower === 'authorization') return
      headers.set(key, value)
    })
    headers.set('Authorization', `Bearer ${cloudKey}`)

    let upstream: Response
    try {
      upstream = await fetch(fullUrl, {
        method,
        headers,
        body: ['GET', 'HEAD'].includes(method) ? undefined : c.req.raw.body,
        // @ts-expect-error duplex required for streaming bodies in Node fetch
        duplex: 'half',
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[marketplace] cloud proxy failed:', msg)
      return c.json(
        { error: `Cannot reach Shogo Cloud at ${getShogoCloudUrl()}: ${msg}`, code: 'cloud_unreachable' },
        502,
      )
    }

    if (upstream.status === 401) {
      return c.json(
        { error: 'Sign in to Shogo Cloud to use the marketplace.', code: 'cloud_signin_required' },
        503,
      )
    }

    const responseHeaders = new Headers()
    upstream.headers.forEach((value, key) => {
      if (shouldSkipResponseHeader(key)) return
      responseHeaders.set(key, value)
    })
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    })
  }

  // ── Local mode: serve reads from the local DB, proxy writes to Cloud ─────
  //
  // In local/desktop mode (`SHOGO_LOCAL_MODE=true`) the boot migration
  // populates the local SQLite DB with marketplace listings (first-party
  // templates + any seed data). All GET/read endpoints are served directly
  // from the local DB so devs can browse, view listing detail, read
  // reviews, etc. without needing cloud connectivity.
  //
  // Write-path endpoints that need Stripe / cloud auth (install with
  // payment, payout, etc.) are still proxied to Shogo Cloud when
  // `SHOGO_API_KEY` is set. Without a key, those endpoints return
  // `503 { code: 'cloud_signin_required' }`.
  //
  // Follow endpoints are always local (Cloud doesn't have them yet).
  app.use('*', async (c, next) => {
    if (process.env.SHOGO_LOCAL_MODE !== 'true') return next()

    const path = c.req.path
    const method = c.req.method
    const cloudKey = process.env.SHOGO_API_KEY

    // The authenticated creator's OWN dashboard (singular `/creator/*`:
    // profile, connect/onboard, payout-status, dashboard, listings,
    // transactions). When a cloud key is connected, proxy the WHOLE surface
    // (reads + writes) to Shogo Cloud so the unified Creator "Publishing"
    // panel manages the user's REAL cloud listings/earnings from
    // local/desktop mode. Without a key we fall through to the existing
    // local behaviour. Note: `/creators/*` (plural — public discovery +
    // follow) is intentionally NOT matched and always stays local.
    const isOwnCreatorSurface = path.includes('/creator/') && !path.includes('/creators/')
    if (isOwnCreatorSurface && cloudKey) {
      return proxyToCloud(c)
    }

    // All GET requests are served from the local DB — the boot migration
    // seeds listings, creator profiles, versions, etc. into SQLite.
    if (method === 'GET') return next()

    // Follow / creator profile endpoints are always local.
    if (
      path.endsWith('/follow') ||
      path.endsWith('/following') ||
      path.includes('/creator/')
    ) {
      return next()
    }

    // Free installs can be processed locally (no Stripe needed).
    // The install service handles workspace forking from local data.
    if (path.endsWith('/install') && method === 'POST') {
      return next()
    }

    // Review submission works locally.
    if (path.endsWith('/reviews') && method === 'POST') {
      return next()
    }

    // Update applies work locally (workspace snapshot extraction).
    if (path.endsWith('/update') && method === 'POST') {
      return next()
    }

    // Uninstall works locally (cancel DB record + remove workspace files).
    if (path.includes('/installs/') && method === 'DELETE') {
      return next()
    }

    // App access consent / revoke are local DB operations.
    if (path.includes('/installs/') && (path.endsWith('/consent') || path.endsWith('/revoke')) && method === 'POST') {
      return next()
    }

    // Everything else (paid checkout, Stripe payout, etc.) → proxy to Cloud.
    if (!cloudKey) {
      return c.json(
        { error: 'Sign in to Shogo Cloud to use this marketplace feature.', code: 'cloud_signin_required' },
        503,
      )
    }
    return proxyToCloud(c)
  })

  app.get('/', async (c) => {
    try {
      const category = c.req.query('category') || undefined
      const pricingModel = parsePricingModel(c.req.query('pricingModel') ?? undefined)
      const tags = parseTags(c.req.query('tags') ?? undefined)
      const sort = parseSort(c.req.query('sort') ?? undefined)
      const page = parseIntParam(c.req.query('page') ?? undefined, 1)
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 20)
      const creatorId = c.req.query('creatorId') || undefined
      const creatorIds = parseCreatorIds(c.req.query('creatorIds') ?? undefined)
      const excludeSlug = c.req.query('excludeSlug') || undefined
      const result = await marketplaceService.browseListings({
        category,
        pricingModel,
        tags,
        sort,
        page,
        limit,
        creatorId,
        creatorIds,
        excludeSlug,
      })
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] browseListings', err)
      return c.json({ error: 'Failed to browse listings' }, 500)
    }
  })

  app.get('/featured', async (c) => {
    try {
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 12)
      const items = await marketplaceService.getFeaturedListings(limit)
      return c.json({ items })
    } catch (err) {
      console.error('[marketplace] getFeaturedListings', err)
      return c.json({ error: 'Failed to load featured listings' }, 500)
    }
  })

  app.get('/search', async (c) => {
    try {
      const q = c.req.query('q') ?? ''
      const category = c.req.query('category') || undefined
      const pricingModel = parsePricingModel(c.req.query('pricingModel') ?? undefined)
      const sort = parseSort(c.req.query('sort') ?? undefined)
      const page = parseIntParam(c.req.query('page') ?? undefined, 1)
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 20)
      const result = await marketplaceService.searchListings(q, {
        category,
        pricingModel,
        sort,
        page,
        limit,
      })
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] searchListings', err)
      return c.json({ error: 'Search failed' }, 500)
    }
  })

  app.get('/creators/leaderboard', async (c) => {
    try {
      const page = parseIntParam(c.req.query('page') ?? undefined, 1)
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 20)
      const result = await gamification.getLeaderboard(page, limit)
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] getLeaderboard', err)
      return c.json({ error: 'Failed to load leaderboard' }, 500)
    }
  })

  app.get('/creators/following', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const page = parseIntParam(c.req.query('page') ?? undefined, 1)
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 20)
      const result = await creatorFollowService.getFollowingCreators(authCtx.userId, page, limit)
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] getFollowingCreators', err)
      return c.json({ error: 'Failed to load following' }, 500)
    }
  })

  app.get('/creators/:id/badges', async (c) => {
    try {
      const profile = await gamification.getCreatorPublicProfile(c.req.param('id'))
      if (!profile) {
        return c.json({ error: 'Creator not found' }, 404)
      }
      return c.json({ badges: profile.badges })
    } catch (err) {
      console.error('[marketplace] creator badges', err)
      return c.json({ error: 'Failed to load badges' }, 500)
    }
  })

  app.post('/creators/:id/follow', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const creatorId = c.req.param('id')
      if (process.env.SHOGO_LOCAL_MODE === 'true') {
        await ensureLocalCreatorForFollow(creatorId, getShogoCloudUrl())
      }
      const result = await creatorFollowService.followCreator(authCtx.userId, creatorId)
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'creator_not_found') return c.json({ error: 'Creator not found' }, 404)
      if (msg === 'cannot_follow_self') return c.json({ error: 'Cannot follow yourself' }, 400)
      console.error('[marketplace] followCreator', err)
      return c.json({ error: 'Failed to follow creator' }, 500)
    }
  })

  app.delete('/creators/:id/follow', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const creatorId = c.req.param('id')
      if (process.env.SHOGO_LOCAL_MODE === 'true') {
        await ensureLocalCreatorForFollow(creatorId, getShogoCloudUrl())
      }
      const result = await creatorFollowService.unfollowCreator(authCtx.userId, creatorId)
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'creator_not_found') return c.json({ error: 'Creator not found' }, 404)
      console.error('[marketplace] unfollowCreator', err)
      return c.json({ error: 'Failed to unfollow creator' }, 500)
    }
  })

  app.get('/creators/:id', async (c) => {
    try {
      const profile = await gamification.getCreatorPublicProfile(c.req.param('id'))
      if (!profile) {
        return c.json({ error: 'Creator not found' }, 404)
      }
      const authCtx = c.get('auth') as AuthContext | undefined
      const followerCount = await creatorFollowService.getFollowersCount(profile.id)
      let isFollowing = false
      if (authCtx?.isAuthenticated && authCtx.userId) {
        isFollowing = await creatorFollowService.isFollowing(authCtx.userId, profile.id)
      }
      return c.json({ ...profile, followerCount, isFollowing })
    } catch (err) {
      console.error('[marketplace] getCreatorPublicProfile', err)
      return c.json({ error: 'Failed to load creator' }, 500)
    }
  })

  app.get('/my-installs', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const installs = await installService.getInstallsForUser(authCtx.userId)
      return c.json({ installs })
    } catch (err) {
      console.error('[marketplace] getInstallsForUser', err)
      return c.json({ error: 'Failed to load installs' }, 500)
    }
  })

  app.get('/installs/by-project/:projectId', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const projectId = c.req.param('projectId')
      const install = await prisma.marketplaceInstall.findFirst({
        where: { projectId, userId: authCtx.userId },
        include: {
          listing: {
            select: { id: true, slug: true, title: true, iconUrl: true, currentVersion: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      })
      return c.json({ install: install ?? null })
    } catch (err) {
      console.error('[marketplace] getInstallByProject', err)
      return c.json({ error: 'Failed to look up install' }, 500)
    }
  })

  app.get('/installs/:installId/updates', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const installId = c.req.param('installId')
      const install = await prisma.marketplaceInstall.findUnique({
        where: { id: installId },
        select: { userId: true },
      })
      if (!install || install.userId !== authCtx.userId) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      const result = await installService.checkForUpdates(installId)
      return c.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'install_not_found') {
        return c.json({ error: 'Install not found' }, 404)
      }
      console.error('[marketplace] checkForUpdates', err)
      return c.json({ error: 'Failed to check for updates' }, 500)
    }
  })

  app.post('/installs/:installId/update', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const installId = c.req.param('installId')
      const install = await prisma.marketplaceInstall.findUnique({
        where: { id: installId },
        select: { userId: true },
      })
      if (!install || install.userId !== authCtx.userId) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      // Phase 6 — accept `{ force?: boolean }` to allow callers to
      // confirm "yes, overwrite my changes" after `drift_detected`.
      let force = false
      try {
        const body = (await c.req.json().catch(() => null)) as { force?: boolean } | null
        force = body?.force === true
      } catch {
        // Body is optional; treat as { force: false }.
      }
      const result = await installService.applyUpdate(installId, { force })
      if (!result.ok) {
        if (result.error === 'install_not_found') {
          return c.json({ error: result.error }, 404)
        }
        if (result.error === 'version_not_found') {
          return c.json({ error: result.error }, 400)
        }
        if (result.error === 'drift_detected') {
          return c.json({ error: result.error, diverged: result.diverged }, 409)
        }
        return c.json({ error: result.error }, 500)
      }
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] applyUpdate', err)
      return c.json({ error: 'Failed to apply update' }, 500)
    }
  })

  app.delete('/installs/:installId', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const installId = c.req.param('installId')
      await installService.uninstallAgent({ installId, userId: authCtx.userId })
      return c.json({ ok: true })
    } catch (err: any) {
      const msg = err?.message || ''
      if (msg === 'install_not_found') return c.json({ error: msg }, 404)
      if (msg === 'install_access_denied') return c.json({ error: msg }, 403)
      if (msg === 'install_not_active') return c.json({ error: msg }, 409)
      console.error('[marketplace] uninstallAgent', err)
      return c.json({ error: 'Failed to uninstall agent' }, 500)
    }
  })

  app.post('/creator/profile', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    if (!authCtx.email) {
      return c.json({ error: 'Email required' }, 400)
    }
    try {
      const body = (await c.req.json()) as {
        displayName?: string
        bio?: string | null
        avatarUrl?: string | null
        websiteUrl?: string | null
        /** ISO-3166 alpha-2, e.g. 'US' | 'CA'. See SUPPORTED_CONNECT_COUNTRIES. */
        country?: string
      }
      if (!body.displayName || typeof body.displayName !== 'string') {
        return c.json({ error: 'displayName is required' }, 400)
      }
      if (body.country && !stripeConnect.isSupportedConnectCountry(body.country)) {
        return c.json({
          error: `Payouts aren't supported for that country yet. Supported: ${stripeConnect.SUPPORTED_CONNECT_COUNTRIES.join(', ')}`,
        }, 400)
      }
      const profile = await marketplaceService.createCreatorProfile(authCtx.userId, {
        displayName: body.displayName,
        bio: body.bio ?? undefined,
        avatarUrl: body.avatarUrl ?? undefined,
        websiteUrl: body.websiteUrl ?? undefined,
      })
      // Best-effort: provision the shared Stripe Connect account so payouts
      // can be configured later. If this fails (network, Stripe outage,
      // missing config), don't fail the whole request — the profile is
      // already persisted and `/creator/connect/onboard` will provision the
      // Connect account on first payout setup. Failing here would surface as
      // "Failed to create creator profile" even though the profile exists,
      // forcing the user to navigate away and back to recover.
      //
      // Only eagerly create the account when the client tells us the
      // country: a Connect account's country is immutable, so silently
      // defaulting to 'US' here (as this used to do) permanently locks out
      // a Canadian (or other non-US) creator's real country before they
      // ever see a country picker. Without one, defer account creation to
      // `/creator/connect/onboard`, which the payout-setup screen calls
      // once it has asked for a country.
      if (body.country) {
        try {
          await stripeConnect.createCustomAccount(profile.id, authCtx.email, body.country.toUpperCase())
        } catch (stripeErr) {
          console.error(
            '[marketplace] createCreatorProfile stripe connect (non-fatal)',
            stripeErr,
          )
        }
      }
      return c.json({ profile })
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'P2002') {
        return c.json({ error: 'Creator profile already exists' }, 409)
      }
      console.error('[marketplace] createCreatorProfile', err)
      return c.json({ error: 'Failed to create creator profile' }, 500)
    }
  })

  app.get('/creator/profile', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      return c.json({ profile })
    } catch (err) {
      console.error('[marketplace] getCreatorProfile', err)
      return c.json({ error: 'Failed to load profile' }, 500)
    }
  })

  app.patch('/creator/profile', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const body = (await c.req.json()) as Record<string, unknown>
      const data: marketplaceService.UpdateCreatorProfileData = {}
      if ('displayName' in body) data.displayName = body.displayName as string
      if ('bio' in body) data.bio = body.bio as string | null | undefined
      if ('avatarUrl' in body) data.avatarUrl = body.avatarUrl as string | null | undefined
      if ('websiteUrl' in body) data.websiteUrl = body.websiteUrl as string | null | undefined
      const profile = await marketplaceService.updateCreatorProfile(authCtx.userId, data)
      return c.json({ profile })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('Record to update not found')) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      console.error('[marketplace] updateCreatorProfile', err)
      return c.json({ error: 'Failed to update profile' }, 500)
    }
  })

  // Hosted Stripe Connect onboarding for marketplace creators. Returns an
  // AccountLink URL the client opens in a browser; Stripe collects KYC + bank
  // details on its hosted page and `account.updated` webhooks drive the
  // creator's payoutStatus. The creator + affiliate (if the same user) share
  // one Connect account, so onboarding either role onboards both.
  app.post('/creator/connect/onboard', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    if (!authCtx.email) {
      return c.json({ error: 'Email required' }, 400)
    }
    try {
      const body = await c.req.json().catch(() => ({} as { country?: string }))
      const country = typeof body?.country === 'string' ? body.country.toUpperCase() : undefined
      if (country && !stripeConnect.isSupportedConnectCountry(country)) {
        return c.json({
          error: `Payouts aren't supported for that country yet. Supported: ${stripeConnect.SUPPORTED_CONNECT_COUNTRIES.join(', ')}`,
        }, 400)
      }
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      // country is only used if the Connect account doesn't exist yet
      // (createCustomAccount short-circuits to the existing account id
      // otherwise) — see the immutable-country note above.
      const onboardUrl = await stripeConnect.createCreatorOnboardingLink(
        profile.id,
        authCtx.email,
        country,
      )
      return c.json({ onboardUrl })
    } catch (err) {
      console.error('[marketplace] createCreatorOnboardingLink', err)
      return c.json({ error: 'Failed to start payout onboarding' }, 500)
    }
  })

  // Re-reads the creator's Express account from Stripe and persists the derived
  // payoutStatus, returning it. Lets the app reflect a verified/pending account
  // immediately on return from hosted onboarding without waiting for the
  // `account.updated` webhook (which remains the source of truth).
  app.get('/creator/connect/status', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      if (!profile.stripeCustomAccountId) {
        return c.json({ payoutStatus: profile.payoutStatus ?? 'not_setup', onboarded: false })
      }
      const payoutStatus = await stripeConnect.syncCreatorPayoutStatus(profile.id)
      return c.json({ payoutStatus, onboarded: true })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('no Stripe Connect account')) {
        return c.json({ payoutStatus: 'not_setup', onboarded: false })
      }
      console.error('[marketplace] syncCreatorPayoutStatus', err)
      return c.json({ error: 'Failed to load payout status' }, 500)
    }
  })

  app.get('/creator/payout-status', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const status = await stripeConnect.getAccountStatus(profile.id)
      return c.json(status)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('no Stripe Connect account')) {
        return c.json({ error: msg }, 400)
      }
      console.error('[marketplace] getAccountStatus', err)
      return c.json({ error: 'Failed to load payout status' }, 500)
    }
  })

  app.get('/creator/dashboard', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const dashboard = await marketplaceService.getCreatorDashboard(profile.id)
      if (!dashboard) {
        return c.json({ error: 'Dashboard unavailable' }, 404)
      }
      return c.json(dashboard)
    } catch (err) {
      console.error('[marketplace] getCreatorDashboard', err)
      return c.json({ error: 'Failed to load dashboard' }, 500)
    }
  })

  app.get('/creator/listings', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listings = await marketplaceService.getCreatorListings(profile.id)
      return c.json({ listings })
    } catch (err) {
      console.error('[marketplace] getCreatorListings', err)
      return c.json({ error: 'Failed to load listings' }, 500)
    }
  })

  app.post('/creator/listings', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const body = (await c.req.json()) as marketplaceService.CreateListingData & {
        projectId?: string
      }
      if (!body.projectId || typeof body.projectId !== 'string') {
        return c.json({ error: 'projectId is required' }, 400)
      }
      const decision = await authorize(c, 'project:read', { projectId: body.projectId })
      if (!decision.ok) return denialResponse(c, decision)
      if (!body.title || typeof body.title !== 'string') {
        return c.json({ error: 'title is required' }, 400)
      }
      if (!body.shortDescription || typeof body.shortDescription !== 'string') {
        return c.json({ error: 'shortDescription is required' }, 400)
      }
      const { projectId, ...listingData } = body
      const listing = await marketplaceService.createListing(profile.id, projectId, listingData)
      return c.json({ listing })
    } catch (err) {
      console.error('[marketplace] createListing', err)
      return c.json({ error: 'Failed to create listing' }, 500)
    }
  })

  app.patch('/creator/listings/:id', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listingId = c.req.param('id')
      const body = (await c.req.json()) as marketplaceService.UpdateListingData
      const listing = await marketplaceService.updateListing(listingId, profile.id, body)
      return c.json({ listing })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('not found') || msg.includes('not owned')) {
        return c.json({ error: msg }, 404)
      }
      console.error('[marketplace] updateListing', err)
      return c.json({ error: 'Failed to update listing' }, 500)
    }
  })

  app.post('/creator/listings/:id/publish', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listingId = c.req.param('id')
      const listing = await marketplaceService.publishListing(listingId, profile.id)
      try {
        await gamification.recalculateCreatorStats(profile.id)
      } catch (gamErr) {
        console.error('[marketplace] gamification recalc failed (non-fatal):', gamErr)
      }
      return c.json({ listing })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('not found') || msg.includes('not owned')) {
        return c.json({ error: msg }, 404)
      }
      if (msg.includes('Only draft')) {
        return c.json({ error: msg }, 400)
      }
      console.error('[marketplace] publishListing', err)
      return c.json({ error: 'Failed to publish listing' }, 500)
    }
  })

  app.post('/creator/listings/:id/unpublish', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listingId = c.req.param('id')
      const listing = await marketplaceService.unpublishListing(listingId, profile.id)
      try {
        await gamification.recalculateCreatorStats(profile.id)
      } catch (gamErr) {
        console.error('[marketplace] gamification recalc failed (non-fatal):', gamErr)
      }
      return c.json({ listing })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('not found') || msg.includes('not owned')) {
        return c.json({ error: msg }, 404)
      }
      console.error('[marketplace] unpublishListing', err)
      return c.json({ error: 'Failed to unpublish listing' }, 500)
    }
  })

  app.post('/creator/listings/:id/versions', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listingId = c.req.param('id') ?? ''
      const body = (await c.req.json()) as {
        version?: string
        changelog?: string | null
        workspaceSnapshot?: Prisma.InputJsonValue
      }
      if (!body.version || typeof body.version !== 'string') {
        return c.json({ error: 'version is required' }, 400)
      }
      const owned = await prisma.marketplaceListing.findFirst({
        where: { id: listingId, creatorId: profile.id },
      })
      if (!owned) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      // A pack is published as part of this snapshot: `pack.yaml` in the
      // project root is parsed here (never at install time) so an invalid one
      // is refused while the creator can still fix it.
      const pack = packService.readProjectPack(owned.projectId)
      if (pack.status === 'invalid') {
        return c.json({ error: { code: 'invalid_pack', message: 'pack.yaml is not a valid manifest', issues: pack.errors } }, 400)
      }
      let appManifest: Prisma.InputJsonValue | undefined
      try {
        const manifest = grantsService.readAppManifestForPublish(owned.projectId, body.workspaceSnapshot)
        if (manifest) appManifest = manifest as unknown as Prisma.InputJsonValue
      } catch (manifestErr) {
        if (manifestErr instanceof AppConsentError) return appConsentErrorResponse(c, manifestErr)
        throw manifestErr
      }
      // Phase 6 — capture a snapshot of the source workspace.
      //
      // Phase "S3 backing": we now upload a tarball to S3 and persist
      // only the object key + size + checksum on the row. The legacy
      // `workspaceSnapshot Json?` is still set (a) when the caller
      // explicitly provides one (back-compat for any external tooling
      // that drove this endpoint manually) or (b) on S3-upload failure
      // (so the version still has *something* — `applyUpdate` falls
      // back to the JSON column when the key is missing). New default:
      // S3-only, JSON column null.
      let snapshotKey: string | null = null
      let snapshotBytes: number | null = null
      let snapshotChecksum: string | null = null
      let legacySnapshot: Prisma.InputJsonValue | undefined
      try {
        const result = await snapshotStorage.uploadProjectSnapshot(
          owned.projectId,
          listingId,
          body.version,
        )
        snapshotKey = result.key
        snapshotBytes = result.bytes
        snapshotChecksum = result.checksum
      } catch (uploadErr) {
        // S3 misconfigured or transient failure — keep the JSON
        // fallback path alive so version creation still works.
        console.error('[marketplace] snapshot upload failed, falling back to JSON:', uploadErr)
        legacySnapshot =
          body.workspaceSnapshot ?? (snapshotProjectWorkspace(owned.projectId) as Prisma.InputJsonValue)
      }
      // Caller-supplied snapshot overrides whatever we just captured.
      if (body.workspaceSnapshot) {
        legacySnapshot = body.workspaceSnapshot
      }
      const versionRow = await prisma.marketplaceListingVersion.create({
        data: {
          listingId,
          version: body.version,
          changelog: body.changelog ?? undefined,
          workspaceSnapshot: legacySnapshot,
          workspaceSnapshotKey: snapshotKey,
          workspaceSnapshotBytes: snapshotBytes,
          workspaceSnapshotChecksum: snapshotChecksum,
          appManifest,
          ...(pack.status === 'ok' ? { systemPack: pack.pack as unknown as Prisma.InputJsonValue } : {}),
        },
      })
      await prisma.marketplaceListing.update({
        where: { id: listingId },
        data: { currentVersion: body.version },
      })
      await gamification.updateMaintenanceStreak(profile.id)
      await gamification.recalculateCreatorStats(profile.id)
      return c.json({ version: versionRow })
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'P2002') {
        return c.json({ error: 'Version already exists for this listing' }, 409)
      }
      console.error('[marketplace] push listing version', err)
      return c.json({ error: 'Failed to create version' }, 500)
    }
  })

  // Phase 7 — advisory audit pass over a specific version. Does NOT
  // change the listing's status; the result is persisted onto the
  // version row so the admin review queue can show it later, and
  // returned to the caller so the creator UI can render findings
  // inline (highlighting files / lines the creator should clean up
  // before submitting for review).
  app.post('/creator/listings/:id/versions/:vid/audit', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listingId = c.req.param('id')
      const versionId = c.req.param('vid')
      const owned = await prisma.marketplaceListing.findFirst({
        where: { id: listingId, creatorId: profile.id },
        select: { id: true },
      })
      if (!owned) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      const version = await prisma.marketplaceListingVersion.findFirst({
        where: { id: versionId, listingId },
        select: { id: true },
      })
      if (!version) {
        return c.json({ error: 'Version not found' }, 404)
      }
      const result = await auditService.auditListingVersion(versionId, authCtx.userId)
      return c.json({ audit: result })
    } catch (err) {
      console.error('[marketplace] auditListingVersion', err)
      return c.json({ error: 'Failed to run audit' }, 500)
    }
  })

  // Phase 7 — submit a draft listing for human admin review.
  //
  // We always queue for admin (the auditor is advisory only), but we
  // also auto-run the auditor against the latest version on the way
  // in so the admin sees fresh findings. A failed audit (errored)
  // does not block submission — admins still need to see the
  // listing.
  app.post('/creator/listings/:id/submit-for-review', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const listingId = c.req.param('id')
      const owned = await prisma.marketplaceListing.findFirst({
        where: { id: listingId, creatorId: profile.id },
      })
      if (!owned) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      if (owned.status !== 'draft' && owned.status !== 'rejected') {
        return c.json(
          {
            error: 'invalid_state',
            message: `Listing is in '${owned.status}' state; only draft / rejected listings can be submitted`,
          },
          409,
        )
      }
      const latest = await prisma.marketplaceListingVersion.findFirst({
        where: { listingId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      })
      let auditResult: auditService.AuditResult | null = null
      if (latest) {
        try {
          auditResult = await auditService.auditListingVersion(latest.id, authCtx.userId)
        } catch (auditErr) {
          // Don't block submission on auditor outages — record the
          // error but still queue for human review.
          console.error('[marketplace] submit-for-review auditor failed (non-fatal):', auditErr)
        }
      }
      const updated = await prisma.marketplaceListing.update({
        where: { id: listingId },
        data: {
          status: 'pending_review',
          rejectionReason: null,
          reviewedAt: null,
          reviewedBy: null,
        },
      })
      return c.json({ listing: updated, audit: auditResult })
    } catch (err) {
      console.error('[marketplace] submitForReview', err)
      return c.json({ error: 'Failed to submit for review' }, 500)
    }
  })

  app.get('/creator/transactions', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const profile = await marketplaceService.getCreatorProfile(authCtx.userId)
      if (!profile) {
        return c.json({ error: 'Creator profile not found' }, 404)
      }
      const page = parseIntParam(c.req.query('page') ?? undefined, 1)
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 20)
      const result = await marketplaceService.getCreatorTransactions(profile.id, page, limit)
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] getCreatorTransactions', err)
      return c.json({ error: 'Failed to load transactions' }, 500)
    }
  })

  // ── Agent packs ──────────────────────────────────────────────────────
  //
  // A pack is an agent plus the channels, boards and schedules it needs. These
  // routes serve the built-in catalogue (13 packs from
  // `pack-templates.ts`) and preview what a listing's pack would create.
  // Registered before `/:slug` so static paths win.

  app.get('/packs', async (c) => {
    return c.json({ packs: packService.listPackCatalogue() })
  })

  app.get('/packs/:packId/install-preview', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) return c.json({ error: 'Unauthorized' }, 401)
    const pack = getPackTemplateOr404(c.req.param('packId') ?? '')
    if (!pack) return c.json({ error: 'pack_not_found' }, 404)
    const workspaceId = c.req.query('workspaceId')
    if (!workspaceId) return c.json({ error: 'workspaceId is required' }, 400)
    if (!(await hasWorkspaceAccess(workspaceId, authCtx.userId))) return c.json({ error: 'workspace_access_denied' }, 403)
    const answers = parseAnswers(c.req.query('answers'))
    const parsedPack = packManifestOrError(pack)
    if ('error' in parsedPack) return c.json({ error: { code: 'pack_invalid', message: parsedPack.error } }, 500)
    const preview = await systemApply.previewSystemPack({ workspaceId, manifest: parsedPack.manifest, answers })
    return c.json(preview)
  })

  app.post('/packs/:packId/install', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) return c.json({ error: 'Unauthorized' }, 401)
    const pack = getPackTemplateOr404(c.req.param('packId') ?? '')
    if (!pack) return c.json({ error: 'pack_not_found' }, 404)
    const body = (await c.req.json().catch(() => ({}))) as { workspaceId?: string; answers?: Record<string, unknown> }
    if (!body.workspaceId) return c.json({ error: 'workspaceId is required' }, 400)
    if (!(await hasWorkspaceAccess(body.workspaceId, authCtx.userId))) return c.json({ error: 'workspace_access_denied' }, 403)
    const parsedPack = packManifestOrError(pack)
    if ('error' in parsedPack) return c.json({ error: { code: 'pack_invalid', message: parsedPack.error } }, 500)
    const manifest = parsedPack.manifest
    const preview = await systemApply.previewSystemPack({ workspaceId: body.workspaceId, manifest, answers: body.answers })
    const blocking = preview.conflicts.filter((line) => line.includes('already exists'))
    if (blocking.length) return c.json({ error: { code: 'pack_conflict', message: 'This pack is already installed here', conflicts: blocking } }, 409)
    const applied = await systemApply.applySystemPack({
      workspaceId: body.workspaceId,
      manifest,
      answers: body.answers,
      actorUserId: authCtx.userId,
      channelNames: preview.channelNames,
    })
    if (!applied.ok) {
      await systemApply.uninstallSystemPack({ workspaceId: body.workspaceId, actorUserId: authCtx.userId, bindings: applied.bindings }).catch(() => {})
      return c.json({ error: { code: 'pack_apply_failed', message: applied.errors.join('; ') }, applied }, 500)
    }
    return c.json({ installed: true, projectId: applied.anchorProjectId, created: applied.applied, bindings: applied.bindings, plan: preview.plan })
  })

  /** What installing this listing would ask and create, before anything is written. */
  app.post('/listings/:listingId/install-preview', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) return c.json({ error: 'Unauthorized' }, 401)
    const listing = await prisma.marketplaceListing.findUnique({
      where: { id: c.req.param('listingId') },
      select: { id: true, currentVersion: true, status: true },
    })
    if (!listing || listing.status !== 'published') return c.json({ error: 'listing_not_found' }, 404)
    const body = (await c.req.json().catch(() => ({}))) as { workspaceId?: string; answers?: Record<string, unknown> }
    if (!body.workspaceId) return c.json({ error: 'workspaceId is required' }, 400)
    if (!(await hasWorkspaceAccess(body.workspaceId, authCtx.userId))) return c.json({ error: 'workspace_access_denied' }, 403)
    const pack = await packService.loadVersionPack(listing.id, listing.currentVersion)
    if (!pack) return c.json({ questions: [], plan: ['installs the project as usual — this listing carries no pack'], conflicts: [], channelNames: {} })
    const preview = await systemApply.previewSystemPack({ workspaceId: body.workspaceId, manifest: pack, answers: body.answers })
    const already = await prisma.marketplaceInstall.findFirst({
      where: { listingId: listing.id, workspaceId: body.workspaceId, status: 'active' },
      select: { id: true, projectId: true },
    })
    return c.json({
      ...preview,
      ...(already ? { conflicts: [...preview.conflicts, `Already installed in this workspace (project ${already.projectId})`], installedInstallId: already.id } : {}),
    })
  })

  app.post('/:slug/install', requireMarketplaceFeature, async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    if (!authCtx.email) {
      return c.json({ error: 'Email required for checkout' }, 400)
    }
    try {
      const slug = c.req.param('slug')
      const listing = await marketplaceService.getListingBySlug(slug)
      if (!listing) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      const body = (await c.req.json()) as { workspaceId?: string; consent?: { accept: boolean; optionalScopes?: string[] }; answers?: Record<string, unknown> }
      if (!body.workspaceId || typeof body.workspaceId !== 'string') {
        return c.json({ error: 'workspaceId is required' }, 400)
      }
      const creatorStripeId = listing.creator.stripeCustomAccountId
      const frontendUrl = getFrontendUrl()
      const successUrl = `${frontendUrl}/?marketplace_checkout=success&session_id={CHECKOUT_SESSION_ID}`
      const cancelUrl = `${frontendUrl}/?marketplace_checkout=canceled`

      if (listing.pricingModel === 'free') {
        const result = await installService.installAgent({
          listingId: listing.id,
          userId: authCtx.userId,
          workspaceId: body.workspaceId,
          consent: body.consent ?? null,
          answers: body.answers ?? null,
        })
        await gamification.recalculateCreatorStats(listing.creatorId)
        return c.json({ installed: true, ...result })
      }

      if (!creatorStripeId) {
        return c.json({ error: 'Creator is not set up to receive payments' }, 503)
      }

      if (listing.pricingModel === 'one_time') {
        const price = listing.priceInCents
        if (price == null || price <= 0) {
          return c.json({ error: 'Listing has no valid price' }, 400)
        }
        const url = await stripeConnect.createCheckoutSession({
          listingId: listing.id,
          buyerEmail: authCtx.email,
          priceInCents: price,
          creatorStripeAccountId: creatorStripeId,
          successUrl,
          cancelUrl,
          metadata: {
            workspaceId: body.workspaceId,
            userId: authCtx.userId,
          },
        })
        return c.json({ checkoutUrl: url })
      }

      if (listing.pricingModel === 'subscription') {
        const stripePriceId =
          listing.stripeMonthlyPriceId || listing.stripeAnnualPriceId || null
        if (!stripePriceId) {
          return c.json({ error: 'Listing has no Stripe subscription price' }, 400)
        }
        const url = await stripeConnect.createSubscriptionCheckout({
          listingId: listing.id,
          buyerEmail: authCtx.email,
          stripePriceId,
          creatorStripeAccountId: creatorStripeId,
          successUrl,
          cancelUrl,
          metadata: {
            workspaceId: body.workspaceId,
            userId: authCtx.userId,
          },
        })
        return c.json({ checkoutUrl: url })
      }

      return c.json({ error: 'Unsupported pricing model' }, 400)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('Platform fee')) {
        return c.json({ error: msg }, 400)
      }
      if (msg === 'workspace_access_denied') {
        return c.json({ error: msg }, 403)
      }
      if (msg === 'listing_not_found' || msg === 'listing_not_published' || msg === 'install_not_found') {
        return c.json({ error: msg }, 404)
      }
      if (msg.startsWith('already_installed:')) {
        const [, installId, projectId] = msg.split(':')
        return c.json({ error: { code: 'already_installed', message: 'This pack is already installed in this workspace', installId, projectId } }, 409)
      }
      if (msg.startsWith('invalid_pack')) {
        return c.json({ error: { code: 'invalid_pack', message: msg.replace(/^invalid_pack:\s*/, '') } }, 400)
      }
      if (msg.startsWith('pack_apply_failed')) {
        return c.json({ error: { code: 'pack_apply_failed', message: msg.replace(/^pack_apply_failed:\s*/, '') } }, 500)
      }
      if (msg.startsWith('docker_class_disabled')) {
        return c.json({ error: { code: 'docker_class_disabled', message: msg.replace(/^docker_class_disabled:\s*/, '') } }, 403)
      }
      if (err instanceof AppConsentError) return appConsentErrorResponse(c, err)
      console.error('[marketplace] install', err)
      return c.json({ error: 'Install failed' }, 500)
    }
  })

  /** What installing the listing's current version would ask the user to approve. */
  app.get('/:slug/consent', async (c) => {
    const listing = await marketplaceService.getListingBySlug(c.req.param('slug'))
    if (!listing) return c.json({ error: 'Listing not found' }, 404)
    const manifest = await grantsService.loadVersionManifest(listing.id, listing.currentVersion)
    if (!grantsService.manifestNeedsConsent(manifest)) return c.json({ consent: null })
    return c.json({ consent: grantsService.consentRequestFor(manifest, listing.currentVersion) })
  })

  /** The installer, or with `allowAdmins` also an owner/admin of the install's workspace. */
  async function ownedInstall(c: any, opts: { allowAdmins?: boolean } = {}): Promise<{ installId: string; userId: string } | Response> {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) return c.json({ error: 'Unauthorized' }, 401)
    const installId = c.req.param('installId')
    const install = await prisma.marketplaceInstall.findUnique({ where: { id: installId }, select: { userId: true, workspaceId: true } })
    if (!install) return c.json({ error: 'install_not_found' }, 404)
    if (install.userId !== authCtx.userId) {
      const admin = opts.allowAdmins && (await can(c, 'workspace.settings:manage', { workspaceId: install.workspaceId }))
      if (!admin) return c.json({ error: 'Forbidden' }, 403)
    }
    return { installId, userId: authCtx.userId }
  }

  app.get('/installs/:installId/grant', async (c) => {
    const owned = await ownedInstall(c)
    if (owned instanceof Response) return owned
    const grant = await grantsService.getInstallGrant(owned.installId)
    const install = await prisma.marketplaceInstall.findUnique({ where: { id: owned.installId }, select: { listingId: true, installedVersion: true } })
    const manifest = install ? await grantsService.loadVersionManifest(install.listingId, install.installedVersion) : null
    return c.json({
      grant: grant ? grantsService.serializeGrant(grant) : null,
      consent: grantsService.manifestNeedsConsent(manifest) ? grantsService.consentRequestFor(manifest, install!.installedVersion) : null,
    })
  })

  app.post('/installs/:installId/consent', async (c) => {
    const owned = await ownedInstall(c)
    if (owned instanceof Response) return owned
    const body = (await c.req.json().catch(() => null)) as { accept?: boolean; optionalScopes?: string[] } | null
    try {
      const grant = await grantsService.consentToInstall({
        installId: owned.installId,
        userId: owned.userId,
        consent: { accept: body?.accept === true, optionalScopes: body?.optionalScopes },
      })
      return c.json({ grant: grantsService.serializeGrant(grant) })
    } catch (err) {
      if (err instanceof AppConsentError) return appConsentErrorResponse(c, err)
      throw err
    }
  })

  app.post('/installs/:installId/revoke', async (c) => {
    const owned = await ownedInstall(c, { allowAdmins: true })
    if (owned instanceof Response) return owned
    const result = await grantsService.revokeInstallGrant(owned.installId)
    return c.json({ ok: true, ...result, grant: grantsService.serializeGrant(await grantsService.getInstallGrant(owned.installId)) })
  })

  app.post('/:slug/reviews', async (c) => {
    const authCtx = c.get('auth') as AuthContext | undefined
    if (!authCtx?.isAuthenticated || !authCtx.userId) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    try {
      const slug = c.req.param('slug')
      const listing = await marketplaceService.getListingBySlug(slug)
      if (!listing) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      const body = (await c.req.json()) as {
        installId?: string
        rating?: number
        title?: string | null
        body?: string | null
      }
      if (!body.installId || typeof body.installId !== 'string') {
        return c.json({ error: 'installId is required' }, 400)
      }
      if (body.rating == null || typeof body.rating !== 'number') {
        return c.json({ error: 'rating is required' }, 400)
      }
      const review = await marketplaceService.createReview(listing.id, authCtx.userId, body.installId, {
        rating: body.rating,
        title: body.title,
        body: body.body,
      })
      await gamification.recalculateCreatorStats(listing.creatorId)
      return c.json({ review })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code = (err as { code?: string }).code
      if (code === 'P2002' || msg.includes('Unique constraint failed')) {
        return c.json({ error: 'You already reviewed this listing' }, 409)
      }
      if (msg === 'Rating must be an integer from 1 to 5' || msg === 'Install not found for this user and listing') {
        return c.json({ error: msg }, 400)
      }
      console.error('[marketplace] createReview', err)
      return c.json({ error: 'Failed to create review' }, 500)
    }
  })

  app.get('/:slug/reviews', async (c) => {
    try {
      const slug = c.req.param('slug')
      const listing = await marketplaceService.getListingBySlug(slug)
      if (!listing) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      const page = parseIntParam(c.req.query('page') ?? undefined, 1)
      const limit = parseIntParam(c.req.query('limit') ?? undefined, 20)
      const result = await marketplaceService.getReviews(listing.id, page, limit)
      return c.json(result)
    } catch (err) {
      console.error('[marketplace] getReviews', err)
      return c.json({ error: 'Failed to load reviews' }, 500)
    }
  })

  app.get('/:slug', async (c) => {
    try {
      const listing = await marketplaceService.getListingBySlug(c.req.param('slug'))
      if (!listing) {
        return c.json({ error: 'Listing not found' }, 404)
      }
      const authCtx = c.get('auth') as AuthContext | undefined
      let isFollowingCreator = false
      if (authCtx?.isAuthenticated && authCtx.userId && listing.creatorId) {
        isFollowingCreator = await creatorFollowService.isFollowing(authCtx.userId, listing.creatorId)
      }
      return c.json({ listing: { ...listing, isFollowingCreator } })
    } catch (err) {
      console.error('[marketplace] getListingBySlug', err)
      return c.json({ error: 'Failed to load listing' }, 500)
    }
  })

  return app
}
