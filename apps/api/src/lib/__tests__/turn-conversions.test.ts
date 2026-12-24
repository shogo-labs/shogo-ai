// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One turn, three conversions, and the one origin that sends none of them
 * (SHO-708).
 *
 * The reporters keep their own exactly-once promises; what this suite pins is
 * the orchestration: an `auto` turn (a message the app sent for the person)
 * sends nothing at all, a typed turn sends `Activated`, and an old client with
 * no `messageOrigin` is a typed turn.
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
  activatedAt: Date | null
  engagedAt: Date | null
  returnedAt: Date | null
  typedMessages24h: number
}

let userRow: { email: string | null; createdAt: Date } | null
let attributionRow: Row | null

const findUser = mock(async () => userRow)
const findAttribution = mock(async () => attributionRow)
const increment = mock(async (args: any) => {
  if (!attributionRow) throw new Error('no row')
  attributionRow.typedMessages24h += args.data.typedMessages24h.increment
  return { typedMessages24h: attributionRow.typedMessages24h }
})
const claim = mock(async (args: any) => {
  if (!attributionRow) return { count: 0 }
  for (const marker of ['activatedAt', 'engagedAt', 'returnedAt'] as const) {
    if (args.where[marker] !== null) continue
    if (attributionRow[marker]) return { count: 0 }
    attributionRow[marker] = args.data[marker]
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

const { reportTurnConversions } = await import('../turn-conversions')

const realFetch = globalThis.fetch
let sent: any[] = []

beforeEach(() => {
  sent = []
  userRow = { email: 'Ada@Example.com', createdAt: SIGNED_UP_AT }
  attributionRow = {
    fbc: 'fb.1.1.click',
    fbp: null,
    fbclid: null,
    country: 'US',
    adConsent: null,
    activatedAt: null,
    engagedAt: null,
    returnedAt: null,
    typedMessages24h: 0,
  }
  for (const spy of [findUser, findAttribution, increment, claim]) spy.mockClear()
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

describe('reportTurnConversions', () => {
  test('an auto turn sends nothing: no Activated, nothing counted', async () => {
    const result = await reportTurnConversions({
      userId: 'user-1',
      messageOrigin: 'auto',
      sourceUrl: 'https://studio.shogo.ai/agent',
      now: at(5 * MINUTE),
    })
    await settle()

    expect(result).toEqual({ activated: false, engaged: false, returned: false })
    expect(sent).toHaveLength(0)
    expect(findUser).not.toHaveBeenCalled()
    expect(increment).not.toHaveBeenCalled()
    expect(claim).not.toHaveBeenCalled()
    expect(attributionRow!.activatedAt).toBeNull()
  })

  test('the auto turn did not claim Activated, so the next typed turn sends it', async () => {
    await reportTurnConversions({ userId: 'user-1', messageOrigin: 'auto', now: at(2 * MINUTE) })
    const typed = await reportTurnConversions({
      userId: 'user-1',
      messageOrigin: 'typed',
      sourceUrl: 'https://studio.shogo.ai/agent?chatSessionId=x',
      now: at(5 * MINUTE),
    })
    await settle()

    expect(typed.activated).toBe(true)
    const names = sent.flatMap((batch) => batch.data.map((event: any) => event.event_name))
    expect(names).toEqual(['Activated'])
    // The page rides along on the event (SHO-708).
    expect(sent[0].data[0].event_source_url).toBe('https://studio.shogo.ai/agent?chatSessionId=x')
  })

  test('a turn with no messageOrigin at all behaves as typed (an older client)', async () => {
    const result = await reportTurnConversions({ userId: 'user-1', now: at(5 * MINUTE) })
    await settle()
    expect(result.activated).toBe(true)
    expect(sent).toHaveLength(1)
  })

  test('a typed turn counts towards Engaged even when Activated is already claimed', async () => {
    attributionRow!.activatedAt = new Date(SIGNED_UP_AT)
    attributionRow!.typedMessages24h = 4
    const result = await reportTurnConversions({
      userId: 'user-1',
      messageOrigin: 'typed',
      now: at(10 * MINUTE),
    })
    await settle()

    expect(result).toEqual({ activated: false, engaged: true, returned: false })
  })

  test('one back at 21h is both Activated and Returned', async () => {
    const result = await reportTurnConversions({
      userId: 'user-1',
      messageOrigin: 'typed',
      now: at(21 * HOUR),
    })
    await settle()

    expect(result.activated).toBe(true)
    expect(result.returned).toBe(true)
    const names = sent.flatMap((batch) => batch.data.map((event: any) => event.event_name))
    expect(names.sort()).toEqual(['Activated', 'Returned'])
  })
})

describe('PostHog mirrors of the Meta milestones', () => {
  let posthog: any[] = []

  beforeEach(() => {
    posthog = []
    process.env.POSTHOG_API_KEY = 'phc_test'
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      if (String(url).includes('/capture/')) posthog.push(body)
      else sent.push(body)
      return new Response('{"events_received":1}', { status: 200 })
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    delete process.env.POSTHOG_API_KEY
  })

  test('a typed turn that sends Activated and Returned to Meta sends the same two to PostHog', async () => {
    await reportTurnConversions({ userId: 'user-1', messageOrigin: 'typed', now: at(21 * HOUR) })
    await settle()

    expect(posthog.map((e) => e.event).sort()).toEqual(['activated', 'returned'])
    for (const event of posthog) {
      expect(event.distinct_id).toBe('user-1')
      // Keyed on the user, so a second escaped send is stored once.
      expect(event.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
    }
  })

  test('an auto turn mirrors nothing, and a claimed milestone is not mirrored again', async () => {
    await reportTurnConversions({ userId: 'user-1', messageOrigin: 'auto', now: at(MINUTE) })
    await settle()
    expect(posthog).toHaveLength(0)

    await reportTurnConversions({ userId: 'user-1', messageOrigin: 'typed', now: at(2 * MINUTE) })
    await reportTurnConversions({ userId: 'user-1', messageOrigin: 'typed', now: at(3 * MINUTE) })
    await settle()
    expect(posthog.map((e) => e.event)).toEqual(['activated'])
  })

  test('engaged is mirrored on the 5th typed message', async () => {
    attributionRow!.activatedAt = new Date(SIGNED_UP_AT)
    attributionRow!.typedMessages24h = 4
    await reportTurnConversions({ userId: 'user-1', messageOrigin: 'typed', now: at(10 * MINUTE) })
    await settle()
    expect(posthog.map((e) => e.event)).toEqual(['engaged'])
  })
})
