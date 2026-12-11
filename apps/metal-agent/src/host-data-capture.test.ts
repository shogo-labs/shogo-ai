// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * host-data-capture — the host reading a VM's writable state off its own disks
 * (SHO-710).
 *
 * These run against real SQLite files in a temp directory: the whole point of
 * the module is what it does to a database, so a mock would test nothing. The
 * mount itself is the only thing stubbed, and only where the test is about the
 * command sequence (unmount on throw).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, openSync, closeSync, rmSync, statSync, writeSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  captureTargetsFor,
  captureWorkspaceRoot,
  looksCorrupt,
  reflinkClone,
  runCommandBounded,
  withMount,
  CAPTURE_DB_REL,
} from './host-data-capture'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'host-capture-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function openDb(path: string): any {
  const { Database } = require('bun:sqlite')
  return new Database(path)
}

/** A workspace directory with a WAL database and `rows` uncheckpointed rows. */
function seedWorkspace(rows: number): { ws: string; writer: any } {
  const ws = join(dir, 'workspace')
  const prisma = join(ws, 'prisma')
  require('fs').mkdirSync(prisma, { recursive: true })
  const writer = openDb(join(prisma, 'dev.db'))
  writer.exec('PRAGMA journal_mode=WAL')
  writer.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)')
  const insert = writer.query('INSERT INTO turns (body) VALUES (?)')
  for (let i = 0; i < rows; i++) insert.run(`turn-${i}`)
  return { ws, writer }
}

function countRows(dbPath: string): number {
  const db = openDb(dbPath)
  try {
    return (db.query('SELECT count(*) AS n FROM turns').get() as { n: number }).n
  } finally {
    db.close()
  }
}

/**
 * A multi-page database with one MIDDLE page destroyed.
 *
 * Page 4 of a ~160-page file, so `.recover` can still salvage the rows on every
 * other page — which is the case the recovered copy exists for. Destroying the
 * only data page (a tiny database) leaves `.recover` with nothing to rebuild,
 * and that is reported as `recover_unavailable` rather than an empty archive
 * pretending to be a backup.
 */
function seedDamaged(): string {
  const ws = join(dir, 'workspace')
  const prisma = join(ws, 'prisma')
  require('fs').mkdirSync(prisma, { recursive: true })
  const dbPath = join(prisma, 'dev.db')
  const writer = openDb(dbPath)
  writer.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)')
  const insert = writer.query('INSERT INTO turns (body) VALUES (?)')
  for (let i = 0; i < 3000; i++) insert.run('x'.repeat(200))
  writer.close()
  const fd = openSync(dbPath, 'r+')
  // `writeSync(fd, …)` with a POSITION — `writeFileSync` on an fd takes no
  // offset and writes at 0, which would destroy the header and make the file
  // "not a database" instead of a database with one bad page.
  writeSync(fd, Buffer.alloc(4096, 0xff), 0, 4096, 4096 * 4)
  closeSync(fd)
  return ws
}

