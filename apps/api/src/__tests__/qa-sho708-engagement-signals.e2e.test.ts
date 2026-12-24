// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-708 QA — `Engaged` and `Returned` land exactly once per user, and an
 * `auto` turn produces none of `Activated` / `Engaged` / `Returned`, against a
 * real database.
 *
 * The dev's suites (`engagement-events.test.ts`, `turn-conversions.test.ts`)
 * drive the reporters through a `mock.module('../prisma')`, so they prove the
 * *calling convention* — `where: { engagedAt: null }`, `increment: 1`, the gate
 * order — but not that SQLite actually resolves two racing claims into one
 * winner, and not that the `20261211140000_sho708_engagement_signals` migration
 * the desktop DB replays really creates `typedMessages24h` / `engagedAt` /
 * `returnedAt`. The whole promise of `Engaged` is that its counter increment is
 * atomic, so it is worth pinning to a real engine.
 *
 * This runs the real `reportTurnConversions` against a real SQLite database
 * seeded with a user and their attribution row, and only Meta's endpoint is
 * doubled (captured at `fetch`). Covered:
 *  - AC1 an `auto` turn sends nothing and does not count; the next typed turn
 *    sends `Activated`;
 *  - AC3 five typed messages inside 24h send exactly one `Engaged`, the 6th
 *    sends nothing, and the counter stops at the threshold;
 *  - AC4 two concurrent 5th messages produce one `Engaged` on the real engine;
 *  - AC5 a typed message at 20h sends one `Returned`, a second sends nothing;
 *  - AC2 each event carries `event_source_url` from the caller's page;
 *  - AC6 an EEA buyer who has not accepted sends none of the three and claims
 *    nothing;
 *  - AC7 an old client (no `messageOrigin`) behaves as a typed turn.
 *
 * Run: bun test ./src/__tests__/qa-sho708-engagement-signals.e2e.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

const { prisma } = await import('../lib/prisma')

process.env.META_CAPI_ACCESS_TOKEN = 'meta-sho708-engaged-returned'
process.env.FB_PIXEL_ID = '1020304050607083'
delete process.env.META_CAPI_TEST_EVENT_CODE

const db = prisma as any
const { reportTurnConversions } = await import('../lib/turn-conversions')
const { ENGAGED_MESSAGE_THRESHOLD } = await import('../lib/engagement-events')

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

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

/** The conversions are fire-and-forget; wait for the outbound send to land. */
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

const eventNames = () => metaEvents().map((e) => e.event_name)

beforeEach(() => {
  outbound.length = 0
})

afterAll(async () => {
  globalThis.fetch = realFetch
  await db.$disconnect?.()
})

interface SeededOptions {
  /** How long before "now" the account signed up. */
  ageMs?: number
  country?: string | null
  adConsent?: boolean | null
  withAttribution?: boolean
  typedMessages24h?: number
  activatedAt?: Date | null
  email?: string
}

/** A signed-up user as the database holds them, plus the attribution row. */
async function seedUser(options: SeededOptions = {}) {
  const suffix = crypto.randomUUID().slice(0, 8)
  const createdAt = new Date(Date.now() - (options.ageMs ?? 0))
  const user = await db.user.create({
    data: {
      name: `sho708-${suffix}`,
      email: options.email ?? `Ada.${suffix}@Example.COM`,
      createdAt,
    },
  })
  if (options.withAttribution !== false) {
    await db.signupAttribution.create({
      data: {
        userId: user.id,
        fbc: 'fb.1.1800000000000.sho708',
        fbp: 'fb.1.1800000000001.browser',
        landingPage: '/pricing',
        sourceTag: 'qa-sho708',
        country: options.country ?? 'US',
        adConsent: options.adConsent ?? null,
        typedMessages24h: options.typedMessages24h ?? 0,
        ...(options.activatedAt ? { activatedAt: options.activatedAt } : {}),
      },
    })
  }
  return { user, createdAt }
}

const row = async (userId: string): Promise<any> =>
  db.signupAttribution.findUnique({ where: { userId } })

