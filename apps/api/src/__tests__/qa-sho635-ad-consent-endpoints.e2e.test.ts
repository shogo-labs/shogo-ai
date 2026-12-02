// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-635 QA — the two consent endpoints, and the write that flips the gate.
 *
 * The dev's suite proves the router is registered (`server.ts` contains
 * `analyticsConsentRoutes()`); the shared unit test proves the country list is
 * right. Neither touches the thing the banner actually depends on: that a
 * `POST /ad-consent` from a signed-in EEA visitor lands on *their* row, and
 * that the same row is what the server reads before it sends a conversion to
 * Meta. Every failure mode here is silent — `stored: false` on a real answer
 * leaves the gate shut forever, and a write to the wrong row opens it for
 * someone who never consented.
 *
 * So this mounts the real `analyticsConsentRoutes()` on a Hono app (only
 * `c.get('auth')`, the documented middleware contract, is provided by the
 * harness) against a real SQLite database, and then runs the real
 * `reportActivatedConversion` on the same row to prove the endpoint's write is
 * what lets the server send — and that the before/after difference is the only
 * thing that changed.
 *
 * Run: bun test ./src/__tests__/qa-sho635-ad-consent-endpoints.e2e.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

process.env.META_CAPI_ACCESS_TOKEN = 'meta-sho635-consent'
process.env.FB_PIXEL_ID = '1020304050607083'
delete process.env.META_CAPI_TEST_EVENT_CODE

const { prisma } = await import('../lib/prisma')
const { analyticsConsentRoutes } = await import('../routes/analytics-consent')
const { reportActivatedConversion } = await import('../lib/activated-event')
const { adConversionsAllowed } = await import('../../../../packages/shared-app/src/lib/conversion-events')

const db = prisma as any

const realFetch = globalThis.fetch
const outbound: Array<{ url: string; body: any }> = []
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input))
  let body: any = null
  try {
    body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
  } catch {
    body = init?.body ?? null
  }
  outbound.push({ url, body })
  return new Response('{"events_received":1}', { status: 200, headers: { 'content-type': 'application/json' } })
}) as any

const metaEvents = () =>
  outbound.filter((call) => call.url.includes('graph.facebook.com')).flatMap((call) => (call.body?.data ?? []) as any[])

async function settle(): Promise<void> {
  let last = -1
  for (let i = 0; i < 200; i++) {
    if (outbound.length === last) return
    last = outbound.length
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * The router, plus the only piece of `server.ts` it depends on: auth middleware
 * having put `auth` on the context. `undefined` stands for the anonymous caller
 * a pre-sign-up visitor is.
 */
function appFor(userId?: string) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    if (userId) c.set('auth', { userId })
    await next()
  })
  app.route('/api/analytics', analyticsConsentRoutes())
  return app
}

const getRegion = (headers: Record<string, string> = {}) =>
  appFor().request('/api/analytics/region', { headers })

const postConsent = (body: unknown, options: { userId?: string; headers?: Record<string, string> } = {}) =>
  appFor(options.userId).request('/api/analytics/ad-consent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

async function seedAttribution(fields: { country?: string | null; adConsent?: boolean | null } = {}) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: { name: `consent-${suffix}`, email: `Consent.${suffix}@Example.COM`, createdAt: new Date() },
  })
  await db.signupAttribution.create({
    data: {
      userId: user.id,
      fbc: 'fb.1.1800000000000.consent',
      fbp: 'fb.1.1800000000001.browser',
      landingPage: '/pricing',
      sourceTag: 'qa-sho635-consent',
      country: fields.country === undefined ? 'DE' : fields.country,
      adConsent: fields.adConsent === undefined ? null : fields.adConsent,
    },
  })
  return user
}

const attributionOf = (userId: string) =>
  db.signupAttribution.findUnique({ where: { userId }, select: { country: true, adConsent: true, activatedAt: true } })

beforeEach(() => {
  outbound.length = 0
})

afterAll(async () => {
  globalThis.fetch = realFetch
  await db.$disconnect?.()
})

