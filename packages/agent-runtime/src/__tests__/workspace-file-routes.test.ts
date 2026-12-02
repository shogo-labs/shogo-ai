// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace file API against a real merged root, laid out the way the API's
 * RuntimeManager builds one for a folder-linked project:
 *
 *   merged/                     WORKSPACE_DIR
 *     AGENTS.md, files/         Shogo scaffolding
 *     project-1/  -> user/      the anchor mount (junction / dir symlink)
 *   user/                       the user's own repo
 *
 * The IDE addresses files with `?scope=project` in the project's path space
 * (what Source Control shows: `agents/BuildingBlocks/main_block.py`); the
 * agent-files panel and chat downloads use the default merged-root space.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import {
  projectScopeRoot,
  resolveWithinRoot,
  scopeCanvasEvent,
  workspaceFileRoutes,
  workspaceRelativePath,
} from '../workspace-file-routes'

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'
/** 100 known bytes, so a ranged read can be asserted byte by byte (SHO-387). */
const RANGE_BODY = Array.from({ length: 100 }, (_, index) => String(index % 10)).join('')
const ANCHOR = 'project-1'

let base: string
let merged: string
let user: string
let filesDir: string
let written: Array<[string, string]>
let deleted: string[]
let app: ReturnType<typeof workspaceFileRoutes>

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'shogo-ws-file-routes-'))
  merged = join(base, 'merged')
  user = join(base, 'user')
  filesDir = join(merged, 'files')
  mkdirSync(join(user, 'agents', 'BuildingBlocks'), { recursive: true })
  writeFileSync(join(user, 'agents', 'BuildingBlocks', 'main_block.py'), 'print("hello")\n')
  writeFileSync(join(user, 'app.py'), 'app = 1\n')
  mkdirSync(filesDir, { recursive: true })
  writeFileSync(join(filesDir, 'upload.txt'), 'uploaded\n')
  writeFileSync(join(filesDir, 'range.mp4'), RANGE_BODY)
  writeFileSync(join(merged, 'AGENTS.md'), '# agents\n')
  symlinkSync(user, join(merged, ANCHOR), DIR_LINK_TYPE)
  // A sibling whose name extends the merged root's: `startsWith(root)` alone admits it.
  mkdirSync(`${merged}-evil`, { recursive: true })
  writeFileSync(join(`${merged}-evil`, 'secret.txt'), 'secret\n')
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

beforeEach(() => {
  written = []
  deleted = []
  app = workspaceFileRoutes({
    workspaceDir: merged,
    filesDir,
    getProjectRoot: () => projectScopeRoot(merged, ANCHOR),
    onFileWritten: (rel, abs) => written.push([rel, abs]),
    onFileDeleted: (rel) => deleted.push(rel),
  })
})

const request = (path: string, init?: RequestInit) => app.fetch(new Request(`http://runtime${path}`, init))
const encode = (p: string) => p.split('/').map(encodeURIComponent).join('/')

describe('?scope=project (the IDE path space)', () => {
  test('tree is rooted at the project, not the merged root', async () => {
    const res = await request('/agent/workspace/tree?scope=project')
    expect(res.status).toBe(200)
    const { tree } = (await res.json()) as { tree: Array<{ name: string; path: string; type: string }> }
    const names = tree.map((n) => n.name).sort()
    expect(names).toEqual(['agents', 'app.py'])
    expect(tree.find((n) => n.name === 'agents')).toEqual(expect.objectContaining({ type: 'directory', path: 'agents' }))
  })

  test('lazy subtree paths stay project-relative', async () => {
    const res = await request('/agent/workspace/tree?scope=project&path=agents')
    const { tree } = (await res.json()) as { tree: Array<{ name: string; path: string }> }
    expect(tree.map((n) => n.path)).toEqual(['agents/BuildingBlocks'])
  })

  test('reads a file by the path Source Control reports', async () => {
    const res = await request(`/agent/workspace/files/${encode('agents/BuildingBlocks/main_block.py')}?scope=project`)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { content: string }).content).toBe('print("hello")\n')
  })

  test('a missing project path is a 404, not a fallback into files/', async () => {
    const res = await request('/agent/workspace/files/upload.txt?scope=project')
    expect(res.status).toBe(404)
  })

  test('writes land in the user folder and are reported in the merged-root path space', async () => {
    const res = await request('/agent/workspace/files/src/new.ts?scope=project', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'export {}\n' }),
    })
    expect(res.status).toBe(200)
    expect(readFileSync(join(user, 'src', 'new.ts'), 'utf8')).toBe('export {}\n')
    expect(existsSync(join(merged, 'src'))).toBe(false)
    expect(written.map(([rel]) => rel)).toEqual([`${ANCHOR}/src/new.ts`])
  })

  test('mkdir creates the folder in the project, not in files/', async () => {
    const res = await request('/agent/workspace/mkdir?scope=project', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'docs/guides' }),
    })
    expect(res.status).toBe(200)
    expect(existsSync(join(user, 'docs', 'guides'))).toBe(true)
    expect(existsSync(join(filesDir, 'docs'))).toBe(false)
  })

  test('delete removes the project file', async () => {
    writeFileSync(join(user, 'tmp.txt'), 'x')
    const res = await request('/agent/workspace/files/tmp.txt?scope=project', { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(existsSync(join(user, 'tmp.txt'))).toBe(false)
    expect(deleted).toEqual([`${ANCHOR}/tmp.txt`])
  })

  test('download serves project bytes', async () => {
    const res = await request('/agent/workspace/download/app.py?scope=project')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('app = 1\n')
  })
})

