// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 §D — a chat send the server queued because the workspace's desktop is
 * away.
 *
 * The API answers `202 { queued: true, queuedMessageId, host: { name } }` when a
 * hosted workspace's machine is offline (`queueTurnIfHostOffline`). The AI SDK
 * reads the body as an event stream, so that JSON produced a turn that started
 * and ended with nothing in it: the message sat there with no reply and no
 * explanation. The wrapper reports the queue answer to the panel and answers
 * with an empty stream, so the queued row is the whole story.
 *
 *   bun test packages/shared-app/src/chat/__tests__/auto-resuming-fetch.queued.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { createAutoResumingFetch, type QueuedChatTurn } from '../auto-resuming-fetch'

const SILENT_LOGGER = { warn: () => {}, log: () => {} }
const POST_URL = 'https://api.example.com/api/workspaces/ws-1/chat'

function queuedResponse(body: unknown = {
  queued: true,
  queuedMessageId: 'msg-queued-1',
  error: { code: 'host_offline', message: 'DrPathak is offline. Your message is queued and runs as soon as it is back.', instanceId: 'inst-1' },
  host: { instanceId: 'inst-1', name: 'DrPathak' },
}): Response {
  return new Response(JSON.stringify(body), {
    status: 202,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return ''
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

describe('a 202 queued chat answer', () => {
  test('is reported to the panel, named with the machine it waits for', async () => {
    const seen: QueuedChatTurn[] = []
    const fetch = createAutoResumingFetch(
      (async () => queuedResponse()) as any,
      { logger: SILENT_LOGGER, onQueued: (turn) => seen.push(turn) },
    )

    const res = await fetch(POST_URL, { method: 'POST' })

    expect(seen).toHaveLength(1)
    expect(seen[0]).toEqual({
      queuedMessageId: 'msg-queued-1',
      hostName: 'DrPathak',
      instanceId: 'inst-1',
      message: 'DrPathak is offline. Your message is queued and runs as soon as it is back.',
    })
    expect(res.status).toBe(200)
  })

  test('starts no assistant turn: the stream it answers with is empty', async () => {
    const fetch = createAutoResumingFetch(
      (async () => queuedResponse()) as any,
      { logger: SILENT_LOGGER },
    )

    const res = await fetch(POST_URL, { method: 'POST' })

    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(await readAll(res.body)).toBe('')
  })

  test('a queued answer without a host still reports the message id', async () => {
    const seen: QueuedChatTurn[] = []
    const fetch = createAutoResumingFetch(
      (async () =>
        queuedResponse({
          queued: true,
          queuedMessageId: 'msg-queued-2',
          error: { code: 'host_offline', message: 'Your message is queued.', instanceId: 'inst-9' },
        })) as any,
      { logger: SILENT_LOGGER, onQueued: (turn) => seen.push(turn) },
    )

    await fetch(POST_URL, { method: 'POST' })

    expect(seen[0].queuedMessageId).toBe('msg-queued-2')
    expect(seen[0].hostName).toBeNull()
    expect(seen[0].instanceId).toBe('inst-9')
  })

  test('any other 202 JSON is left exactly as it came', async () => {
    const seen: QueuedChatTurn[] = []
    const fetch = createAutoResumingFetch(
      (async () =>
        new Response(JSON.stringify({ compacted: false, queued: true, reason: 'turn in progress' }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        })) as any,
      { logger: SILENT_LOGGER, onQueued: (turn) => seen.push(turn) },
    )

    const res = await fetch(POST_URL, { method: 'POST' })

    // No `queuedMessageId`: this is the context-compaction answer, not a turn
    // the desktop owes a reply to, so it must not be read as one.
    expect(seen).toHaveLength(0)
    expect(res.status).toBe(202)
    expect(await res.text()).toContain('turn in progress')
  })

})
