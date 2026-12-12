// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The `sho719_drift_default_tone` migration runs once on every installed desktop
 * app and once on each deployment's Postgres. Besides flipping the column default
 * to Drift, it moves rows still holding the old default (`knock`) onto Drift so
 * the new default is actually visible to people who already have a settings row
 * (any settings write stamps the row with the default of the time, so a `knock`
 * row is "never chose", not a deliberate pick). Exercised here against the full
 * replayed desktop migration history, with the Postgres track checked for the
 * same statement.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const DESKTOP_MIGRATIONS_DIR = resolve(import.meta.dir, '../../../desktop/prisma/migrations')
const PG_MIGRATIONS_DIR = resolve(import.meta.dir, '../../../../prisma/migrations')
const MIGRATION = '20261212055820_sho719_drift_default_tone'
const PG_MIGRATION = '20261212120000_sho719_drift_default_tone'
const DATA_STATEMENT = `UPDATE "chat_user_settings" SET "messageTone" = 'drift' WHERE "messageTone" = 'knock';`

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

  test('both migration tracks carry the same data statement, after the default flips', () => {
    expect(pgSql).toContain(DATA_STATEMENT)
    expect(migrationSql).toContain(DATA_STATEMENT)
    expect(pgSql.indexOf(DATA_STATEMENT)).toBeGreaterThan(pgSql.indexOf(`SET DEFAULT 'drift'`))
    expect(migrationSql.indexOf(DATA_STATEMENT)).toBeGreaterThan(migrationSql.indexOf(`DEFAULT 'drift'`))
  })
})
