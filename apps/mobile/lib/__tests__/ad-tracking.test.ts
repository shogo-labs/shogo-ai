// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The pixel's consent gate (SHO-635, AC4 + AC5).
 *
 * The studio is one bundle for every region, so the gate has to be decided at
 * runtime from the visitor's edge country: a US visitor gets the pixel exactly
 * as before, an EEA/UK/CH visitor gets `consent: revoke`, no `fbevents.js` and
 * no `init` until they accept — and a sign-in attaches the person to the pixel
 * once, with their lowercased email and user id.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

const RN = await import('react-native')
mock.module('react-native', () => ({ ...RN, Platform: { ...RN.Platform, OS: 'web' } }))

// safe-storage caches the backend on first use, so give this suite its own
// in-memory store instead of leaking one test's writes into the next.
const storage = new Map<string, string>()
mock.module('../safe-storage', () => ({
  safeGetItem: (key: string) => storage.get(key) ?? null,
  safeSetItem: (key: string, value: string) => { storage.set(key, value) },
  safeRemoveItem: (key: string) => { storage.delete(key) },
  safeSessionGetItem: () => null,
  safeSessionSetItem: () => {},
  safeSessionRemoveItem: () => {},
}))

const { __resetAdTrackingForTest, acceptAdConsent, bootstrapAdTracking, declineAdConsent, initPixelAdvancedMatching } =
  await import('../ad-tracking')

const realFetch = globalThis.fetch
let region: { country: string | null; consentRequired: boolean } | null = null
let consentPosts: any[] = []
let fbqCalls: unknown[][] = []
let scripts: string[] = []
let appendChildSpy: any = null
const originalAppendChild = document.head.appendChild.bind(document.head)

function installDom() {
  fbqCalls = []
  scripts = []
  consentPosts = []
  storage.clear()
  window.localStorage.clear()
  // Clear any remembered answer/country from an earlier test.
  for (const part of document.cookie.split(';')) {
    const name = part.split('=')[0]?.trim()
    if (!name) continue
    document.cookie = `${name}=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT`
  }
  window.fbq = (...args: unknown[]) => { fbqCalls.push(args) }
  process.env.EXPO_PUBLIC_FB_PIXEL_ID = 'pixel-1'
  // Record the injected library instead of letting happy-dom fetch it.
  appendChildSpy = ((node: any) => {
    if (node?.tagName === 'SCRIPT') {
      scripts.push(String(node.src))
      return node
    }
    return originalAppendChild(node)
  }) as any
  document.head.appendChild = appendChildSpy
}

beforeEach(() => {
  installDom()
  region = { country: 'US', consentRequired: false }
  globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/api/analytics/region')) {
      if (!region) throw new Error('region unavailable')
      return new Response(JSON.stringify(region), { status: 200 })
    }
    if (String(url).endsWith('/api/analytics/ad-consent')) {
      consentPosts.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ ok: true, stored: false }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  __resetAdTrackingForTest()
})

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.EXPO_PUBLIC_FB_PIXEL_ID
  document.head.appendChild = originalAppendChild
  delete window.fbq
})

const initCalls = () => fbqCalls.filter((call) => call[0] === 'init')
const consentCalls = () => fbqCalls.filter((call) => call[0] === 'consent')

describe('bootstrapAdTracking', () => {
  test('a US visitor gets the pixel as before: grant, load, init, one PageView', async () => {
    await bootstrapAdTracking()

    expect(consentCalls().map((call) => call[1])).toEqual(['grant'])
    expect(initCalls()).toHaveLength(1)
    expect(initCalls()[0]![1]).toBe('pixel-1')
    expect(fbqCalls.filter((call) => call[1] === 'PageView')).toHaveLength(1)
    expect(scripts).toEqual(['https://connect.facebook.net/en_US/fbevents.js'])
  })

  test('a German visitor with no answer: revoked, no library, no PageView, banner', async () => {
    region = { country: 'DE', consentRequired: true }
    await bootstrapAdTracking()

    expect(consentCalls().map((call) => call[1])).toEqual(['revoke'])
    expect(initCalls()).toHaveLength(0)
    expect(fbqCalls.filter((call) => call[1] === 'PageView')).toHaveLength(0)
    // Nothing third-party is fetched before consent.
    expect(scripts).toHaveLength(0)
  })

  test('a British visitor who already declined is never asked again and stays off', async () => {
    region = { country: 'GB', consentRequired: true }
    document.cookie = '__shogo_ad_consent=denied; path=/'
    await bootstrapAdTracking()

    expect(initCalls()).toHaveLength(0)
    expect(scripts).toHaveLength(0)
  })

  test('a French visitor who already accepted starts the pixel without a banner', async () => {
    region = { country: 'FR', consentRequired: true }
    document.cookie = '__shogo_ad_consent=granted; path=/'
    await bootstrapAdTracking()

    expect(consentCalls().map((call) => call[1])).toEqual(['grant'])
    expect(initCalls()).toHaveLength(1)
  })

  test('accepting starts the pixel and tells the server', async () => {
    region = { country: 'DE', consentRequired: true }
    await bootstrapAdTracking()
    acceptAdConsent()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(consentCalls().map((call) => call[1])).toEqual(['revoke', 'grant'])
    expect(initCalls()).toHaveLength(1)
    expect(scripts).toEqual(['https://connect.facebook.net/en_US/fbevents.js'])
    // The answer is remembered for the sign-up POST too.
    expect(document.cookie).toContain('__shogo_ad_consent=granted')
    expect(consentPosts).toEqual([{ granted: true }])
  })

  test('declining keeps the pixel off and records the answer', async () => {
    region = { country: 'DE', consentRequired: true }
    await bootstrapAdTracking()
    declineAdConsent()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(initCalls()).toHaveLength(0)
    expect(scripts).toHaveLength(0)
    expect(document.cookie).toContain('__shogo_ad_consent=denied')
    expect(consentPosts).toEqual([{ granted: false }])
  })

  test('a failed region look-up fails closed: no remembered country means no pixel', async () => {
    region = null
    await bootstrapAdTracking()

    expect(initCalls()).toHaveLength(0)
    expect(scripts).toHaveLength(0)
  })

  test('every later call is a no-op, so a re-render never double-inits', async () => {
    await bootstrapAdTracking()
    await bootstrapAdTracking()
    expect(initCalls()).toHaveLength(1)
    expect(fbqCalls.filter((call) => call[1] === 'PageView')).toHaveLength(1)
  })
})

describe('initPixelAdvancedMatching', () => {
  test('after sign-in the pixel carries the lowercased email and the user id', async () => {
    await bootstrapAdTracking()
    initPixelAdvancedMatching({ email: ' Ada@Example.COM ', userId: 'user-1' })

    const calls = initCalls()
    expect(calls).toHaveLength(2)
    expect(calls[1]![1]).toBe('pixel-1')
    expect(calls[1]![2]).toEqual({ em: 'ada@example.com', external_id: 'user-1' })
    // Once per user: a re-render with the same person init nothing again.
    initPixelAdvancedMatching({ email: 'ada@example.com', userId: 'user-1' })
    expect(initCalls()).toHaveLength(2)
  })

  test('a consent-required visitor is not matched until they accept', async () => {
    region = { country: 'DE', consentRequired: true }
    await bootstrapAdTracking()
    initPixelAdvancedMatching({ email: 'ada@example.com', userId: 'user-1' })

    expect(initCalls()).toHaveLength(0)

    acceptAdConsent()
    const calls = initCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0]![2]).toEqual({ em: 'ada@example.com', external_id: 'user-1' })
  })
})
