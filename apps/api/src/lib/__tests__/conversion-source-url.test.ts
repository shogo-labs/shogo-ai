// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `event_source_url` for the server-side conversions (SHO-708).
 *
 * Meta wants the page that produced a website event, and only the app's own
 * pages are worth attaching a conversion to: a `Referer` that names somebody
 * else's site (an ad network, a chat client) would tell Meta a stranger's page
 * produced the sign-up.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { resolveConversionSourceUrl } from '../conversion-source-url'

const ORIGIN = 'https://studio.shogo.ai'

describe('resolveConversionSourceUrl', () => {
  beforeEach(() => {
    process.env.FRONTEND_URL = ORIGIN
    delete process.env.SHOGO_PUBLIC_API_URL
  })

  afterEach(() => {
    delete process.env.FRONTEND_URL
    delete process.env.SHOGO_PUBLIC_API_URL
  })

  test('takes the body pageUrl, stripped of query and hash', () => {
    expect(
      resolveConversionSourceUrl({
        pageUrl: 'https://studio.shogo.ai/projects/abc/chat?token=secret#thread',
        referer: 'https://studio.shogo.ai/ignored',
      }),
    ).toBe('https://studio.shogo.ai/projects/abc/chat')
  })

  test('falls back to the Referer when the body had none', () => {
    expect(resolveConversionSourceUrl({ referer: `${ORIGIN}/agent?chatSessionId=x` })).toBe(
      `${ORIGIN}/agent`,
    )
  })

  test('falls back to FRONTEND_URL/ when neither was sent', () => {
    expect(resolveConversionSourceUrl({})).toBe(`${ORIGIN}/`)
    // An empty pageUrl is "none", not an empty URL.
    expect(resolveConversionSourceUrl({ pageUrl: '', referer: null })).toBe(`${ORIGIN}/`)
  })

  test('an off-origin pageUrl is never sent, and the Referer still may be', () => {
    expect(resolveConversionSourceUrl({ pageUrl: 'https://evil.example/x' })).toBe(`${ORIGIN}/`)
    expect(
      resolveConversionSourceUrl({
        pageUrl: 'https://evil.example/x',
        referer: `${ORIGIN}/pricing`,
      }),
    ).toBe(`${ORIGIN}/pricing`)
  })

  test('a javascript: or data: URL never reaches Meta', () => {
    expect(resolveConversionSourceUrl({ pageUrl: 'javascript:alert(1)' })).toBe(`${ORIGIN}/`)
    expect(resolveConversionSourceUrl({ pageUrl: 'data:text/html,<h1>x</h1>' })).toBe(`${ORIGIN}/`)
    expect(resolveConversionSourceUrl({ referer: 'javascript:void(0)' })).toBe(`${ORIGIN}/`)
  })

  test('a non-string pageUrl is ignored rather than coerced', () => {
    expect(resolveConversionSourceUrl({ pageUrl: { href: `${ORIGIN}/x` } })).toBe(`${ORIGIN}/`)
    expect(resolveConversionSourceUrl({ pageUrl: 42 })).toBe(`${ORIGIN}/`)
  })

  test('trailing slashes and a path on FRONTEND_URL still give one origin', () => {
    process.env.FRONTEND_URL = 'https://studio.shogo.ai/'
    expect(resolveConversionSourceUrl({ pageUrl: `${ORIGIN}/agent` })).toBe(`${ORIGIN}/agent`)
  })

  test('no configured origin means no event_source_url at all', () => {
    delete process.env.FRONTEND_URL
    expect(resolveConversionSourceUrl({ pageUrl: `${ORIGIN}/agent` })).toBeNull()
  })

  test('SHOGO_PUBLIC_API_URL stands in when FRONTEND_URL is unset', () => {
    delete process.env.FRONTEND_URL
    process.env.SHOGO_PUBLIC_API_URL = ORIGIN
    expect(resolveConversionSourceUrl({})).toBe(`${ORIGIN}/`)
  })
})
