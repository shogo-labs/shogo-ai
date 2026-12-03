// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  freezeAppWrites,
  isAppWriteFrozen,
  isSqliteFile,
  snapshotAppDatabase,
  thawAppWrites,
} from './app-data-transfer'

const dirs: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'app-data-transfer-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  thawAppWrites()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('snapshotAppDatabase', () => {
  it('returns null when the app has no database', async () => {
    const dir = scratch()
    expect(await snapshotAppDatabase(join(dir, 'missing.db'), dir)).toBeNull()
  })

  it('copies rows still held in the WAL', async () => {
    const dir = scratch()
    const dbPath = join(dir, 'dev.db')
    const live = new Database(dbPath)
    live.exec('PRAGMA journal_mode = WAL')
    live.exec('CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT)')
    live.run('INSERT INTO note (body) VALUES (?)', ['kept'])

    const copy = await snapshotAppDatabase(dbPath, dir)
    live.close()

    expect(copy).not.toBeNull()
    expect(await isSqliteFile(copy!)).toBe(true)
    const restored = new Database(copy!, { readonly: true })
    expect(restored.query('SELECT body FROM note').all()).toEqual([{ body: 'kept' }])
    restored.close()
  })
})

describe('isSqliteFile', () => {
  it('refuses a file that is not a SQLite database', async () => {
    const path = join(scratch(), 'not.db')
    writeFileSync(path, 'hello')
    expect(await isSqliteFile(path)).toBe(false)
  })
})

describe('write freeze', () => {
  it('refuses writes and keeps reads while frozen', () => {
    expect(isAppWriteFrozen('POST')).toBe(false)
    freezeAppWrites()
    expect(isAppWriteFrozen('POST')).toBe(true)
    expect(isAppWriteFrozen('delete')).toBe(true)
    expect(isAppWriteFrozen('GET')).toBe(false)
    expect(isAppWriteFrozen('HEAD')).toBe(false)
    thawAppWrites()
    expect(isAppWriteFrozen('PATCH')).toBe(false)
  })
})
