// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Tests for consistent writable-state capture.
 *
 * The two properties worth proving here are the ones that caused real data
 * loss, so both are exercised against a live database rather than a mock:
 *
 *   1. A snapshot taken while another process is committing is INTERNALLY
 *      CONSISTENT — never a mix of pre- and post-transaction pages.
 *   2. Restoring a snapshot next to a leftover `-wal` silently REVERTS it.
 *      This one is not theoretical; see the test for what SQLite actually
 *      reports afterwards.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  archiveNeedsSidecarClear,
  checkTarExit,
  clearSqliteSidecars,
  closeWritableStateHandles,
  dataExportFailure,
  packWritableState,
  snapshotSqlite,
  SqliteSnapshotError,
  SQLITE_DB_REL,
  SQLITE_SIDECAR_RELS,
  writableStateTag,
} from '../writable-state'

const dirs: string[] = []

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'writable-state-'))
  dirs.push(d)
  return d
}

/** A workspace with a WAL-mode database at `prisma/dev.db`. */
function workspaceWithDb(rows = 3): { ws: string; dbPath: string } {
  const ws = scratch()
  mkdirSync(join(ws, 'prisma'), { recursive: true })
  const dbPath = join(ws, SQLITE_DB_REL)
  const db = new Database(dbPath)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE t(v TEXT)')
  for (let i = 0; i < rows; i++) db.exec("INSERT INTO t VALUES('row')")
  db.close()
  return { ws, dbPath }
}

async function entriesOf(archive: string): Promise<string[]> {
  const tar = await import('tar')
  const names: string[] = []
  await tar.list({ file: archive, onReadEntry: (e: { path: string }) => names.push(e.path) })
  return names
}