describe('captureWorkspaceRoot', () => {
  test('captures rows that are still only in the WAL', async () => {
    const { ws, writer } = seedWorkspace(5)
    try {
      // The writer stays OPEN, so the WAL is not checkpointed: those five rows
      // exist nowhere else. A copy of dev.db alone would lose all of them, which
      // is exactly why the guest's exporter snapshots instead of copying.
      const results = await captureWorkspaceRoot({
        root: ws,
        targets: [{ storageId: 'proj-1', dirRel: '' }],
        scratchDir: join(dir, 'out'),
        sqlite3: null,
      })
      expect(results).toHaveLength(1)
      expect(results[0].integrity).toBe('ok')
      expect(results[0].ok).toBe(true)
      expect(results[0].archive).toBeTruthy()
      expect(results[0].paths).toEqual([CAPTURE_DB_REL])

      // The archive is the shape /pool/export-data produces, and it holds the
      // rows: extract and count them.
      const extract = join(dir, 'extract')
      require('fs').mkdirSync(extract, { recursive: true })
      const tar = Bun.spawnSync(['tar', '-xzf', results[0].archive as string, '-C', extract])
      expect(tar.exitCode).toBe(0)
      expect(existsSync(join(extract, CAPTURE_DB_REL))).toBe(true)
      expect(countRows(join(extract, CAPTURE_DB_REL))).toBe(5)
    } finally {
      writer.close()
    }
  })

  test('a damaged database writes raw and never a canonical archive', async () => {
    const ws = seedDamaged()

    const results = await captureWorkspaceRoot({
      root: ws,
      targets: [{ storageId: 'proj-1', dirRel: '' }],
      scratchDir: join(dir, 'out'),
      // `sqlite3` absent: the raw file set is all the host can save.
      sqlite3: null,
    })
    const r = results[0]
    expect(r.integrity).toBe('damaged')
    expect(r.rawArchive).toBeTruthy()
    expect(r.archive).toBeUndefined()
    expect(r.recoveredArchive).toBeUndefined()
    // The raw copy IS durable state, so the capture counts as having saved
    // something — but the canonical archive was left untouched.
    expect(r.ok).toBe(true)
    expect(r.error).toContain('recover_unavailable')
    expect(r.error).toContain('no sqlite3 on this host')
  })

  test('a damaged database is rebuilt with sqlite3 .recover when it is available', async () => {
    const has = Bun.spawnSync(['sh', '-c', 'command -v sqlite3']).exitCode === 0
    if (!has) return // a host without sqlite3 is covered by the test above

    const ws = seedDamaged()
    const results = await captureWorkspaceRoot({
      root: ws,
      targets: [{ storageId: 'proj-1', dirRel: '' }],
      scratchDir: join(dir, 'out'),
      sqlite3: 'sqlite3',
    })
    const r = results[0]
    expect(r.integrity).toBe('damaged')
    expect(r.rawArchive).toBeTruthy()
    expect(r.archive).toBeUndefined()
    expect(r.recoveredArchive).toBeTruthy()
    expect(statSync(r.recoveredArchive as string).size).toBeGreaterThan(0)
    // What `.recover` salvaged is reported, so an operator comparing against the
    // durable archive sees the loss instead of guessing at it.
    const salvaged = r.tables?.turns ?? 0
    expect(salvaged).toBeGreaterThan(0)
    expect(salvaged).toBeLessThan(3000)
  })

  test('a target with no database is reported missing, not failed silently', async () => {
    const ws = join(dir, 'workspace')
    require('fs').mkdirSync(join(ws, 'prisma'), { recursive: true })
    const results = await captureWorkspaceRoot({
      root: ws,
      targets: [{ storageId: 'proj-1', dirRel: '' }],
      scratchDir: join(dir, 'out'),
      sqlite3: null,
    })
    expect(results[0].integrity).toBe('missing')
    expect(results[0].ok).toBe(false)
    expect(results[0].error).toContain('no prisma/dev.db')
  })

  test('a workspace runtime captures each member from its own subfolder', async () => {
    const ws = join(dir, 'workspace')
    for (const id of ['member-a', 'member-b']) {
      const prisma = join(ws, id, 'prisma')
      require('fs').mkdirSync(prisma, { recursive: true })
      const db = openDb(join(prisma, 'dev.db'))
      db.exec('CREATE TABLE t (x)')
      db.close()
    }
    const targets = captureTargetsFor('ws:proj:owner', ['member-a', 'member-b'])
    expect(targets).toEqual([
      { storageId: 'member-a', dirRel: 'member-a' },
      { storageId: 'member-b', dirRel: 'member-b' },
    ])
    const results = await captureWorkspaceRoot({
      root: ws,
      targets,
      scratchDir: join(dir, 'out'),
      sqlite3: null,
    })
    expect(results.map((r) => r.storageId)).toEqual(['member-a', 'member-b'])
    expect(results.every((r) => r.integrity === 'ok' && r.ok)).toBe(true)
  })

  test('a capture past its deadline writes nothing and says capture_timeout', async () => {
    const { ws, writer } = seedWorkspace(5)
    try {
      const results = await captureWorkspaceRoot({
        root: ws,
        targets: [{ storageId: 'proj-1', dirRel: '' }],
        scratchDir: join(dir, 'out'),
        sqlite3: null,
        // A zero budget: the cap is checked before the first phase, so nothing
        // is snapshotted and no archive exists to be mistaken for a backup.
        timeoutMs: -1,
      })
      expect(results[0].ok).toBe(false)
      expect(results[0].error).toContain('capture_timeout')
      expect(results[0].archive).toBeUndefined()
    } finally {
      writer.close()
    }
  })

  test('a dry run reports integrity and row counts and writes no archive', async () => {
    const { ws, writer } = seedWorkspace(3)
    try {
      const results = await captureWorkspaceRoot({
        root: ws,
        targets: [{ storageId: 'proj-1', dirRel: '' }],
        scratchDir: join(dir, 'out'),
        sqlite3: null,
        dryRun: true,
      })
      expect(results[0].integrity).toBe('ok')
      expect(results[0].archive).toBeUndefined()
      expect(results[0].tables).toEqual({ turns: 3 })
    } finally {
      writer.close()
    }
  })
})

