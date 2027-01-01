// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A fork must always end somewhere the person can see: every list that can
 * show it is refreshed, and the outcome is announced even when the chat that
 * started it is gone.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { chatSessionEvents, type ChatSessionChange } from '../chat-session-events'
import {
  describeForkFailure,
  retryChatFork,
  setChatForkRoute,
  startChatFork,
  subscribeChatForks,
  type ChatFork,
  type StartChatForkInput,
} from '../chat-forks'

let seen: ChatFork[] = []
let emitted: ChatSessionChange[] = []
let stop: Array<() => void> = []
let route = '/agent'
let errorLog: ReturnType<typeof spyOn>

function input(overrides: Partial<StartChatForkInput> = {}): StartChatForkInput {
  return {
    sourceSessionId: 'source',
    messageId: 'm1',
    workspaceId: 'w1',
    request: async () => ({ sessionId: 'fork' }),
    open: () => true,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(() => {
  seen = []
  emitted = []
  route = '/agent'
  setChatForkRoute(() => route)
  errorLog = spyOn(console, 'error').mockImplementation(() => {})
  stop = [
    subscribeChatForks((fork) => seen.push(fork)),
    chatSessionEvents.subscribe((event) => emitted.push(event)),
  ]
})

afterEach(() => {
  stop.forEach((fn) => fn())
  errorLog.mockRestore()
})

describe('startChatFork', () => {
  test('a workspace chat refreshes its own list: it has no project to refresh', async () => {
    await startChatFork(input())
    expect(emitted).toEqual([{ workspaceId: 'w1', activeSessionId: 'fork', refresh: true }])
    expect(seen.map((fork) => fork.status)).toEqual(['preparing', 'opened'])
  })

  test('a chat on a project screen refreshes both lists: the fork can be in either', async () => {
    await startChatFork(input({ projectId: 'p1' }))
    expect(emitted[0]).toMatchObject({ projectId: 'p1', workspaceId: 'w1', refresh: true })
  })

  test('says it is preparing before the server answers', async () => {
    const answer = deferred<{ sessionId: string }>()
    const done = startChatFork(input({ request: () => answer.promise }))
    expect(seen.map((fork) => fork.status)).toEqual(['preparing'])
    answer.resolve({ sessionId: 'fork' })
    await done
  })

  test('moved to another chat: lists refresh, nothing is switched or highlighted', async () => {
    await startChatFork(input({ open: () => false }))
    expect(emitted).toEqual([{ workspaceId: 'w1', refresh: true }])
    expect(seen.at(-1)).toMatchObject({ status: 'ready', sessionId: 'fork' })
  })

  test('moved to another screen: the hidden chat is not switched', async () => {
    const answer = deferred<{ sessionId: string }>()
    const open = mock(() => true)
    const done = startChatFork(input({ request: () => answer.promise, open }))
    route = '/settings'
    answer.resolve({ sessionId: 'fork' })
    await done
    expect(open).not.toHaveBeenCalled()
    expect(seen.at(-1)?.status).toBe('ready')
  })

  test('a second click while it runs joins it, and uses the newest screen to open it', async () => {
    const answer = deferred<{ sessionId: string }>()
    const request = mock(() => answer.promise)
    const staleOpen = mock(() => false)
    const first = startChatFork(input({ request, open: staleOpen }))
    const second = startChatFork(input({ request }))
    answer.resolve({ sessionId: 'fork' })
    await Promise.all([first, second])
    expect(request).toHaveBeenCalledTimes(1)
    expect(staleOpen).not.toHaveBeenCalled()
    expect(seen.map((fork) => fork.status)).toEqual(['preparing', 'opened'])
  })

  test('a finished fork does not block forking the same message again', async () => {
    const request = mock(async () => ({ sessionId: 'fork' }))
    await startChatFork(input({ request }))
    await startChatFork(input({ request }))
    expect(request).toHaveBeenCalledTimes(2)
  })

  test('a failure is announced, refreshes nothing, and can be retried', async () => {
    let calls = 0
    await startChatFork(
      input({
        request: async () => {
          calls += 1
          if (calls === 1) throw Object.assign(new Error('boom'), { status: 500 })
          return { sessionId: 'fork' }
        },
      }),
    )
    expect(emitted).toEqual([])
    expect(seen.at(-1)).toMatchObject({ status: 'failed', canRetry: true })

    await retryChatFork(seen.at(-1)!.id)
    expect(seen.map((fork) => fork.status)).toEqual(['preparing', 'failed', 'preparing', 'opened'])
  })
})

describe('describeForkFailure', () => {
  test('a reply that is not saved yet asks for a new click, since the same id cannot work', () => {
    expect(describeForkFailure({ status: 404 })).toMatchObject({ canRetry: false })
  })

  test('a file that could not be copied is named as the cause', () => {
    const failure = describeForkFailure({
      status: 502,
      details: { error: { code: 'attachment_copy_failed' } },
    })
    expect(failure.problem).toContain('files')
    expect(failure.canRetry).toBe(true)
  })

  test('only a request that got no answer blames the connection', () => {
    expect(describeForkFailure(new Error('Failed to fetch')).problem).toContain('connection')
    expect(describeForkFailure({ status: 500 }).problem).not.toContain('connection')
  })
})
