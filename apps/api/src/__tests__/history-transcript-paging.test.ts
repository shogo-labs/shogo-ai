// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A transcript page is cut in the query, not in Node (PERF-38).
 *
 * `renderWorkspaceTranscript` loaded every message of the chat and sliced the
 * page out of the array. A client paging a long chat one message at a time
 * read the whole chat on every request: 31.6k requests in four hours, and the
 * `chat_messages` read became the slowest US query of the day (max 6.6 s).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'

const ALL = Array.from({ length: 50 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user',
  content: `message ${i}`,
  createdAt: new Date(Date.UTC(2026, 11, 2, 0, 0, i)),
}))

let session: { name: string; inferredName: string } = { name: '', inferredName: '' }
const sessionCalls: any[] = []
const messageCalls: any[] = []

mock.module('../lib/prisma', () => ({
  prisma: {
    member: {
      findFirst: async () => ({ id: 'member-1' }),
      findMany: async () => [{ role: 'member', workspaceId: 'workspace-1', projectId: null }],
    },
    user: { findUnique: async () => ({ role: 'user' }) },
    project: { findMany: async () => [{ id: 'project-1', name: 'App', hidden: false }] },
    chatSession: {
      findFirst: async (args: any) => {
        sessionCalls.push(args)
        const page = args.include.messages
        // What Postgres would return for this include: only the page, plus the count.
        return {
          id: 'chat-1',
          ...session,
          project: { id: 'project-1', name: 'App' },
          messages: ALL.slice(page.skip, page.skip + page.take),
          _count: { messages: ALL.length },
        }
      },
    },
    chatMessage: {
      findMany: async (args: any) => {
        messageCalls.push(args)
        return ALL.filter((m) => m.role === args.where.role).slice(0, args.take)
      },
    },
  },
}))

const { renderWorkspaceTranscript } = await import('../lib/history-search')
const scope = { workspaceId: 'workspace-1', userId: 'user-1' }

beforeEach(() => {
  sessionCalls.length = 0
  messageCalls.length = 0
  session = { name: 'A long chat', inferredName: '' }
})

describe('renderWorkspaceTranscript paging (PERF-38)', () => {
  test('asks the database for only the requested page', async () => {
    const transcript = await renderWorkspaceTranscript('chat-1', { ...scope, from: 10, limit: 1 })

    const include = sessionCalls[0].include
    expect(include.messages.skip).toBe(10)
    expect(include.messages.take).toBe(1)
    expect(include.messages.select).toEqual({ role: true, content: true, createdAt: true })
    expect(include._count.select.messages.where).toEqual(include.messages.where)
    expect(transcript!.messages.map((m) => m.text)).toEqual(['message 10'])
  })

  test('keeps the existing limits: default 100, never more than 200, never negative', async () => {
    await renderWorkspaceTranscript('chat-1', scope)
    await renderWorkspaceTranscript('chat-1', { ...scope, limit: 5_000 })
    await renderWorkspaceTranscript('chat-1', { ...scope, from: -3, limit: -1 })
    expect(sessionCalls.map((c) => [c.include.messages.skip, c.include.messages.take])).toEqual([
      [0, 100],
      [0, 200],
      [0, 0],
    ])
  })

  test('truncated still means "this is not the whole chat"', async () => {
    const middle = await renderWorkspaceTranscript('chat-1', { ...scope, from: 10, limit: 5 })
    const whole = await renderWorkspaceTranscript('chat-1', { ...scope, limit: 200 })
    expect(middle!.truncated).toBe(true)
    expect(whole!.truncated).toBe(false)
    expect(whole!.messages).toHaveLength(50)
  })

  test('an untitled chat is still named by its first user message, even off-page', async () => {
    session = { name: '', inferredName: '' }
    const transcript = await renderWorkspaceTranscript('chat-1', { ...scope, from: 40, limit: 2 })
    expect(transcript!.title).toBe('message 0')
    expect(messageCalls).toHaveLength(1)
    expect(messageCalls[0]).toMatchObject({ where: { sessionId: 'chat-1', role: 'user' }, take: 1 })
  })

  test('a named chat does not read its first message at all', async () => {
    const transcript = await renderWorkspaceTranscript('chat-1', { ...scope, from: 40, limit: 2 })
    expect(transcript!.title).toBe('A long chat')
    expect(messageCalls).toHaveLength(0)
  })
})