afterEach(() => {
  closeWritableStateHandles()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('snapshotSqlite', () => {
  test('produces a standalone database that needs no sidecars', () => {
    const { ws, dbPath } = workspaceWithDb(5)
    const out = join(scratch(), 'snap.db')

    snapshotSqlite(dbPath, out)

    // No WAL is emitted alongside the snapshot — that is what makes it safe to
    // ship as a single file, and why the restore side must clear stale ones.
    expect(existsSync(out)).toBe(true)
    expect(existsSync(`${out}-wal`)).toBe(false)

    const restored = new Database(out, { readonly: true })
    expect(restored.query('SELECT count(*) n FROM t').get()).toEqual({ n: 5 })
    expect(restored.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    restored.close()
    expect(ws).toBeTruthy()
  })

  test('works on a cleanly-closed WAL database with no sidecars', () => {
    // The state a workspace is in right after a cold-boot hydrate: the archive
    // carries `dev.db` alone and clearSqliteSidecars removes any leftovers.
    // SQLite must rebuild the WAL index to read such a database, which needs
    // write access — a read-only handle fails with SQLITE_CANTOPEN, so this
    // would have broken the first export after EVERY cold boot.
    const { dbPath } = workspaceWithDb(3)
    for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })

    const out = join(scratch(), 'snap.db')
    snapshotSqlite(dbPath, out)

    const restored = new Database(out, { readonly: true })
    expect(restored.query('SELECT count(*) n FROM t').get()).toEqual({ n: 3 })
    restored.close()
  })

  test('is transactionally consistent while another process commits', async () => {
    const { ws, dbPath } = workspaceWithDb(0)

    // Two balances moved in ONE transaction. Their sum is invariant, so any
    // snapshot that captured half of a transaction is detectable — which is
    // exactly the failure mode of tarring the file while a writer runs.
    const seed = new Database(dbPath)
    seed.exec('CREATE TABLE acct(id INTEGER PRIMARY KEY, bal INTEGER)')
    seed.exec('INSERT INTO acct VALUES (1, 500), (2, 500)')
    seed.close()

    const writerSrc = join(ws, 'writer.ts')
    writeFileSync(
      writerSrc,
      `import { Database } from 'bun:sqlite'
       const db = new Database(${JSON.stringify(dbPath)})
       db.exec('PRAGMA journal_mode=WAL')
       db.exec('PRAGMA busy_timeout = 5000')
       const move = db.transaction(() => {
         db.exec('UPDATE acct SET bal = bal - 1 WHERE id = 1')
         db.exec('UPDATE acct SET bal = bal + 1 WHERE id = 2')
         db.exec('UPDATE acct SET bal = bal + 1 WHERE id = 1')
         db.exec('UPDATE acct SET bal = bal - 1 WHERE id = 2')
       })
       while (true) move()
      `,
    )
    const writer = Bun.spawn(['bun', writerSrc], { stdout: 'ignore', stderr: 'ignore' })

    try {
      await Bun.sleep(150)
      const snapDir = scratch()
      let taken = 0
      for (let i = 0; i < 8; i++) {
        const out = join(snapDir, `snap-${i}.db`)
        snapshotSqlite(dbPath, out)
        const s = new Database(out, { readonly: true })
        try {
          expect(s.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
          // The invariant: never a half-applied transaction.
          expect(s.query('SELECT sum(bal) total FROM acct').get()).toEqual({ total: 1000 })
          taken++
        } finally {
          s.close()
        }
        await Bun.sleep(20)
      }
      expect(taken).toBe(8)
    } finally {
      writer.kill()
      await writer.exited
    }
  }, 20_000)
})

describe('writableStateTag', () => {
  test('is null when the project has no writable state', () => {
    expect(writableStateTag(scratch())).toBeNull()
  })

  test('is stable while nothing changes', () => {
    const { ws } = workspaceWithDb()
    expect(writableStateTag(ws)).toBe(writableStateTag(ws) as string)
  })

  test('is stable even when reading the database recreates its sidecars', () => {
    // Starting from a cleanly-closed database (what Linux leaves behind), the
    // first read rebuilds the `-shm`. If that fed into the tag, computing the
    // tag would change the tag and no project would ever look idle — silently
    // costing a full database export every cycle.
    const { ws, dbPath } = workspaceWithDb(2)
    for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })

    const first = writableStateTag(ws)
    expect(first).toBe(writableStateTag(ws) as string)
    expect(writableStateTag(ws)).toBe(first as string)
  })

  test('changes after a commit by another connection', () => {
    const { ws, dbPath } = workspaceWithDb()
    const before = writableStateTag(ws)

    const db = new Database(dbPath)
    db.exec("INSERT INTO t VALUES('added')")
    db.close()

    expect(writableStateTag(ws)).not.toBe(before as string)
  })

  test('changes when an upload appears or is modified', () => {
    const { ws } = workspaceWithDb()
    const uploads = join(ws, 'uploads')
    mkdirSync(uploads, { recursive: true })

    const empty = writableStateTag(ws)
    writeFileSync(join(uploads, 'a.bin'), 'one')
    const added = writableStateTag(ws)
    expect(added).not.toBe(empty as string)

    writeFileSync(join(uploads, 'a.bin'), 'one-longer')
    expect(writableStateTag(ws)).not.toBe(added as string)
  })

  test('releases its handle when the database is deleted', () => {
    const { ws, dbPath } = workspaceWithDb(2)
    expect(writableStateTag(ws)).not.toBeNull()

    rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })

    expect(writableStateTag(ws)).toBeNull()
    // And it recovers rather than reporting a frozen tag from the dead handle.
    const fresh = new Database(dbPath)
    fresh.exec('CREATE TABLE t(v TEXT)')
    fresh.close()
    expect(writableStateTag(ws)).not.toBeNull()
  })

  test('survives the database being recreated under it', () => {
    // `prisma migrate reset` replaces the file, giving a new inode. A cached
    // read handle pointed at the old inode would otherwise report a frozen
    // commit counter and the project would stop being backed up.
    const { ws, dbPath } = workspaceWithDb(2)
    const before = writableStateTag(ws)

    rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
    const fresh = new Database(dbPath)
    fresh.exec('CREATE TABLE t(v TEXT)')
    fresh.exec("INSERT INTO t VALUES('brand new')")
    fresh.close()

    const after = writableStateTag(ws)
    expect(after).not.toBe(before as string)

    // And it keeps tracking the NEW file rather than going stale again.
    const db = new Database(dbPath)
    db.exec("INSERT INTO t VALUES('more')")
    db.close()
    expect(writableStateTag(ws)).not.toBe(after as string)
  })
})

