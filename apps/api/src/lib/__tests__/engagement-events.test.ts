// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `Engaged` and `Returned`, the two early signals between sign-up and purchase
 * (SHO-708).
 *
 * Both promises are exactly-once per user, kept by the database: `Engaged`
 * reads its count back from the atomic `increment`, and both claims are a
 * conditional `updateMany where …At: null` taken before the send. This suite
 * drives the turns through that surface, and `fetch` is stubbed at the boundary.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test'

const SIGNED_UP_AT = new Date('2026-11-20T10:00:00.000Z')
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

beforeAll(() => setSystemTime(new Date(SIGNED_UP_AT.getTime() + HOUR)))
afterAll(() => setSystemTime())

interface Row {
  fbc: string | null
  fbp: string | null
  fbclid: string | null
  country: string | null
  adConsent: boolean | null
  engagedAt: Date | null
  returnedAt: Date | null
  typedMessages24h: number
}

let userRow: { email: string | null; createdAt: Date } | null
let attributionRow: Row | null

const findUser = mock(async () => userRow)
const findAttribution = mock(async () => attributionRow)

/** `update … { increment: 1 }`, returning the value the database landed on. */
const increment = mock(async (args: any) => {
  if (!attributionRow) throw new Error('no row')
  attributionRow.typedMessages24h += args.data.typedMessages24h.increment
  return { typedMessages24h: attributionRow.typedMessages24h }
})

/** Whichever claim this is: wins only while its marker is still null. */
const claim = mock(async (args: any) => {
  if (!attributionRow) return { count: 0 }
  if (args.where.engagedAt === null) {
    if (attributionRow.engagedAt) return { count: 0 }
    attributionRow.engagedAt = args.data.engagedAt
    return { count: 1 }
  }
  if (args.where.returnedAt === null) {
    if (attributionRow.returnedAt) return { count: 0 }
    attributionRow.returnedAt = args.data.returnedAt
    return { count: 1 }
  }
  return { count: 0 }
})

mock.module('../prisma', () => ({
  prisma: {
    user: { findUnique: findUser },
    signupAttribution: { findUnique: findAttribution, update: increment, updateMany: claim },
  },
}))

const {
  reportEngagedConversion,
  reportReturnedConversion,
  ENGAGED_MESSAGE_THRESHOLD,
  ENGAGED_WINDOW_MS,
  RETURNED_WINDOW_START_MS,
  RETURNED_WINDOW_END_MS,
} = await import('../engagement-events')

const realFetch = globalThis.fetch
let sent: any[] = []

beforeEach(() => {
  sent = []
  userRow = { email: 'Ada@Example.com', createdAt: SIGNED_UP_AT }
  attributionRow = {
    fbc: 'fb.1.1.click',
    fbp: 'fb.1.1.browser',
    fbclid: null,
    country: 'US',
    adConsent: null,
    engagedAt: null,
    returnedAt: null,
    typedMessages24h: 0,
  }
  findUser.mockClear()
  findAttribution.mockClear()
  increment.mockClear()
  claim.mockClear()
  process.env.META_CAPI_ACCESS_TOKEN = 'test-token'
  process.env.FB_PIXEL_ID = '1234567890'
  globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)))
    return new Response('{"events_received":1}', { status: 200 })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.META_CAPI_ACCESS_TOKEN
  delete process.env.FB_PIXEL_ID
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const at = (offsetMs: number) => SIGNED_UP_AT.getTime() + offsetMs

describe('Engaged: the 5th typed message inside 24h', () => {
  test('messages 1–4 send nothing', async () => {
    for (let i = 1; i < ENGAGED_MESSAGE_THRESHOLD; i++) {
      expect(await reportEngagedConversion({ userId: 'user-1', now: at(i * MINUTE) })).toBe(false)
    }
    await settle()
    expect(sent).toHaveLength(0)
    expect(attributionRow!.typedMessages24h).toBe(ENGAGED_MESSAGE_THRESHOLD - 1)
  })

  test('the 5th sends exactly one Engaged, keyed on the user, with the page', async () => {
    for (let i = 1; i < ENGAGED_MESSAGE_THRESHOLD; i++) {
      await reportEngagedConversion({ userId: 'user-1', now: at(i * MINUTE) })
    }
    const now = at(30 * MINUTE)
    expect(
      await reportEngagedConversion({
        userId: 'user-1',
        now,
        sourceUrl: 'https://studio.shogo.ai/agent',
      }),
    ).toBe(true)
    await settle()

    expect(sent).toHaveLength(1)
    const event = sent[0].data[0]
    expect(event.event_name).toBe('Engaged')
    expect(event.event_id).toBe('engaged_user-1')
    expect(event.event_source_url).toBe('https://studio.shogo.ai/agent')
    expect(event.event_time).toBe(Math.floor(now / 1000))
    // The same user_data every other conversion carries.
    expect(event.user_data.em).toHaveLength(1)
    expect(event.user_data.external_id).toHaveLength(1)
    expect(event.user_data.fbc).toBe('fb.1.1.click')
    expect(event.user_data.fbp).toBe('fb.1.1.browser')
    expect(attributionRow!.engagedAt).toEqual(new Date(now))
  })

  test('the 6th and later send nothing', async () => {
    for (let i = 1; i <= ENGAGED_MESSAGE_THRESHOLD + 3; i++) {
      await reportEngagedConversion({ userId: 'user-1', now: at(i * MINUTE) })
    }
    await settle()
    expect(sent).toHaveLength(1)
    // Counting stops once `engagedAt` is claimed: the counter only exists to
    // find the 5th message, and a later turn's early return leaves it alone.
    expect(increment).toHaveBeenCalledTimes(ENGAGED_MESSAGE_THRESHOLD)
  })

  test('five typed messages after the 24h window send nothing', async () => {
    for (let i = 1; i <= 5; i++) {
      const now = at(ENGAGED_WINDOW_MS + i * MINUTE)
      expect(await reportEngagedConversion({ userId: 'user-1', now })).toBe(false)
    }
    await settle()
    expect(sent).toHaveLength(0)
    // Outside the window nothing is even counted.
    expect(increment).not.toHaveBeenCalled()
  })

  test('a message just inside the window still counts', async () => {
    attributionRow!.typedMessages24h = ENGAGED_MESSAGE_THRESHOLD - 1
    expect(
      await reportEngagedConversion({ userId: 'user-1', now: at(ENGAGED_WINDOW_MS - 1000) }),
    ).toBe(true)
  })

  test('two concurrent 5th messages produce one Engaged', async () => {
    attributionRow!.typedMessages24h = ENGAGED_MESSAGE_THRESHOLD - 1
    const now = at(10 * MINUTE)
    const results = await Promise.all([
      reportEngagedConversion({ userId: 'user-1', now }),
      reportEngagedConversion({ userId: 'user-1', now }),
    ])
    await settle()

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(sent).toHaveLength(1)
    expect(attributionRow!.typedMessages24h).toBe(ENGAGED_MESSAGE_THRESHOLD + 1)
  })

  test('with no CAPI credentials there is no request and no counting', async () => {
    delete process.env.META_CAPI_ACCESS_TOKEN
    expect(await reportEngagedConversion({ userId: 'user-1', now: at(MINUTE) })).toBe(false)
    expect(findUser).not.toHaveBeenCalled()
    expect(increment).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })
})

