// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `GET /agent/workspace/file-list?stat=1` — the index `shogo project push`
 * diffs against (SHO-656).
 *
 * Two properties matter and both are pinned here:
 *   - `entries` carries the size/mtime a diff needs, and the plain call (the
 *     ⌘P index) is unchanged.
 *   - the runtime-owned directories (`.git`, `node_modules`, build output) are
 *     absent, so a `--delete-remote` diff can never delete them.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceFileRoutes } from '../workspace-file-routes'

let root: string
let app: ReturnType<typeof workspaceFileRoutes>

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shogo-ws-file-list-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), '{"name":"bench"}')
  writeFileSync(join(root, 'src', 'App.tsx'), 'export {}\n')
  // Runtime-owned state a push must never touch.
  mkdirSync(join(root, 'node_modules', 'lib'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'no\n')
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'index.html'), '<html></html>\n')
  mkdirSync(join(root, '.git', 'objects'), { recursive: true })
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')

  app = workspaceFileRoutes({
    workspaceDir: root,
    filesDir: join(root, 'files'),
    getProjectRoot: () => root,
  })
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const request = (path: string) => app.fetch(new Request(`http://runtime${path}`))

describe('file-list', () => {
  test('stat=1 returns sizes and mtimes for every listed file', async () => {
    const res = await request('/agent/workspace/file-list?scope=project&stat=1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      files: string[]
      entries: Array<{ path: string; size: number; mtimeMs: number }>
      truncated: boolean
    }

    expect(body.files.sort()).toEqual(['package.json', 'src/App.tsx'])
    expect(body.entries.map((e) => e.path).sort()).toEqual(['package.json', 'src/App.tsx'])
    const pkg = body.entries.find((e) => e.path === 'package.json')!
    expect(pkg.size).toBe('{"name":"bench"}'.length)
    expect(pkg.mtimeMs).toBeGreaterThan(0)
    expect(body.truncated).toBe(false)
  })

  test('never lists .git, node_modules or build output — a delete diff cannot reach them', async () => {
    const res = await request('/agent/workspace/file-list?scope=project&stat=1')
    const body = (await res.json()) as { files: string[]; entries: Array<{ path: string }> }
    for (const listed of [...body.files, ...body.entries.map((e) => e.path)]) {
      expect(listed).not.toMatch(/^\.git\//)
      expect(listed).not.toMatch(/^node_modules\//)
      expect(listed).not.toMatch(/^dist\//)
    }
  })

  test('the plain ⌘P call is unchanged — no entries payload', async () => {
    const res = await request('/agent/workspace/file-list?scope=project')
    const body = (await res.json()) as { files: string[]; entries?: unknown }
    expect(body.files.length).toBeGreaterThan(0)
    expect(body.entries).toBeUndefined()
  })
})
