// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The marketing intent a sign-up link carries through auth (SHO-613, plus
 * SHO-614's cookie and template fold-in).
 *
 * An Instagram ad lands on `/sign-up?utm_source=ig&plan=basic&prompt=…`; the
 * tab redirect, the sign-in form and the OAuth round trip all rewrote that
 * URL. This proves the allow-list, first-touch-wins, the replay onto the
 * post-auth destination, and the two copies that survive a device switch.
 *
 * `Platform.OS` is a mutable object so the file also proves the capture is
 * web-only: the app runs on iOS/Android too, and those must never touch
 * `document` or read a stale storage entry.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

const platform = { OS: 'web' as string }
mock.module('react-native', () => ({ Platform: platform }))

const {
  SIGNUP_INTENT_COOKIE,
  SIGNUP_INTENT_KEYS,
  SIGNUP_INTENT_STORAGE_KEY,
  SIGNUP_INTENT_MAX_AGE_MS,
  PENDING_TEMPLATE_KEY,
  captureSignupIntent,
  clearSignupIntent,
  getSignupIntent,
  pickSignupIntent,
  readSignupIntent,
  setFreshOffer,
  takeFreshOffer,
  withSignupIntent,
} = await import('../signup-intent')

function goTo(pathAndQuery: string): void {
  window.history.replaceState({}, '', pathAndQuery)
}

function clearCookies(): void {
  for (const part of document.cookie.split(';')) {
    const name = part.split('=')[0]?.trim()
    if (name) document.cookie = `${name}=; Path=/; Max-Age=0`
  }
}

function intentCookie(): string | null {
  for (const part of document.cookie.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === SIGNUP_INTENT_COOKIE) return decodeURIComponent(rest.join('=')) || null
  }
  return null
}

beforeEach(() => {
  platform.OS = 'web'
  window.localStorage.clear()
  clearCookies()
  takeFreshOffer()
  goTo('/')
})

afterEach(() => {
  goTo('/')
})

describe('pickSignupIntent', () => {
  test('keeps only the allow-listed keys', () => {
    expect(
      pickSignupIntent({
        utm_source: 'ig',
        plan: 'pro',
        prompt: 'build me a site',
        secret: 'nope',
        email: 'a@b.com',
      }),
    ).toEqual({ utm_source: 'ig', plan: 'pro', prompt: 'build me a site' })
  })

  test('drops empty values and reads the first of a repeated parameter', () => {
    expect(pickSignupIntent({ plan: ['pro', 'team'], trial: '', utm_term: undefined })).toEqual({
      plan: 'pro',
    })
  })

  test('no params is an empty intent', () => {
    expect(pickSignupIntent(undefined)).toEqual({})
    expect(pickSignupIntent({})).toEqual({})
  })
})

