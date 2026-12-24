// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Schema changes for a host-managed app database (`SHOGO_HOSTED_APP_DATABASE_URL`).
 *
 * The runtime's credentials for that database can read and write rows but not
 * change tables, so the host applies schema changes itself. This computes the
 * SQL that would bring the database in line with `prisma/schema.prisma`, by
 * introspecting the live database with those same restricted credentials
 * (`prisma migrate diff --from-config-datasource`). Nothing is applied here.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type AppSchemaSqlResult =
  | { ok: true; sql: string }
  | { ok: false; error: 'no_schema' | 'diff_failed'; message: string }

export type RunMigrateDiff = (projectDir: string, databaseUrl: string, outputPath: string) => Promise<void>

export async function appSchemaSql(
  projectDir: string,
  databaseUrl: string,
  deps: { runMigrateDiff?: RunMigrateDiff } = {},
): Promise<AppSchemaSqlResult> {
  if (!existsSync(join(projectDir, 'prisma', 'schema.prisma'))) {
    return { ok: false, error: 'no_schema', message: 'The project has no prisma/schema.prisma' }
  }
  const dir = mkdtempSync(join(tmpdir(), 'app-schema-sql-'))
  const outputPath = join(dir, 'diff.sql')
  try {
    await (deps.runMigrateDiff ?? defaultRunMigrateDiff)(projectDir, databaseUrl, outputPath)
    return { ok: true, sql: existsSync(outputPath) ? readFileSync(outputPath, 'utf-8') : '' }
  } catch (err: any) {
    return { ok: false, error: 'diff_failed', message: String(err?.message ?? err).slice(0, 2000) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// `--output` keeps Prisma's own log lines (config banner, update notice) out of the SQL.
async function defaultRunMigrateDiff(projectDir: string, databaseUrl: string, outputPath: string): Promise<void> {
  const { pkg } = await import('@shogo/shared-runtime')
  await pkg.execToolAsync(
    'prisma',
    ['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--script', '--output', outputPath],
    projectDir,
    { timeout: 60_000, env: { ...process.env, DATABASE_URL: databaseUrl, PRISMA_HIDE_UPDATE_MESSAGE: '1' } },
  )
}
