// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Backup COVERAGE per kind (SHO-710, QA scope note).
 *
 * Four workspaces ran a full retention window with no successful backup and
 * nothing alerted. The first fix tracked only the writable-state archive — and
 * `92caf1cd` shows why that is not enough: its database was landing every
 * cycle while its home directory and its `.git` had not been written for a
 * week. Member and repo failures were 788 of the 1,683 failure rows in the 24 h
 * recount, so the majority of the trouble is invisible to a data-only signal.
 *
 * The signal is a COUNTER (`metal_backup_uncovered_total{kind,reason}`), not the
 * obvious gauge: `metal.host.gauge` has never reached SigNoz (measured
 * 2026-12-08, #2470), so a gauge rule would be born dead. These tests pin the
 * counter's contract — threshold, tick cadence, per-kind independence, and that
 * a kind a VM does not have never ticks.
 *
 * The metrics registry is a process singleton, so every assertion is on ticks
 * produced BY the call under test, never on an absolute count.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { MetalWarmPool, type AssignedVm } from './pool'
import { M, metrics } from './metrics'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import type { SnapshotStore } from './snapshot-store'

const HANDLE = { id: 'vm-1', agentUrl: 'http://10.0.0.9:8080', guestIp: '10.0.0.9' } as any
const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

class TestPool extends MetalWarmPool {
  add(projectId: string, extra: Partial<AssignedVm> = {}): AssignedVm {
    const a = {
      projectId,
      handle: HANDLE,
      assignedAt: Date.now(),
      lastTouchedAt: Date.now(),
      runtimeToken: 'tok',
      ...extra,
    } as AssignedVm
    ;(this as any).assigned.set(projectId, a)
    return a
  }

  publish(): void {
    ;(this as any).publishGauges()
  }

  entry(projectId: string): AssignedVm | undefined {
    return (this as any).assigned.get(projectId)
  }
}

function makePool(dir: string, overrides: Partial<typeof config> = {}): TestPool {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    hydrateTimeoutMs: 5000,
    ...overrides,
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  return new TestPool({ procCount: () => 0 } as unknown as FirecrackerVMManager, cfg, {
    kind: 'none',
  } as unknown as SnapshotStore)
}

/** One counter series per kind+reason, exactly as the alert reads it. */
function counter(kind: string, reason: string): number {
  return metrics.getCounter(M.backupUncovered, { kind, reason })
}

/** Ticks each named series produced during `fn`. */
function ticksDuring(fn: () => void, series: Array<[string, string]>): number[] {
  const before = series.map(([k, r]) => counter(k, r))
  fn()
  return series.map(([k, r], i) => counter(k, r) - before[i])
}

const DATA_UNKNOWN: [string, string] = ['data', 'unknown']

describe('backup coverage per kind', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-coverage-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('a kind that lapsed past the threshold ticks; a covered one does not', () => {
    const pool = makePool(dir)
    pool.add('p1', {
      dataLastCoveredAt: Date.now(),
      repoParentEtag: '"arch"',
      repoLastSavedAt: Date.now() - 3 * HOUR,
    })

    const [data, repo] = ticksDuring(() => pool.publish(), [DATA_UNKNOWN, ['repo', 'unknown']])

    expect(data).toBe(0)
    expect(repo).toBe(1)
    expect(pool.entry('p1')?.backupUncovered?.repo?.firstSeenAt).toBeGreaterThan(0)
    expect(pool.entry('p1')?.backupUncovered?.data).toBeUndefined()
  })

  test('a lapse shorter than the threshold is a normal export cycle, not an incident', () => {
    const pool = makePool(dir)
    pool.add('p1', { dataLastCoveredAt: Date.now() - 10 * MINUTE })

    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(0)
    expect(pool.entry('p1')?.backupUncovered?.data).toBeUndefined()
    // ...but the gauge still reports the ten minutes for a human looking at it.
    expect(metrics.getGauge(M.backupUncoveredOldestSec, { kind: 'data' })).toBeGreaterThanOrEqual(600)
  })

  test('an uncovered kind re-ticks once per interval, not once per pass', () => {
    const pool = makePool(dir, { backupUncoveredTickMs: 10 * MINUTE })
    const a = pool.add('p1', { dataLastCoveredAt: Date.now() - 5 * HOUR })

    expect(ticksDuring(() => {
      pool.publish()
      pool.publish()
      pool.publish()
    }, [DATA_UNKNOWN])[0]).toBe(1)

    // Due again on the next interval: a kind still uncovered must not go quiet,
    // or the alert's `increase([15m]) > 0` would clear while the backup is gone.
    a.backupUncovered!.data!.lastTickAt = Date.now() - 11 * MINUTE
    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(1)
  })

  test('a backup landing clears the streak, so the next one is reported at once', () => {
    const pool = makePool(dir)
    const a = pool.add('p1', { dataLastCoveredAt: Date.now() - 5 * HOUR })
    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(1)
    expect(a.backupUncovered?.data).toBeDefined()

    a.dataLastCoveredAt = Date.now()
    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(0)
    expect(a.backupUncovered?.data).toBeUndefined()

    // Covered, then broken again: it must tick immediately rather than inherit
    // the previous streak's interval (which would hide the new one for 10 min).
    a.dataLastCoveredAt = Date.now() - 2 * HOUR
    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(1)
  })

  test('a kind the VM does not have never ticks, however long it has existed', () => {
    const pool = makePool(dir)
    // A published runtime: no durable home (that belongs to a dev workspace), no
    // repo archive and no HEAD. Only `data` applies, so there is nothing else to
    // alert about.
    const a = pool.add('published:p1', {
      assignedAt: Date.now() - 30 * 24 * HOUR,
      publishedSubdomain: 'samsara-app',
      dataLastCoveredAt: Date.now(),
    })

    const [member, repo, home] = ticksDuring(() => pool.publish(), [
      ['member_data', 'unknown'],
      ['repo', 'unknown'],
      ['home', 'unknown'],
    ])

    expect(member).toBe(0)
    expect(repo).toBe(0)
    expect(home).toBe(0)
    expect(a.backupUncovered).toBeUndefined()
  })

  test('a workspace runtime is tracked as member_data, separately from its root database', () => {
    const pool = makePool(dir)
    const a = pool.add('ws:proj:m1', {
      workspaceMemberIds: ['m1'],
      dataLastCoveredAt: Date.now(),
      memberData: { m1: { parentEtag: '"arch-m1"', lastUploadAt: Date.now() - 4 * HOUR } },
    })

    const [member, data] = ticksDuring(() => pool.publish(), [['member_data', 'unknown'], DATA_UNKNOWN])

    expect(member).toBe(1)
    expect(data).toBe(0)
    expect(metrics.getGauge(M.backupUncoveredOldestSec, { kind: 'member_data' })).toBeGreaterThanOrEqual(14400)
    expect(a.backupUncovered?.member_data).toBeDefined()
    expect(a.backupUncovered?.data).toBeUndefined()
  })

  test('a member that has never uploaded counts as uncovered from the assign time', () => {
    const pool = makePool(dir)
    pool.add('ws:proj:m1', {
      workspaceMemberIds: ['m1'],
      assignedAt: Date.now() - 8 * HOUR,
      memberData: { m1: { parentEtag: '"arch-m1"' } },
    })

    expect(ticksDuring(() => pool.publish(), [['member_data', 'unknown']])[0]).toBe(1)
  })

  test('a durable home that stopped being written is its own uncovered kind', () => {
    const pool = makePool(dir)
    // Home state belongs to a DEV workspace (a published one has none), so this
    // is the shape whose ~/.ssh, ~/.oci and ~/.kube stopped being backed up.
    pool.add('p1', { assignedAt: Date.now() - 5 * HOUR, dataLastCoveredAt: Date.now() })

    const [home, data] = ticksDuring(() => pool.publish(), [['home', 'unknown'], DATA_UNKNOWN])

    expect(home).toBe(1)
    expect(data).toBe(0)
  })

  test('the reason label is the failure that is actually known, not a generic one', () => {
    const pool = makePool(dir)
    pool.add('p1', {
      dataLastCoveredAt: Date.now() - 6 * HOUR,
      dataBackupFailure: {
        reason: 'disk_full',
        message: 'ENOSPC: no space left on device',
        since: Date.now() - HOUR,
        attempts: 3,
      },
    })

    const [full, unknown] = ticksDuring(() => pool.publish(), [['data', 'disk_full'], DATA_UNKNOWN])

    expect(full).toBe(1)
    expect(unknown).toBe(0)
  })

  /**
   * QA round 1's blocker, straight from their spec: `data` used to be asked of
   * EVERY runtime, but nothing ever writes a `data` archive for a `ws:` runtime
   * (its database is per member — `saveProjectDataToStore` hands it to
   * `saveWorkspaceMemberDataToStore`) or for a `published:` one (that method
   * returns before any slot work; its user data is the published-data path).
   * So an hour after assign every workspace and every published site ticked
   * `{kind="data"}` every 10 minutes, on every host — a fleet-wide page that
   * buries the four runtimes this card exists for.
   */
  test('a ws: or published: runtime is never asked the data question', () => {
    const pool = makePool(dir)
    const ws = pool.add('ws:proj:m1', {
      workspaceMemberIds: ['m1'],
      assignedAt: Date.now() - 30 * 24 * HOUR,
      memberData: { m1: { parentEtag: '"m1-arch"', lastUploadAt: Date.now() } },
    })
    const published = pool.add('published:p2', {
      assignedAt: Date.now() - 30 * 24 * HOUR,
      publishedSubdomain: 'samsara-app',
    })

    const [data, member] = ticksDuring(() => pool.publish(), [DATA_UNKNOWN, ['member_data', 'unknown']])

    expect(data).toBe(0)
    expect(member).toBe(0) // its member archive is current, so nothing is uncovered
    expect(ws.backupUncovered?.data).toBeUndefined()
    expect(published.backupUncovered?.data).toBeUndefined()
  })

  test('a single-project runtime that never saved is still caught — the fix is not a mute', () => {
    const pool = makePool(dir)
    const a = pool.add('plain-project', { assignedAt: Date.now() - 30 * 24 * HOUR })

    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(1)
    expect(a.backupUncovered?.data).toBeDefined()
  })

  test('a VM the guest cannot export is uncovered with its own reason', () => {
    const pool = makePool(dir)
    pool.add('p1', { assignedAt: Date.now() - 3 * HOUR, dataExportUnsupported: true })

    const [unsupported] = ticksDuring(() => pool.publish(), [['data', 'unsupported']])
    expect(unsupported).toBe(1)
  })
})

