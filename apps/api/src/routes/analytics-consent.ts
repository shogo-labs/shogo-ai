// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The two public endpoints the cookie banner needs (SHO-635).
 *
 * `studio.shogo.ai` is one bundle for every region, so the visitor's country
 * has to come from the edge: `CF-IPCountry` is read here, exposed to the web
 * shell, and the shell decides whether the Meta pixel may start. The choice
 * then comes back on `POST /ad-consent`, which is how a signed-in person's
 * `SignupAttribution` learns the answer they gave after signing up (the answer
 * given *before* sign-up rides along on the cookie the banner writes).
 *
 * Both paths are public — a visitor has to be able to read the region and give
 * consent before they have an account — so they are listed in
 * `PUBLIC_PATTERNS` and gate nothing but these two exact paths.
 */
import { Hono } from 'hono'
import { prisma } from '../lib/prisma'
import { isAdConsentRequiredCountry } from '../../../../packages/shared-app/src/lib/conversion-events'

/** The visitor's edge country, as Cloudflare (or the proxy in front) states it. */
function edgeCountry(headers: { get(name: string): string | null | undefined }): string | null {
  const raw = headers.get('cf-ipcountry') || headers.get('x-forwarded-country')
  const code = raw?.trim().toUpperCase()
  return code && code.length === 2 ? code : null
}

export function analyticsConsentRoutes() {
  const router = new Hono()

  /**
   * GET /api/analytics/region → `{ country, consentRequired }`.
   *
   * `consentRequired` is what the pixel gate acts on, so it is computed here
   * from the same list the server applies to its own sends — the browser never
   * gets to decide that an EEA visitor is fine.
   */
  router.get('/region', (c) => {
    const country = edgeCountry(c.req.raw.headers)
    return c.json({ country, consentRequired: isAdConsentRequiredCountry(country) })
  })

  /**
   * POST /api/analytics/ad-consent → `{ ok, stored }`.
   *
   * `stored` is false for an anonymous visitor: there is no row to write, and
   * the cookie they already have is what the sign-up POST will read. Never
   * fails a page: a missing body is treated as "no answer".
   */
  router.post('/ad-consent', async (c) => {
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>))
    const granted = typeof body?.granted === 'boolean' ? body.granted : null
    if (granted === null) {
      return c.json({ error: { code: 'invalid_request', message: 'granted must be a boolean' } }, 400)
    }

    const auth = c.get('auth') as { userId?: string } | undefined
    if (!auth?.userId) return c.json({ ok: true, stored: false })

    try {
      const country = edgeCountry(c.req.raw.headers)
      const result = await prisma.signupAttribution.updateMany({
        where: { userId: auth.userId },
        data: { adConsent: granted, ...(country ? { country } : {}) },
      })
      return c.json({ ok: true, stored: result.count > 0 })
    } catch (error: any) {
      console.warn('[AdConsent] write failed:', error?.message ?? error)
      return c.json({ ok: true, stored: false })
    }
  })

  return router
}
