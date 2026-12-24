// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The signup-time attribution row (SHO-258 §7).
 *
 * `signup_attributions` held 14 rows, all from March, because the client-side
 * flush reads UTMs from the wrong origin. The row is written by the server now,
 * from the cookies on the signup POST — including when there are none, because
 * a `direct` row is itself the number we were missing.
 */
import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test'

const upsert = mock(() => Promise.resolve({ id: 'attr-1' }))
const findUnique = mock((): Promise<any> => Promise.resolve(null))
const updateMany = mock((): Promise<any> => Promise.resolve({ count: 0 }))
const create = mock((): Promise<any> => Promise.resolve({ id: 'attr-new' }))

mock.module('../prisma', () => ({
  prisma: { signupAttribution: { upsert, findUnique, updateMany, create } },
}))

const {
  parseUtmCookie,
  attributionFromCookieHeader,
  funnelAttributionFromCookieHeader,
  recordSignupAttribution,
  checkoutAttributionMetadata,
  recordFunnelClaim,
} = await import('../signup-attribution')

beforeEach(() => {
  upsert.mockClear()
  findUnique.mockClear()
  findUnique.mockImplementation(() => Promise.resolve(null))
  updateMany.mockClear()
  updateMany.mockImplementation(() => Promise.resolve({ count: 0 }))
  create.mockClear()
  create.mockImplementation(() => Promise.resolve({ id: 'attr-new' }))
})

describe('parseUtmCookie', () => {
  test('reads the JSON blob the marketing site sets', () => {
    expect(
      parseUtmCookie(
        JSON.stringify({ utmSource: 'sho258', utmMedium: 'email', landingPage: '/pricing' }),
      ),
    ).toEqual({
      utmSource: 'sho258',
      utmMedium: 'email',
      utmCampaign: null,
      utmId: null,
      utmContent: null,
      utmTerm: null,
      referrer: null,
      landingPage: '/pricing',
      fbclid: null,
      gclid: null,
      fbc: null,
      fbp: null,
      phDid: null,
    })
  })

  test('accepts snake_case keys and a plain query string', () => {
    expect(parseUtmCookie('utm_source=newsletter&utm_medium=email').utmSource).toBe('newsletter')
    expect(parseUtmCookie(JSON.stringify({ utm_source: 'x' })).utmSource).toBe('x')
  })

  test('reads the click ids and the website PostHog id, in either key style (SHO-611)', () => {
    const camel = parseUtmCookie(
      JSON.stringify({ utmSource: 'meta', fbclid: 'IwAR1', gclid: 'Cj0K', phDid: 'ph_abc' }),
    )
    expect(camel.fbclid).toBe('IwAR1')
    expect(camel.gclid).toBe('Cj0K')
    expect(camel.phDid).toBe('ph_abc')

    const snake = parseUtmCookie(
      JSON.stringify({ utm_source: 'meta', fbclid: 'IwAR2', gclid: 'Cj0L', ph_did: 'ph_def' }),
    )
    expect(snake.fbclid).toBe('IwAR2')
    expect(snake.gclid).toBe('Cj0L')
    expect(snake.phDid).toBe('ph_def')

    const query = parseUtmCookie('utm_source=meta&fbclid=IwAR3&gclid=Cj0M&ph_did=ph_ghi')
    expect(query.fbclid).toBe('IwAR3')
    expect(query.gclid).toBe('Cj0M')
    expect(query.phDid).toBe('ph_ghi')
  })

  test('an unparseable cookie is "no UTMs", never an error', () => {
    expect(parseUtmCookie('{not json')).toEqual({})
    expect(parseUtmCookie(null)).toEqual({})
  })
})

