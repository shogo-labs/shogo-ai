// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — reply media streams to storage instead of being buffered.
 *
 * A reply's media used to be `arrayBuffer()`ed whole, which stopped being
 * harmless the moment local mode lifted the per-file ceiling: the only thing
 * keeping a reply bounded was the 50 MB budget, and even a 40 MB video was two
 * copies in memory. The bytes now go from the runtime's response straight into
 * the stream writer, with the budget enforced as they pass.
 */

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { rmSync } from 'fs'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

const realFiles = await import('../lib/conversation-files')
const realPutConversationFileStream = realFiles.putConversationFileStream
const writes: number[] = []
mock.module('../lib/conversation-files', () => ({
  ...realFiles,
  putConversationFileStream: async (key: string, body: ReadableStream<Uint8Array> | null, mimeType: string) => {
    const size = await realPutConversationFileStream(key, body, mimeType)
    writes.push(size)
    return size
  },
}))

const { prisma } = await import('../lib/prisma')
const { publishReplyMedia, MAX_REPLY_MEDIA_BYTES } = await import('../services/agent-reply-media')

const db = prisma as any
let seed: SeededWorkspace
let conversationId: string
let messageId: string

const MB = 1024 * 1024

beforeAll(async () => {
  seed = await seedWorkspace(db)
  const conversation = await db.conversation.create({
    data: { workspaceId: seed.workspaceId, name: 'design', kind: 'channel' },
  })
  conversationId = conversation.id
  const message = await db.conversationMessage.create({
    data: { workspaceId: seed.workspaceId, conversationId, authorUserId: seed.owner, text: 'reply', seq: 1 },
  })
  messageId = message.id
})

afterAll(async () => {
  db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

function reply(image: string) {
  return publishReplyMedia({
    workspaceId: seed.workspaceId,
    conversationId,
    messageId,
    agentRef: 'workspace',
    text: `Here it is:\n\n![render](/workspace/${image})`,
    fetchFile: async (path) => {
      if (path.endsWith('render.png')) {
        return new Response(new Uint8Array(2 * MB), {
          headers: { 'content-type': 'image/png', 'content-length': String(2 * MB) },
        })
      }
      if (path.endsWith('huge.mp4')) {
        // No `content-length`: the budget has to be enforced while the bytes
        // pass, because there is nothing to check up front.
        let sent = 0
        const chunk = new Uint8Array(MB)
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              sent += 1
              if (sent > MAX_REPLY_MEDIA_BYTES / MB + 1) controller.close()
              else controller.enqueue(chunk)
            },
          }),
          { headers: { 'content-type': 'video/mp4' } },
        )
      }
      return null
    },
  })
}

describe('publishReplyMedia', () => {
  test('stores a reply image by streaming it, and links the signed URL', async () => {
    const result = await reply('render.png')

    expect(result.uploaded).toBe(1)
    expect(result.errors).toEqual([])
    expect(writes).toEqual([2 * MB])
    expect(result.text).toContain('/api/conversation-files/')
    expect(result.text).not.toContain('/workspace/render.png')
  })

  test('refuses a body that runs past the reply budget, and stores nothing', async () => {
    writes.length = 0
    const result = await reply('huge.mp4')

    expect(result.uploaded).toBe(0)
    expect(result.errors.join(' ')).toContain('over the 50 MB reply budget')
    // The writer removes its temp file, so a refused body costs no object.
    expect(writes).toEqual([])
  })
})
