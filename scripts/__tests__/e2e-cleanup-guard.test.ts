// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The nightly e2e sweep must never mistake a missing DATABASE_URL secret for a
 * database outage (#2384), and must not run against a loopback database in CI.
 */
import { describe, expect, test } from 'bun:test'
import { e2eCleanupDatabaseRefusal, removedCleanupFlagRefusal } from '../lib/e2e-cleanup-guard'

const PG = 'postgres://shogo:secret@db.staging.internal:5432/shogo'

describe('e2eCleanupDatabaseRefusal', () => {
  test('refuses an unset or blank URL, in CI or not', () => {
    for (const env of [{}, { CI: 'true' }]) {
      expect(e2eCleanupDatabaseRefusal(undefined, env)).toContain('DATABASE_URL is not set')
      expect(e2eCleanupDatabaseRefusal('', env)).toContain('DATABASE_URL is not set')
      expect(e2eCleanupDatabaseRefusal('   ', env)).toContain('DATABASE_URL is not set')
    }
  })

  test('refuses a loopback URL inside CI', () => {
    for (const url of [
      'postgres://u:p@localhost:5432/shogo',
      'postgresql://u:p@127.0.0.1/shogo',
      'postgres://u:p@[::1]:5432/shogo',
      'postgres://u:p@LOCALHOST:5432/shogo',
    ]) {
      expect(e2eCleanupDatabaseRefusal(url, { CI: 'true' })).toContain('inside CI')
    }
  })

  test('allows a loopback URL on a dev machine', () => {
    expect(e2eCleanupDatabaseRefusal('postgres://u:p@localhost:5432/shogo', {})).toBeNull()
    expect(e2eCleanupDatabaseRefusal('postgres://u:p@localhost:5432/shogo', { CI: 'false' })).toBeNull()
  })

  test('allows a real host, in CI or not', () => {
    expect(e2eCleanupDatabaseRefusal(PG, { CI: 'true' })).toBeNull()
    expect(e2eCleanupDatabaseRefusal(PG, {})).toBeNull()
  })

  test('skips the check in local (SQLite) mode', () => {
    expect(e2eCleanupDatabaseRefusal(undefined, { SHOGO_LOCAL_MODE: 'true', CI: 'true' })).toBeNull()
  })

  test('leaves an unparseable URL for Prisma to report', () => {
    expect(e2eCleanupDatabaseRefusal('not a url', { CI: 'true' })).toBeNull()
  })
})

describe('removedCleanupFlagRefusal', () => {
  test('refuses --email-pattern in either form', () => {
    expect(removedCleanupFlagRefusal(['--email-pattern', 'e2e-a-%@mailnull.com'])).toContain('--email-pattern was removed')
    expect(removedCleanupFlagRefusal(['--execute', '--email-pattern=e2e-%'])).toContain('--email-pattern was removed')
  })

  test('passes the flags the sweep still takes', () => {
    expect(removedCleanupFlagRefusal(['--execute', '--older-than-days', '3', '--max-batch', '200'])).toBeNull()
    expect(removedCleanupFlagRefusal([])).toBeNull()
  })
})
