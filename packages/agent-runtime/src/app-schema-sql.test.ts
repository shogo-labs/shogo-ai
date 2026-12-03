// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { appSchemaSql } from './app-schema-sql'

const URL = 'postgresql://app_42_rt:pw@pg:5432/odin?schema=app_42'
const dirs: string[] = []

function project(withSchema = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'app-schema-sql-test-'))
  dirs.push(dir)
  if (withSchema) {
    mkdirSync(join(dir, 'prisma'))
    writeFileSync(join(dir, 'prisma', 'schema.prisma'), 'datasource db {\n  provider = "postgresql"\n}\n')
  }
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('appSchemaSql', () => {
  it('returns the SQL the diff wrote, using the host URL', async () => {
    const dir = project()
    let seen: { dir: string; url: string; out: string } | null = null
    const result = await appSchemaSql(dir, URL, {
      runMigrateDiff: async (d, url, out) => {
        seen = { dir: d, url, out }
        writeFileSync(out, 'CREATE TABLE "Customer" ("id" SERIAL NOT NULL);\n')
      },
    })
    expect(result).toEqual({ ok: true, sql: 'CREATE TABLE "Customer" ("id" SERIAL NOT NULL);\n' })
    expect(seen!.dir).toBe(dir)
    expect(seen!.url).toBe(URL)
    expect(existsSync(seen!.out)).toBe(false)
  })

  it('returns empty SQL when the database already matches', async () => {
    const result = await appSchemaSql(project(), URL, { runMigrateDiff: async (_d, _u, out) => writeFileSync(out, '') })
    expect(result).toEqual({ ok: true, sql: '' })
  })

  it('reports a project with no schema', async () => {
    let ran = false
    const result = await appSchemaSql(project(false), URL, { runMigrateDiff: async () => { ran = true } })
    expect(result).toMatchObject({ ok: false, error: 'no_schema' })
    expect(ran).toBe(false)
  })

  it('reports a failed diff', async () => {
    const result = await appSchemaSql(project(), URL, {
      runMigrateDiff: async () => { throw new Error('P1001: cannot reach database server at pg:5432') },
    })
    expect(result).toEqual({ ok: false, error: 'diff_failed', message: 'P1001: cannot reach database server at pg:5432' })
  })
})