describe('packWritableState', () => {
  test('returns null when there is nothing to persist', async () => {
    const pack = await packWritableState({
      workspaceDir: scratch(),
      stageDir: scratch(),
      outPath: join(scratch(), 'out.tgz'),
    })
    expect(pack).toBeNull()
  })

  test('archives the database snapshot and upload dirs, never the sidecars', async () => {
    const { ws } = workspaceWithDb(4)
    mkdirSync(join(ws, 'uploads'), { recursive: true })
    writeFileSync(join(ws, 'uploads', 'song.mp3'), 'audio')

    // Hold the connection open for the duration: that is both the realistic
    // case (the app is running) and the only way to guarantee a live WAL on
    // every platform — Linux checkpoints and deletes it on close, macOS does
    // not, so asserting on a closed database is a platform coin-flip.
    const live = new Database(join(ws, SQLITE_DB_REL))
    try {
      live.exec("INSERT INTO t VALUES('uncheckpointed')")
      expect(existsSync(join(ws, 'prisma/dev.db-wal'))).toBe(true)

      const out = join(scratch(), 'out.tgz')
      const pack = await packWritableState({ workspaceDir: ws, stageDir: scratch(), outPath: out })

      expect(pack).not.toBeNull()
      expect(pack!.paths).toEqual([SQLITE_DB_REL, 'uploads'])

      const entries = await entriesOf(out)
      expect(entries).toContain(SQLITE_DB_REL)
      expect(entries).toContain('uploads/song.mp3')
      expect(entries.some((e) => e.includes('-wal') || e.includes('-shm'))).toBe(false)
    } finally {
      live.close()
    }
  })

  test('captures data committed but still sitting in the WAL', async () => {
    // The sidecars are excluded, so the snapshot — not the file copy — is what
    // has to carry these rows. If it did not, excluding the WAL would lose data.
    const { ws } = workspaceWithDb(1)
    const live = new Database(join(ws, SQLITE_DB_REL))
    live.exec("INSERT INTO t VALUES('in wal')")
    live.close()

    const out = join(scratch(), 'out.tgz')
    await packWritableState({ workspaceDir: ws, stageDir: scratch(), outPath: out })

    const dest = scratch()
    const tar = await import('tar')
    await tar.extract({ file: out, cwd: dest })
    const restored = new Database(join(dest, SQLITE_DB_REL), { readonly: true })
    expect(restored.query('SELECT count(*) n FROM t').get()).toEqual({ n: 2 })
    restored.close()
  })

  test('a write landing after the pack still forces a re-export', async () => {
    // The ordering that matters: the archive's tag must never describe state
    // newer than the archive itself, or the next cycle answers "unchanged" and
    // that write is never backed up.
    const { ws } = workspaceWithDb(1)
    const pack = await packWritableState({
      workspaceDir: ws,
      stageDir: scratch(),
      outPath: join(scratch(), 'out.tgz'),
    })

    const db = new Database(join(ws, SQLITE_DB_REL))
    db.exec("INSERT INTO t VALUES('after the pack')")
    db.close()

    expect(writableStateTag(ws)).not.toBe(pack!.tag as string)
  })

  test('leaves no export scratch in the live workspace', async () => {
    // Staging a snapshot or a tarball inside the workspace would trip the
    // preview file watcher and trigger a rebuild on every export cycle.
    const { ws } = workspaceWithDb(2)
    // Normalise to a cleanly-closed database (no sidecars), which is what
    // SQLite leaves behind on Linux but not on macOS.
    for (const rel of SQLITE_SIDECAR_RELS) rmSync(join(ws, rel), { force: true })
    const listBefore = new Set(await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: ws })))

    await packWritableState({
      workspaceDir: ws,
      stageDir: scratch(),
      outPath: join(scratch(), 'out.tgz'),
    })

    const listAfter = new Set(await Array.fromAsync(new Bun.Glob('**/*').scan({ cwd: ws })))
    const added = [...listAfter].filter((f) => !listBefore.has(f))

    // Snapshotting means opening the database, and any WAL-mode reader
    // recreates SQLite's own `-wal`/`-shm` — files the running app creates
    // and removes constantly anyway. Everything else is export scratch and
    // must not be here.
    expect(added.filter((f) => !SQLITE_SIDECAR_RELS.includes(f as never))).toEqual([])
  })
})

