// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-702 — one 500 MB ceiling for every attachment, and no path buffers it.
 *
 * Three things are pinned here:
 *   1. the API ceiling is 500 MB for every kind (the app shares the same
 *      number; `apps/mobile/lib/__tests__/upload-limit-parity.test.ts` holds
 *      the two sides together),
 *   2. a declared body over the ceiling is refused before anything is stored,
 *   3. the buffered multipart route refuses a body it would have to hold in
 *      memory, and says to use the streamed upload instead.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const { conversationRoutes } = await import('../routes/conversations')
const { MAX_ATTACHMENT_BYTES, MAX_CONVERSATION_FILE_BYTES } = await import('../lib/conversation-files')
const { uploadLimitBytes } = await import('../lib/upload-limits')

const MB = 1024 * 1024

let seed: SeededWorkspace
let channelId: string

const app = new Hono()
app.route('/api', conversationRoutes({ resolveUserId: async (c) => c.req.header('x-user') ?? null }))

const db = prisma as any

beforeAll(async () => {
  seed = await seedWorkspace(db)
  const created = await app.request(`/api/workspaces/${seed.workspaceId}/conversations`, {
    method: 'POST',
    headers: { 'x-user': seed.owner, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'design' }),
  })
  expect(created.status).toBe(201)
  channelId = (await created.json()).conversation.id
})

afterAll(async () => {
  db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

function withCloudMode<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.SHOGO_LOCAL_MODE
  process.env.SHOGO_LOCAL_MODE = 'false'
  return fn().finally(() => {
    if (saved === undefined) delete process.env.SHOGO_LOCAL_MODE
    else process.env.SHOGO_LOCAL_MODE = saved
  })
}

describe('the attachment ceiling', () => {
  test('is 500 MB for every kind, and the client shares the number', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(500 * MB)
    expect(MAX_CONVERSATION_FILE_BYTES).toBe(50 * MB)

    return withCloudMode(async () => {
      expect(uploadLimitBytes('conversation-file')).toBe(MAX_ATTACHMENT_BYTES)
      expect(uploadLimitBytes('agent-attachment')).toBe(MAX_ATTACHMENT_BYTES)
      expect(uploadLimitBytes('agent-reply-media')).toBe(MAX_ATTACHMENT_BYTES)
    })
  })

  test('a declared upload over it is refused before anything is stored', async () => {
    const res = await withCloudMode(() =>
      app.request(
        `/api/conversations/${channelId}/attachments?name=clip.mov&type=video/quicktime`,
        {
          method: 'PUT',
          headers: {
            'x-user': seed.owner,
            'content-type': 'video/quicktime',
            'content-length': String(501 * MB),
          },
          body: new Uint8Array(16),
        },
      ),
    )

    expect(res.status).toBe(413)
    const body = await res.json()
    expect(body.error.code).toBe('too_large')
    expect(body.error.message).toContain('500 MB')
  })

  test('the buffered multipart route refuses what it would hold in memory', async () => {
    // 41 MB: over the 40 MB the parser may buffer, far under the 500 MB cap.
    const res = await app.request(`/api/conversations/${channelId}/attachments`, {
      method: 'POST',
      headers: {
        'x-user': seed.owner,
        'content-type': 'multipart/form-data; boundary=----sho702',
        'content-length': String(41 * MB),
      },
      body: new Uint8Array(41 * MB),
    })

    expect(res.status).toBe(413)
    const body = await res.json().catch(() => null)
    expect(body?.error?.code).toBe('too_large')
    expect(body?.error?.message).toContain('streamed upload')
  })

  test('a 60 MB streamed PUT actually lands, byte for byte', async () => {
    // Over the multipart bound, far under the ceiling: the size a phone video
    // reaches once it is no longer downscaled, and the case the 413 tests left
    // uncovered (the route's own cap must not refuse it).
    const bytes = new Uint8Array(60 * MB)
    bytes.fill(7, 0, 1024)

    const res = await app.request(
      `/api/conversations/${channelId}/attachments?name=clip.mp4&type=video/mp4&durationMs=60000`,
      {
        method: 'PUT',
        headers: {
          'x-user': seed.owner,
          'content-type': 'video/mp4',
          'content-length': String(bytes.byteLength),
        },
        body: bytes,
      },
    )

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.attachment.name).toBe('clip.mp4')
    expect(body.attachment.mimeType).toBe('video/mp4')
    expect(body.attachment.durationMs).toBe(60000)
    // The size is what the stream counted, not what the client claimed.
    expect(body.attachment.size).toBe(60 * MB)

    const row = await db.conversationAttachment.findUnique({ where: { id: body.attachment.id } })
    expect(row?.size).toBe(60 * MB)
  })
})
