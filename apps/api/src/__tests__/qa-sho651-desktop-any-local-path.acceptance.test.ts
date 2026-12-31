// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-651 QA acceptance — on the desktop, the machine serves any absolute path.
 *
 * The bug was a chat `file://` link to a real file on Russell's Mac (`~/Downloads`,
 * `os.tmpdir()`, a QA scratch dir) answering 403 `forbidden_path` ("This file is
 * outside your Shogo folders on this computer"), because the route compared the
 * real path against the workspaces dir and every folder-linked project root.
 * Russell's decision (2026-12-01): on desktop, serve any absolute path.
 *
 * This drives the **real local composer** (`createLocalApp`, what
 * `apps/api/src/local-server.ts` serves) over real HTTP against a real SQLite
 * database with the desktop migration history — not the route mounted in
 * isolation — and reads a file that sits in `os.tmpdir()`, outside
 * `workspacesDir` and outside any project root. The old refusal is gone; what
 * is still refused is what the app cannot act on: a path that names nothing
 * (404) and a path that is not a file path on this OS (400). Auth is unchanged:
 * still 401 without the desktop session.
 *
 * `file:reveal` / `file:open` are Electron IPC, so their handlers are covered by
 * `apps/desktop/src/__tests__/local-file-target.test.ts` (injected `shell`); the
 * last test here is the wiring proof that `main.ts` delegates to exactly those
 * functions and no allowlist resolver is left behind.
 *
 *   bun --no-env-file --conditions=development test src/__tests__/qa-sho651-desktop-any-local-path.acceptance.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'
import { tunnelHeaders } from './helpers/tunnel-auth'

const { dir } = setupChannelsTestDb()
const workspacesDir = realpathSync(mkdtempSync(join(tmpdir(), 'sho651-ws-')))
// Two temp dirs, both outside every Shogo folder: `workspacesDir` stands in for
// the desktop's workspaces dir, `outsideDir` for the user's own files.
const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'sho651-outside-')))
process.env.WORKSPACES_DIR = workspacesDir

const { prisma } = await import('../lib/prisma')
const { hashApiKey } = await import('../lib/api-keys-mint')
const { createLocalApp } = await import('../app/create-local-app')

const db = prisma as any
const app = createLocalApp().app

let seed: SeededWorkspace

/**
 * The local window's own credential: a local API key, which is how a read made
 * on this machine authenticates (`via: 'apiKey'`). A request stamped by the
 * cloud tunnel is refused by the route itself (SHO-755).
 */
const LOCAL_WINDOW_KEY = 'shogo_sk_localwindowtestkey0000000000000000000000000000'

const OUTSIDE_NOTE = '# a file the Shogo folders do not contain\n'
const RANGE_BODY = Array.from({ length: 100 }, (_, index) => String(index % 10)).join('')

beforeAll(async () => {
  seed = await seedWorkspace(db)
  await db.apiKey.create({
    data: {
      name: 'local window',
      keyHash: await hashApiKey(LOCAL_WINDOW_KEY),
      keyPrefix: LOCAL_WINDOW_KEY.slice(0, 16),
      workspaceId: seed.workspaceId,
      userId: seed.owner,
      kind: 'user',
    },
  })
  mkdirSync(join(workspacesDir, 'proj-a'), { recursive: true })
  writeFileSync(join(workspacesDir, 'proj-a', 'inside.txt'), 'inside the workspaces dir')
  writeFileSync(join(outsideDir, 'note.md'), OUTSIDE_NOTE)
  writeFileSync(join(outsideDir, 'clip.mp4'), RANGE_BODY)
  symlinkSync(outsideDir, join(workspacesDir, 'escape'))
})

afterAll(async () => {
  await db.$disconnect?.()
  for (const path of [workspacesDir, outsideDir, dir]) rmSync(path, { recursive: true, force: true })
})

/** A read from the desktop's own window, authenticated as this machine. */
function read(filePath: string, init: RequestInit = {}, authenticated = true) {
  return app.request(`/api/local-files?path=${encodeURIComponent(filePath)}`, {
    ...init,
    headers: {
      ...(authenticated ? { authorization: `Bearer ${LOCAL_WINDOW_KEY}` } : {}),
      ...(init.headers ?? {}),
    },
  })
}

