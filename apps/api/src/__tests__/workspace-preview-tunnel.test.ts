// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A chat thumbnail's `?w=` survives the desktop tunnel (SHO-620).
 *
 * The runtime builds the small JPEG (`workspace-file-routes.ts`, covered by
 * `packages/agent-runtime/src/__tests__/workspace-image-preview.test.ts`), but a
 * desktop-hosted workspace reaches it through the cloud: `instances.ts` frames a
 * `GET`, the cloud relays it with `relayWorkspaceDownload`, and the desktop
 * answers. Two things can silently undo the preview on that hop, and neither is
 * visible from either half alone:
 *
 *   1. the query string is dropped, so the runtime is asked for the original
 *      and the chat is back to multi-MB downloads, and
 *   2. the download windower assumes a ranged 206 and mangles a preview, which
 *      the runtime serves as one plain `200`.
 *
 * So this pairs the real halves the way production does: a real `WorkerTunnel`
 * (the desktop, from `@shogo-ai/worker`) over a real WebSocket to a cloud that
 * speaks the frames `instances.ts` sends, resolving a workspace runtime that is
 * a real HTTP server answering `?w=` the way the preview route does.
 */

import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { WorkerTunnel, type RuntimeResolver } from '@shogo-ai/worker/tunnel'
import { relayWorkspaceDownload, tunnelResponseBody } from '../lib/tunnel-body'

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** The original a thumbnail must never ask for: 5 MiB, more than one frame. */
const ORIGINAL = (() => {
  const bytes = new Uint8Array(5 * 1024 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff
  return bytes
})()
/** What a 2048 px PNG becomes at `w=640`: a few hundred KB, inside one frame. */
const PREVIEW = (() => {
  const bytes = new Uint8Array(300 * 1024)
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 3) & 0xff
  // JPEG SOI … EOI, so the body is recognisable in a dump.
  bytes[0] = 0xff
  bytes[1] = 0xd8
  bytes[bytes.length - 2] = 0xff
  bytes[bytes.length - 1] = 0xd9
  return bytes
})()

/** Every query the runtime was asked for, in order. */
const queriesSeen: string[] = []

let fileServer: ReturnType<typeof Bun.serve>
let cloud: ReturnType<typeof Bun.serve>
let tunnel: WorkerTunnel

const pending = new Map<string, (frame: any) => void>()
let socket: WebSocket | null = null
let sentFrames = 0

beforeAll(async () => {
  fileServer = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.headers.get('x-runtime-token') !== 'wrt:ws-1') {
        return Response.json({ error: { code: 'unauthorized' } }, { status: 401 })
      }
      const url = new URL(req.url)
      queriesSeen.push(url.search)
      const width = url.searchParams.get('w')
      if (width) {
        // Exactly what the preview route answers: one plain 200 of a small
        // JPEG. No range, no 206 — `fileRangeResponse` is not in this path.
        return new Response(PREVIEW, {
          status: 200,
          headers: {
            'content-type': 'image/jpeg',
            'content-length': String(PREVIEW.length),
            'x-shogo-preview': 'resized',
          },
        })
      }
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '')
      if (!range) {
        return new Response(ORIGINAL, { headers: { 'content-type': 'image/png' } })
      }
      const start = Number(range[1])
      const end = range[2] ? Math.min(Number(range[2]), ORIGINAL.length - 1) : ORIGINAL.length - 1
      return new Response(ORIGINAL.subarray(start, end + 1), {
        status: 206,
        headers: {
          'content-type': 'image/png',
          'content-range': `bytes ${start}-${end}/${ORIGINAL.length}`,
          'accept-ranges': 'bytes',
        },
      })
    },
  })

  cloud = Bun.serve({
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === '/api/instances/heartbeat') {
        return Response.json({
          instanceId: 'inst-1',
          nextPollIn: 30,
          wsRequested: true,
          wsUrl: `ws://127.0.0.1:${cloud.port}`,
        })
      }
      if (url.pathname === '/api/instances/ws' && server.upgrade(req)) return undefined
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        socket = ws as unknown as WebSocket
      },
      message(_ws, data) {
        const frame = JSON.parse(String(data))
        if (frame.type === 'response' && pending.has(frame.requestId)) {
          pending.get(frame.requestId)!(frame)
          pending.delete(frame.requestId)
        }
      },
    },
  })

  const resolver: RuntimeResolver = {
    async resolveLocalUrl(path, projectId, workspaceId) {
      if (workspaceId && !projectId) return `http://127.0.0.1:${fileServer.port}${path}`
      if (!projectId && !workspaceId) return `http://127.0.0.1:${fileServer.port}${path}`
      return null
    },
    deriveRuntimeToken: () => 'rt:project-token',
    deriveWorkspaceRuntimeToken: (workspaceId) => `wrt:${workspaceId}`,
    getActiveProjects: () => [],
    status: () => null,
  }

  tunnel = new WorkerTunnel({
    apiKey: 'shogo_sk_test',
    cloudUrl: `http://127.0.0.1:${cloud.port}`,
    resolver,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    deviceId: 'device-sho620',
  })
  tunnel.start()

  const deadline = Date.now() + 5_000
  while (!socket && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(socket).toBeTruthy()
}, 20_000)