describe('attributionFromCookieHeader', () => {
  test('picks the UTM cookie out of a busy cookie header', () => {
    const header = [
      'theme=dark',
      `__shogo_utm=${encodeURIComponent(JSON.stringify({ utmSource: 'sho258', utmMedium: 'email' }))}`,
      'better-auth.session=abc',
    ].join('; ')
    expect(attributionFromCookieHeader(header).utmSource).toBe('sho258')
  })

  test('no cookie header means no attribution to read', () => {
    expect(attributionFromCookieHeader(undefined)).toEqual({})
  })

  test('picks up Meta\u2019s own _fbc/_fbp cookies, and prefers them over a derived fbc', () => {
    const header = [
      `__shogo_utm=${encodeURIComponent(JSON.stringify({ fbclid: 'IwARcookie' }))}`,
      '_fbc=fb.1.1690000000000.pixel',
      '_fbp=fb.1.1690000000000.browser',
    ].join('; ')
    const attribution = attributionFromCookieHeader(header)
    expect(attribution.fbclid).toBe('IwARcookie')
    expect(attribution.fbc).toBe('fb.1.1690000000000.pixel')
    expect(attribution.fbp).toBe('fb.1.1690000000000.browser')
  })

  test('a URL-encoded JSON cookie survives the trip, click ids and all', () => {
    const header = `__shogo_utm=${encodeURIComponent(
      JSON.stringify({
        utmSource: 'meta',
        utmMedium: 'paid',
        fbclid: 'IwAR7',
        gclid: 'Cj0K7',
        phDid: 'ph_7',
        landingPage: '/pricing?utm_source=meta',
      }),
    )}`
    const attribution = attributionFromCookieHeader(header)
    expect(attribution).toMatchObject({
      utmSource: 'meta',
      utmMedium: 'paid',
      fbclid: 'IwAR7',
      gclid: 'Cj0K7',
      phDid: 'ph_7',
      landingPage: '/pricing?utm_source=meta',
    })
  })
})

describe('funnelAttributionFromCookieHeader', () => {
  const runId = 'cmx1234567890abcdefghijkl'

  test('reads the exact funnel claim independently from global UTM attribution', () => {
    const header = [
      `__shogo_utm=${encodeURIComponent(JSON.stringify({ phDid: 'earlier_marketing_visit' }))}`,
      `__shogo_funnel_attribution=${encodeURIComponent(JSON.stringify({ funnel: 'B', runId, phDid: 'ph_funnel' }))}`,
    ].join('; ')
    expect(funnelAttributionFromCookieHeader(header)).toEqual({ funnel: 'B', runId, phDid: 'ph_funnel' })
  })

  test('rejects malformed funnel cookies', () => {
    expect(funnelAttributionFromCookieHeader('__shogo_funnel_attribution=%7Bbad')).toBeNull()
    expect(funnelAttributionFromCookieHeader(null)).toBeNull()
  })
})

describe('recordSignupAttribution', () => {
  test('writes a row with the derived tag for a UTM signup', async () => {
    const tag = await recordSignupAttribution({
      userId: 'user-1',
      cookieHeader: `__shogo_utm=${encodeURIComponent(
        JSON.stringify({ utmSource: 'sho258' }),
      )}`,
      method: 'social',
    })

    expect(tag).toBe('sho258')
    const call = upsert.mock.calls[0]![0] as any
    expect(call.where).toEqual({ userId: 'user-1' })
    expect(call.create.utmSource).toBe('sho258')
    expect(call.create.signupMethod).toBe('social')
    expect(call.create.sourceTag).toBe('sho258')
    // The row is created once and never rewritten on a replay.
    expect(call.update).toEqual({})
  })

  test('a signup with no cookies still writes a row, tagged direct', async () => {
    const tag = await recordSignupAttribution({ userId: 'user-2', cookieHeader: '', method: 'credential' })

    expect(tag).toBe('direct')
    const call = upsert.mock.calls[0]![0] as any
    expect(call.create.sourceTag).toBe('direct')
    expect(call.create.utmSource).toBeNull()
  })

  test('a database failure is swallowed — attribution can never fail a signup', async () => {
    upsert.mockImplementationOnce(() => Promise.reject(new Error('db down')))
    await expect(
      recordSignupAttribution({ userId: 'user-3', cookieHeader: '', method: 'credential' }),
    ).resolves.toBeNull()
  })

  test('stores the click ids, Meta\u2019s cookies and the website\u2019s PostHog id (SHO-611, AC4)', async () => {
    const header = [
      `__shogo_utm=${encodeURIComponent(
        JSON.stringify({
          utmSource: 'meta',
          utmMedium: 'paid',
          fbclid: 'IwAR4',
          gclid: 'Cj0K4',
          phDid: 'ph_did_4',
          referrer: 'https://www.facebook.com/',
          landingPage: '/pricing?utm_source=meta',
        }),
      )}`,
      '_fbc=fb.1.1690000000000.pixel',
      '_fbp=fb.1.1690000000000.browser',
    ].join('; ')

    for (const method of ['credential', 'social']) {
      upsert.mockClear()
      await recordSignupAttribution({
        userId: `user-${method}`,
        cookieHeader: header,
        method,
        email: 'ada@example.com',
      })
      const call = upsert.mock.calls[0]![0] as any
      expect(call.create).toMatchObject({
        fbclid: 'IwAR4',
        gclid: 'Cj0K4',
        fbc: 'fb.1.1690000000000.pixel',
        fbp: 'fb.1.1690000000000.browser',
        posthogDistinctId: 'ph_did_4',
        utmSource: 'meta',
        referrer: 'https://www.facebook.com/',
        landingPage: '/pricing?utm_source=meta',
        signupMethod: method,
      })
    }
  })
})

