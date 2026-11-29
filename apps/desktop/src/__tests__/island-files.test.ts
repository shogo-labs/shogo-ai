// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — the island's files reach the main process as paths, and the bytes
 * only come back when something actually needs them.
 *
 * A drop the island has already uploaded is a reference: the main process must
 * hand it on, not read the file. Only the add-to-project text write needs the
 * bytes at all, and only while they are small.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, truncate, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { ISLAND_MAX_INLINE_READ_BYTES, readIslandFiles } from '../island-files'

const dir = await mkdtemp(join(tmpdir(), 'island-files-'))

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function makeFile(name: string, bytes: Uint8Array | string): Promise<string> {
  const path = join(dir, name)
  await writeFile(path, bytes)
  return path
}

describe('readIslandFiles', () => {
  test('hands an already-uploaded file on as a reference instead of reading it', async () => {
    const path = makePath('already-uploaded.bin')
    await writeFile(path, '')
    // Bigger than the inline cap: reading it would be exactly the 800 MB copy
    // this replaced, so a pass-through that returns the workspace URL proves
    // no read happened.
    await truncate(path, ISLAND_MAX_INLINE_READ_BYTES + 1024)

    const result = await readIslandFiles([
      {
        path,
        name: 'already-uploaded.bin',
        type: 'application/octet-stream',
        savedPath: 'files/already-uploaded.bin',
        url: 'http://agent.test/agent/workspace/download/files/already-uploaded.bin',
      },
    ])

    expect(result).toEqual({
      ok: true,
      attachments: [
        {
          name: 'already-uploaded.bin',
          type: 'application/octet-stream',
          dataUrl: 'http://agent.test/agent/workspace/download/files/already-uploaded.bin',
          savedPath: 'files/already-uploaded.bin',
        },
      ],
    })
  })

  test('inlines a small text file the add-to-project write needs', async () => {
    const path = await makeFile('notes.md', '# Hi')
    const result = await readIslandFiles([{ path, name: 'notes.md', type: 'text/markdown' }])
    expect(result).toEqual({
      ok: true,
      attachments: [
        {
          name: 'notes.md',
          type: 'text/markdown',
          dataUrl: `data:text/markdown;base64,${Buffer.from('# Hi', 'utf8').toString('base64')}`,
        },
      ],
    })
  })

  test('will not read a large file into a data URL', async () => {
    const path = makePath('huge.bin')
    await writeFile(path, '')
    await truncate(path, ISLAND_MAX_INLINE_READ_BYTES + 1)
    const result = await readIslandFiles([{ path, name: 'huge.bin', type: 'application/octet-stream' }])
    expect(result).toEqual({
      ok: true,
      attachments: [{ name: 'huge.bin', type: 'application/octet-stream', dataUrl: '' }],
    })
  })

  test('refuses a directory', async () => {
    const path = join(dir, 'a-folder')
    await mkdir(path, { recursive: true })
    const result = await readIslandFiles([{ path, name: 'a-folder', type: '' }])
    expect(result.ok).toBe(false)
  })
})

function makePath(name: string): string {
  return join(dir, name)
}