describe('captureSignupIntent', () => {
  test('stores the hero link in localStorage and in the cookie, then strips it from the URL', () => {
    goTo('/sign-up?mode=signup&prompt=A+booking+page+for+my+salon&intent=hero_prompt&utm_source=x')

    const intent = captureSignupIntent()

    expect(intent).toEqual({ prompt: 'A booking page for my salon', intent: 'hero_prompt' })
    // The browser copy, stamped so it can expire.
    const stored = JSON.parse(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)!)
    expect(stored.prompt).toBe('A booking page for my salon')
    expect(typeof stored.capturedAt).toBe('number')
    // The server copy, for verifying on another device.
    expect(JSON.parse(intentCookie()!)).toEqual({
      prompt: 'A booking page for my salon',
      intent: 'hero_prompt',
    })
    // Params the other cards own survive; ours are consumed.
    expect(window.location.search).toBe('?mode=signup&utm_source=x')
  })

  test('keeps the old template slots working alongside the new intent', () => {
    goTo('/sign-up?template=invoice-generator&app_template=finance')
    captureSignupIntent()
    expect(window.localStorage.getItem(PENDING_TEMPLATE_KEY)).toBe('invoice-generator')
    expect(window.localStorage.getItem('pending_app_template')).toBe('finance')
    expect(getSignupIntent()).toMatchObject({ template: 'invoice-generator' })
  })

  test('reads a pricing link', () => {
    goTo('/sign-up?plan=business&trial=1')
    expect(captureSignupIntent()).toEqual({ plan: 'business', trial: true })
    expect(window.location.search).toBe('')
  })

  test('stores what the landing URL carried', () => {
    captureSignupIntent({ utm_source: 'ig', utm_campaign: 'launch', plan: 'pro' })
    expect(readSignupIntent()).toEqual({
      utm_source: 'ig',
      utm_campaign: 'launch',
      plan: 'pro',
    })
  })

  test('a campaign-only link is kept for replay but never sent to the server', () => {
    goTo('/sign-up?mode=signup&utm_campaign=launch')

    // Nothing onboarding could act on, so there is no typed intent...
    expect(captureSignupIntent()).toBeNull()
    expect(intentCookie()).toBeNull()
    // ...but the campaign still rides the post-auth redirect (SHO-613).
    expect(readSignupIntent()).toEqual({ utm_campaign: 'launch' })
  })

  test('first touch wins per key, and a later hop can add a missing one', () => {
    captureSignupIntent({ plan: 'pro' })
    captureSignupIntent({ plan: 'team', trial: '14' })
    expect(readSignupIntent()).toEqual({ plan: 'pro', trial: '14' })
  })

  test('a URL with no intent does not clear what an earlier one captured', () => {
    captureSignupIntent({ plan: 'pro' })
    captureSignupIntent({ next: '/auth/cli-link' })
    expect(readSignupIntent()).toEqual({ plan: 'pro' })
  })

  test('is idle on native', () => {
    platform.OS = 'ios'
    goTo('/sign-up?prompt=A+booking+page')
    expect(captureSignupIntent()).toBeNull()
    expect(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull()
  })
})