describe('a file outside every Shogo folder is served on the desktop', () => {
  test('serves a file in the OS temp dir with its bytes and headers', async () => {
    const res = await read(join(outsideDir, 'note.md'))

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(OUTSIDE_NOTE)
    expect(res.headers.get('content-type')).toBe('text/markdown')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  test('follows a symlink inside the workspace that points outside it', async () => {
    const res = await read(join(workspacesDir, 'escape', 'note.md'))

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(OUTSIDE_NOTE)
  })

  test('a video there still answers a byte range with 206', async () => {
    const res = await read(join(outsideDir, 'clip.mp4'), { headers: { range: 'bytes=0-9' } })

    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 0-9/100')
    expect(await res.text()).toBe('0123456789')
  })

  test('the old refusal is gone: no 403 and no "outside your Shogo folders"', async () => {
    const res = await read(join(outsideDir, 'note.md'))

    expect(res.status).not.toBe(403)
    expect(await res.text()).not.toContain('outside your Shogo folders')
  })
})

describe('what the desktop still refuses', () => {
  test('a path that names nothing is 404 file_not_found', async () => {
    const res = await read(join(outsideDir, 'gone.pdf'))

    expect(res.status).toBe(404)
    expect(((await res.json()) as any).error.code).toBe('file_not_found')
  })

  test('a directory is 404 file_not_found', async () => {
    const res = await read(outsideDir)

    expect(res.status).toBe(404)
    expect(((await res.json()) as any).error.code).toBe('file_not_found')
  })

  test('a relative path is 400 invalid_path', async () => {
    const res = await read('Downloads/note.md')

    expect(res.status).toBe(400)
    expect(((await res.json()) as any).error.code).toBe('invalid_path')
  })

  test('a path written for another OS is 400 invalid_path', async () => {
    const otherOs = process.platform === 'win32' ? '/Users/russell/note.md' : 'C:\\Users\\russell\\note.md'
    const res = await read(otherOs)

    expect(res.status).toBe(400)
    expect(((await res.json()) as any).error.code).toBe('invalid_path')
  })

  test('a request with no desktop session is still 401', async () => {
    const res = await read(join(outsideDir, 'note.md'), {}, false)

    expect(res.status).toBe(401)
    expect(((await res.json()) as any).error.code).toBe('unauthorized')
  })
})

describe('a request that arrived over the paired-device tunnel is refused (SHO-755)', () => {
  test('a tunnel-stamped read of an existing path is 403 — the desktop gate answers first', async () => {
    const res = await app.request(
      `/api/local-files?path=${encodeURIComponent(join(outsideDir, 'note.md'))}`,
      { headers: tunnelHeaders(seed.owner) },
    )

    expect(res.status).toBe(403)
    // The tunnel gate in `createApp` refuses the path (it is not on the remote
    // allow-list); the route's own check is the second line — see
    // `routes/__tests__/local-file-read.test.ts`.
    expect(((await res.json()) as any).error.code).toBe('remote_access_path_refused')
  })

  test('a local-window read of the same path still answers 200', async () => {
    const res = await read(join(outsideDir, 'note.md'))

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(OUTSIDE_NOTE)
  })
})

describe('the Electron IPC is wired to the same resolver', () => {
  test('file:reveal / file:open delegate to local-file-target, with no allowlist left', () => {
    const main = readFileSync(resolve(import.meta.dir, '../../../../apps/desktop/src/main.ts'), 'utf-8')

    expect(main).toMatch(/ipcMain\.handle\('file:reveal'[^\n]*revealLocalFile\(filePath, shell\)/)
    expect(main).toMatch(/ipcMain\.handle\('file:open'[^\n]*openLocalFile\(filePath, shell\)/)
    expect(main).not.toContain('local-file-roots')
    expect(main).not.toContain('resolveAllowedLocalFile')
    expect(main).not.toContain('path_not_allowed')
  })
})
