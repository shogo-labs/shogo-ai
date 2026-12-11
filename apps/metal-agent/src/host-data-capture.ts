// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Writable-state capture taken from a VM's DISKS by the host (SHO-710).
 *
 * The guest has its own exporter (`/pool/export-data` → `snapshotSqlite` in
 * `packages/agent-runtime/src/writable-state.ts`), and for a current guest that
 * is the right place to read the database: it has the file open, so SQLite
 * itself reconciles the WAL. This module exists for the case that exporter
 * cannot cover — a VM whose guest code predates it, or whose reply is a plain
 * 500 with no `code` — and it is what breaks the deadlock the four workspaces
 * sat in: rotation is the only way to new guest code, rotation needs a final
 * data backup, and the only exporter that could take one is the one that is
 * broken.
 *
 * Two design points, both deliberate:
 *
 *   - **One pass, no second reader.** The guest's exporter retries a copy of
 *     `dev.db` + `-wal` because it reads a LIVE database (see the stale-sidecar
 *     discussion in writable-state.ts). Here the input is a clone taken while
 *     the guest was frozen or paused, so nothing can be mid-transaction and a
 *     single `VACUUM INTO` is the whole story. Reusing the guest's retry logic
 *     would be reusing a fix for a problem this input does not have.
 *
 *   - **A damaged database still leaves a backup.** When the pages really are
 *     corrupt, `VACUUM INTO` can never succeed (SHO-541), so the target is
 *     written to two side keys instead of the canonical one: the raw
 *     `dev.db` + `-wal` file set, and — when the `sqlite3` CLI is present — a
 *     `.recover` rebuild. Nothing ever overwrites the canonical archive from
 *     this path; a lossy capture is a decision for a person, not for a host.
 *
 * Everything that touches the filesystem is separated from everything that
 * touches a command, so a test can point `captureWorkspaceRoot` at a temp
 * directory and never needs a real mount.
 */