/**
 * Cometly (SHO-441): the same hook reports the sign-up, gated on the token
 * cookie the web sign-in page writes before the Google round trip. `fetch` is
 * stubbed, so no event ever leaves the test.
 */
describe('recordSignupAttribution → Cometly', () => {
  const realFetch = globalThis.fetch
  let cometCalls: Array<{ url: string; body: any }> = []

  beforeEach(() => {
    cometCalls = []
    process.env.COMETLY_API_KEY = 'test-key'
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      cometCalls.push({ url, body: JSON.parse(String(init.body)) })
      return new Response('{}', { status: 202 })
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    delete process.env.COMETLY_API_KEY
  })

  const cometCookie = `theme=dark; __shogo_comet_token=${encodeURIComponent('tok_abc')}`

  test('a new Google account sends exactly one sign_up, keyed by the user id', async () => {
    await recordSignupAttribution({
      userId: 'user-9',
      cookieHeader: cometCookie,
      method: 'social',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    })

    expect(cometCalls).toHaveLength(1)
    expect(cometCalls[0]!.url).toBe('https://app.cometly.com/public-api/v1/events/track')
    expect(cometCalls[0]!.body).toEqual({
      event_name: 'sign_up',
      email: 'ada@example.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      comet_token: 'tok_abc',
      idempotency_key: 'signup_user-9',
    })
  })

  test('no token cookie (pixel blocked, or a native sign-in) still reports the sign-up, without the token', async () => {
    await recordSignupAttribution({
      userId: 'user-10',
      cookieHeader: 'theme=dark',
      method: 'social',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    })

    // SHO-611 widened this from social-only + token to every sign-up: the token
    // is optional, the email is what Cometly keys the account on.
    expect(cometCalls).toHaveLength(1)
    expect(cometCalls[0]!.body).toEqual({
      event_name: 'sign_up',
      email: 'ada@example.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      idempotency_key: 'signup_user-10',
    })
  })

  test('an email/password sign-up reports sign_up too (SHO-611)', async () => {
    await recordSignupAttribution({
      userId: 'user-11',
      cookieHeader: cometCookie,
      method: 'credential',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    })

    expect(cometCalls).toHaveLength(1)
    expect(cometCalls[0]!.body).toEqual({
      event_name: 'sign_up',
      email: 'ada@example.com',
      first_name: 'Ada',
      last_name: 'Lovelace',
      comet_token: 'tok_abc',
      idempotency_key: 'signup_user-11',
    })
  })

  test('an account with no email sends nothing', async () => {
    await recordSignupAttribution({
      userId: 'user-12',
      cookieHeader: cometCookie,
      method: 'social',
      name: 'Ada Lovelace',
    })

    expect(cometCalls).toHaveLength(0)
  })

  test('with COMETLY_API_KEY unset a social sign-up still writes its row and sends nothing', async () => {
    delete process.env.COMETLY_API_KEY

    const tag = await recordSignupAttribution({
      userId: 'user-13',
      cookieHeader: cometCookie,
      method: 'social',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    })

    expect(tag).toBe('direct')
    expect(upsert).toHaveBeenCalledTimes(1)
    expect(cometCalls).toHaveLength(0)
  })
})

