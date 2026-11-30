// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-573 QA: the two unique keys on `learn_rewards` are the payout's
 * idempotency contract, and they live in the migration, not in the service.
 *
 * `learn-rewards.test.ts` fakes the ledger, so it proves the service reads an
 * existing row instead of paying twice — it cannot prove the database would
 * hand out two rows in a race. This runs the shipped desktop migration against
 * a real SQLite database (the engine local mode uses) and asserts both keys
 * reject the second write, then checks the Postgres migration declares the same
 * two indexes so the two tracks cannot drift.
 */

import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..')
const MIGRATION_DIR = '20261130120000_sho573_learn_reward'
const SQLITE_SQL = readFileSync(
  join(REPO_ROOT, 'apps/desktop/prisma/migrations', MIGRATION_DIR, 'migration.sql'),
  'utf8',
)
const POSTGRES_SQL = readFileSync(join(REPO_ROOT, 'prisma/migrations', MIGRATION_DIR, 'migration.sql'), 'utf8')

const NOW = new Date().toISOString()

function bootLocalDatabase(): Database {
  const db = new Database(':memory:')
  db.run('CREATE TABLE "users" ("id" TEXT NOT NULL PRIMARY KEY)')
  db.run('INSERT INTO "users" ("id") VALUES (?)', ['u1'])
  db.run('INSERT INTO "users" ("id") VALUES (?)', ['u2'])
  for (const statement of SQLITE_SQL.split(';').map((s) => s.trim()).filter(Boolean)) {
    // Comments in the migration are followed by their statement on later lines.
    const ddl = statement
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .trim()
    if (ddl) db.run(ddl)
  }
  return db
}

function insert(db: Database, row: { id: string; userId: string; courseId: string; memberHash: string }) {
  db.run(
    `INSERT INTO "learn_rewards"
      ("id","userId","courseId","amountUsd","workspaceId","linkedinMemberHash","linkedinPostUrn","status","createdAt")
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [row.id, row.userId, row.courseId, 5, 'ws-1', row.memberHash, `urn:li:share:${row.id}`, 'granted', NOW],
  )
}

describe('learn_rewards payout keys (SHO-573)', () => {
  test('the shipped migrations create both unique indexes', () => {
    for (const sql of [SQLITE_SQL, POSTGRES_SQL]) {
      expect(sql).toContain('learn_rewards_userId_courseId_key')
      expect(sql).toContain('learn_rewards_linkedinMemberHash_courseId_key')
    }
  })

  test('one reward per learner per course: the second insert is refused', () => {
    const db = bootLocalDatabase()
    insert(db, { id: 'r1', userId: 'u1', courseId: 'agents-for-everyone', memberHash: 'hash-a' })
    expect(() =>
      insert(db, { id: 'r2', userId: 'u1', courseId: 'agents-for-everyone', memberHash: 'hash-b' }),
    ).toThrow(/UNIQUE constraint failed: learn_rewards\.userId, learn_rewards\.courseId/)
    // A second course, or the same course for another learner, is fine.
    insert(db, { id: 'r3', userId: 'u1', courseId: 'start-here', memberHash: 'hash-a' })
    insert(db, { id: 'r4', userId: 'u2', courseId: 'agents-for-everyone', memberHash: 'hash-c' })
    db.close()
  })

  test('one reward per LinkedIn account per course: a second Shogo account is refused', () => {
    const db = bootLocalDatabase()
    insert(db, { id: 'r1', userId: 'u1', courseId: 'agents-for-everyone', memberHash: 'hash-a' })
    expect(() =>
      insert(db, { id: 'r2', userId: 'u2', courseId: 'agents-for-everyone', memberHash: 'hash-a' }),
    ).toThrow(/UNIQUE constraint failed: learn_rewards\.linkedinMemberHash, learn_rewards\.courseId/)
    // The same member may still earn a different course.
    insert(db, { id: 'r3', userId: 'u2', courseId: 'start-here', memberHash: 'hash-a' })
    db.close()
  })
})
