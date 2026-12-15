// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The first-session funnel events that were requested but never sent:
 * `return_visit`, `chat_message_sent` from every chat surface, and the
 * PostHog-only helper the preview / publish / milestone events go through.
 * PostHog is faked at `fetch`, Loops at its module.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test'

const loops: Array<{ userId: string; name: string; props: any }> = []
mock.module('../../services/loops.service', () => ({
  trackEvent: (userId: string, name: string, props: any) => {
    loops.push({ userId, name, props })
    return Promise.resolve()
  },
}))

const {
  ANALYTICS_EVENTS,
  createDailyOnce,
  daysSinceSignup,
  trackAnalyticsEvent,
  trackChatMessageEvent,
  trackReturnVisit,
} = await import('../product-events')

// Every assertion passes its own `now`; the clock is pinned so nothing can
// drift with the real date.
beforeAll(() => setSystemTime(new Date('2026-12-15T12:00:00Z')))
afterAll(() => setSystemTime())

const realFetch = globalThis.fetch
let captured: any[] = []
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  captured = []
  loops.length = 0
  process.env.POSTHOG_API_KEY = 'phc_test'
  globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
    captured.push(JSON.parse(String(init.body)))
    return new Response('{}', { status: 200 })
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.POSTHOG_API_KEY
})

describe('daysSinceSignup', () => {
  test('counts UTC calendar days, not 24h periods', () => {
    const signup = new Date('2026-12-10T23:30:00Z')
    expect(daysSinceSignup(signup, new Date('2026-12-10T23:59:00Z'))).toBe(0)
    expect(daysSinceSignup(signup, new Date('2026-12-11T00:05:00Z'))).toBe(1)
    expect(daysSinceSignup(signup, new Date('2026-12-17T12:00:00Z'))).toBe(7)
  })
})

describe('createDailyOnce', () => {
  test('passes a key once per UTC day', () => {
    const once = createDailyOnce()
    expect(once('a', new Date('2026-12-10T01:00:00Z'))).toBe(true)
    expect(once('a', new Date('2026-12-10T22:00:00Z'))).toBe(false)
    expect(once('b', new Date('2026-12-10T22:00:00Z'))).toBe(true)
    expect(once('a', new Date('2026-12-11T00:00:01Z'))).toBe(true)
  })
})

describe('trackReturnVisit', () => {
  const signup = new Date('2026-12-01T09:00:00Z')

  test('the sign-up day is not a return', async () => {
    expect(trackReturnVisit('rv-1', signup, new Date('2026-12-01T20:00:00Z'))).toBe(false)
    await settle()
    expect(captured).toHaveLength(0)
  })

  test('the first request of a later day sends one return_visit, then nothing that day', async () => {
    expect(trackReturnVisit('rv-2', signup, new Date('2026-12-03T08:00:00Z'))).toBe(true)
    expect(trackReturnVisit('rv-2', signup, new Date('2026-12-03T18:00:00Z'))).toBe(false)
    await settle()

    expect(captured).toHaveLength(1)
    expect(captured[0].event).toBe('return_visit')
    expect(captured[0].distinct_id).toBe('rv-2')
    expect(captured[0].properties.days_since_signup).toBe(2)
    // Not a drip-campaign event.
    expect(loops).toHaveLength(0)
  })

  test('the uuid is keyed to the user and day, so another pod sends the same event', async () => {
    trackReturnVisit('rv-3', signup, new Date('2026-12-04T08:00:00Z'))
    await settle()
    const first = captured[0].uuid
    captured = []
    // A second process has its own memory; the event it sends is identical.
    await trackAnalyticsEvent('rv-3', ANALYTICS_EVENTS.RETURN_VISIT, { days_since_signup: 3 }, { dedupeKey: 'rv-3:2026-12-04' })
    expect(captured[0].uuid).toBe(first)
  })

  test('accepts the string a session serialiser may hand over, and ignores junk', () => {
    expect(trackReturnVisit('rv-4', '2026-12-01T09:00:00Z', new Date('2026-12-05T08:00:00Z'))).toBe(true)
    expect(trackReturnVisit('rv-5', 'not a date', new Date('2026-12-05T08:00:00Z'))).toBe(false)
    expect(trackReturnVisit('system', signup, new Date('2026-12-05T08:00:00Z'))).toBe(false)
    expect(trackReturnVisit(null, signup, new Date('2026-12-05T08:00:00Z'))).toBe(false)
  })
})

describe('trackChatMessageEvent', () => {
  test('carries the surface and whether the person typed it', async () => {
    await trackChatMessageEvent('chat-1', { surface: 'workspace', typed: true })
    await trackChatMessageEvent('chat-1', { surface: 'project', typed: false, projectId: 'p-1' })

    expect(captured.map((e) => e.properties)).toEqual([
      expect.objectContaining({ surface: 'workspace', typed: true }),
      expect.objectContaining({ surface: 'project', typed: false, project_id: 'p-1' }),
    ])
    expect(captured[0].properties.project_id).toBeUndefined()
    // Loops still gets it: drip campaigns key on chat_message_sent.
    expect(loops.map((e) => e.name)).toEqual(['chat_message_sent', 'chat_message_sent'])
  })

  test('the runtime system token is not a person', async () => {
    await trackChatMessageEvent('system', { surface: 'project', typed: true, projectId: 'p-1' })
    expect(captured).toHaveLength(0)
    expect(loops).toHaveLength(0)
  })
})

describe('trackAnalyticsEvent', () => {
  test('drops empty properties and sends nothing without a key', async () => {
    await trackAnalyticsEvent('pub-1', ANALYTICS_EVENTS.APP_PUBLISHED, {
      project_id: 'p-9',
      first_publish: true,
      subdomain: null,
    })
    expect(captured[0].event).toBe('app_published')
    expect(captured[0].properties).toMatchObject({ project_id: 'p-9', first_publish: true })
    expect('subdomain' in captured[0].properties).toBe(false)

    delete process.env.POSTHOG_API_KEY
    captured = []
    await trackAnalyticsEvent('pub-1', ANALYTICS_EVENTS.APP_PUBLISHED, { project_id: 'p-9' })
    expect(captured).toHaveLength(0)
  })

  test('a project with no creator sends nothing', async () => {
    await trackAnalyticsEvent(null, ANALYTICS_EVENTS.APP_PUBLISHED, { project_id: 'p-9' })
    expect(captured).toHaveLength(0)
  })
})