/**
 * Meta Conversions API (SHO-611, AC2): one CompleteRegistration per sign-up,
 * carrying the same `signup_<userId>` id the browser pixel sends so Meta
 * dedupes them. `fetch` is stubbed — nothing leaves the test.
 */
describe('recordSignupAttribution → Meta CAPI', () => {
  const realFetch = globalThis.fetch
  let metaCalls: Array<{ url: string; body: any }> = []

  beforeEach(() => {
    upsert.mockClear()
    metaCalls = []
    process.env.META_CAPI_ACCESS_TOKEN = 'test-token'
    process.env.FB_PIXEL_ID = 'pixel-test'
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      metaCalls.push({ url, body: JSON.parse(String(init.body)) })
      return new Response('{"events_received":1}', { status: 200 })
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    delete process.env.META_CAPI_ACCESS_TOKEN
    delete process.env.FB_PIXEL_ID
    delete process.env.META_CAPI_TEST_EVENT_CODE
    delete process.env.COMETLY_API_KEY
  })

  const cookieHeader = [
    `__shogo_utm=${encodeURIComponent(
      JSON.stringify({ utmSource: 'meta', fbclid: 'IwARsig', landingPage: '/pricing' }),
    )}`,
    '_fbp=fb.1.1690000000000.browser',
  ].join('; ')

  for (const method of ['credential', 'social']) {
    test(`${method} sign-up builds exactly one CompleteRegistration keyed signup_<userId>`, async () => {
      await recordSignupAttribution({
        userId: `user-${method}`,
        cookieHeader,
        method,
        email: 'Ada@Example.com',
        name: 'Ada Lovelace',
        clientIp: '203.0.113.9',
        userAgent: 'Mozilla/5.0',
      })

      expect(metaCalls).toHaveLength(1)
      expect(metaCalls[0]!.url).toBe('https://graph.facebook.com/v27.0/pixel-test/events')
      const data = metaCalls[0]!.body.data
      expect(data).toHaveLength(1)
      expect(data[0].event_name).toBe('CompleteRegistration')
      expect(data[0].event_id).toBe(`signup_user-${method}`)
      expect(data[0].action_source).toBe('website')
      // Hashed, never the raw values.
      expect(data[0].user_data.em).toHaveLength(1)
      expect(data[0].user_data.em[0]).toMatch(/^[a-f0-9]{64}$/)
      expect(data[0].user_data.external_id[0]).toMatch(/^[a-f0-9]{64}$/)
      expect(data[0].user_data.fbp).toBe('fb.1.1690000000000.browser')
      expect(data[0].user_data.fbc).toMatch(/^fb\.1\.\d+\.IwARsig$/)
      expect(data[0].user_data.client_ip_address).toBe('203.0.113.9')
    })
  }

  test('reports to Cometly as well, for both methods', async () => {
    process.env.COMETLY_API_KEY = 'comet-key'

    await recordSignupAttribution({
      userId: 'user-both',
      cookieHeader,
      method: 'credential',
      email: 'ada@example.com',
    })

    const urls = metaCalls.map((c) => c.url)
    expect(urls.some((u) => u.startsWith('https://graph.facebook.com/'))).toBe(true)
    expect(urls.some((u) => u.startsWith('https://app.cometly.com/'))).toBe(true)
  })

  test('with no token nothing is sent and nothing is logged (AC6)', async () => {
    delete process.env.META_CAPI_ACCESS_TOKEN
    delete process.env.COMETLY_API_KEY
    const warnings: string[] = []
    const realWarn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')) }
    try {
      const tag = await recordSignupAttribution({
        userId: 'user-quiet',
        cookieHeader,
        method: 'credential',
        email: 'ada@example.com',
      })
      expect(tag).toBe('meta')
      expect(metaCalls).toHaveLength(0)
      expect(warnings).toHaveLength(0)
      expect(upsert).toHaveBeenCalledTimes(1)
    } finally {
      console.warn = realWarn
    }
  })
})

