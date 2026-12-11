// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// `restoreDatabase` swaps a snapshot in as `prisma/dev.db`, then pushes the
// current schema onto it. A failed push (e.g. a destructive schema change)
// must leave the previous database in place and report the error.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pkg } from '@shogo/shared-runtime'
import { PreviewManager } from '../preview-manager'

const realPush = pkg.prismaDbPushAsync
let dir: string
let pushes: string[]
let apiEvents: string[]

function makeManager(): PreviewManager {
  const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 8080 })
  ;(pm as any).killApiServer = async () => { apiEvents.push('kill') }
  ;(pm as any).startApiServer = async () => { apiEvents.push('start') }
  ;(pm as any).projectProcessEnv = async (extra: Record<string, string>) => extra
  return pm
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shogo-pm-restore-db-'))
  pushes = []
  apiEvents = []
})

afterEach(() => {
  ;(pkg as any).prismaDbPushAsync = realPush
  rmSync(dir, { recursive: true, force: true })
})

describe('PreviewManager.restoreDatabase', () => {
  test('replaces dev.db, drops stale sidecars and pushes the schema', async () => {
    const pm = makeManager()
    const devDb = join((pm as any).bundlerCwd, 'prisma', 'dev.db')
    mkdirSync(join((pm as any).bundlerCwd, 'prisma'), { recursive: true })
    writeFileSync(devDb, 'old')
    writeFileSync(`${devDb}-wal`, 'stale wal')
    const source = join(dir, 'snapshot.sqlite')
    writeFileSync(source, 'new')
    ;(pkg as any).prismaDbPushAsync = async (cwd: string) => { pushes.push(cwd) }

    const result = await pm.restoreDatabase(source)

    expect(result).toEqual({ ok: true })
    expect(readFileSync(devDb, 'utf-8')).toBe('new')
    expect(existsSync(`${devDb}-wal`)).toBe(false)
    expect(existsSync(`${devDb}.pre-restore`)).toBe(false)
    expect(pushes).toEqual([(pm as any).bundlerCwd])
    expect(apiEvents).toEqual(['kill', 'start'])
  })

  test('keeps the previous database when the schema push fails', async () => {
    const pm = makeManager()
    const devDb = join((pm as any).bundlerCwd, 'prisma', 'dev.db')
    mkdirSync(join((pm as any).bundlerCwd, 'prisma'), { recursive: true })
    writeFileSync(devDb, 'old')
    const source = join(dir, 'snapshot.sqlite')
    writeFileSync(source, 'new')
    ;(pkg as any).prismaDbPushAsync = async () => {
      throw new Error('Use the --accept-data-loss flag to ignore the data loss warnings')
    }

    const result = await pm.restoreDatabase(source)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('accept-data-loss')
    expect(readFileSync(devDb, 'utf-8')).toBe('old')
    expect(existsSync(`${devDb}.pre-restore`)).toBe(false)
    expect(apiEvents).toEqual(['kill', 'start'])
  })

  test('works when there is no existing database', async () => {
    const pm = makeManager()
    const devDb = join((pm as any).bundlerCwd, 'prisma', 'dev.db')
    const source = join(dir, 'snapshot.sqlite')
    writeFileSync(source, 'new')
    ;(pkg as any).prismaDbPushAsync = async () => {}

    expect(await pm.restoreDatabase(source)).toEqual({ ok: true })
    expect(readFileSync(devDb, 'utf-8')).toBe('new')
  })
})