/**
 * A workspace whose `prisma/dev.db-wal` still holds LIVE (un-checkpointed)
 * frames — the state a rootfs image is in when the VM it was captured from
 * never closed its database. Copying while the connection is open is what
 * makes the WAL live; a clean `close()` checkpoints and neutralises it, which
 * is why this cannot be written the obvious way.
 */
function templateFrozenWithLiveWal(rows: number): string {
  const src = scratch()
  mkdirSync(join(src, 'prisma'), { recursive: true })
  const srcDb = join(src, SQLITE_DB_REL)
  const db = new Database(srcDb)
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE t(v TEXT)')
  for (let i = 0; i < rows; i++) db.exec("INSERT INTO t VALUES('template')")

  const ws = scratch()
  mkdirSync(join(ws, 'prisma'), { recursive: true })
  for (const rel of [SQLITE_DB_REL, 'prisma/dev.db-wal', 'prisma/dev.db-shm']) {
    if (existsSync(join(src, rel))) copyFileSync(join(src, rel), join(ws, rel))
  }
  db.close()
  return ws
}

/** Snapshot archive of a separate workspace holding the user's real data. */
async function realDataArchive(rows: number): Promise<string> {
  const realWs = scratch()
  mkdirSync(join(realWs, 'prisma'), { recursive: true })
  const realDb = new Database(join(realWs, SQLITE_DB_REL))
  realDb.exec('CREATE TABLE t(v TEXT)')
  for (let i = 0; i < rows; i++) realDb.exec("INSERT INTO t VALUES('users data')")
  realDb.close()
  const out = join(scratch(), 'out.tgz')
  await packWritableState({ workspaceDir: realWs, stageDir: scratch(), outPath: out })
  return out
}

/**
 * A database nobody can snapshot, and the two ways that happens (SHO-541).
 *
 * A 500 from `/pool/export-data` reads as a transient guest problem, so a
 * database the guest can never read has to fail as a NAMED condition — for one
 * VM this was retried for four days and 336 attempts with nothing surfacing it,
 * until the guest started answering 422 for it.
 */
describe('checkTarExit (SHO-720)', () => {
  /**
   * GNU tar exits 1 for "some files differ" — a file that changed while it was
   * read, which is normal in a live workspace. Failing the export on it meant a
   * 1.87 GB project whose app was mid-write never backed up at all: every cycle
   * exited 1 and nothing durable was written for 33 minutes. The archive is
   * complete, so the export must be kept; only exit >= 2 (a real write failure)
   * fails.
   */
  test('exit 1 keeps the archive and only warns, naming the files', () => {
    const warned: string[] = []
    expect(() =>
      checkTarExit(1, 'tar: prisma/output.pcm: file changed as we read it', (m) => warned.push(m)),
    ).not.toThrow()
    expect(warned.length).toBe(1)
    expect(warned[0]).toContain('archive kept')
    expect(warned[0]).toContain('output.pcm')
  })

  test('exit 0 is silent', () => {
    const warned: string[] = []
    checkTarExit(0, '', (m) => warned.push(m))
    expect(warned).toEqual([])
  })

  test('exit 2 is a real failure and throws', () => {
    const warned: string[] = []
    expect(() => checkTarExit(2, 'tar: write error', (m) => warned.push(m))).toThrow(/tar exited 2/)
    expect(warned).toEqual([])
  })
})