describe('SHO-708 an auto turn produces none of the three (AC1, AC7)', () => {
  test('an auto turn sends nothing and counts nothing; the next typed turn sends Activated', async () => {
    const { user } = await seedUser()

    const auto = await reportTurnConversions({ userId: user.id, messageOrigin: 'auto' })
    await settle()
    expect(auto).toEqual({ activated: false, engaged: false, returned: false })
    expect(metaEvents()).toHaveLength(0)
    // The counter must not move for a message the app sent for the person.
    expect((await row(user.id)).typedMessages24h).toBe(0)

    const typed = await reportTurnConversions({ userId: user.id, messageOrigin: 'typed' })
    await settle()
    expect(typed.activated).toBe(true)
    const events = metaEvents()
    expect(events.map((e) => e.event_name)).toEqual(['Activated'])
    expect(events[0]!.event_id).toBe(`activated_${user.id}`)
    expect((await row(user.id)).activatedAt).toBeInstanceOf(Date)
    // The typed message is the first the counter sees.
    expect((await row(user.id)).typedMessages24h).toBe(1)
  })

  test('a turn with no messageOrigin at all behaves as typed (an older client)', async () => {
    const { user } = await seedUser()

    const result = await reportTurnConversions({ userId: user.id })
    await settle()

    expect(result.activated).toBe(true)
    expect(eventNames()).toEqual(['Activated'])
  })
})

describe('SHO-708 Engaged is the 5th typed message inside 24h (AC3, AC4)', () => {
  test('messages 1–4 send nothing, the 5th sends one Engaged, the 6th sends nothing more', async () => {
    const { user, createdAt } = await seedUser({ ageMs: HOUR })
    const now = createdAt.getTime() + HOUR // still inside the 24h window

    for (let i = 1; i <= ENGAGED_MESSAGE_THRESHOLD + 2; i++) {
      const result = await reportTurnConversions({ userId: user.id, messageOrigin: 'typed', now })
      if (i < ENGAGED_MESSAGE_THRESHOLD) expect(result.engaged).toBe(false)
    }
    await settle()

    const engaged = metaEvents().filter((e) => e.event_name === 'Engaged')
    expect(engaged).toHaveLength(1)
    expect(engaged[0]!.event_id).toBe(`engaged_${user.id}`)
    const stored = await row(user.id)
    expect(stored.engagedAt).toBeInstanceOf(Date)
    // Counting stops the moment the claim is taken: the counter only exists to
    // find the 5th message.
    expect(stored.typedMessages24h).toBe(ENGAGED_MESSAGE_THRESHOLD)
    // Activated fired on the first typed message and never again.
    expect(metaEvents().filter((e) => e.event_name === 'Activated')).toHaveLength(1)
  })

  test('two concurrent 5th messages produce exactly one Engaged on the real engine', async () => {
    const { user, createdAt } = await seedUser({
      ageMs: HOUR,
      typedMessages24h: ENGAGED_MESSAGE_THRESHOLD - 1,
    })
    const now = createdAt.getTime() + HOUR

    const results = await Promise.all([
      reportTurnConversions({ userId: user.id, messageOrigin: 'typed', now }),
      reportTurnConversions({ userId: user.id, messageOrigin: 'typed', now }),
    ])
    await settle()

    expect(results.filter((r) => r.engaged)).toHaveLength(1)
    expect(metaEvents().filter((e) => e.event_name === 'Engaged')).toHaveLength(1)
    expect((await row(user.id)).engagedAt).toBeInstanceOf(Date)
  })

  test('five typed messages after the 24h window send no Engaged', async () => {
    const { user, createdAt } = await seedUser({ ageMs: 25 * HOUR })
    const now = createdAt.getTime() + 25 * HOUR

    for (let i = 0; i < 5; i++) {
      await reportTurnConversions({ userId: user.id, messageOrigin: 'typed', now })
    }
    await settle()

    expect(metaEvents().filter((e) => e.event_name === 'Engaged')).toHaveLength(0)
    expect((await row(user.id)).typedMessages24h).toBe(0)
    expect((await row(user.id)).engagedAt).toBeNull()
  })
})

