// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-705 AC5: a `/c/<id>` boot asks for the first page as soon as it knows the
 * id, and the timeline picks up that answer instead of asking again.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'

const calls: Array<{ id: string; opts: Record<string, unknown> }> = []
let answer: (id: string) => Promise<{ messages: unknown[]; hasMore: boolean; cursor?: string }> = async () => ({
  messages: [],
  hasMore: false,
})

const realApi = await import('../team-chat-api')

mock.module('../team-chat-api', () => ({
  ...realApi,
  teamChatApi: () => ({
    messages: (id: string, opts: Record<string, unknown> = {}) => {
      calls.push({ id, opts })
      return answer(id)
    },
  }),
}))

const { prefetchTimeline, takePrefetchedTimeline, resetTimelinePrefetch } = await import('../team-chat-prefetch')

describe('team-chat-prefetch', () => {
  beforeEach(() => {
    calls.length = 0
    resetTimelinePrefetch()
    answer = async () => ({ messages: [], hasMore: false })
  })

  it('starts the first page once, even when the route renders twice', async () => {
    const first = prefetchTimeline('conv-1', null)
    const second = prefetchTimeline('conv-1', null)
    expect(calls).toHaveLength(1)
    expect(second).toBe(first as never)
    expect(calls[0]).toEqual({ id: 'conv-1', opts: { threadRootId: undefined, limit: 50 } })
    await first
  })

  it('hands the page to the timeline exactly once', async () => {
    const prefetched = prefetchTimeline('conv-1', null)
    expect(takePrefetchedTimeline('conv-1', null)).toBe(prefetched as never)
    // The timeline has it now: a second ask must go to the network, not a
    // resolved promise, so a reload after a failure is not served stale data.
    expect(takePrefetchedTimeline('conv-1', null)).toBeNull()
    await prefetched
  })

  it('keeps a channel and a thread apart', async () => {
    prefetchTimeline('conv-1', null)
    prefetchTimeline('conv-1', 'root-9')
    expect(calls).toHaveLength(2)
    expect(calls[1]!.opts.threadRootId).toBe('root-9')
    expect(takePrefetchedTimeline('conv-1', 'root-9')).not.toBeNull()
  })

  it('skips the request when the device already has this channel', () => {
    const { peekChatHistory } = require('../chat-history-store') as typeof import('../chat-history-store')
    const { chatHistoryKey, conversationHistoryKey, writeChatHistory } = require('../chat-history-store') as typeof import('../chat-history-store')
    const key = chatHistoryKey('user-1', 'local', conversationHistoryKey('conv-1', null))
    writeChatHistory('team', key, { messages: [{ id: 'm1' } as never], cursor: null, total: null, hasMoreOlder: false, savedAt: 1 })
    expect(peekChatHistory('team', key)?.messages.length).toBe(1)

    expect(prefetchTimeline('conv-1', null, { userId: 'user-1', origin: 'local' })).toBeNull()
    expect(calls).toHaveLength(0)
  })
})