afterAll(() => {
  tunnel?.stop()
  cloud?.stop(true)
  fileServer?.stop(true)
})

/** One tunnel round trip, framed exactly as `instances.ts` frames it. */
function send(request: {
  path: string
  workspaceId?: string
  headers?: Record<string, string>
}): Promise<any> {
  const requestId = `req-${++sentFrames}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`frame ${requestId} timed out`)), 15_000)
    pending.set(requestId, (frame) => {
      clearTimeout(timer)
      resolve(frame)
    })
    socket!.send(
      JSON.stringify({
        type: 'request',
        requestId,
        method: 'GET',
        acceptBodyEncoding: ['base64'],
        ...request,
      }),
    )
  })
}

describe("an agent-image thumbnail's preview through the real tunnel", () => {
  it('relays ?w=640 to the runtime and returns the small JPEG, not the original', async () => {
    const framesBefore = sentFrames
    queriesSeen.length = 0

    const res = await relayWorkspaceDownload({
      // What `instances.ts` builds: the clean path plus the client's query.
      agentPath: '/agent/workspace/download/generated/img-7.png?w=640',
      headers: {},
      send: async (path, headers) => {
        const frame = await send({ path, workspaceId: 'ws-1', headers })
        return { ...frame, bodyEncoding: frame.bodyEncoding }
      },
    })
    const bytes = new Uint8Array(await res.arrayBuffer())

    // The query reached the runtime: without this the thumbnail is downloading
    // the 2048 px original again, and nothing else in this card matters.
    expect(queriesSeen).toEqual(['?w=640'])
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('x-shogo-preview')).toBe('resized')
    expect(sha(bytes)).toBe(sha(PREVIEW))
    // One frame: a small 200 must not be re-windowed or refetched.
    expect(sentFrames - framesBefore).toBe(1)
  }, 30_000)

  it('without w the original still arrives whole, in windows, byte-identical', async () => {
    queriesSeen.length = 0

    const res = await relayWorkspaceDownload({
      agentPath: '/agent/workspace/download/generated/img-7.png',
      headers: {},
      send: async (path, headers) => {
        const frame = await send({ path, workspaceId: 'ws-1', headers })
        return { ...frame, bodyEncoding: frame.bodyEncoding }
      },
    })
    const bytes = new Uint8Array(await res.arrayBuffer())

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(bytes.byteLength).toBe(ORIGINAL.length)
    expect(sha(bytes)).toBe(sha(ORIGINAL))
    // Every frame used the bare path: no stray `w=` was added on the way down.
    expect(queriesSeen.every((query) => !query.includes('w='))).toBe(true)
  }, 30_000)
})
