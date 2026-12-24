// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-702 — the transport that makes a phone video uploadable.
 *
 * `putFileFromDisk` is the only native path a picked file takes, and the reason
 * it exists is the *kind* of request it makes: the native global `fetch` is
 * `expo/fetch`, which turns any Blob-like body into a `Uint8Array` before the
 * request starts, so `fetch(body: File)` allocates the whole video in the JS
 * heap. `createUploadTask` with `BINARY_CONTENT` hands the path to URLSession /
 * OkHttp instead.
 *
 * So these pin the request shape, not the file: PUT, BINARY_CONTENT, the uri
 * passed through untouched, headers preserved, progress mapped to 0…1, and a
 * cancelled task answered with null rather than a fake success.
 *
 * Run: cd apps/mobile && bun test lib/__tests__/native-file-upload.test.ts
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'

interface TaskCall {
  url: string
  uri: string
  options: {
    httpMethod?: string
    uploadType?: number
    headers?: Record<string, string>
  }
  callback?: (data: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void
}

const tasks: TaskCall[] = []
/** Anything that reads the file into JS would go through one of these. */
const heapReads: string[] = []
let taskResult: { status: number; body: string } | null = {
  status: 201,
  body: JSON.stringify({ attachment: { id: 'att-1' } }),
}
/** The progress event the native task replays; an unknown total reports 0. */
let progressEvent = { totalBytesSent: 30, totalBytesExpectedToSend: 120 }
const BINARY_CONTENT = 0
const MULTIPART = 1

mock.module('expo-file-system/legacy', () => ({
  FileSystemUploadType: { BINARY_CONTENT, MULTIPART },
  createUploadTask: (
    url: string,
    uri: string,
    options: TaskCall['options'],
    callback?: TaskCall['callback'],
  ) => {
    tasks.push({ url, uri, options, callback })
    return {
      uploadAsync: async () => {
        callback?.(progressEvent)
        return taskResult
      },
    }
  },
}))

// A caller reaching for these would be buffering the file again.
mock.module('expo-file-system', () => ({
  File: class {
    uri: string
    type = 'video/quicktime'
    constructor(uri: string) {
      this.uri = uri
    }
    async bytes() {
      heapReads.push(this.uri)
      return new Uint8Array(0)
    }
    async arrayBuffer() {
      heapReads.push(this.uri)
      return new ArrayBuffer(0)
    }
  },
}))

/** A global fetch here would be the buffering path; the task must not need it. */
const fetches: string[] = []
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetches.push(String(input))
  throw new Error('putFileFromDisk must not use global fetch')
}) as unknown as typeof fetch

const { putFileFromDisk } = await import('../native-file-upload')

const CLIP_URI = 'file:///var/mobile/tmp/IMG_1234.MOV'

describe('putFileFromDisk', () => {
  beforeEach(() => {
    tasks.length = 0
    heapReads.length = 0
    fetches.length = 0
    progressEvent = { totalBytesSent: 30, totalBytesExpectedToSend: 120 }
    taskResult = { status: 201, body: JSON.stringify({ attachment: { id: 'att-1' } }) }
  })

  test('streams the path as a binary PUT, never as multipart', async () => {
    await putFileFromDisk('http://api/conversations/c1/attachments?name=a.MOV', CLIP_URI, 'video/quicktime', {
      Cookie: 'session=test',
    })

    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.uri).toBe(CLIP_URI)
    expect(tasks[0]!.options.httpMethod).toBe('PUT')
    // The whole point: BINARY_CONTENT (the path) rather than MULTIPART (a part
    // the JS side has to encode).
    expect(tasks[0]!.options.uploadType).toBe(BINARY_CONTENT)
    expect(tasks[0]!.options.uploadType).not.toBe(MULTIPART)
    expect(tasks[0]!.options.headers).toEqual({
      'Content-Type': 'video/quicktime',
      Cookie: 'session=test',
    })
    expect(heapReads).toEqual([])
    expect(fetches).toEqual([])
  })

  test('the response status and body come back to the caller', async () => {
    const result = await putFileFromDisk('http://api/x', CLIP_URI, 'video/quicktime', {})

    expect(result).toEqual({ status: 201, body: JSON.stringify({ attachment: { id: 'att-1' } }) })
  })

  test('an error status is reported as-is, with its body', async () => {
    taskResult = { status: 413, body: JSON.stringify({ error: { message: 'Files are limited to 500 MB' } }) }

    const result = await putFileFromDisk('http://api/x', CLIP_URI, 'video/quicktime', {})

    expect(result?.status).toBe(413)
    expect(JSON.parse(result!.body).error.message).toContain('500 MB')
  })

  test('a cancelled upload is null, not a success with no body', async () => {
    taskResult = null

    expect(await putFileFromDisk('http://api/x', CLIP_URI, 'video/quicktime', {})).toBeNull()
  })

  test('progress is a 0…1 fraction of the declared total', async () => {
    const seen: number[] = []

    await putFileFromDisk('http://api/x', CLIP_URI, 'video/quicktime', {}, (f) => seen.push(f))

    expect(seen).toEqual([0.25])
  })

  test('an unknown total reports nothing rather than NaN', async () => {
    const seen: number[] = []
    progressEvent = { totalBytesSent: 0, totalBytesExpectedToSend: 0 }

    await putFileFromDisk('http://api/x', CLIP_URI, 'video/quicktime', {}, (f) => seen.push(f))

    expect(seen).toEqual([])
  })
})
