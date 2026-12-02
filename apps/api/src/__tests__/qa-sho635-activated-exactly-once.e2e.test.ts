// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-635 QA — `Activated` lands exactly once per user, against a real database.
 *
 * The dev's suite drives `reportActivatedConversion` with a mocked
 * `signupAttribution.updateMany`, so it can only prove the *calling convention*
 * (`where: { activatedAt: null }`) — not that Postgres/SQLite actually resolves
 * two racing claims into one winner. That is the whole promise of the event: a
 * duplicate here inflates a count it exists to be trustworthy about, and a
 * missing one is invisible.
 *
 * So this runs the real function against a real SQLite database seeded with a
 * user and their attribution row, and only Meta's endpoint is doubled (captured
 * at `fetch`). Covered:
 *  - AC3 the first turn inside 72h sends one `Activated`, `activated_<userId>`,
 *    carrying the stored fbc and the hashed email/external id;
 *  - a second turn, and three turns racing each other, still send exactly one;
 *  - a first turn after the 72h window sends nothing and claims nothing;
 *  - an EEA buyer with no consent sends nothing and — importantly — leaves the
 *    marker unclaimed, so the next turn after they accept still counts;
 *  - a user with no attribution row (the product of a pre-SHO-611 sign-up, or a
 *    row that failed to write) reports nothing rather than breaking a turn.
 *
 * Run: bun test ./src/__tests__/qa-sho635-activated-exactly-once.e2e.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

const { prisma } = await import('../lib/prisma')
const { sha256 } = await import('../lib/meta-capi')

process.env.META_CAPI_ACCESS_TOKEN = 'meta-sho635-activated'
process.env.FB_PIXEL_ID = '1020304050607082'
delete process.env.META_CAPI_TEST_EVENT_CODE

const db = prisma as any
const { reportActivatedConversion, ACTIVATION_WINDOW_MS } = await import('../lib/activated-event')

const HOUR = 60 * 60 * 1000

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

/** The fire-and-forget send is one promise behind the call; let it land. */
async function settle(): Promise<void> {
  let last = -1
  for (let i = 0; i < 200; i++) {
    if (outbound.length === last) return
    last = outbound.length
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const metaEvents = () =>
  outbound
    .filter((call) => call.url.includes('graph.facebook.com'))
    .flatMap((call) => (call.body?.data ?? []) as any[])

beforeEach(() => {
  outbound.length = 0
})

afterAll(async () => {
  globalThis.fetch = realFetch
  await db.$disconnect?.()
})

interface SeededOptions {
  signedUpAt?: Date
  country?: string | null
  adConsent?: boolean | null
  withAttribution?: boolean
  email?: string
}

/** A signed-up user as the database holds them, plus the attribution row. */
async function seedUser(options: SeededOptions = {}) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: {
      name: `activated-${suffix}`,
      email: options.email ?? `Ada.${suffix}@Example.COM`,
      createdAt: options.signedUpAt ?? new Date(),
    },
  })
  if (options.withAttribution !== false) {
    await db.signupAttribution.create({
      data: {
        userId: user.id,
        fbc: 'fb.1.1800000000000.activated',
        fbp: 'fb.1.1800000000001.browser',
        landingPage: '/pricing',
        sourceTag: 'qa-sho635',
        country: options.country ?? 'US',
        adConsent: options.adConsent ?? null,
      },
    })
  }
  return user
}

const claimedAt = async (userId: string): Promise<Date | null> =>
  (await db.signupAttribution.findUnique({ where: { userId }, select: { activatedAt: true } }))?.activatedAt ?? null

describe('SHO-635 Activated is sent once, on the first turn inside 72h (AC3)', () => {
  test('the first turn sends one Activated with the stored identity', async () => {
    const user = await seedUser({ email: 'Ada@Example.COM' })

    const sent = await reportActivatedConversion({ userId: user.id })
    await settle()

    expect(sent).toBe(true)
    const events = metaEvents()
    expect(events.map((e) => e.event_name)).toEqual(['Activated'])
    expect(events[0]!.event_id).toBe(`activated_${user.id}`)
    expect(events[0]!.user_data.external_id).toEqual([sha256(user.id)])
    expect(events[0]!.user_data.em).toEqual([sha256('ada@example.com')])
    expect(events[0]!.user_data.fbc).toBe('fb.1.1800000000000.activated')
    expect(await claimedAt(user.id)).toBeInstanceOf(Date)
  })

  test('a second turn sends nothing', async () => {
    const user = await seedUser()

    expect(await reportActivatedConversion({ userId: user.id })).toBe(true)
    await settle()
    const count = outbound.length

    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()

    expect(outbound.length).toBe(count)
    expect(metaEvents()).toHaveLength(1)
  })

  test('three turns racing each other still send exactly one', async () => {
    const user = await seedUser()

    const results = await Promise.all([
      reportActivatedConversion({ userId: user.id }),
      reportActivatedConversion({ userId: user.id }),
      reportActivatedConversion({ userId: user.id }),
    ])
    await settle()

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(metaEvents()).toHaveLength(1)
    expect(await claimedAt(user.id)).toBeInstanceOf(Date)
  })

  test('a first turn 73h after sign-up sends nothing and claims nothing', async () => {
    const user = await seedUser({ signedUpAt: new Date(Date.now() - ACTIVATION_WINDOW_MS - 2 * HOUR) })

    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()

    expect(metaEvents()).toHaveLength(0)
    expect(await claimedAt(user.id)).toBeNull()
  })

  test('just inside the window still counts', async () => {
    const user = await seedUser({ signedUpAt: new Date(Date.now() - ACTIVATION_WINDOW_MS + HOUR) })

    expect(await reportActivatedConversion({ userId: user.id })).toBe(true)
    await settle()

    expect(metaEvents().map((e) => e.event_name)).toEqual(['Activated'])
  })
})

describe('SHO-635 Activated respects the ad-consent gate (AC5)', () => {
  test('a German user with no answer sends nothing, and a later turn after accepting does', async () => {
    const user = await seedUser({ country: 'DE', adConsent: null })

    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()
    expect(metaEvents()).toHaveLength(0)
    // No claim, or accepting the banner could never report the activation.
    expect(await claimedAt(user.id)).toBeNull()

    await db.signupAttribution.updateMany({ where: { userId: user.id }, data: { adConsent: true } })
    expect(await reportActivatedConversion({ userId: user.id })).toBe(true)
    await settle()

    expect(metaEvents().map((e) => e.event_name)).toEqual(['Activated'])
  })

  test('a German user who declined stays silent', async () => {
    const user = await seedUser({ country: 'DE', adConsent: false })

    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()

    expect(metaEvents()).toHaveLength(0)
  })

  test('a user with no attribution row reports nothing rather than throwing', async () => {
    const user = await seedUser({ withAttribution: false })

    expect(await reportActivatedConversion({ userId: user.id })).toBe(false)
    await settle()

    expect(metaEvents()).toHaveLength(0)
  })
})
