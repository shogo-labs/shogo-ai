// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * PERF-38 against a real SQLite schema: the paged transcript query (filtered
 * `_count` beside `skip`/`take` inside an `include`) is valid Prisma, and it
 * returns the same page the old load-everything-then-slice did.
 *
 *   bun --conditions=development --no-env-file test apps/api/src/__tests__/history-transcript-paging.db.test.ts
 */
import { beforeAll, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const { renderWorkspaceTranscript } = await import('../lib/history-search')

let workspaceId = ''
let userId = ''
let sessionId = ''

beforeAll(async () => {
  const stamp = Date.now()
  const ws = await prisma.workspace.create({ data: { name: 'Paging', slug: `paging-${stamp}`, kind: 'team' } })
  const user = await prisma.user.create({ data: { name: 'pager', email: `pager-${stamp}@example.com` } })
  await prisma.member.create({ data: { userId: user.id, workspaceId: ws.id, role: 'owner' } })
  const session = await prisma.chatSession.create({
    data: { contextType: 'workspace', workspaceId: ws.id, createdByUserId: user.id, inferredName: '' },
  })
  // 30 transcript messages plus tool rows the transcript must skip.
  for (let i = 0; i < 30; i++) {
    await prisma.chatMessage.create({
      data: {
        sessionId: session.id,
        role: i % 2 ? 'assistant' : 'user',
        content: `m${i}`,
        createdAt: new Date(Date.UTC(2026, 11, 2, 0, 0, i)),
      } as any,
    })
    if (i % 10 === 5) {
      await prisma.chatMessage
        .create({
          data: {
            sessionId: session.id,
            role: 'tool',
            content: `tool ${i}`,
            createdAt: new Date(Date.UTC(2026, 11, 2, 0, 0, i, 500)),
          } as any,
        })
        .catch(() => undefined) // a schema without a `tool` role just has none
    }
  }
  workspaceId = ws.id
  userId = user.id
  sessionId = session.id
})

describe('renderWorkspaceTranscript on a real schema (PERF-38)', () => {
  test('a one-message page in the middle', async () => {
    const t = await renderWorkspaceTranscript(sessionId, { workspaceId, userId, from: 12, limit: 1 })
    expect(t!.messages.map((m) => m.text)).toEqual(['m12'])
    expect(t!.truncated).toBe(true)
  })

  test('the whole chat is not truncated, and skips non-transcript rows', async () => {
    const t = await renderWorkspaceTranscript(sessionId, { workspaceId, userId, limit: 200 })
    expect(t!.messages.map((m) => m.text)).toEqual(Array.from({ length: 30 }, (_, i) => `m${i}`))
    expect(t!.truncated).toBe(false)
  })

  test('an untitled chat is named by its first user message from any page', async () => {
    const t = await renderWorkspaceTranscript(sessionId, { workspaceId, userId, from: 25, limit: 2 })
    expect(t!.title).toBe('m0')
    expect(t!.messages.map((m) => m.text)).toEqual(['m25', 'm26'])
  })

  test('past the end is an empty, truncated page rather than an error', async () => {
    const t = await renderWorkspaceTranscript(sessionId, { workspaceId, userId, from: 500, limit: 10 })
    expect(t!.messages).toEqual([])
    expect(t!.truncated).toBe(true)
  })
})
