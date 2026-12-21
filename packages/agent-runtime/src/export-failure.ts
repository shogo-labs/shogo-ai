// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * How a guest export fails, named (SHO-710).
 *
 * Every `/pool/export*` route used to answer a bare `{ error }` 500, so a full
 * disk, a database that cannot be snapshotted and a guest that fell over all
 * looked identical to the host — and the host recorded nothing for any of them.
 * Four workspaces went a full retention window with no backup that way; a fifth
 * answered `No space left on device` for seven days and no alert could see it.
 *
 * The `code` here is the shared vocabulary the host classifies on
 * (`disk_full`, `sqlite_snapshot_failed`, `export_failed`), and a full disk also
 * reports the spool's free bytes so the host does not need a second round-trip
 * to know how bad it is.
 *
 * Kept out of `server.ts` so both halves are testable without booting the whole
 * runtime: the classification, and the one-attempt retry policy for a full disk.
 */

export interface ExportFailureBody {
  error: string
  code: string
  /** Free bytes on the export spool's filesystem, when the failure was `disk_full`. */
  spoolFreeBytes?: number
}

/** Every way a full filesystem says so, across gzip, tar and SQLite. */
export function isNoSpace(message: string): boolean {
  return /ENOSPC|No space left on device|database or disk is full|SQLITE_FULL/i.test(message)
}

/**
 * Turn an export error into the body the host classifies on.
 *
 * A SQLite dump failure keeps its own name; everything else that says "no
 * space" is `disk_full`, which is the one case the guest can sometimes fix by
 * itself (see {@link withDiskFullRetry}).
 */
export function classifyExportFailure(
  err: any,
  opts: { fallbackCode?: string; freeBytes?: number | null } = {},
): ExportFailureBody {
  const fallback = opts.fallbackCode ?? 'export_failed'
  const message = String(err?.message ?? err ?? 'export failed')
  let code = typeof err?.code === 'string' ? err.code : fallback
  if (code === fallback && isNoSpace(message)) code = 'disk_full'
  const free = opts.freeBytes ?? null
  return {
    error: message,
    code,
    ...(code === 'disk_full' && typeof free === 'number' && free >= 0 ? { spoolFreeBytes: free } : {}),
  }
}

/**
 * Run `attempt`; if it fails for lack of space, sweep the spool HARD, ask for a
 * disk grow and try once more.
 *
 * A staged archive from a request that died, or a grow the sampler asked for
 * ten minutes ago, is often all the space that is missing — and the alternative
 * is what `92caf1cd` did for a week: fail a backup over and over while a disk
 * auto-grow sat available and unused.
 *
 * Exactly one retry. A genuinely full drive cannot be fixed by trying again,
 * and every attempt costs a VACUUM INTO copy of the database.
 */
export async function withDiskFullRetry<T>(opts: {
  attempt: () => Promise<T>
  /** Sweep spool entries older than this many ms; returns how many it removed. */
  sweep: (maxAgeMs: number) => number
  /** Ask the control plane to grow the drive. Resolves to anything; never throws here. */
  grow: () => Promise<unknown>
  freeBytes: () => number
  log?: (message: string) => void
  /** Entries older than this are swept before the retry. */
  sweepMaxAgeMs?: number
  /**
   * Runs between the failed attempt and the retry, for whatever staging state
   * the caller has to reset. The first attempt's staging dir usually holds the
   * half-written archive that ran the disk out, so retrying into it re-fails.
   */
  onRetry?: () => Promise<void>
}): Promise<{ value: T; retried: boolean }> {
  try {
    return { value: await opts.attempt(), retried: false }
  } catch (err: any) {
    if (!isNoSpace(String(err?.message ?? err))) throw err
    const swept = opts.sweep(opts.sweepMaxAgeMs ?? 5 * 60 * 1000)
    const free = opts.freeBytes()
    opts.log?.(
      `out of space (${free} bytes free on the spool, swept ${swept} stale ` +
        `entr${swept === 1 ? 'y' : 'ies'}) — asking for a grow and retrying once`,
    )
    await opts.grow().catch(() => null)
    if (opts.onRetry) await opts.onRetry()
    return { value: await opts.attempt(), retried: true }
  }
}