/**
 * A `<video>`/AVPlayer asks for byte ranges before it will play, and seeks with
 * one. This route read the whole file and answered 200, so a 300 MB mp4
 * downloaded in full before the first frame (SHO-387).
 */
describe('download ranges', () => {
  const download = (init?: RequestInit) =>
    request('/agent/workspace/download/range.mp4', init)

  test('advertises ranges and streams the whole file without one', async () => {
    const res = await download()

    expect(res.status).toBe(200)
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('content-length')).toBe('100')
    expect(await res.text()).toBe(RANGE_BODY)
  })

  test('answers a byte range with 206 and its content-range', async () => {
    const res = await download({ headers: { range: 'bytes=10-19' } })

    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 10-19/100')
    expect(res.headers.get('content-length')).toBe('10')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(await res.text()).toBe('0123456789')
  })

  test('answers a suffix range with the final bytes', async () => {
    const res = await download({ headers: { range: 'bytes=-5' } })

    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 95-99/100')
    expect(await res.text()).toBe('56789')
  })

  test('answers an open-ended range to the end of the file', async () => {
    const res = await download({ headers: { range: 'bytes=95-' } })

    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 95-99/100')
    expect(await res.text()).toBe('56789')
  })

  test('answers a range past the end with 416 and the file size', async () => {
    const res = await download({ headers: { range: 'bytes=500-' } })

    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */100')
  })
})

describe('default (merged-root) path space', () => {
  test('lists the anchor mount as a directory', async () => {
    const res = await request('/agent/workspace/tree')
    const { tree } = (await res.json()) as { tree: Array<{ name: string; type: string }> }
    expect(tree.find((n) => n.name === ANCHOR)?.type).toBe('directory')
  })

  test('keeps the files/ fallback for agent-files panel paths', async () => {
    const res = await request('/agent/workspace/files/upload.txt')
    expect(res.status).toBe(200)
    expect(((await res.json()) as { content: string }).content).toBe('uploaded\n')
  })

  test('mkdir still resolves under files/', async () => {
    const res = await request('/agent/workspace/mkdir', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'reports' }),
    })
    expect(res.status).toBe(200)
    expect(existsSync(join(filesDir, 'reports'))).toBe(true)
  })
})