import { existsSync, mkdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { runCommand, type CommandRunner } from './workspace-rescue'

/** Writable-state layout, kept in step with the guest's `writable-state.ts`. */
export const CAPTURE_DB_REL = 'prisma/dev.db'
export const CAPTURE_UPLOAD_DIRS = ['uploads', 'public/uploads', 'storage'] as const

/** The guest workspace root inside a mounted clone. */
export const DRIVE_WORKSPACE_REL = 'workspace'

/**
 * One backup target: a whole VM (`dirRel: ''`) or one member of a merged-root
 * workspace runtime (`dirRel: '<memberId>'`). `storageId` is what the archive
 * is stored under — `{storageId}/project-data.tar.gz`.
 */
export interface CaptureTarget {
  storageId: string
  dirRel: string
}

export type CaptureIntegrity = 'ok' | 'damaged' | 'unreadable' | 'missing'

export interface CaptureTargetResult {
  storageId: string
  /** True when a restorable archive was produced (canonical, or raw+recovered). */
  ok: boolean
  integrity: CaptureIntegrity
  /** Canonical archive in the shape `/pool/export-data` produces, when the DB was clean. */
  archive?: string
  /** Raw `dev.db` (+ `-wal`) file set, for a database that could not be read. */
  rawArchive?: string
  /** `.recover` rebuild of a damaged database, when the `sqlite3` CLI is present. */
  recoveredArchive?: string
  paths: string[]
  bytes: number
  /** Row count per table, for a dry run's comparison against the durable archive. */
  tables?: Record<string, number>
  error?: string
}

export interface CaptureOptions {
  /** Mounted workspace root of the clone. */
  root: string
  targets: CaptureTarget[]
  scratchDir: string
  /** `sqlite3` binary, or null when the host has none (recover is then unavailable). */
  sqlite3?: string | null
  /** Capture + integrity + row counts only; write no archives. */
  dryRun?: boolean
  /**
   * Hard cap on the whole capture, so a pathological database cannot pin the
   * host (or the recycle waiting on it). Enforced as a DEADLINE checked before
   * every expensive phase, so it bounds total work rather than any one call:
   * `vacuum` on a 3 GB database is exactly the step that needs to be cut short.
   */
  timeoutMs?: number
  run?: CommandRunner
}

function openSqlite(path: string, readOnly: boolean): {
  query: (sql: string) => { all: () => unknown[]; get: () => unknown }
  exec: (sql: string) => void
  close: () => void
} {
  const { Database } = require('bun:sqlite')
  return readOnly ? new Database(path, { readonly: true }) : new Database(path)
}

/** `PRAGMA integrity_check` — 'ok', or the first problem SQLite reports. */
function integrityCheck(dbPath: string): 'ok' | string {
  let db: ReturnType<typeof openSqlite> | null = null
  try {
    db = openSqlite(dbPath, false)
    const row = db.query('PRAGMA integrity_check').get() as Record<string, unknown> | null
    const value = row ? String(Object.values(row)[0] ?? '') : ''
    return value === 'ok' ? 'ok' : value || 'integrity_check returned no result'
  } catch (err: any) {
    return String(err?.message ?? err)
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

/**
 * Consistent copy of `src` → `dest` with `VACUUM INTO`. Safe here because the
 * source is a quiesced clone: `VACUUM INTO` is SQLite's sanctioned online
 * backup, and it needs the destination to not exist.
 */
function vacuumInto(src: string, dest: string): void {
  const db = openSqlite(src, false)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
  } finally {
    try {
      db.close()
    } catch {}
  }
}

/** `{ table: rows }` for every user table, so a dry run can be compared to the archive. */
export function tableCounts(dbPath: string): Record<string, number> {
  const counts: Record<string, number> = {}
  let db: ReturnType<typeof openSqlite> | null = null
  try {
    db = openSqlite(dbPath, true)
    const rows = db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
    for (const { name } of rows) {
      try {
        const row = db.query(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as { n?: number } | null
        counts[name] = Number(row?.n ?? 0)
      } catch {
        counts[name] = -1
      }
    }
  } catch {
  } finally {
    try {
      db?.close()
    } catch {}
  }
  return counts
}

/** True for the errors that mean "these pages are damaged", not "this file is not a database". */
export function looksCorrupt(message: string): boolean {
  return /malformed|SQLITE_CORRUPT|file is not a database|not a database|database disk image/i.test(message)
}

async function tar(run: CommandRunner, args: string[]): Promise<void> {
  const r = await run(['tar', ...args])
  if (r.code !== 0) throw new Error(`tar exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`)
}

/**
 * `sqlite3 <src> .recover | sqlite3 <dest>` — the lossy rebuild.
 *
 * A shell pipeline, not two spawns, because `.recover` streams SQL for a
 * database that may be gigabytes and holding it in the host's memory is exactly
 * what `mem-probe` exists to avoid. Returns null on success or the reason.
 */
async function recoverDatabase(
  run: CommandRunner,
  sqlite3: string,
  src: string,
  dest: string,
): Promise<string | null> {
  rmSync(dest, { force: true })
  const r = await run(['sh', '-c', `"$0" "$1" .recover | "$0" "$2"`, sqlite3, src, dest])
  if (r.code !== 0) return `sqlite3 .recover exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`
  if (!existsSync(dest) || statSync(dest).size === 0) return 'sqlite3 .recover produced an empty database'
  return null
}

/**
 * Capture every target under an already-mounted workspace root.
 *
 * The caller owns the mount and the quiesce/resume around it; this function is
 * pure filesystem + sqlite work so it can be tested against a temp directory.
 */
export async function captureWorkspaceRoot(opts: CaptureOptions): Promise<CaptureTargetResult[]> {
  const run = opts.run ?? runCommand
  const results: CaptureTargetResult[] = []
  mkdirSync(opts.scratchDir, { recursive: true })
  // A deadline, not a per-call timeout: the cap is about total work on one
  // pathological database, and `VACUUM INTO` is a single call that can be most
  // of it. Checked before each phase so a capture that has already blown the
  // budget writes nothing further and says `capture_timeout`.
  const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity
  const overDeadline = () => Date.now() > deadline

  for (const [index, target] of opts.targets.entries()) {
    const dir = join(opts.root, target.dirRel)
    const dbPath = join(dir, CAPTURE_DB_REL)
    const result: CaptureTargetResult = {
      storageId: target.storageId,
      ok: false,
      integrity: 'missing',
      paths: [],
      bytes: 0,
    }
    results.push(result)
    if (overDeadline()) {
      result.error = `capture_timeout: no budget left for ${target.storageId} after ${opts.timeoutMs}ms`
      continue
    }
    if (!existsSync(dbPath)) {
      result.error = `no ${CAPTURE_DB_REL} under ${target.dirRel || '.'}`
      continue
    }

    const stage = join(opts.scratchDir, `target-${index}`)
    mkdirSync(join(stage, 'prisma'), { recursive: true })
    const snapshotPath = join(stage, CAPTURE_DB_REL)
    try {
      vacuumInto(dbPath, snapshotPath)
    } catch (err: any) {
      const message = String(err?.message ?? err)
      result.integrity = looksCorrupt(message) ? 'damaged' : 'unreadable'
      result.error = message.slice(0, 500)
      if (opts.dryRun) {
        // The raw file still describes the damage, and reading it read-only
        // tells the operator how much of it is legible.
        result.tables = tableCounts(dbPath)
        continue
      }
      if (overDeadline()) {
        result.error = `${result.error}; capture_timeout: no budget left for the raw/.recover copies`
        continue
      }
      await captureLossy(opts, run, dir, dbPath, target, result, stage)
      continue
    }

    result.integrity = 'ok'
    if (opts.dryRun) {
      result.tables = tableCounts(snapshotPath)
      result.bytes = statSync(snapshotPath).size
      continue
    }
    if (overDeadline()) {
      result.error = `capture_timeout: no budget left to pack ${target.storageId} after ${opts.timeoutMs}ms`
      continue
    }

    // Exactly the archive shape `packWritableState` produces: the database at
    // `prisma/dev.db` and every upload directory, from two roots in one tar.
    const uploadDirs = CAPTURE_UPLOAD_DIRS.filter((rel) => existsSync(join(dir, rel)))
    const archive = join(stage, 'data.tar.gz')
    const args = ['-czf', archive, '-C', stage, CAPTURE_DB_REL]
    if (uploadDirs.length) args.push('-C', dir, ...uploadDirs)
    try {
      await tar(run, args)
    } catch (err: any) {
      result.error = String(err?.message ?? err).slice(0, 500)
      continue
    }
    result.archive = archive
    result.paths = [CAPTURE_DB_REL, ...uploadDirs]
    result.bytes = statSync(archive).size
    result.ok = true
  }

  return results
}

/**
 * The lossy branch for a database that cannot be vacuumed: raw files to
 * `raw/<ts>.tar.gz`, and a `.recover` rebuild to `recovered/<ts>.tar.gz` when
 * the host has `sqlite3`. Neither ever becomes the canonical archive.
 */
async function captureLossy(
  opts: CaptureOptions,
  run: CommandRunner,
  dir: string,
  dbPath: string,
  target: CaptureTarget,
  result: CaptureTargetResult,
  stage: string,
): Promise<void> {
  const raw = join(stage, 'raw.tar.gz')
  const rawPaths = [CAPTURE_DB_REL]
  const args = ['-czf', raw, '-C', dir, CAPTURE_DB_REL]
  if (existsSync(`${dbPath}-wal`)) {
    args.push(`${CAPTURE_DB_REL}-wal`)
    rawPaths.push(`${CAPTURE_DB_REL}-wal`)
  }
  try {
    await tar(run, args)
    result.rawArchive = raw
    result.paths = rawPaths
    result.bytes = statSync(raw).size
    result.ok = true
  } catch (err: any) {
    result.error = `${result.error ? `${result.error}; ` : ''}raw copy failed: ${String(err?.message ?? err).slice(0, 300)}`
    return
  }

  if (!opts.sqlite3) {
    result.error = `${result.error ? `${result.error}; ` : ''}recover_unavailable: no sqlite3 on this host`
    return
  }
  const recovered = join(stage, 'recovered.tar.gz')
  const recoveredDb = join(stage, 'recovered.db')
  const why = await recoverDatabase(run, opts.sqlite3, dbPath, recoveredDb)
  if (why) {
    result.error = `${result.error ? `${result.error}; ` : ''}recover_unavailable: ${why}`
    return
  }
  try {
    await tar(run, ['-czf', recovered, '-C', stage, 'recovered.db'])
    result.recoveredArchive = recovered
    result.tables = tableCounts(recoveredDb)
  } catch (err: any) {
    result.error = `${result.error ? `${result.error}; ` : ''}recovered archive failed: ${String(err?.message ?? err).slice(0, 300)}`
  }
}

/** Targets for a runtime: every mounted member of a `ws:` runtime, else the VM root. */
export function captureTargetsFor(runtimeKey: string, memberIds: string[]): CaptureTarget[] {
  if (!runtimeKey.startsWith('ws:')) return [{ storageId: runtimeKey, dirRel: '' }]
  const own = memberIds.filter((id) => id && !id.includes('/') && !id.includes('..'))
  return own.map((id) => ({ storageId: id, dirRel: id }))
}

// --- host-side disk plumbing -------------------------------------------------

/**
 * `runCommand` with a hard cap, used for the one command that runs while the
 * guest is frozen.
 *
 * `METAL_HOST_DATA_CAPTURE_QUIESCE_MS` was documented as the cap on the frozen
 * window and then never read, so a `cp` that hung on a wedged device left the
 * guest frozen until the host was rebooted — the opposite of the bound the
 * config promised. This kills the process at the cap so the caller can thaw
 * immediately and report `quiesce_timeout`.
 *
 * Spawn-and-kill rather than a `Promise.race` alone: abandoning the promise
 * would leave the copy running against a guest that is serving again.
 */
export function runCommandBounded(ms: number): CommandRunner {
  return async (cmd) => {
    const proc = Bun.spawn(cmd, { stdout: 'ignore', stderr: 'pipe' })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          proc.kill()
        } catch {}
        reject(new Error(`timed out after ${ms}ms`))
      }, ms)
    })
    try {
      return await Promise.race([
        Promise.all([proc.exited, new Response(proc.stderr).text()]).then(([code, stderr]) => ({ code, stderr })),
        timedOut,
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/**
 * Reflink-clone `src` → `dest`, or say why not.
 *
 * `--reflink=always` so a filesystem without reflink support fails here instead
 * of silently doing a full multi-GB copy while the guest is frozen. The caller
 * treats a failure as `no_reflink` and skips the capture rather than blocking
 * the guest for the duration of a real copy.
 */
export async function reflinkClone(
  src: string,
  dest: string,
  run: CommandRunner = runCommand,
): Promise<string | null> {
  const r = await run(['cp', '--reflink=always', '--preserve=mode', src, dest]).catch((err: unknown) => ({
    code: -1,
    stderr: String((err as Error)?.message ?? err),
  }))
  if (r.code === 0) return null
  if (/timed out after/.test(r.stderr)) return `quiesce_timeout: ${r.stderr.trim()}`
  return `no_reflink: ${r.stderr.trim().slice(0, 200) || `cp exited ${r.code}`}`
}

/**
 * Mount `device` at a temp dir and always unmount.
 *
 * `readOnly: false` is the clone case: SQLite needs to create the `-shm`
 * sidecar to read a WAL database, so a read-only mount cannot open one. That is
 * only ever acceptable on a filesystem this process owns — never on a live
 * guest's disk, which stays `readOnly: true, noload: true`.
 */
export async function withMount<T>(
  device: string,
  scratchDir: string,
  opts: { loop: boolean; readOnly: boolean },
  fn: (mountRoot: string) => Promise<T>,
  run: CommandRunner = runCommand,
): Promise<T> {
  mkdirSync(scratchDir, { recursive: true })
  const mountPoint = join(scratchDir, `mnt-${process.pid}-${Date.now()}`)
  mkdirSync(mountPoint, { recursive: true })
  const flags = opts.loop ? (opts.readOnly ? 'loop,ro,noload' : 'loop') : opts.readOnly ? 'ro,noload' : 'rw'
  const r = await run(['mount', '-t', 'ext4', '-o', flags, device, mountPoint])
  if (r.code !== 0) {
    rmSync(mountPoint, { recursive: true, force: true })
    throw new Error(`mount ${device} failed (${r.code}): ${r.stderr.trim().slice(0, 300)}`)
  }
  try {
    return await fn(mountPoint)
  } finally {
    await run(['umount', mountPoint]).catch(() => undefined)
    try {
      rmSync(mountPoint, { recursive: true, force: true })
    } catch {}
  }
}

/** Remove a capture's scratch directory. Best effort: a failure here leaves
 * files under `runDir/capture-*`, which the orphan sweep already recognises. */
export function disposeCapture(scratchDir: string): void {
  try {
    rmSync(scratchDir, { recursive: true, force: true })
  } catch {}
}
