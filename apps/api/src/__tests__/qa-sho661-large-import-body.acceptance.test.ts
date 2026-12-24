// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A Pro+ import (up to 500 MB) must reach the route instead of being answered
 * by Bun itself (SHO-661).
 *
 * Bun's default `maxRequestBodySize` is 128 MB and it replies with a bodiless
 * 413 before any handler runs, which is exactly what production did to a
 * 150 MB POST to `/api/projects/import`. The body is streamed from a generator
 * and counted as it arrives, so the test never holds the payload twice.
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { API_MAX_REQUEST_BODY_BYTES } from '../lib/request-body-limit'

const CHUNK_BYTES = 1024 * 1024
const BODY_BYTES = 136 * CHUNK_BYTES // just over Bun's 128 MB default

const servers: Array<{ stop: (force?: boolean) => void }> = []

afterAll(() => {
  for (const server of servers) server.stop(true)
})

/** Counts the request body without keeping it, like the route's size check. */
function countingHandler(received: { bytes: number }) {
  return async (req: Request) => {
    const reader = req.body?.getReader()
    let bytes = 0
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value?.byteLength ?? 0
      }
    }
    received.bytes = bytes
    return new Response(JSON.stringify({ bytes }), {
      headers: { 'content-type': 'application/json' },
    })
  }
}

/** A streamed body of `total` bytes: nothing is allocated up front. */
function streamingBody(total: number): ReadableStream<Uint8Array> {
  let sent = 0
  return new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        controller.close()
        return
      }
      const size = Math.min(CHUNK_BYTES, total - sent)
      sent += size
      controller.enqueue(new Uint8Array(size))
    },
  })
}

async function postStreamed(url: string): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: 'POST',
    body: streamingBody(BODY_BYTES),
    // Bun accepts a stream body without `duplex`, but Node's types require it.
    duplex: 'half',
  } as RequestInit)
  return { status: res.status, body: await res.text() }
}

describe('Bun request-body cap for the import route (SHO-661)', () => {
  it(`accepts a ${BODY_BYTES / CHUNK_BYTES} MB upload when the cap is configured`, async () => {
    const received = { bytes: 0 }
    const server = Bun.serve({
      port: 0,
      maxRequestBodySize: API_MAX_REQUEST_BODY_BYTES,
      fetch: countingHandler(received),
    })
    servers.push(server)

    const { status, body } = await postStreamed(`http://127.0.0.1:${server.port}/api/projects/import`)
    expect(status).toBe(200)
    expect(JSON.parse(body)).toEqual({ bytes: BODY_BYTES })
    expect(received.bytes).toBe(BODY_BYTES)
  }, 180_000)

  it('is answered with a 413 by a server left on Bun’s default', async () => {
    const received = { bytes: 0 }
    const server = Bun.serve({ port: 0, fetch: countingHandler(received) })
    servers.push(server)

    // Bun answers 413 with an empty body before the handler, which is what
    // production showed and what the client helper now turns into a sentence.
    const { status, body } = await postStreamed(`http://127.0.0.1:${server.port}/api/projects/import`)
    expect(status).toBe(413)
    expect(body).toBe('')
    expect(received.bytes).toBe(0)
  }, 180_000)
})