describe('conditional reads (ETag / 304)', () => {
  test('a read returns a weak ETag derived from mtime and size', async () => {
    const res = await request('/agent/workspace/files/app.py?scope=project')
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toMatch(/^W\/"\d+-\d+"$/)
  })

  test('a matching If-None-Match is a bodiless 304 that still carries the ETag', async () => {
    const first = await request('/agent/workspace/files/app.py?scope=project')
    const etag = first.headers.get('etag')!

    const second = await request('/agent/workspace/files/app.py?scope=project', {
      headers: { 'if-none-match': etag },
    })
    expect(second.status).toBe(304)
    expect(second.headers.get('etag')).toBe(etag)
    expect(await second.text()).toBe('')
  })

  test('a changed file returns 200 with the new ETag and content', async () => {
    const first = await request('/agent/workspace/files/app.py?scope=project')
    const etag = first.headers.get('etag')!
    // A different length guarantees a different ETag even inside one mtime tick.
    writeFileSync(join(user, 'app.py'), 'app = 2 # changed\n')
    try {
      const second = await request('/agent/workspace/files/app.py?scope=project', {
        headers: { 'if-none-match': etag },
      })
      expect(second.status).toBe(200)
      expect(second.headers.get('etag')).not.toBe(etag)
      expect(((await second.json()) as { content: string }).content).toBe('app = 2 # changed\n')
    } finally {
      writeFileSync(join(user, 'app.py'), 'app = 1\n')
    }
  })

  test('binary files get the same ETag / 304 treatment', async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff])
    writeFileSync(join(user, 'blob.bin'), bytes)
    try {
      const first = await request('/agent/workspace/files/blob.bin?scope=project')
      expect(first.status).toBe(200)
      const etag = first.headers.get('etag')!
      expect(etag).toMatch(/^W\/"/)

      const second = await request('/agent/workspace/files/blob.bin?scope=project', {
        headers: { 'if-none-match': etag },
      })
      expect(second.status).toBe(304)
      expect(await second.text()).toBe('')
    } finally {
      rmSync(join(user, 'blob.bin'), { force: true })
    }
  })

  test('If-None-Match is a list and may drop the weak prefix', async () => {
    const first = await request('/agent/workspace/files/app.py?scope=project')
    const etag = first.headers.get('etag')!
    const strong = etag.replace(/^W\//, '')

    const res = await request('/agent/workspace/files/app.py?scope=project', {
      headers: { 'if-none-match': `W/"other-1", ${strong}` },
    })
    expect(res.status).toBe(304)
  })
})

describe('directories are rejected cleanly', () => {
  test.each([
    ['GET', `/agent/workspace/files/${ANCHOR}`],
    ['GET', `/agent/workspace/download/${ANCHOR}`],
    ['DELETE', `/agent/workspace/files/${ANCHOR}`],
    ['GET', '/agent/workspace/files/agents?scope=project'],
  ])('%s %s -> 400', async (method, path) => {
    const res = await request(path, { method })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('Path is a directory')
  })

  test('PUT onto a directory -> 400 and the directory survives', async () => {
    const res = await request('/agent/workspace/files/agents?scope=project', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'x' }),
    })
    expect(res.status).toBe(400)
    expect(existsSync(join(user, 'agents', 'BuildingBlocks', 'main_block.py'))).toBe(true)
  })
})