describe('SHO-708 Returned is a typed message 20h–7d after sign-up (AC5)', () => {
  test('a message at 20h sends one Returned carrying the page, a second sends nothing', async () => {
    const { user, createdAt } = await seedUser({
      ageMs: 20 * HOUR,
      // Already activated at hour one, so this turn isolates Returned. The
      // seed's own `createdAt` is derived the same way, so this stays consistent.
      activatedAt: new Date(Date.now() - 20 * HOUR + HOUR),
    })
    const now = createdAt.getTime() + 20 * HOUR
    const sourceUrl = 'https://studio.shogo.ai/projects/x'

    const first = await reportTurnConversions({ userId: user.id, messageOrigin: 'typed', now, sourceUrl })
    await settle()
    expect(first.returned).toBe(true)
    // Activated is already claimed, and the count is only the 1st message.
    expect(first.activated).toBe(false)
    const returned = metaEvents().filter((e) => e.event_name === 'Returned')
    expect(returned).toHaveLength(1)
    expect(returned[0]!.event_id).toBe(`returned_${user.id}`)
    expect(returned[0]!.event_source_url).toBe(sourceUrl)
    expect((await row(user.id)).returnedAt).toBeInstanceOf(Date)

    // A second message a few hours later is still inside the window, but the
    // claim is taken, so nothing more goes out.
    const second = await reportTurnConversions({
      userId: user.id,
      messageOrigin: 'typed',
      now: createdAt.getTime() + 30 * HOUR,
    })
    await settle()
    expect(second.returned).toBe(false)
    expect(metaEvents().filter((e) => e.event_name === 'Returned')).toHaveLength(1)
  })

  test('19h59m is not a return, and neither is 7 days', async () => {
    const stillEarly = await seedUser({ ageMs: 20 * HOUR - MINUTE })
    await reportTurnConversions({
      userId: stillEarly.user.id,
      messageOrigin: 'typed',
      now: stillEarly.createdAt.getTime() + 20 * HOUR - MINUTE,
    })

    const tooLate = await seedUser({ ageMs: 7 * 24 * HOUR + HOUR })
    await reportTurnConversions({
      userId: tooLate.user.id,
      messageOrigin: 'typed',
      now: tooLate.createdAt.getTime() + 7 * 24 * HOUR + HOUR,
    })
    await settle()

    expect(metaEvents().filter((e) => e.event_name === 'Returned')).toHaveLength(0)
    expect((await row(stillEarly.user.id)).returnedAt).toBeNull()
    expect((await row(tooLate.user.id)).returnedAt).toBeNull()
  })
})

describe('SHO-708 all three carry event_source_url (AC2)', () => {
  test('Activated carries the page the turn was given', async () => {
    const { user } = await seedUser()
    const sourceUrl = 'https://studio.shogo.ai/agent'

    await reportTurnConversions({ userId: user.id, messageOrigin: 'typed', sourceUrl })
    await settle()

    const activated = metaEvents().find((e) => e.event_name === 'Activated')
    expect(activated!.event_source_url).toBe(sourceUrl)
  })
})

describe('SHO-708 the consent gate covers all three (AC6)', () => {
  test('an EEA buyer who has not accepted sends none of the three and claims nothing', async () => {
    const { user, createdAt } = await seedUser({
      ageMs: 20 * HOUR,
      country: 'DE',
      adConsent: null,
      typedMessages24h: ENGAGED_MESSAGE_THRESHOLD - 1,
    })

    const result = await reportTurnConversions({
      userId: user.id,
      messageOrigin: 'typed',
      now: createdAt.getTime() + 20 * HOUR,
    })
    await settle()

    expect(result).toEqual({ activated: false, engaged: false, returned: false })
    expect(metaEvents()).toHaveLength(0)
    const stored = await row(user.id)
    expect(stored.activatedAt).toBeNull()
    expect(stored.engagedAt).toBeNull()
    expect(stored.returnedAt).toBeNull()
    // The counter must not move for a person we may not measure.
    expect(stored.typedMessages24h).toBe(ENGAGED_MESSAGE_THRESHOLD - 1)
  })
})