/**
 * `refuseUndurable` used to say "its current HEAD is not in the durable repo"
 * for BOTH refusal sites, including the one raised by a failed writable-state
 * backup. That printed lines like `head=9f7294c15607 exported=9f7294c15607`,
 * which contradict themselves and send an operator to look at git when the
 * problem is the database (QA, SHO-710).
 */
describe('refuseUndurable names the real reason', () => {
  let dir: string
  const realError = console.error
  let logged: string[]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-refuse-'))
    logged = []
    console.error = ((...args: any[]) => {
      logged.push(args.map(String).join(' '))
    }) as any
  })
  afterEach(() => {
    console.error = realError
    rmSync(dir, { recursive: true, force: true })
  })

  test('a data refusal says the HEAD IS durable and names the backup that failed', () => {
    const pool = makePool(dir)
    const a = pool.add('p1', {
      repoHeadSha: '9f7294c1560700000000000000000000000000',
      repoExportedHeadSha: '9f7294c1560700000000000000000000000000',
      dataBackupFailure: {
        reason: 'sqlite_snapshot_failed',
        message: 'database disk image is malformed',
        since: Date.now(),
        attempts: 2,
      },
    })

    ;(pool as any).refuseUndurable(a, 'suspend (stale rootfs, a final backup failed)', 'data')

    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('HEAD 9f7294c15607 IS in the durable repo')
    expect(logged[0]).toContain('sqlite_snapshot_failed')
    expect(logged[0]).not.toContain('is not in the durable repo')
  })

  test('a repo refusal keeps the triple that distinguishes its two sites', () => {
    const pool = makePool(dir)
    const a = pool.add('p1', {
      repoUntrustedReason: 'repo hydrate failed',
      repoHeadSha: 'abc1234567890000000000000000000000000000',
      repoExportedHeadSha: 'def9876543210000000000000000000000000000',
    })

    ;(pool as any).refuseUndurable(a, 'suspend', 'repo')

    expect(logged[0]).toContain('its current HEAD is not in the durable repo')
    expect(logged[0]).toContain('untrusted=repo hydrate failed')
    expect(logged[0]).toContain('head=abc123456789')
    expect(logged[0]).toContain('exported=def987654321')
  })
})
