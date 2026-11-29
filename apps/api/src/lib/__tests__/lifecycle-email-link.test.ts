// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The unsubscribe link must point at the host that actually proxies `/api/*`.
 *
 * Regression for SHO-615: `unsubscribeUrl()` derived its base URL from a private
 * copy of the frontend-url resolution whose last fallback was a hardcoded
 * `https://app.shogo.ai`. That host serves no `/api/*` at all, so a lifecycle
 * email built while APP_URL was unset carried a link that 404'd — and a dead
 * unsubscribe link is worse than none, because the person has no way to opt out.
 * `getFrontendUrl()` is the single source of truth for that host (see
 * `lib/cloud-urls.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

mock.module('../prisma', () => ({ prisma: {} }))

const { unsubscribeUrl } = await import('../lifecycle-email')

const KEYS = ['APP_URL', 'ALLOWED_ORIGINS', 'VITE_PORT'] as const
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  process.env.BETTER_AUTH_SECRET ||= 'lifecycle-email-link-test-secret'
  for (const key of KEYS) saved[key] = process.env[key]
  delete process.env.APP_URL
  delete process.env.ALLOWED_ORIGINS
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('unsubscribeUrl base host', () => {
  it('never falls back to app.shogo.ai, which serves no /api routes', () => {
    process.env.VITE_PORT = '4321'

    const url = new URL(unsubscribeUrl('user-1'))

    expect(url.host).toBe('localhost:4321')
    expect(url.pathname).toBe('/api/email/unsubscribe')
  })

  it('uses APP_URL when it is set, without a doubled slash', () => {
    process.env.APP_URL = 'https://studio.shogo.ai/'

    const url = new URL(unsubscribeUrl('user-2'))

    expect(url.origin).toBe('https://studio.shogo.ai')
    expect(url.pathname).toBe('/api/email/unsubscribe')
  })

  it('uses the first ALLOWED_ORIGINS entry when APP_URL is unset', () => {
    process.env.ALLOWED_ORIGINS = 'https://studio.shogo.ai, https://shogo.ai'

    expect(new URL(unsubscribeUrl('user-3')).origin).toBe('https://studio.shogo.ai')
  })

  it('carries the user id and a signature that verifies', async () => {
    process.env.APP_URL = 'https://studio.shogo.ai'
    const { verifyUnsubscribeToken } = await import('../lifecycle-email')

    const url = new URL(unsubscribeUrl('user-4'))

    expect(url.searchParams.get('u')).toBe('user-4')
    expect(verifyUnsubscribeToken('user-4', url.searchParams.get('t') ?? '')).toBe(true)
  })
})