describe('SHO-635 GET /api/analytics/region answers what the pixel gate needs (AC4/AC5)', () => {
  test('an EEA/UK/CH visitor is told consent is required, and the country comes back', async () => {
    for (const country of ['DE', 'FR', 'IE', 'GB', 'CH']) {
      const res = await getRegion({ 'cf-ipcountry': country })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ country, consentRequired: true })
    }
  })

  test('a visitor outside the list is not asked, and still gets their country', async () => {
    for (const country of ['US', 'IN', 'BR', 'JP']) {
      const res = await getRegion({ 'cf-ipcountry': country })
      expect(await res.json()).toEqual({ country, consentRequired: false })
    }
  })

  test('the edge header is normalised, and an unusable one means "unknown", not "EEA"', async () => {
    expect(await (await getRegion({ 'cf-ipcountry': ' de ' })).json()).toEqual({ country: 'DE', consentRequired: true })
    expect(await (await getRegion({ 'x-forwarded-country': 'gb' })).json()).toEqual({ country: 'GB', consentRequired: true })
    for (const bad of ['', 'XX1', '1', 'ZZZ']) {
      expect(await (await getRegion({ 'cf-ipcountry': bad })).json()).toEqual({ country: null, consentRequired: false })
    }
    expect(await (await getRegion()).json()).toEqual({ country: null, consentRequired: false })
  })

  test('it is public: no session, no cookie, still 200', async () => {
    const res = await appFor().request('/api/analytics/region', { headers: { 'cf-ipcountry': 'DE' } })
    expect(res.status).toBe(200)
  })
})

describe('SHO-635 POST /api/analytics/ad-consent records the answer on the right row (AC4/AC5)', () => {
  test('a signed-in answer is stored, and the edge country rides along', async () => {
    const user = await seedAttribution({ country: null, adConsent: null })

    const granted = await postConsent({ granted: true }, { userId: user.id, headers: { 'cf-ipcountry': 'DE' } })
    expect(granted.status).toBe(200)
    expect(await granted.json()).toEqual({ ok: true, stored: true })
    expect(await attributionOf(user.id)).toMatchObject({ country: 'DE', adConsent: true })

    const declined = await postConsent({ granted: false }, { userId: user.id })
    expect(await declined.json()).toEqual({ ok: true, stored: true })
    expect(await attributionOf(user.id)).toMatchObject({ adConsent: false })
  })

  test('one person answering never writes to another person’s row', async () => {
    const answered = await seedAttribution({ adConsent: null })
    const bystander = await seedAttribution({ adConsent: null })

    expect(await (await postConsent({ granted: true }, { userId: answered.id })).json()).toEqual({ ok: true, stored: true })
    expect(await attributionOf(answered.id)).toMatchObject({ adConsent: true })
    expect(await attributionOf(bystander.id)).toMatchObject({ adConsent: null })
  })

  test('an anonymous visitor is told nothing was stored, and nothing throws', async () => {
    const res = await postConsent({ granted: true })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, stored: false })
  })

  test('a user with no attribution row gets stored: false rather than a failure', async () => {
    const user = await db.user.create({ data: { name: 'no-row', email: `norow.${crypto.randomUUID().slice(0, 8)}@example.com` } })
    const res = await postConsent({ granted: true }, { userId: user.id })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, stored: false })
  })

  test('a body that is not a boolean answer is a 400, and the row is untouched', async () => {
    const user = await seedAttribution({ country: 'DE', adConsent: null })
    for (const body of [{}, { granted: 'yes' }, { granted: null }, { granted: 1 }, 'not json']) {
      const res = await postConsent(body, { userId: user.id })
      expect(res.status).toBe(400)
      expect((await res.json()) as any).toMatchObject({ error: { code: 'invalid_request' } })
    }
    expect(await attributionOf(user.id)).toMatchObject({ adConsent: null })
  })
})

describe('SHO-635 the answer the endpoint stores is what lets the server send (AC3/AC5)', () => {
  test('an EEA visitor’s conversion is held until they answer here, then sends exactly once', async () => {
    const user = await seedAttribution({ country: 'DE', adConsent: null })
    expect(adConversionsAllowed(await attributionOf(user.id))).toBe(false)

    // The turn they took before answering: nothing leaves, and the one-shot
    // marker stays unclaimed so the answer can still count.
    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()
    expect(metaEvents()).toEqual([])
    expect((await attributionOf(user.id))?.activatedAt ?? null).toBeNull()

    const res = await postConsent({ granted: true }, { userId: user.id, headers: { 'cf-ipcountry': 'DE' } })
    expect(await res.json()).toEqual({ ok: true, stored: true })
    expect(adConversionsAllowed(await attributionOf(user.id))).toBe(true)

    expect(await reportActivatedConversion({ userId: user.id })).toBe(true)
    await settle()
    const events = metaEvents()
    expect(events.map((e) => e.event_name)).toEqual(['Activated'])
    expect(events[0]!.event_id).toBe(`activated_${user.id}`)

    // And the second turn — the answer cannot re-open a spent marker.
    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()
    expect(metaEvents()).toHaveLength(1)
  })

  test('declining through the endpoint keeps the conversion held, marker unclaimed', async () => {
    const user = await seedAttribution({ country: 'GB', adConsent: null })
    await postConsent({ granted: false }, { userId: user.id, headers: { 'cf-ipcountry': 'GB' } })

    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()
    expect(metaEvents()).toEqual([])
    expect((await attributionOf(user.id))?.activatedAt ?? null).toBeNull()
  })
})
