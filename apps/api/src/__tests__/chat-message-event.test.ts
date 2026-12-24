// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Chat analytics: a chat turn must reach PostHog as well as Loops, keyed by
// the user id the app identifies PostHog with. PostHog is a mocked fetch and
// Loops is a spy, so nothing here leaves the process.

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

interface LoopsCall {
  userId: string
  event: string
  properties: Record<string, unknown>
}

const loopsCalls: LoopsCall[] = []

mock.module('../services/loops.service', () => ({
  trackEvent: async (userId: string, event: string, properties: Record<string, unknown>) => {
    loopsCalls.push({ userId, event, properties })
  },
}))

const { captureProductEvent, trackChatMessageEvent } = await import('../lib/product-events')

interface Capture {
  url: string
  body: { api_key: string; event: string; distinct_id: string; properties: Record<string, unknown> }
}

const realFetch = globalThis.fetch
let captures: Capture[]
let posthogStatus: number | 'throw'

beforeEach(() => {
  captures = []
  loopsCalls.length = 0
  posthogStatus = 200
  process.env.POSTHOG_API_KEY = 'phc_test_key'
  process.env.POSTHOG_HOST = 'https://ph.example.test/'
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.startsWith('https://ph.example.test')) {
      if (posthogStatus === 'throw') throw new Error('network down')
      captures.push({ url, body: JSON.parse(init.body) })
      return new Response('{}', { status: posthogStatus })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.POSTHOG_API_KEY
  delete process.env.POSTHOG_HOST
})

const PROJECT_TURN = { surface: 'project', typed: true, projectId: 'proj-1' } as const

describe('chat_message_sent', () => {
  test('one chat turn reaches PostHog and Loops for the same user and project', async () => {
    await trackChatMessageEvent('user-1', PROJECT_TURN)

    expect(captures).toHaveLength(1)
    expect(captures[0].url).toBe('https://ph.example.test/capture/')
    expect(captures[0].body).toMatchObject({
      api_key: 'phc_test_key',
      event: 'chat_message_sent',
      distinct_id: 'user-1',
      properties: { surface: 'project', typed: true, project_id: 'proj-1', $lib: 'shogo-api' },
    })

    expect(loopsCalls).toEqual([
      {
        userId: 'user-1',
        event: 'chat_message_sent',
        properties: { surface: 'project', typed: true, project_id: 'proj-1' },
      },
    ])
  })

  test('no PostHog key: Loops still gets the event, PostHog gets nothing', async () => {
    delete process.env.POSTHOG_API_KEY
    await trackChatMessageEvent('user-1', PROJECT_TURN)

    expect(captures).toHaveLength(0)
    expect(loopsCalls).toHaveLength(1)
  })

  test('a system turn or a missing user sends nothing at all', async () => {
    await trackChatMessageEvent('system', PROJECT_TURN)
    await trackChatMessageEvent(null, PROJECT_TURN)
    await trackChatMessageEvent(undefined, PROJECT_TURN)

    expect(captures).toHaveLength(0)
    expect(loopsCalls).toHaveLength(0)
  })

  test('a PostHog error or outage never rejects into the chat response', async () => {
    posthogStatus = 500
    await expect(trackChatMessageEvent('user-1', PROJECT_TURN)).resolves.toBeUndefined()

    posthogStatus = 'throw'
    await expect(trackChatMessageEvent('user-1', PROJECT_TURN)).resolves.toBeUndefined()

    // Loops is awaited in the same batch, so a PostHog failure cannot skip it.
    await expect(captureProductEvent('user-1', 'chat_message_sent', { project_id: 'proj-1' })).resolves.toBeUndefined()
  })
})