describe('native rename and recursive delete (IDE path space)', () => {
  const post = (body: unknown) =>
    request('/agent/workspace/rename?scope=project', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const scratch = () => join(user, 'scratch')

  beforeEach(() => {
    rmSync(scratch(), { recursive: true, force: true })
    mkdirSync(join(scratch(), 'dir', 'nested'), { recursive: true })
    writeFileSync(join(scratch(), 'a.txt'), 'A')
    writeFileSync(join(scratch(), 'dir', 'nested', 'deep.txt'), 'deep')
    writeFileSync(join(scratch(), 'img.bin'), Buffer.from([0, 255, 1, 254]))
  })

  test('renames a file', async () => {
    const res = await post({ from: 'scratch/a.txt', to: 'scratch/b.txt' })
    expect(res.status).toBe(200)
    expect(existsSync(join(scratch(), 'a.txt'))).toBe(false)
    expect(readFileSync(join(scratch(), 'b.txt'), 'utf8')).toBe('A')
    expect(deleted.length).toBe(1)
    expect(written.length).toBe(1)
  })

  test('renames a binary file without corrupting it', async () => {
    const res = await post({ from: 'scratch/img.bin', to: 'scratch/img2.bin' })
    expect(res.status).toBe(200)
    expect([...readFileSync(join(scratch(), 'img2.bin'))]).toEqual([0, 255, 1, 254])
  })

  test('renames a folder with its contents', async () => {
    const res = await post({ from: 'scratch/dir', to: 'scratch/renamed' })
    expect(res.status).toBe(200)
    expect(existsSync(join(scratch(), 'dir'))).toBe(false)
    expect(readFileSync(join(scratch(), 'renamed', 'nested', 'deep.txt'), 'utf8')).toBe('deep')
  })

  test('moves into a not-yet-existing parent', async () => {
    const res = await post({ from: 'scratch/a.txt', to: 'scratch/new/parent/a.txt' })
    expect(res.status).toBe(200)
    expect(readFileSync(join(scratch(), 'new', 'parent', 'a.txt'), 'utf8')).toBe('A')
  })

  test('case-only rename keeps the file (does not delete it)', async () => {
    const res = await post({ from: 'scratch/a.txt', to: 'scratch/A.txt' })
    expect(res.status).toBe(200)
    expect(readFileSync(join(scratch(), 'A.txt'), 'utf8')).toBe('A')
    const { readdirSync } = await import('node:fs')
    expect(readdirSync(scratch())).toContain('A.txt')
    expect(readdirSync(scratch())).not.toContain('a.txt')
  })

  test('refuses to overwrite an existing destination', async () => {
    writeFileSync(join(scratch(), 'b.txt'), 'B')
    const res = await post({ from: 'scratch/a.txt', to: 'scratch/b.txt' })
    expect(res.status).toBe(409)
    expect(readFileSync(join(scratch(), 'a.txt'), 'utf8')).toBe('A')
    expect(readFileSync(join(scratch(), 'b.txt'), 'utf8')).toBe('B')
  })

  test('refuses to move a folder into itself', async () => {
    const res = await post({ from: 'scratch/dir', to: 'scratch/dir/nested/dir' })
    expect(res.status).toBe(400)
    expect(existsSync(join(scratch(), 'dir', 'nested', 'deep.txt'))).toBe(true)
  })

  test('rejects traversal and missing sources', async () => {
    expect((await post({ from: 'scratch/a.txt', to: '../../etc/x' })).status).toBe(400)
    expect((await post({ from: 'scratch/nope.txt', to: 'scratch/x.txt' })).status).toBe(404)
    expect((await post({ from: 'scratch/a.txt' })).status).toBe(400)
  })

  test('DELETE ?recursive=true removes a folder tree', async () => {
    const res = await request('/agent/workspace/files/scratch/dir?scope=project&recursive=true', {
      method: 'DELETE',
    })
    expect(res.status).toBe(200)
    expect(existsSync(join(scratch(), 'dir'))).toBe(false)
    expect(deleted.length).toBe(1)
  })

  test('DELETE without recursive still refuses a folder', async () => {
    const res = await request('/agent/workspace/files/scratch/dir?scope=project', { method: 'DELETE' })
    expect(res.status).toBe(400)
    expect(existsSync(join(scratch(), 'dir'))).toBe(true)
  })
})

describe('documented file-API shapes (SHO-418)', () => {
  test('text round-trip reports a byte count, not a UTF-16 length', async () => {
    const text = 'héllo — 世界\n'
    const put = await request('/agent/workspace/files/notes/unicode.txt', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text }),
    })
    expect(put.status).toBe(200)
    const putBody = (await put.json()) as { bytes: number; encoding: string }
    expect(putBody.encoding).toBe('utf-8')
    expect(putBody.bytes).toBe(Buffer.byteLength(text, 'utf-8'))
    // The bug this pins: `content.length` counts UTF-16 units, so a non-ASCII
    // string reported fewer bytes than the file actually holds.
    expect(putBody.bytes).toBeGreaterThan(text.length)

    const get = await request('/agent/workspace/files/notes/unicode.txt')
    expect(get.status).toBe(200)
    const getBody = (await get.json()) as { path: string; content: string; encoding: string; bytes: number }
    expect(getBody).toEqual({
      path: 'notes/unicode.txt',
      content: text,
      encoding: 'utf-8',
      bytes: Buffer.byteLength(text, 'utf-8'),
    })
  })

  test('base64 round-trip returns contentBase64 and the raw byte count', async () => {
    const raw = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe])
    const put = await request('/agent/workspace/files/notes/blob.bin', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentBase64: raw.toString('base64') }),
    })
    expect(put.status).toBe(200)
    expect((await put.json()) as { ok: boolean; path: string; bytes: number; encoding: string }).toEqual({
      ok: true,
      path: 'notes/blob.bin',
      bytes: raw.length,
      encoding: 'base64',
    })

    const get = await request('/agent/workspace/files/notes/blob.bin')
    const body = (await get.json()) as { path: string; contentBase64: string; encoding: string; bytes: number }
    expect(body).toEqual({
      path: 'notes/blob.bin',
      contentBase64: raw.toString('base64'),
      encoding: 'base64',
      bytes: raw.length,
    })
  })
})