describe('getSignupIntent', () => {
  test('returns the captured intent for a week', () => {
    goTo('/?prompt=A+job+tracker+for+my+crew')
    const capturedAt = captureSignupIntent()
    expect(capturedAt).not.toBeNull()
    expect(getSignupIntent()).toMatchObject({ prompt: 'A job tracker for my crew' })
  })

  test('drops an entry older than the cookie', () => {
    goTo('/?prompt=A+job+tracker')
    captureSignupIntent()
    expect(getSignupIntent(Date.now() + SIGNUP_INTENT_MAX_AGE_MS + 1000)).toBeNull()
    expect(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull()
  })

  test('drops garbage instead of throwing', () => {
    window.localStorage.setItem(SIGNUP_INTENT_STORAGE_KEY, '{not json')
    expect(getSignupIntent()).toBeNull()
    expect(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull()
  })
})

describe('clearSignupIntent', () => {
  test('removes both copies once the first build has started', () => {
    goTo('/?prompt=A+client+intake+form')
    captureSignupIntent()
    clearSignupIntent()
    expect(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull()
    expect(intentCookie()).toBeNull()
    expect(readSignupIntent()).toEqual({})
  })

  /**
   * SHO-662: build-first onboarding sends the prompt but keeps the plan/trial,
   * so the trial can be offered when the first build finishes. The kept keys
   * survive in both copies; the prompt (already sent) does not.
   */
  test('keep narrows both copies to the named keys', () => {
    goTo('/?prompt=A+booking+page&plan=business&trial=1&utm_source=ig')
    captureSignupIntent()
    clearSignupIntent({ keep: ['plan', 'trial'] })
    expect(readSignupIntent()).toEqual({ plan: 'business', trial: '1' })
    expect(getSignupIntent()).toEqual({ plan: 'business', trial: true })
    expect(JSON.parse(intentCookie() ?? '{}')).toEqual({ plan: 'business', trial: true })
  })

  test('keep with nothing left to keep clears both copies', () => {
    goTo('/?prompt=A+booking+page')
    captureSignupIntent()
    clearSignupIntent({ keep: ['plan', 'trial'] })
    expect(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull()
    expect(intentCookie()).toBeNull()
  })
})

describe('withSignupIntent', () => {
  test('appends the intent to a bare path', () => {
    expect(withSignupIntent('/', { plan: 'pro', utm_source: 'ig' })).toBe(
      '/?plan=pro&utm_source=ig',
    )
  })

  test('appends with & when the path already has a query, and keeps the hash', () => {
    expect(withSignupIntent('/x?next=%2Fa#frag', { plan: 'pro' })).toBe(
      '/x?next=%2Fa&plan=pro#frag',
    )
  })

  test('encodes a prompt', () => {
    expect(withSignupIntent('/', { prompt: 'build me a site' })).toBe(
      '/?prompt=build%20me%20a%20site',
    )
  })

  test('an empty intent leaves the destination exactly as it was', () => {
    expect(withSignupIntent('/')).toBe('/')
    expect(withSignupIntent('/x?next=%2Fa')).toBe('/x?next=%2Fa')
  })

  test('defaults to the captured intent', () => {
    captureSignupIntent({ utm_source: 'fb' })
    expect(withSignupIntent('/')).toBe('/?utm_source=fb')
  })

  test('every allow-listed key is replayed', () => {
    const intent = Object.fromEntries(SIGNUP_INTENT_KEYS.map((key) => [key, `v-${key}`]))
    const replayed = withSignupIntent('/', intent)
    for (const key of SIGNUP_INTENT_KEYS) {
      expect(replayed).toContain(`${key}=v-${key}`)
    }
  })
})

/**
 * SHO-734: the fresh offer is the one *this link* carried, so the front door
 * can send an existing account to the offer checkout. A `offer` that only
 * sits in storage (kept by build-first onboarding) is never fresh.
 */
describe('fresh offer', () => {
  test('an offer in the URL is fresh, and is taken once', () => {
    goTo('/?offer=india_intro')
    captureSignupIntent()
    expect(takeFreshOffer()).toBe('india_intro')
    expect(takeFreshOffer()).toBeNull()
  })

  test('the dash spelling is normalised', () => {
    captureSignupIntent({ offer: 'india-intro' })
    expect(takeFreshOffer()).toBe('india_intro')
  })

  test('an unknown offer is not fresh and never validated into the intent', () => {
    goTo('/?offer=free_forever')
    captureSignupIntent()
    expect(takeFreshOffer()).toBeNull()
    // The raw map keeps whatever the link said; the typed view drops it.
    expect(getSignupIntent()?.offer).toBeUndefined()
  })

  test('a stored leftover offer is not fresh — only this load’s URL counts', () => {
    // First touch stores the offer (SHO-614)...
    captureSignupIntent({ offer: 'india_intro' })
    expect(takeFreshOffer()).toBe('india_intro')

    // ...and build-first onboarding keeps it in storage for the offer card.
    // A later visit that carries no offer must not treat it as one.
    captureSignupIntent({ plan: 'basic' })
    expect(takeFreshOffer()).toBeNull()
    expect(readSignupIntent().offer).toBe('india_intro')
  })

  test('a native deep link sets the fresh offer directly (no storage)', () => {
    platform.OS = 'android'
    setFreshOffer('india-intro')
    expect(takeFreshOffer()).toBe('india_intro')
    expect(takeFreshOffer()).toBeNull()
    expect(window.localStorage.getItem(SIGNUP_INTENT_STORAGE_KEY)).toBeNull()
  })

  test('a native deep link with an unknown offer sets nothing', () => {
    platform.OS = 'android'
    setFreshOffer('india_intro')
    setFreshOffer('free_forever')
    expect(takeFreshOffer()).toBeNull()
  })
})
