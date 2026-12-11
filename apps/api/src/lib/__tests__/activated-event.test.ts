// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `Activated`, the one conversion between sign-up and purchase (SHO-635).
 *
 * The promise is exactly-once per user inside 72h of sign-up, and it is kept by
 * the database (`updateMany where activatedAt: null`) rather than by the caller,
 * so this suite drives both turns and the concurrent pair through it. `fetch`
 * is stubbed at the boundary — nothing leaves the test.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test'

const SIGNED_UP_AT = new Date('2026-11-20T10:00:00.000Z')
const HOUR = 60 * 60 * 1000

// Every call passes its own `now`, but pin the clock anyway so the seed cannot
// drift away from the timeline the assertions describe.
beforeAll(() => setSystemTime(new Date(SIGNED_UP_AT.getTime() + HOUR)))
afterAll(() => setSystemTime())

let userRow: { email: string | null; createdAt: Date } | null
let attributionRow: {
  fbc: string | null
  fbp: string | null
  fbclid: string | null
  country: string | null
  adConsent: boolean | null
  activatedAt: Date | null
} | null

const findUser = mock(async () => userRow)
const findAttribution = mock(async () => attributionRow)
/** The conditional claim: wins only while `activatedAt` is still null. */
const claim = mock(async () => {
  if (!attributionRow || attributionRow.activatedAt) return { count: 0 }
  attributionRow.activatedAt = new Date()
  return { count: 1 }
})

mock.module('../prisma', () => ({
  prisma: {
    user: { findUnique: findUser },
    signupAttribution: { findUnique: findAttribution, updateMany: claim },
  },
}))

const { reportActivatedConversion, ACTIVATION_WINDOW_MS } = await import('../activated-event')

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
    activatedAt: null,
  }
  findUser.mockClear()
  findAttribution.mockClear()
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

describe('reportActivatedConversion', () => {
  test('sends one Activated on the first turn, keyed on the user', async () => {
    const now = SIGNED_UP_AT.getTime() + 5 * 60 * 1000
    expect(await reportActivatedConversion({ userId: 'user-1', now })).toBe(true)
    await settle()

    expect(sent).toHaveLength(1)
    const event = sent[0].data[0]
    expect(event.event_name).toBe('Activated')
    expect(event.event_id).toBe('activated_user-1')
    // Same user_data CompleteRegistration carries, including the click id.
    expect(event.user_data.em).toHaveLength(1)
    expect(event.user_data.external_id).toHaveLength(1)
    expect(event.user_data.fbc).toBe('fb.1.1.click')
    expect(event.user_data.fbp).toBe('fb.1.1.browser')
  })

  test('carries the page the typed message came from', async () => {
    const now = SIGNED_UP_AT.getTime() + 5 * 60 * 1000
    expect(
      await reportActivatedConversion({
        userId: 'user-1',
        now,
        sourceUrl: 'https://studio.shogo.ai/agent',
      }),
    ).toBe(true)
    await settle()

    expect(sent[0].data[0].event_source_url).toBe('https://studio.shogo.ai/agent')
  })

  test('a second turn sends nothing: the claim is gone', async () => {
    const now = SIGNED_UP_AT.getTime() + 5 * 60 * 1000
    expect(await reportActivatedConversion({ userId: 'user-1', now })).toBe(true)
    expect(await reportActivatedConversion({ userId: 'user-1', now: now + 1000 })).toBe(false)
    await settle()

    expect(sent).toHaveLength(1)
  })

  test('two turns racing each other produce one event, not two', async () => {
    const now = SIGNED_UP_AT.getTime() + 5 * 60 * 1000
    const results = await Promise.all([
      reportActivatedConversion({ userId: 'user-1', now }),
      reportActivatedConversion({ userId: 'user-1', now }),
    ])
    await settle()

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(sent).toHaveLength(1)
  })

  test('a first turn after the 72h window sends nothing', async () => {
    const now = SIGNED_UP_AT.getTime() + ACTIVATION_WINDOW_MS + HOUR
    expect(await reportActivatedConversion({ userId: 'user-1', now })).toBe(false)
    expect(claim).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })

  test('a first turn just inside the window still counts', async () => {
    const now = SIGNED_UP_AT.getTime() + ACTIVATION_WINDOW_MS - 1000
    expect(await reportActivatedConversion({ userId: 'user-1', now })).toBe(true)
  })

  test('an EEA visitor who declined sends nothing and keeps the marker free', async () => {
    attributionRow = { ...attributionRow!, country: 'DE', adConsent: false }
    expect(await reportActivatedConversion({ userId: 'user-1', now: SIGNED_UP_AT.getTime() + HOUR })).toBe(false)
    expect(attributionRow!.activatedAt).toBeNull()
    expect(sent).toHaveLength(0)
  })

  test('an EEA visitor who accepted counts', async () => {
    attributionRow = { ...attributionRow!, country: 'DE', adConsent: true }
    expect(await reportActivatedConversion({ userId: 'user-1', now: SIGNED_UP_AT.getTime() + HOUR })).toBe(true)
  })

  test('no attribution row means nowhere to claim, so nothing is sent', async () => {
    attributionRow = null
    expect(await reportActivatedConversion({ userId: 'user-1', now: SIGNED_UP_AT.getTime() + HOUR })).toBe(false)
    expect(sent).toHaveLength(0)
  })

  test('with no CAPI credentials there is no request at all', async () => {
    delete process.env.META_CAPI_ACCESS_TOKEN
    expect(await reportActivatedConversion({ userId: 'user-1', now: SIGNED_UP_AT.getTime() + HOUR })).toBe(false)
    expect(findUser).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })
})