describe('resolveWithinRoot', () => {
  test('rejects a sibling directory whose name extends the root', () => {
    expect(resolveWithinRoot(merged, '../merged-evil/secret.txt')).toBeNull()
  })

  test('rejects parent traversal and accepts descendants', () => {
    expect(resolveWithinRoot(merged, '../user/app.py')).toBeNull()
    expect(resolveWithinRoot(merged, 'files/upload.txt')).toBe(join(merged, 'files', 'upload.txt'))
  })

  test.skipIf(process.platform !== 'win32' && process.platform !== 'darwin')(
    'is case-insensitive where the filesystem is',
    () => {
      expect(resolveWithinRoot(merged.toUpperCase(), 'files/upload.txt')).not.toBeNull()
    },
  )

  // A Windows host mints `file:///C:/Users/…`, and a chat opened on another
  // machine hands that path to `/agent/workspace/download/*` exactly as it is.
  // `path.win32` proves the resolution here, on whatever OS the suite runs.
  test('resolves a drive path as absolute, and only inside a root on the same drive', () => {
    const win = win32
    const root = 'C:\\Users\\me\\Shogo\\workspaces\\proj'
    expect(resolveWithinRoot(root, 'C:/Users/me/Shogo/workspaces/proj/out/clip 1.mp4', win)).toBe(
      'C:\\Users\\me\\Shogo\\workspaces\\proj\\out\\clip 1.mp4',
    )
    // Outside the root the runtime may serve: the viewer says the file is on
    // its host instead of answering "File not found" (SHO-630).
    expect(resolveWithinRoot(root, 'C:/Users/me/Pictures/clip.mp4', win)).toBeNull()
    expect(resolveWithinRoot(root, 'D:/Users/me/Shogo/workspaces/proj/out/clip.mp4', win)).toBeNull()
  })
})

describe('projectScopeRoot', () => {
  test('is the anchor mount on a workspace runtime', () => {
    expect(projectScopeRoot(merged, ANCHOR)).toBe(join(merged, ANCHOR))
  })

  test('falls back to the workspace dir without an anchor or before its mount exists', () => {
    expect(projectScopeRoot(merged, undefined)).toBe(merged)
    expect(projectScopeRoot(merged, 'not-mounted-yet')).toBe(merged)
  })
})

describe('scopeCanvasEvent', () => {
  const prefix = () => workspaceRelativePath(merged, join(merged, ANCHOR))

  test('the scope prefix of the anchor mount is its mount name', () => {
    expect(prefix()).toBe(ANCHOR)
  })

  test('strips the project prefix from file events inside the project', () => {
    expect(scopeCanvasEvent({ type: 'file.changed', path: `${ANCHOR}/src/a.ts`, mtime: 1 }, prefix()))
      .toEqual({ type: 'file.changed', path: 'src/a.ts', mtime: 1 })
    expect(scopeCanvasEvent({ type: 'file.deleted', path: `${ANCHOR}/b.ts` }, prefix()))
      .toEqual({ type: 'file.deleted', path: 'b.ts' })
  })

  test('drops file events outside the project, including a sibling sharing the prefix', () => {
    expect(scopeCanvasEvent({ type: 'file.changed', path: 'AGENTS.md', mtime: 1 }, prefix())).toBeNull()
    expect(scopeCanvasEvent({ type: 'file.changed', path: `${ANCHOR}-2/a.ts`, mtime: 1 }, prefix())).toBeNull()
  })

  test('passes non-file events and unscoped streams through', () => {
    expect(scopeCanvasEvent({ type: 'reload' }, prefix())).toEqual({ type: 'reload' })
    const event = { type: 'file.changed' as const, path: 'AGENTS.md', mtime: 1 }
    expect(scopeCanvasEvent(event, '')).toBe(event)
  })
})

