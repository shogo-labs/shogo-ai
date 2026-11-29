// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — `putConversationFileStream` writes a request body to disk without
 * holding it in memory, and leaves nothing behind when the body aborts.
 *
 * Local mode is where the stream writer runs (cloud reads the body and hands it
 * to the object store), so these tests point `SHOGO_DATA_DIR` at a temp
 * directory and assert on the files that land there.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const { putConversationFileStream } = await import('../conversation-files')

const originalLocalMode = process.env.SHOGO_LOCAL_MODE
const originalDataDir = process.env.SHOGO_DATA_DIR

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shogo-stream-write-'))
  process.env.SHOGO_LOCAL_MODE = 'true'
  process.env.SHOGO_DATA_DIR = dir
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

afterAll(() => {
  if (originalLocalMode === undefined) delete process.env.SHOGO_LOCAL_MODE
  else process.env.SHOGO_LOCAL_MODE = originalLocalMode
  if (originalDataDir === undefined) delete process.env.SHOGO_DATA_DIR
  else process.env.SHOGO_DATA_DIR = originalDataDir
})

function chunked(parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

const key = 'artifacts/conversations/ws-1/conv-1/file.bin'
const storedPath = () => join(dir, 'conversation-files', key)
const storedDir = () => join(dir, 'conversation-files', 'artifacts/conversations/ws-1/conv-1')

describe('putConversationFileStream (SHO-627)', () => {
  it('writes every byte, creates the key directories and returns the count', async () => {
    const body = new TextEncoder().encode('hello streamed world')
    const written = await putConversationFileStream(key, chunked([body.slice(0, 5), body.slice(5)]), 'application/octet-stream')

    expect(written).toBe(body.byteLength)
    expect(readFileSync(storedPath()).equals(Buffer.from(body))).toBe(true)
  })

  it('renames the finished temp file into place — no partial left behind', async () => {
    await putConversationFileStream(key, chunked([new Uint8Array([1, 2, 3])]), 'application/octet-stream')

    const entries = readdirSync(storedDir())
    expect(entries).toEqual(['file.bin'])
    expect(entries.some((name) => name.includes('.partial-'))).toBe(false)
  })

  it('removes the temp file when the body aborts mid-stream', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
        controller.error(new Error('client went away'))
      },
    })

    await expect(putConversationFileStream(key, broken, 'application/octet-stream')).rejects.toThrow('client went away')

    expect(existsSync(storedPath())).toBe(false)
    const entries = readdirSync(storedDir())
    expect(entries.filter((name) => name.includes('.partial-'))).toEqual([])
  })

  it('refuses a missing body instead of storing an empty file', async () => {
    await expect(putConversationFileStream(key, null, 'application/octet-stream')).rejects.toThrow('Empty request body')
    expect(existsSync(storedDir())).toBe(false)
  })
})