/**
 * Ad consent (SHO-635): the CompleteRegistration send is skipped for an
 * EEA/UK/CH visitor who has not accepted, and the row records both facts so
 * every later conversion applies the same rule.
 */
describe('recordSignupAttribution → Meta consent gate (SHO-635)', () => {
  const realFetch = globalThis.fetch
  let metaCalls: Array<{ url: string; body: any }> = []
  /** The CAPI send is fire-and-forget, so let its microtasks land. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  beforeEach(() => {
    metaCalls = []
    process.env.META_CAPI_ACCESS_TOKEN = 'test-token'
    process.env.FB_PIXEL_ID = '1234567890'
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      metaCalls.push({ url: String(url), body: JSON.parse(String(init.body)) })
      return new Response('{"events_received":1}', { status: 200 })
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    delete process.env.META_CAPI_ACCESS_TOKEN
    delete process.env.FB_PIXEL_ID
  })

  test('a German signup with no answer stores the country and sends nothing', async () => {
    const tag = await recordSignupAttribution({
      userId: 'user-de-1',
      cookieHeader: '',
      method: 'credential',
      email: 'ada@example.com',
      clientCountry: 'de',
    })
    await settle()

    expect(tag).toBe('direct')
    const call = upsert.mock.calls[0]![0] as any
    expect(call.create.country).toBe('DE')
    expect(call.create.adConsent).toBeNull()
    expect(metaCalls).toHaveLength(0)
  })

  test('a German signup that accepted the banner sends one CompleteRegistration', async () => {
    await recordSignupAttribution({
      userId: 'user-de-2',
      cookieHeader: '__shogo_ad_consent=granted',
      method: 'credential',
      email: 'ada@example.com',
      clientCountry: 'DE',
    })
    await settle()

    const call = upsert.mock.calls[0]![0] as any
    expect(call.create).toMatchObject({ country: 'DE', adConsent: true })
    expect(metaCalls).toHaveLength(1)
    const events = metaCalls[0]!.body.data
    expect(events.map((event: any) => event.event_name)).toEqual(['CompleteRegistration'])
    expect(events[0].event_id).toBe('signup_user-de-2')
  })

  test('a declined German signup is recorded as declined and sends nothing', async () => {
    await recordSignupAttribution({
      userId: 'user-de-3',
      cookieHeader: '__shogo_ad_consent=denied',
      method: 'credential',
      email: 'ada@example.com',
      clientCountry: 'DE',
    })
    await settle()

    const call = upsert.mock.calls[0]![0] as any
    expect(call.create.adConsent).toBe(false)
    expect(metaCalls).toHaveLength(0)
  })

  test('a US signup is unaffected: one event, with or without an answer', async () => {
    await recordSignupAttribution({
      userId: 'user-us-1',
      cookieHeader: '',
      method: 'credential',
      email: 'ada@example.com',
      clientCountry: 'US',
    })
    await settle()

    expect(metaCalls).toHaveLength(1)
    const call = upsert.mock.calls[0]![0] as any
    expect(call.create).toMatchObject({ country: 'US', adConsent: null })
  })

  test('with no country at all (local dev, a header-less proxy) nothing is gated', async () => {
    await recordSignupAttribution({
      userId: 'user-none-1',
      cookieHeader: '',
      method: 'credential',
      email: 'ada@example.com',
    })
    await settle()

    expect(metaCalls).toHaveLength(1)
  })
})

/**
 * The funnel letter (SHO-683). It is written once, at sign-up, onto the row
 * that is never cleared, and read back for every Stripe checkout.
 */
describe('recordSignupAttribution → sign-up intent tag', () => {
  const intentCookie = (intent: string) =>
    `__shogo_intent=${encodeURIComponent(JSON.stringify({ intent }))}`

  test('a funnel sign-up stores its intent tag on the row', async () => {
    await recordSignupAttribution({
      userId: 'user-funnel-b',
      cookieHeader: `theme=dark; ${intentCookie('funnel_b')}`,
      method: 'credential',
    })

    const call = upsert.mock.calls[0]![0] as any
    expect(call.create.signupIntentTag).toBe('funnel_b')
  })

  test('an intent cookie without a tag, or a malformed one, stores null and still writes the row', async () => {
    const headers = [
      `__shogo_intent=${encodeURIComponent(JSON.stringify({ plan: 'business' }))}`,
      '__shogo_intent={not json',
      '__shogo_intent=',
      '',
    ]
    for (const [index, cookieHeader] of headers.entries()) {
      upsert.mockClear()
      await recordSignupAttribution({ userId: `user-no-tag-${index}`, cookieHeader, method: 'credential' })
      const call = upsert.mock.calls[0]![0] as any
      expect(call.create.signupIntentTag).toBeNull()
      expect(call.create.sourceTag).toBe('direct')
    }
  })

  test('the sanitized tag is what is stored, never the raw cookie text', async () => {
    await recordSignupAttribution({
      userId: 'user-funnel-dirty',
      cookieHeader: intentCookie('funnel-a/$weird value'),
      method: 'credential',
    })

    const call = upsert.mock.calls[0]![0] as any
    expect(call.create.signupIntentTag).toBe('funnel-aweirdvalue')
  })

  test('a Google sign-up (the OAuth callback) stores the tag too', async () => {
    await recordSignupAttribution({
      userId: 'user-funnel-c',
      cookieHeader: intentCookie('funnel_c'),
      method: 'social',
    })

    const call = upsert.mock.calls[0]![0] as any
    expect(call.create.signupIntentTag).toBe('funnel_c')
  })
})

describe('checkoutAttributionMetadata', () => {
  const row = {
    signupIntentTag: 'funnel_b',
    posthogDistinctId: 'ph_did_1',
    utmSource: 'meta',
    utmCampaign: 'fun-b',
    utmContent: 'adstudio_static_04',
    utmTerm: 'visual',
    sourceTag: 'facebook-ads',
  }

  test('returns the funnel letter, the raw tag and the join keys', async () => {
    findUnique.mockImplementation(() => Promise.resolve(row))

    expect(await checkoutAttributionMetadata('user-1')).toEqual({
      intentTag: 'funnel_b',
      funnel: 'B',
      phDid: 'ph_did_1',
      utmSource: 'meta',
      utmCampaign: 'fun-b',
      utmContent: 'adstudio_static_04',
      utmTerm: 'visual',
      sourceTag: 'facebook-ads',
    })
    expect((findUnique.mock.calls[0]![0] as any).where).toEqual({ userId: 'user-1' })
    expect((findUnique.mock.calls[0]![0] as any).select.utmContent).toBe(true)
    expect((findUnique.mock.calls[0]![0] as any).select.utmTerm).toBe(true)
  })

  test('a tag that is not a funnel has no `funnel` key', async () => {
    findUnique.mockImplementation(() =>
      Promise.resolve({ signupIntentTag: 'hero_prompt', posthogDistinctId: null, utmSource: null, utmCampaign: null, sourceTag: 'direct' }),
    )

    expect(await checkoutAttributionMetadata('user-2')).toEqual({
      intentTag: 'hero_prompt',
      sourceTag: 'direct',
    })
  })

  test('a bare `funnel_` is a tag, not a funnel letter', async () => {
    findUnique.mockImplementation(() =>
      Promise.resolve({ signupIntentTag: 'funnel_', posthogDistinctId: null, utmSource: null, utmCampaign: null, sourceTag: null }),
    )

    expect(await checkoutAttributionMetadata('user-3')).toEqual({ intentTag: 'funnel_' })
  })

  test('values are clipped to Stripe\'s 500-character limit', async () => {
    findUnique.mockImplementation(() =>
      Promise.resolve({ signupIntentTag: `funnel_${'a'.repeat(600)}`, posthogDistinctId: null, utmSource: null, utmCampaign: null, sourceTag: null }),
    )

    const out = await checkoutAttributionMetadata('user-4')
    expect(out.funnel).toHaveLength(500)
    expect(out.intentTag).toHaveLength(500)
  })

  test('no user, no row, or a failed read is {}, never a throw', async () => {
    expect(await checkoutAttributionMetadata(undefined)).toEqual({})
    expect(await checkoutAttributionMetadata(null)).toEqual({})
    expect(findUnique).not.toHaveBeenCalled()

    expect(await checkoutAttributionMetadata('user-5')).toEqual({})

    findUnique.mockImplementation(() => Promise.reject(new Error('db down')))
    expect(await checkoutAttributionMetadata('user-6')).toEqual({})
  })
})

describe('recordFunnelClaim', () => {
  const claim = { funnel: 'b', runId: 'cmx5tzhi100akohgl1bbtrhjc', phDid: 'ph_gp9ngeky7w' }
  const saved = { funnel: 'B', funnelRunId: 'cmx5tzhi100akohgl1bbtrhjc', funnelPhDid: 'ph_gp9ngeky7w' }

  test('credits an existing row that has no run yet', async () => {
    updateMany.mockImplementation(() => Promise.resolve({ count: 1 }))

    expect(await recordFunnelClaim('user-1', claim)).toBe('recorded')
    expect(updateMany.mock.calls[0]![0]).toEqual({ where: { userId: 'user-1', funnelRunId: null }, data: saved })
    expect(create).not.toHaveBeenCalled()
  })

  test('keeps the first claim when the row already names a run', async () => {
    findUnique.mockImplementation(() => Promise.resolve({ id: 'attr-1' }))

    expect(await recordFunnelClaim('user-2', claim)).toBe('kept')
    expect(create).not.toHaveBeenCalled()
  })

  test('creates the row for an account that predates attribution', async () => {
    expect(await recordFunnelClaim('user-3', { funnel: 'D', runId: 'cmx5tzk0l00apohgl1bxheffz' })).toBe('recorded')
    expect(create.mock.calls[0]![0]).toEqual({
      data: { userId: 'user-3', funnel: 'D', funnelRunId: 'cmx5tzk0l00apohgl1bxheffz', funnelPhDid: null },
    })
  })

  test('a sign-up write that wins the race keeps its row', async () => {
    create.mockImplementation(() => Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' })))
    expect(await recordFunnelClaim('user-4', claim)).toBe('kept')
  })

  test('other database errors are not swallowed', async () => {
    create.mockImplementation(() => Promise.reject(new Error('db down')))
    await expect(recordFunnelClaim('user-5', claim)).rejects.toThrow('db down')
  })

  test('an invalid claim writes nothing', async () => {
    for (const bad of [null, {}, { funnel: 'Z', runId: claim.runId }, { funnel: 'B', runId: 'not-a-cuid' }, { funnel: 'B' }]) {
      expect(await recordFunnelClaim('user-6', bad)).toBe('invalid')
    }
    expect(updateMany).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })
})

test('stores Meta utm_id as the canonical Stripe-ready campaign id', async () => {
  await recordSignupAttribution({
    userId: 'user-meta-campaign',
    cookieHeader: `__shogo_utm=${encodeURIComponent(JSON.stringify({
      utmSource: 'meta',
      utmCampaign: 'human-readable-name',
      utmId: '120252997779090481',
    }))}`,
    method: 'google',
  })
  const call = upsert.mock.calls[0]![0] as any
  expect(call.create.utmCampaign).toBe('120252997779090481')
})