describe('snapshotSqlite when the live database cannot be read in place', () => {
  test('falls back to a staged copy when the workspace cannot be written', async () => {
    // A read-only workspace mount, or a directory owned by another uid. SQLite
    // cannot create the `-shm` a WAL database needs and refuses to open it at
    // all ("unable to open database file"), while reading the bytes is still
    // fine. A copy somewhere writable builds a fresh index from the WAL, so the
    // rows committed but not yet checkpointed come across.
    const { ws, dbPath } = workspaceWithDb(4)
    const live = new Database(dbPath, { readwrite: true })
    live.exec('PRAGMA wal_autocheckpoint=0')
    live.exec("INSERT INTO t VALUES('only in the wal')")
    live.close()
    const prisma = join(ws, 'prisma')
    try {
      chmodSync(dbPath, 0o444)
      chmodSync(prisma, 0o555)

      const out = join(scratch(), 'snap.db')
      snapshotSqlite(dbPath, out)

      const restored = new Database(out, { readonly: true })
      expect(restored.query('SELECT count(*) n FROM t').get()).toEqual({ n: 5 })
      expect(restored.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      restored.close()
    } finally {
      chmodSync(prisma, 0o755)
      chmodSync(dbPath, 0o644)
    }
  })

  test('a WAL database whose -shm does not match still snapshots, and never writes the workspace', () => {
    // The candidate cause on the metal guest: a `-shm` left behind by an
    // earlier copy of the VM, sitting next to a WAL it does not describe.
    // SQLite validates the index against the WAL header and rebuilds when it
    // does not match, so this snapshots — the assertion that matters is that it
    // does not throw SQLITE_CORRUPT at the caller.
    const { ws, dbPath } = workspaceWithDb(3)
    const live = new Database(dbPath, { readwrite: true })
    live.exec('PRAGMA wal_autocheckpoint=0')
    live.exec("INSERT INTO t VALUES('in the wal')")
    live.close()

    // A decoy index from a different database, same name. The handle stays open
    // across the copy because a clean close deletes the `-shm` on Linux (it
    // lingers on macOS), and this file has to exist to be mismatched.
    const decoy = workspaceWithDb(20)
    const decoyDb = new Database(decoy.dbPath, { readwrite: true })
    decoyDb.exec('PRAGMA wal_autocheckpoint=0')
    decoyDb.exec("INSERT INTO t VALUES('decoy')")
    const decoyShm = `${decoy.dbPath}-shm`
    expect(existsSync(decoyShm)).toBe(true)
    copyFileSync(decoyShm, `${dbPath}-shm`)
    decoyDb.close()

    const out = join(scratch(), 'snap.db')
    snapshotSqlite(dbPath, out)

    const restored = new Database(out, { readonly: true })
    expect(restored.query('SELECT count(*) n FROM t').get()).toEqual({ n: 4 })
    restored.close()
    expect(ws).toBeTruthy()
  })

  test('names the failure when the database really cannot be read', async () => {
    // Not a sidecar problem: the bytes are not a database at all. Both readers
    // fail, and the caller gets a code it can act on instead of a bare SQLite
    // message in an anonymous 500.
    const { ws, dbPath } = workspaceWithDb(1)
    for (const rel of SQLITE_SIDECAR_RELS) rmSync(join(ws, rel), { force: true })
    writeFileSync(dbPath, Buffer.from('this is not a sqlite database'.repeat(64)))

    const out = join(scratch(), 'snap.db')
    let caught: any
    try {
      snapshotSqlite(dbPath, out)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(SqliteSnapshotError)
    expect(caught.code).toBe('sqlite_snapshot_failed')
    const readers = caught.attempts.map((a: any) => a.reader)
    expect(readers).toEqual(['live', 'staged copy'])
    for (const attempt of caught.attempts) expect(attempt.message).toBeTruthy()
    // No half-written snapshot left behind for the packer to archive.
    expect(existsSync(out)).toBe(false)
  })

  test('packWritableState propagates the named failure rather than archiving nothing', async () => {
    const { ws, dbPath } = workspaceWithDb(1)
    for (const rel of SQLITE_SIDECAR_RELS) rmSync(join(ws, rel), { force: true })
    writeFileSync(dbPath, Buffer.from('not a database'.repeat(64)))

    const out = join(scratch(), 'data.tar.gz')
    await expect(
      packWritableState({ workspaceDir: ws, stageDir: scratch(), outPath: out }),
    ).rejects.toThrow(/sqlite|snapshot/i)
    expect(existsSync(out)).toBe(false)
  })
})

describe('stale sidecar handling on restore', () => {
  test('a leftover WAL silently REVERTS a restored snapshot', async () => {
    // The motivating failure, reproduced end to end. Note what SQLite reports
    // afterwards: not an error, not a corrupt database — a perfectly healthy
    // one holding the WRONG data. Nothing downstream can detect this.
    const ws = templateFrozenWithLiveWal(3)
    const out = await realDataArchive(10)

    const tar = await import('tar')
    await tar.extract({ file: out, cwd: ws })

    const reverted = new Database(join(ws, SQLITE_DB_REL))
    expect(reverted.query('SELECT count(*) n FROM t').get()).toEqual({ n: 3 })
    expect(reverted.query('SELECT DISTINCT v FROM t').all()).toEqual([{ v: 'template' }])
    expect(reverted.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    reverted.close()
  })

  test('clearing the sidecars first preserves the restored data', async () => {
    const ws = templateFrozenWithLiveWal(3)
    const out = await realDataArchive(10)

    const tar = await import('tar')
    await tar.extract({ file: out, cwd: ws })
    expect(archiveNeedsSidecarClear(await entriesOf(out))).toBe(true)
    expect(clearSqliteSidecars(ws).sort()).toEqual(['prisma/dev.db-shm', 'prisma/dev.db-wal'])

    const restored = new Database(join(ws, SQLITE_DB_REL))
    expect(restored.query('SELECT count(*) n FROM t').get()).toEqual({ n: 10 })
    expect(restored.query('SELECT DISTINCT v FROM t').all()).toEqual([{ v: 'users data' }])
    expect(restored.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    restored.close()
  })

  test('archiveNeedsSidecarClear leaves legacy db+wal archives alone', () => {
    expect(archiveNeedsSidecarClear([SQLITE_DB_REL, 'uploads/a'])).toBe(true)
    expect(archiveNeedsSidecarClear(['./prisma/dev.db'])).toBe(true)
    expect(archiveNeedsSidecarClear([SQLITE_DB_REL, 'prisma/dev.db-wal'])).toBe(false)
    expect(archiveNeedsSidecarClear(['uploads/a', 'src/index.ts'])).toBe(false)
  })

  test('clearSqliteSidecars is a no-op when there is nothing to clear', () => {
    expect(clearSqliteSidecars(scratch())).toEqual([])
  })
})

/**
 * The status `/pool/export-data` answers with, decided by a pure helper so it is
 * testable without a server or a database (SHO-541).
 *
 * A database nobody can `VACUUM INTO` is not going to heal on its own, and the
 * host's block-on-it rule keys off the NAMED code — but a 500 also said
 * "transient", which is how one VM retried 336 times in four days. 422 says
 * permanent, and the body still carries everything the host and the VM's status
 * line need.
 */
describe('dataExportFailure', () => {
  test('a snapshot failure is 422, named, with what each reader said', () => {
    const err = new SqliteSnapshotError([
      { reader: 'live', message: 'database disk image is malformed' },
      { reader: 'staged copy', message: 'database disk image is malformed' },
    ])

    const out = dataExportFailure(err)

    expect(out.status).toBe(422)
    expect(out.body.code).toBe('sqlite_snapshot_failed')
    expect(out.body.error).toContain('database disk image is malformed')
    expect(out.body.attempts).toEqual([
      { reader: 'live', message: 'database disk image is malformed' },
      { reader: 'staged copy', message: 'database disk image is malformed' },
    ])
  })

  test('bounds what it echoes back', () => {
    const long = 'x'.repeat(500)
    const out = dataExportFailure(
      new SqliteSnapshotError(Array.from({ length: 9 }, (_, i) => ({ reader: `r${i}${long}`, message: long }))),
    )

    expect(out.body.attempts).toHaveLength(4)
    for (const a of out.body.attempts!) {
      expect(a.reader.length).toBeLessThanOrEqual(200)
      expect(a.message.length).toBeLessThanOrEqual(200)
    }
  })

  test('anything else stays a 500 with its own code', () => {
    // A full disk is NOT "anything else": it is the failure that answered
    // `No space left on device` for seven days while no alert could see it, so
    // it is named — with the spool's free bytes, which the route passes (SHO-710).
    expect(dataExportFailure(new Error('ENOSPC: no space left on device'), { freeBytes: 4096 })).toEqual({
      status: 500,
      body: { error: 'ENOSPC: no space left on device', code: 'disk_full', spoolFreeBytes: 4096 },
    })
    // A code the guest does know but that is not a snapshot failure is kept, so
    // the host still sees what happened.
    const coded = Object.assign(new Error('pack failed'), { code: 'tar_failed' })
    expect(dataExportFailure(coded)).toEqual({
      status: 500,
      body: { error: 'pack failed', code: 'tar_failed' },
    })
    // A thrown non-Error must not throw again on the error path.
    expect(dataExportFailure('boom')).toEqual({
      status: 500,
      body: { error: 'boom', code: 'export_failed' },
    })
  })
})
