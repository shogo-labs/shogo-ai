// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The sign-up funnel letter survives onboarding, against a REAL database
 * (SHO-683).
 *
 * The bug the note proposed a fix for: `User.signupIntent` carries the funnel
 * at sign-up, but `POST /onboarding/complete` nulls it (and `DELETE
 * /onboarding/intent` clears it outright), so the checkout that follows has no
 * funnel to stamp on the Stripe session. Storing the tag on the attribution row
 * only works if that row really is never cleared — which is a property of the
 * routes, not of the column, so this replays the real routes against the real
 * (migrated) schema:
 *
 *   1. sign up with `__shogo_intent` = `{ intent: "funnel_b" }`;
 *   2. finish onboarding, with and without `keepPlanOffer`, and dismiss the
 *      kept offer;
 *   3. read the checkout metadata and expect `funnel: "B"` to still be there.
 *
 * `lib/prisma` is the real SQLite client built by the migration replay.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const { recordSignupAttribution, checkoutAttributionMetadata } = await import('../lib/signup-attribution')
const { userProfileRoutes } = await import('../routes/local-user')

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

type SignedIn = { userId: string }

/** The user's own routes, with the auth context the real middleware sets. */
function appFor(userId: string): Hono {
  const app = new Hono()
  app.use('*', async (c, next) => {
    ;(c as any).set('auth', { userId, isAuthenticated: true, via: 'session' })
    await next()
  })
  app.route('/', userProfileRoutes())
  return app
}

async function signUp(email: string, intentCookie: object): Promise<SignedIn> {
  const user = await prisma.user.create({ data: { email } })
  await recordSignupAttribution({
    userId: user.id,
    cookieHeader: `__shogo_intent=${encodeURIComponent(JSON.stringify(intentCookie))}`,
    method: 'credential',
    email,
  })
  // What `user.create.after` does with the same cookie (SHO-614) — the column
  // onboarding later clears, which is exactly why the tag is stored twice.
  await prisma.user.update({
    where: { id: user.id },
    data: { signupIntent: JSON.stringify(intentCookie) },
  })
  return { userId: user.id }
}

describe('SHO-683 the funnel tag outlives onboarding', () => {
  test('completing onboarding does not clear the tag the checkout reads', async () => {
    const { userId } = await signUp('funnel-b@example.com', { intent: 'funnel_b' })

    const app = appFor(userId)
    expect((await app.request('/onboarding/complete', { method: 'POST' })).status).toBe(200)

    const stored = await prisma.user.findUnique({ where: { id: userId }, select: { signupIntent: true } })
    expect(stored?.signupIntent).toBeNull()

    expect(await checkoutAttributionMetadata(userId)).toMatchObject({
      funnel: 'B',
      intentTag: 'funnel_b',
    })
  })

  test('keeping the plan offer drops the tag from User.signupIntent, not from the attribution row', async () => {
    const { userId } = await signUp('funnel-c@example.com', { plan: 'business', trial: true, intent: 'funnel_c' })

    const app = appFor(userId)
    const res = await app.request('/onboarding/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keepPlanOffer: true }),
    })
    expect(res.status).toBe(200)

    const stored = await prisma.user.findUnique({ where: { id: userId }, select: { signupIntent: true } })
    expect(JSON.parse(stored!.signupIntent!)).toEqual({ plan: 'business', trial: true })

    expect((await checkoutAttributionMetadata(userId)).funnel).toBe('C')
  })

  test('dismissing the kept offer clears User.signupIntent and leaves the tag alone', async () => {
    const { userId } = await signUp('funnel-d@example.com', { plan: 'basic', intent: 'funnel_d' })

    const app = appFor(userId)
    expect((await app.request('/onboarding/intent', { method: 'DELETE' })).status).toBe(200)

    const stored = await prisma.user.findUnique({ where: { id: userId }, select: { signupIntent: true } })
    expect(stored?.signupIntent).toBeNull()

    expect(await checkoutAttributionMetadata(userId)).toMatchObject({ funnel: 'D', intentTag: 'funnel_d' })
  })

  test('the exact funnel claim wins over the intent tag and keeps its run id apart from first-touch UTM', async () => {
    const runId = 'cmx1234567890abcdefghijkl'
    const user = await prisma.user.create({ data: { email: 'claim-h@example.com' } })
    await recordSignupAttribution({
      userId: user.id,
      cookieHeader: [
        `__shogo_utm=${encodeURIComponent(JSON.stringify({ utmSource: 'meta', phDid: 'ph_earlier_visit' }))}`,
        `__shogo_intent=${encodeURIComponent(JSON.stringify({ intent: 'funnel_h' }))}`,
        `__shogo_funnel_attribution=${encodeURIComponent(JSON.stringify({ funnel: 'H', runId, phDid: 'ph_funnel_h' }))}`,
      ].join('; '),
      method: 'credential',
    })
    const app = appFor(user.id)
    expect((await app.request('/onboarding/complete', { method: 'POST' })).status).toBe(200)

    expect(await checkoutAttributionMetadata(user.id)).toMatchObject({
      funnel: 'H',
      intentTag: 'funnel_h',
      funnelRunId: runId,
      funnelPhDid: 'ph_funnel_h',
      phDid: 'ph_earlier_visit',
      utmSource: 'meta',
    })
  })

  test('a sign-up with no funnel has no funnel key at checkout', async () => {
    const user = await prisma.user.create({ data: { email: 'no-funnel@example.com' } })
    await recordSignupAttribution({ userId: user.id, cookieHeader: '', method: 'credential' })

    const out = await checkoutAttributionMetadata(user.id)
    expect(out).toEqual({ sourceTag: 'direct' })
  })
})
