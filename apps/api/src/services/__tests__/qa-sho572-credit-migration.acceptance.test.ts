// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-572, AC10: the balance everyone already has survives the
 * switch to grants, to the cent, on both tracks.
 *
 * The two migrations differ on purpose (the channel doc's desktop/cloud parity
 * rule, and SHO-344):
 *   - `prisma/migrations/…sho572…` (cloud, Postgres) is DDL only: `usage_wallets`
 *     and `shogo_credit_grants` are published tables, so an `INSERT…SELECT`
 *     there would mint the same grants in every region. The copy is the
 *     post-deploy `scripts/backfill-shogo-credit-grants.ts`, US primary only.
 *   - `apps/desktop/prisma/migrations/…sho572…` (SQLite) carries the copy,
 *     because a desktop database has exactly one writer.
 *
 * This runs the real desktop SQL against an in-memory SQLite database rather
 * than a paraphrase of it, so a future edit to the migration is what fails.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'

const ROOT = new URL('../../../../../', import.meta.url)

const CLOUD_SQL_PATH = 'prisma/migrations/20261125120000_sho572_shogo_credit/migration.sql'
const DESKTOP_SQL_PATH = 'apps/desktop/prisma/migrations/20261125120000_sho572_shogo_credit/migration.sql'

async function readSql(rel: string): Promise<string> {
  return Bun.file(new URL(rel, ROOT)).text()
}

/** The DDL half and the backfill half, split at the data migration marker. */
function splitDesktopSql(sql: string): { ddl: string; backfill: string } {
  const marker = '-- DataMigration'
  const at = sql.indexOf(marker)
  if (at === -1) throw new Error('desktop migration no longer has a DataMigration section')
  return { ddl: sql.slice(0, at), backfill: sql.slice(at) }
}

describe('AC10: the migration keeps every live balance to the cent', () => {
  let db: Database
  let backfill: string

  beforeEach(async () => {
    const { ddl, backfill: copy } = splitDesktopSql(await readSql(DESKTOP_SQL_PATH))
    backfill = copy
    db = new Database(':memory:')
    // The two tables the migration reads or references, as the local schema
    // defines them (only the columns this migration touches).
    db.exec('CREATE TABLE "workspaces" ("id" TEXT PRIMARY KEY)')
    db.exec(
      'CREATE TABLE "usage_wallets" (' +
        '"workspaceId" TEXT PRIMARY KEY, ' +
        '"promoCreditUsd" REAL NOT NULL DEFAULT 0, ' +
        '"promoCreditExpiresAt" DATETIME)',
    )
    db.exec(ddl)
  })

  afterEach(() => {
    db.close()
  })

  function addWallet(workspaceId: string, promoCreditUsd: number, expiresInMs: number | null) {
    db.exec(`INSERT INTO "workspaces" ("id") VALUES ('${workspaceId}')`)
    // Prisma writes SQLite DateTimes as ISO-8601 text with a '+00:00' offset;
    // the fixture has to use that format or the test proves nothing.
    const expiresAt =
      expiresInMs === null
        ? 'NULL'
        : `'${new Date(Date.now() + expiresInMs).toISOString().replace('Z', '+00:00')}'`
    db.exec(
      `INSERT INTO "usage_wallets" ("workspaceId", "promoCreditUsd", "promoCreditExpiresAt") ` +
        `VALUES ('${workspaceId}', ${promoCreditUsd}, ${expiresAt})`,
    )
  }

  type GrantRow = {
    workspaceId: string
    source: string
    sourceRef: string
    amountUsd: number
    remainingUsd: number
    expiresAt: string | null
  }

  function grants(): GrantRow[] {
    return db
      .query(
        'SELECT "workspaceId", "source", "sourceRef", "amountUsd", "remainingUsd", "expiresAt" ' +
          'FROM "shogo_credit_grants" ORDER BY "workspaceId"',
      )
      .all() as GrantRow[]
  }

  it('copies an unexpired balance exactly, and nothing for the dead cases', () => {
    addWallet('ws-live', 7.25, 3 * 86_400_000)
    addWallet('ws-expired', 4.1, -60_000)
    addWallet('ws-zero', 0, 3 * 86_400_000)
    addWallet('ws-no-expiry', 2, null)

    db.exec(backfill)

    const rows = grants()
    expect(rows).toHaveLength(1)
    const live = rows[0]
    expect(live.workspaceId).toBe('ws-live')
    expect(live.source).toBe('signup')
    expect(live.sourceRef).toBe('signup:ws-live:migrated')
    expect(live.amountUsd).toBeCloseTo(7.25, 6)
    expect(live.remainingUsd).toBeCloseTo(7.25, 6)
    expect(new Date(live.expiresAt!).getTime()).toBeGreaterThan(Date.now())
  })

  it('a migrated balance is spendable as soon as the copy lands', () => {
    addWallet('ws-live', 3.5, 86_400_000)
    db.exec(backfill)

    const sum = db
      .query('SELECT SUM("remainingUsd") AS total FROM "shogo_credit_grants"')
      .get() as { total: number }
    expect(sum.total).toBeCloseTo(3.5, 6)
  })

  it('keeps the (source, sourceRef) key that makes a second grant a no-op', () => {
    addWallet('ws-live', 1, 86_400_000)
    db.exec(backfill)

    expect(() => db.exec(backfill)).toThrow()
    expect(grants()).toHaveLength(1)
  })
})

describe('AC10: the cloud migration is DDL only', () => {
  it('has no INSERT/UPDATE of usage_wallets or shogo_credit_grants', async () => {
    const sql = await readSql(CLOUD_SQL_PATH)
    const body = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
    expect(body).not.toMatch(/INSERT\s+INTO\s+"?usage_wallets/i)
    expect(body).not.toMatch(/INSERT\s+INTO\s+"?shogo_credit_grants/i)
    expect(body).not.toMatch(/UPDATE\s+"?usage_wallets/i)
    // The copy has to exist somewhere, and the script is where it lives.
    const script = await readSql('scripts/backfill-shogo-credit-grants.ts')
    expect(script).toContain('signup:')
    expect(script).toContain(':migrated')
  })

  it('defines the spendable-balance index and the grant-uniqueness key on both tracks', async () => {
    const [cloud, desktop] = await Promise.all([readSql(CLOUD_SQL_PATH), readSql(DESKTOP_SQL_PATH)])
    for (const sql of [cloud, desktop]) {
      expect(sql).toMatch(/CREATE TABLE "?shogo_credit_grants/i)
      expect(sql).toMatch(/"source", "sourceRef"|"source",\s*"sourceRef"/i)
      expect(sql).toMatch(/"workspaceId", "expiresAt"|"workspaceId",\s*"expiresAt"/i)
    }
  })
})
