// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-648 §B — a `global`-scope job runs in the primary region only.
 *
 * `pg_try_advisory_lock` lives on THIS region's primary, so the lock never
 * actually coordinated US and EU: on the v2.7.0 deploy (2026-12-01, run
 * 46460535809) both regions ran `lifecycle-nurture` and EU re-sent the 20
 * "your idea is still waiting" emails US had just sent. The registry now says
 * which jobs are `global`, and `withGlobalJobLock` refuses to even open a
 * connection outside the primary region.
 *
 * `lib/region` snapshots `REGION_ID`/`REGION_PEERS` at import, so the identity
 * is injected through `opts.region` — the same code path production uses, with
 * the region swapped.
 */
import { beforeEach, describe, expect, test, mock } from 'bun:test'

let clientsOpened = 0
let pgQuery: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> = async () => ({ rows: [] })

mock.module('pg', () => ({
  Client: class MockClient {
    constructor() {
      clientsOpened++
    }
    connect() {
      return Promise.resolve()
    }
    query(sql: string, params?: unknown[]) {
      return pgQuery(sql, params)
    }
    end() {
      return Promise.resolve()
    }
  },
}))

const { KNOWN_JOB_IDS, isGlobalJobRegion, withGlobalJobLock } = await import('../global-job-lock')

const FAKE_PG_URL = 'postgres://fake:fake@localhost:9999/fake'
const US = { regionId: 'us-ashburn-1', peerCount: 1, primaryRegion: 'us-ashburn-1' }
const EU = { regionId: 'eu-frankfurt-1', peerCount: 1, primaryRegion: 'us-ashburn-1' }
const SINGLE_REGION = { regionId: 'staging', peerCount: 0, primaryRegion: 'us-ashburn-1' }

beforeEach(() => {
  delete process.env.SHOGO_LOCAL_MODE
  clientsOpened = 0
  pgQuery = async (sql: string) => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
    return { rows: [] }
  }
})

describe('KNOWN_JOB_IDS scopes', () => {
  test('every entry declares global or region with a reason', () => {
    for (const [name, spec] of Object.entries(KNOWN_JOB_IDS)) {
      expect(`${name}:${spec.scope}`).toMatch(/:(global|region)$/)
      expect(spec.reason.trim().length).toBeGreaterThan(20)
      expect(typeof spec.id).toBe('bigint')
    }
  })

  test('lifecycle-nurture is global (the 20 duplicate emails)', () => {
    expect(KNOWN_JOB_IDS['lifecycle-nurture']?.scope).toBe('global')
  })

  test('the home-region-partitioned workers stay region-scoped', () => {
    for (const name of [
      'storage-recalculate-all',
      'channels-email-digest',
      'channels-scheduler',
      'channels-indexer',
      'mail-sender',
      'mail-sync',
      'chat-dead-reply-sweep',
      'published-usage-collect',
      'published-usage-bill',
      'vm-usage-bill',
    ]) {
      expect(`${name}:${KNOWN_JOB_IDS[name]?.scope}`).toBe(`${name}:region`)
      expect(KNOWN_JOB_IDS[name]?.partitionedBy).toBeTruthy()
    }
  })
})

describe('isGlobalJobRegion', () => {
  test('primary runs, peer does not', () => {
    expect(isGlobalJobRegion(US)).toBe(true)
    expect(isGlobalJobRegion(EU)).toBe(false)
  })

  test('no peers (staging) and no REGION_ID (local/desktop) both run', () => {
    expect(isGlobalJobRegion(SINGLE_REGION)).toBe(true)
    expect(isGlobalJobRegion({ ...EU, regionId: null })).toBe(true)
  })
})

describe('withGlobalJobLock — global job outside the primary region', () => {
  test('skips with not_primary_region, never runs the body, never opens a connection', async () => {
    let bodyRan = false
    const res = await withGlobalJobLock(
      'lifecycle-nurture',
      async () => {
        bodyRan = true
        return 'sent'
      },
      { connectionString: FAKE_PG_URL, region: EU },
    )

    expect(bodyRan).toBe(false)
    expect(clientsOpened).toBe(0)
    expect(res.acquired).toBe(false)
    if (!res.acquired) expect(res.reason).toBe('not_primary_region')
  })

  test('the skip is reported through onSkipped', async () => {
    const skipped: string[] = []
    await withGlobalJobLock('voice-monthly-rebill', async () => 'x', {
      connectionString: FAKE_PG_URL,
      region: EU,
      onSkipped: (n) => skipped.push(n),
    })
    expect(skipped).toEqual(['voice-monthly-rebill'])
  })

  test('the default skip log names the reason, not "another region holds the lock"', async () => {
    const logs: string[] = []
    const orig = console.log
    console.log = (...a: unknown[]) => logs.push(a.join(' '))
    try {
      await withGlobalJobLock('lifecycle-nurture', async () => 'x', {
        connectionString: FAKE_PG_URL,
        region: EU,
      })
    } finally {
      console.log = orig
    }
    expect(logs.join('\n')).toContain('not us-ashburn-1')
    expect(logs.join('\n')).not.toContain('lock held by')
  })
})

describe('withGlobalJobLock — jobs that must still run in every region', () => {
  test('a global job runs and locks in the primary region', async () => {
    const sqls: string[] = []
    pgQuery = async (sql) => {
      sqls.push(sql)
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
      return { rows: [] }
    }
    const res = await withGlobalJobLock('lifecycle-nurture', async () => 'sent', {
      connectionString: FAKE_PG_URL,
      region: US,
    })
    expect(res.acquired).toBe(true)
    if (res.acquired) expect(res.result).toBe('sent')
    expect(clientsOpened).toBe(1)
    expect(sqls.some((s) => s.includes('pg_try_advisory_lock'))).toBe(true)
  })

  test('a region-scoped job locks and runs in a peer region', async () => {
    const res = await withGlobalJobLock('channels-indexer', async () => 'indexed', {
      connectionString: FAKE_PG_URL,
      region: EU,
    })
    expect(res.acquired).toBe(true)
    if (res.acquired) expect(res.result).toBe('indexed')
    expect(clientsOpened).toBe(1)
  })

  test('a global job still runs in a single-region staging cluster', async () => {
    const res = await withGlobalJobLock('lifecycle-nurture', async () => 'sent', {
      connectionString: FAKE_PG_URL,
      region: SINGLE_REGION,
    })
    expect(res.acquired).toBe(true)
    expect(clientsOpened).toBe(1)
  })

  test('local mode wins over the region gate', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    try {
      let bodyRan = false
      const res = await withGlobalJobLock(
        'lifecycle-nurture',
        async () => {
          bodyRan = true
          return 1
        },
        { connectionString: FAKE_PG_URL, region: EU },
      )
      expect(bodyRan).toBe(true)
      expect(res.acquired).toBe(true)
    } finally {
      delete process.env.SHOGO_LOCAL_MODE
    }
  })
})