describe('native copy (IDE path space)', () => {
  const copy = (body: unknown) =>
    request('/agent/workspace/copy?scope=project', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const scratch = () => join(user, 'scratch-copy')

  beforeEach(() => {
    rmSync(scratch(), { recursive: true, force: true })
    mkdirSync(join(scratch(), 'dir', 'nested'), { recursive: true })
    writeFileSync(join(scratch(), 'a.txt'), 'A')
    writeFileSync(join(scratch(), 'dir', 'nested', 'deep.txt'), 'deep')
    writeFileSync(join(scratch(), 'img.bin'), Buffer.from([0, 255, 1, 254]))
  })

  test('copies a file and leaves the source', async () => {
    const res = await copy({ from: 'scratch-copy/a.txt', to: 'scratch-copy/b.txt' })
    expect(res.status).toBe(200)
    expect(readFileSync(join(scratch(), 'b.txt'), 'utf8')).toBe('A')
    expect(existsSync(join(scratch(), 'a.txt'))).toBe(true)
  })

  test('copies binary files byte-for-byte', async () => {
    await copy({ from: 'scratch-copy/img.bin', to: 'scratch-copy/img2.bin' })
    expect([...readFileSync(join(scratch(), 'img2.bin'))]).toEqual([0, 255, 1, 254])
  })

  test('copies folders recursively', async () => {
    const res = await copy({ from: 'scratch-copy/dir', to: 'scratch-copy/dir-copy' })
    expect(res.status).toBe(200)
    expect(readFileSync(join(scratch(), 'dir-copy', 'nested', 'deep.txt'), 'utf8')).toBe('deep')
  })

  test('refuses to overwrite (409), copy into itself (400), escape the root (400), missing source (404)', async () => {
    expect((await copy({ from: 'scratch-copy/a.txt', to: 'scratch-copy/img.bin' })).status).toBe(409)
    expect((await copy({ from: 'scratch-copy/dir', to: 'scratch-copy/dir/nested/x' })).status).toBe(400)
    expect((await copy({ from: 'scratch-copy/a.txt', to: '../escape.txt' })).status).toBe(400)
    expect((await copy({ from: 'scratch-copy/nope', to: 'scratch-copy/x' })).status).toBe(404)
    expect(readFileSync(join(scratch(), 'img.bin')).length).toBe(4)
  })
})

describe('raw-body writes (SHO-627)', () => {
  test('a non-JSON content-type streams the request body to the file', async () => {
    const bytes = new Uint8Array([0, 255, 128, 1, 2, 3])
    const res = await request('/agent/workspace/files/uploads/clip.bin?scope=project', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { bytes: number; encoding: string }
    expect(body.bytes).toBe(bytes.byteLength)
    expect(body.encoding).toBe('raw')
    expect([...readFileSync(join(user, 'uploads', 'clip.bin'))]).toEqual([...bytes])
    // The file watcher / indexer is told, exactly as for a JSON write.
    expect(written.map(([rel]) => rel)).toContain(`${ANCHOR}/uploads/clip.bin`)
  })

  test('a raw write byte-for-byte replaces an existing file and leaves no temp file', async () => {
    writeFileSync(join(user, 'replace.bin'), 'old-content')
    const res = await request('/agent/workspace/files/replace.bin?scope=project', {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: new Uint8Array([9, 8, 7]),
    })

    expect(res.status).toBe(200)
    expect([...readFileSync(join(user, 'replace.bin'))]).toEqual([9, 8, 7])
    expect(readdirSync(user).filter((name) => name.includes('.shogo-write-'))).toEqual([])
  })

  test('a JSON content-type still takes the documented content/contentBase64 path', async () => {
    const res = await request('/agent/workspace/files/json.txt?scope=project', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'hello json' }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { encoding: string }
    expect(body.encoding).toBe('utf-8')
    expect(readFileSync(join(user, 'json.txt'), 'utf8')).toBe('hello json')
  })

  test('a body past the old 25 MB drop ceiling lands whole and reads back by size', async () => {
    // The IDE drop in a local-mode workspace (SHO-627): no cap, streamed write.
    // The whole point is that a file the old base64-over-JSON ceiling refused
    // now arrives byte-for-byte.
    const bytes = new Uint8Array(26 * 1024 * 1024).fill(0x78)
    const res = await request('/agent/workspace/files/notes/big.bin?scope=project', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    })

    expect(res.status).toBe(200)
    expect(((await res.json()) as { bytes: number }).bytes).toBe(bytes.byteLength)
    expect(statSync(join(user, 'notes', 'big.bin')).size).toBe(bytes.byteLength)

    const read = await request('/agent/workspace/files/notes/big.bin?scope=project')
    expect(read.status).toBe(200)
    expect(((await read.json()) as { bytes: number }).bytes).toBe(bytes.byteLength)
  })
})
