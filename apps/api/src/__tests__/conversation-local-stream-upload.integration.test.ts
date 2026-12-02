// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627: in local mode a team-chat attachment has no size ceiling, and the
 * bytes are streamed to disk rather than buffered.
 *
 * The real router runs against a real (temp) SQLite database and the local
 * conversation-file store, so this exercises the whole hop: the streamed PUT,
 * the row it writes, and the download that has to hand the same bytes back.
 * The file is generated here, never committed.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'

// Sets SHOGO_LOCAL_MODE=true and SHOGO_DATA_DIR to a temp directory.
const { dir } = setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const { conversationRoutes } = await import('../routes/conversations')

const db = prisma as any
const MB = 1024 * 1024

let seed: SeededWorkspace
let channelId: string

const app = new Hono()
app.route('/api', conversationRoutes({ resolveUserId: async (c) => c.req.header('x-user') ?? null }))

/** Deterministic pseudo-random bytes, so a checksum means something. */
function generate(size: number): Uint8Array {
  const out = new Uint8Array(size)
  let state = 0x9e3779b9
  for (let i = 0; i < size; i += 1) {
    state = (state * 1664525 + 1013904223) >>> 0
    out[i] = state >>> 24
  }
  return out
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function putUpload(name: string, type: string, bytes: Uint8Array) {
  const res = await app.request(
    `/api/conversations/${channelId}/attachments?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,
    {
      method: 'PUT',
      headers: { 'x-user': seed.owner, 'content-type': type },
      body: bytes,
    },
  )
  return { status: res.status, json: await res.json().catch(() => null) }
}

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

describe('PUT /conversations/:id/attachments (SHO-627)', () => {
  test('stores a file larger than the 50 MB cloud cap and serves it back byte-identical', async () => {
    const bytes = generate(52 * MB)
    const { status, json } = await putUpload('big-render.mp4', 'video/mp4', bytes)

    expect(status).toBe(201)
    expect(json.attachment.size).toBe(bytes.byteLength)
    expect(json.attachment.name).toBe('big-render.mp4')
    expect(json.attachment.url).toContain('/api/conversation-files/')

    const download = await app.request(json.attachment.url)
    expect(download.status).toBe(200)
    const served = new Uint8Array(await download.arrayBuffer())
    expect(served.byteLength).toBe(bytes.byteLength)
    expect(sha256(served)).toBe(sha256(bytes))
  })

  test('a second, smaller upload on the same conversation still works', async () => {
    const bytes = generate(1024)
    const { status, json } = await putUpload('notes.bin', 'application/octet-stream', bytes)

    expect(status).toBe(201)
    expect(json.attachment.size).toBe(1024)
    const download = await app.request(json.attachment.url)
    expect(sha256(new Uint8Array(await download.arrayBuffer()))).toBe(sha256(bytes))
  })

  test('a 0-byte body is refused with empty_file and leaves no row', async () => {
    const { status, json } = await putUpload('empty.bin', 'application/octet-stream', new Uint8Array(0))

    expect(status).toBe(400)
    expect(json.error.code).toBe('empty_file')
    expect(json.error.message).toContain('empty.bin')
    expect(await db.conversationAttachment.findMany({ where: { name: 'empty.bin' } })).toHaveLength(0)
  })
})