describe('captureTargetsFor', () => {
  test('a single-project VM captures its root; a ws: runtime only its own members', () => {
    expect(captureTargetsFor('proj-1', [])).toEqual([{ storageId: 'proj-1', dirRel: '' }])
    expect(captureTargetsFor('ws:proj:owner', ['../etc', 'ok-1'])).toEqual([{ storageId: 'ok-1', dirRel: 'ok-1' }])
  })
})

describe('mount + clone plumbing', () => {
  test('withMount always unmounts and removes the mountpoint when fn throws', async () => {
    const calls: string[][] = []
    const run = async (cmd: string[]) => {
      calls.push(cmd)
      return { code: 0, stderr: '' }
    }
    await expect(
      withMount('/dev/fake', join(dir, 'scratch'), { loop: true, readOnly: false }, async () => {
        throw new Error('capture blew up')
      }, run),
    ).rejects.toThrow('capture blew up')

    expect(calls[0][0]).toBe('mount')
    expect(calls[0]).toContain('loop')
    expect(calls.some((c) => c[0] === 'umount')).toBe(true)
  })

  test('a read-only rootfs clone never mounts read-write', async () => {
    const calls: string[][] = []
    const run = async (cmd: string[]) => {
      calls.push(cmd)
      return { code: 0, stderr: '' }
    }
    await withMount('/dev/fake', join(dir, 'scratch'), { loop: true, readOnly: true }, async () => 1, run)
    const flags = calls[0][calls[0].indexOf('-o') + 1]
    expect(flags).toBe('loop,ro,noload')
  })

  test('reflinkClone reports no_reflink instead of falling back to a full copy', async () => {
    const why = await reflinkClone('/a', '/b', async () => ({
      code: 1,
      stderr: 'cp: failed to clone: Invalid argument',
    }))
    expect(why).toContain('no_reflink')
  })

  test('a clone killed at the quiesce cap is quiesce_timeout, not no_reflink', async () => {
    // The guest is frozen for this one command, so a `cp` that cannot finish is
    // a different failure from a filesystem without reflink — and the caller
    // must not retry it as if the host simply could not clone.
    const why = await reflinkClone('/a', '/b', async () => {
      throw new Error('timed out after 5000ms')
    })
    expect(why).toContain('quiesce_timeout')
    expect(why).not.toContain('no_reflink')
  })

  test('runCommandBounded kills a command that outlives its cap', async () => {
    const started = Date.now()
    // `sleep 5` cannot finish inside 30 ms: without the kill this test would
    // take five seconds and the guest would be frozen for all of them.
    await expect(runCommandBounded(30)(['sh', '-c', 'sleep 5'])).rejects.toThrow('timed out after 30ms')
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('looksCorrupt names the SQLite messages an old guest sends', () => {
    expect(looksCorrupt('/pool/export-data failed (500): database disk image is malformed')).toBe(true)
    expect(looksCorrupt('SQLITE_CORRUPT: database corruption')).toBe(true)
    expect(looksCorrupt('file is not a database')).toBe(true)
    expect(looksCorrupt('ENOSPC: no space left on device, write')).toBe(false)
  })
})
