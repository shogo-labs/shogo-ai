// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Moving an app's SQLite database (`prisma/dev.db`) between runtimes.
 *
 * A host that replaces a runtime with a fresh one (a blue/green deploy) copies
 * the database across: a consistent snapshot out of the old runtime, restored
 * into the new one before traffic moves. The snapshot can freeze the old
 * runtime's `/api/*` writes, so a write accepted after the copy is refused
 * rather than lost when the old runtime is retired.
 */

import { existsSync } from 'fs'
import { open } from 'fs/promises'
import { join } from 'path'

const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1')
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

let writesFrozen = false

export function appDatabasePath(projectDir: string): string {
  return join(projectDir, 'prisma', 'dev.db')
}

export function freezeAppWrites(): void {
  writesFrozen = true
}

export function thawAppWrites(): void {
  writesFrozen = false
}

/** Whether an `/api/*` request with this method must be refused while frozen. */
export function isAppWriteFrozen(method: string): boolean {
  return writesFrozen && !READ_METHODS.has(method.toUpperCase())
}

/**
 * Write a consistent copy of `dbPath` (WAL contents included) to a new file in
 * `destDir` and return its path, or null when there is no database yet.
 */
export async function snapshotAppDatabase(dbPath: string, destDir: string): Promise<string | null> {
  if (!existsSync(dbPath)) return null
  const { Database } = await import('bun:sqlite')
  const out = join(destDir, `app-db-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`)
  const db = new Database(dbPath)
  try {
    db.run('VACUUM INTO ?', [out])
  } finally {
    db.close()
  }
  return out
}

/** Whether `path` starts with the SQLite file header. */
export async function isSqliteFile(path: string): Promise<boolean> {
  const fh = await open(path, 'r')
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length)
    const { bytesRead } = await fh.read(head, 0, head.length, 0)
    return bytesRead === head.length && head.equals(SQLITE_HEADER)
  } finally {
    await fh.close()
  }
}
