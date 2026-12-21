// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The `sho719_drift_default_tone` migration flips the chat message tone column
 * default to Drift on both tracks, and the desktop tree also moves rows still
 * holding the old default (`knock`) onto Drift — a `knock` row is "never chose"
 * rather than a deliberate pick, because every settings write stamps the row with
 * the default of the time.
 *
 * The two tracks carry that data change differently on purpose: SQLite has one
 * writer per machine, while `chat_user_settings` is a published Postgres table
 * whose rows would be written twice across regions (RUNBOOK §3), so the cloud
 * copy is `scripts/backfill-message-tone-drift.ts`. Both halves are pinned here.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const DESKTOP_MIGRATIONS_DIR = resolve(import.meta.dir, '../../../desktop/prisma/migrations')
const PG_MIGRATIONS_DIR = resolve(import.meta.dir, '../../../../prisma/migrations')
const MIGRATION = '20261212055820_sho719_drift_default_tone'
const PG_MIGRATION = '20261212120000_sho719_drift_default_tone'
const DATA_STATEMENT = `UPDATE "chat_user_settings" SET "messageTone" = 'drift' WHERE "messageTone" = 'knock';`
const SCRIPT = resolve(import.meta.dir, '../../../../scripts/backfill-message-tone-drift.ts')

const migrationSql = readFileSync(resolve(DESKTOP_MIGRATIONS_DIR, MIGRATION, 'migration.sql'), 'utf-8')
const pgSql = readFileSync(resolve(PG_MIGRATIONS_DIR, PG_MIGRATION, 'migration.sql'), 'utf-8')

let db: Database

beforeEach(() => {
  db = new Database(':memory:')
  for (const dir of readdirSync(DESKTOP_MIGRATIONS_DIR).filter((d) => /^\d+_/.test(d) && d !== MIGRATION).sort()) {
    db.exec(readFileSync(resolve(DESKTOP_MIGRATIONS_DIR, dir, 'migration.sql'), 'utf-8'))
  }
})

/** A settings row as an upgrade would find it: written before this migration. */
function seedSettings(id: string, tone: string) {
  db.query(`INSERT INTO "chat_user_settings" ("id","workspaceId","userId","messageTone","updatedAt")
    VALUES (?, 'ws', ?, ?, '2026-12-01T00:00:00.000+00:00')`).run(id, `user-${id}`, tone)
}

function toneOf(id: string): string | undefined {
  const row = db.query('SELECT "messageTone" AS tone FROM "chat_user_settings" WHERE "id" = ?').get(id) as { tone: string } | null
  return row?.tone
}

describe('drift default tone migration', () => {
  test('a row still holding the old default becomes drift', () => {
    seedSettings('never-chose', 'knock')

    db.exec(migrationSql)

    expect(toneOf('never-chose')).toBe('drift')
  })

  test('a tone someone chose is left alone', () => {
    for (const [id, tone] of [['glass', 'glass'], ['chirp', 'chirp'], ['ember', 'ember']]) seedSettings(id, tone)

    db.exec(migrationSql)

    expect(toneOf('glass')).toBe('glass')
    expect(toneOf('chirp')).toBe('chirp')
    expect(toneOf('ember')).toBe('ember')
  })

  test('a settings row created after the migration defaults to drift', () => {
    db.exec(migrationSql)
    db.query(`INSERT INTO "chat_user_settings" ("id","workspaceId","userId","updatedAt")
      VALUES ('fresh','ws','user-fresh','2026-12-12T00:00:00.000+00:00')`).run()

    expect(toneOf('fresh')).toBe('drift')
  })

  test('the desktop migration carries the data statement, after the default flips', () => {
    expect(migrationSql).toContain(DATA_STATEMENT)
    expect(migrationSql.indexOf(DATA_STATEMENT)).toBeGreaterThan(migrationSql.indexOf(`DEFAULT 'drift'`))
  })

  test('the Postgres migration stays DDL only and points at the backfill script', () => {
    // `chat_user_settings` is published, so any DML here writes the same rows in
    // both regions (RUNBOOK §3 / check:migration-ids). The copy is the script.
    const pgStatements = pgSql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
    expect(pgStatements).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i)
    expect(pgSql).toContain('scripts/backfill-message-tone-drift.ts')
    expect(existsSync(SCRIPT)).toBe(true)
  })
})