describe('Returned: a typed message 20h–7d after sign-up', () => {
  test('19h59m is not a return', async () => {
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(RETURNED_WINDOW_START_MS - MINUTE) })).toBe(false)
    await settle()
    expect(sent).toHaveLength(0)
    expect(claim).not.toHaveBeenCalled()
  })

  test('20h sends one Returned, keyed on the user, with the page', async () => {
    const now = at(RETURNED_WINDOW_START_MS)
    expect(
      await reportReturnedConversion({
        userId: 'user-1',
        now,
        sourceUrl: 'https://studio.shogo.ai/projects/x',
      }),
    ).toBe(true)
    await settle()

    expect(sent).toHaveLength(1)
    const event = sent[0].data[0]
    expect(event.event_name).toBe('Returned')
    expect(event.event_id).toBe('returned_user-1')
    expect(event.event_source_url).toBe('https://studio.shogo.ai/projects/x')
    expect(attributionRow!.returnedAt).toEqual(new Date(now))
  })

  test('a second message at 30h sends nothing', async () => {
    await reportReturnedConversion({ userId: 'user-1', now: at(20 * HOUR) })
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(30 * HOUR) })).toBe(false)
    await settle()
    expect(sent).toHaveLength(1)
  })

  test('7 days or later is too late', async () => {
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(RETURNED_WINDOW_END_MS) })).toBe(false)
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(RETURNED_WINDOW_END_MS + HOUR) })).toBe(false)
    await settle()
    expect(sent).toHaveLength(0)
  })

  test('just inside 7 days still counts', async () => {
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(RETURNED_WINDOW_END_MS - 1000) })).toBe(true)
  })

  test('two concurrent returns produce one event', async () => {
    const now = at(25 * HOUR)
    const results = await Promise.all([
      reportReturnedConversion({ userId: 'user-1', now }),
      reportReturnedConversion({ userId: 'user-1', now }),
    ])
    await settle()
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(sent).toHaveLength(1)
  })
})

describe('the consent gate and the missing row', () => {
  test('an EEA visitor who has not accepted sends neither, and claims neither', async () => {
    attributionRow!.country = 'DE'
    attributionRow!.adConsent = false
    attributionRow!.typedMessages24h = ENGAGED_MESSAGE_THRESHOLD - 1

    expect(await reportEngagedConversion({ userId: 'user-1', now: at(MINUTE) })).toBe(false)
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(21 * HOUR) })).toBe(false)
    await settle()

    expect(sent).toHaveLength(0)
    expect(attributionRow!.engagedAt).toBeNull()
    expect(attributionRow!.returnedAt).toBeNull()
    // The counter must not move for a person we may not measure.
    expect(increment).not.toHaveBeenCalled()
  })

  test('an EEA visitor who accepted counts', async () => {
    attributionRow!.country = 'DE'
    attributionRow!.adConsent = true
    attributionRow!.typedMessages24h = ENGAGED_MESSAGE_THRESHOLD - 1

    expect(await reportEngagedConversion({ userId: 'user-1', now: at(MINUTE) })).toBe(true)
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(21 * HOUR) })).toBe(true)
  })

  test('no attribution row means nowhere to claim, so nothing is sent', async () => {
    attributionRow = null
    expect(await reportEngagedConversion({ userId: 'user-1', now: at(MINUTE) })).toBe(false)
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(21 * HOUR) })).toBe(false)
    await settle()
    expect(sent).toHaveLength(0)
  })

  test('an unknown user sends nothing', async () => {
    userRow = null
    expect(await reportEngagedConversion({ userId: 'user-1', now: at(MINUTE) })).toBe(false)
    expect(await reportReturnedConversion({ userId: 'user-1', now: at(21 * HOUR) })).toBe(false)
    expect(sent).toHaveLength(0)
  })
})
