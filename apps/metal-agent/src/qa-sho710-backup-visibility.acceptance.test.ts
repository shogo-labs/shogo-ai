// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * QA acceptance — SHO-710: a backup that is not landing has to be VISIBLE, and
 * the visibility signal must not fire for a runtime that has no such backup.
 *
 * The card's AC2 is "the signal covers every export failure reason, including
 * ENOSPC and a full spool". The alert reads
 * `metal_backup_uncovered_total{kind,reason}` per `host_id`, so two things have
 * to hold for it to be worth waking anyone:
 *
 *   1. A REAL failure produces the series, with the reason the guest named. The
 *      chain under test is the whole one: the guest's HTTP 500 body → the host's
 *      `exportError` parser → `classifyDataBackupFailure` → `dataBackupFailure`
 *      on the VM → the coverage tick. Every earlier test stops at one link.
 *   2. A kind the runtime does NOT have never ticks. A workspace runtime keeps
 *      its database per MEMBER (`member_data`) and a published runtime's user
 *      data lands through the published-data path — neither has a
 *      `{runtimeKey}/project-data.tar.gz` of its own. If `data` were reported
 *      for them anyway, every workspace and every published site older than the
 *      1 h threshold would page, on every host, forever, and the fleet would be
 *      back to ignoring the signal.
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

const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

class TestPool extends MetalWarmPool {
  add(projectId: string, extra: Partial<AssignedVm> = {}): AssignedVm {
    const a = {
      projectId,
      handle: { id: 'vm-1', agentUrl: 'http://127.0.0.1:1', guestIp: '127.0.0.1' },
      assignedAt: Date.now() - 5 * HOUR,
      lastTouchedAt: Date.now(),
      runtimeToken: 'tok',
      ...extra,
    } as unknown as AssignedVm
    ;(this as any).assigned.set(projectId, a)
    return a
  }

  publish(): void {
    ;(this as any).publishGauges()
  }

  entry(projectId: string): AssignedVm | undefined {
    return (this as any).assigned.get(projectId)
  }

  coverage(a: AssignedVm) {
    return (this as any).backupCoverageReport(a) as
      | Record<string, { coveredAt?: number; uncoveredMs?: number; reason?: string }>
      | undefined
  }

  // Everything a periodic export needs that is not the path under test.
  protected override async guestHasRepoBundles(): Promise<boolean> {
    return false
  }
  protected override async checkpointGuest(): Promise<string | null> {
    return null
  }
  protected override async fetchRepoExport(): Promise<any> {
    return { bytes: new Uint8Array([2]), rootCommitAt: null }
  }
  protected override async fetchExport(): Promise<Uint8Array | null> {
    return new Uint8Array([1])
  }
  protected override async fetchHomeExport(): Promise<any> {
    return null
  }
  protected override async uploadRepoGuarded(): Promise<any> {
    return { status: 'written', etag: '"r"' }
  }
  protected override async uploadBackupGuarded(): Promise<any> {
    return { status: 'written', etag: '"s"' }
  }
  protected override async uploadDataGuarded(): Promise<any> {
    return { status: 'written', etag: '"d"' }
  }
}

let dir: string
let pool: TestPool
let server: ReturnType<typeof Bun.serve> | null = null

function makePool(): TestPool {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    hydrateTimeoutMs: 5000,
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  return new TestPool({ procCount: () => 0 } as unknown as FirecrackerVMManager, cfg, {
    kind: 'none',
  } as unknown as SnapshotStore)
}

/**
 * Ticks of every named series produced by ONE `fn` call, never the process-wide
 * total. One call because the tick is rate-gated: a second publish inside the
 * interval adds nothing, which is the contract the next test pins.
 */
function ticksDuring(fn: () => void, series: Array<[string, string]>): number[] {
  const before = series.map(([k, r]) => metrics.getCounter(M.backupUncovered, { kind: k, reason: r }))
  fn()
  return series.map(([k, r], i) => metrics.getCounter(M.backupUncovered, { kind: k, reason: r }) - before[i])
}

const DATA_UNKNOWN: [string, string] = ['data', 'unknown']

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa-sho710-'))
  pool = makePool()
})
afterEach(() => {
  server?.stop(true)
  server = null
  rmSync(dir, { recursive: true, force: true })
})

describe('the coverage signal only applies to an artifact the runtime has', () => {
  test('a workspace runtime reports member_data, never a root database it does not keep', () => {
    // The shape of all four workspaces in the card: `ws:proj:<id>` with its
    // members' databases under `/app/workspace/<memberId>`. There is no
    // `{runtimeKey}/project-data.tar.gz` for this VM, so `data` is not a kind it
    // can be uncovered in — `member_data` is.
    const MEMBER = 'aaaaaaaa-0000-0000-0000-000000000001'
    const a = pool.add(`ws:proj:${MEMBER}`, {
      workspaceMemberIds: [MEMBER],
      memberData: { [MEMBER]: { parentEtag: '"m"' } },
    })

    const [data, member] = ticksDuring(() => pool.publish(), [DATA_UNKNOWN, ['member_data', 'unknown']])
    expect(data).toBe(0)
    expect(member).toBe(1)
    expect(pool.coverage(a)?.data).toBeUndefined()
    expect(pool.coverage(a)?.member_data?.reason).toBe('unknown')
  })

  test('a published runtime has no writable-state archive to be uncovered', () => {
    // `play-<subdomain>/data.tar.gz` is the published data path and this card
    // deliberately leaves it alone. A `published:` VM never writes
    // `{runtimeKey}/project-data.tar.gz`, so reporting `data` uncovered for it
    // pages about a backup that was never supposed to exist.
    const a = pool.add('published:bbbbbbbb-0000-0000-0000-000000000002', {
      publishedSubdomain: 'samsara-app',
    })

    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(0)
    expect(pool.coverage(a)?.data).toBeUndefined()
  })

  test('a single-project runtime IS tracked: its database is the project-data archive', () => {
    // The control case for the two above — this one must still page.
    const a = pool.add('cccccccc-0000-0000-0000-000000000003')

    expect(ticksDuring(() => pool.publish(), [DATA_UNKNOWN])[0]).toBe(1)
    expect(pool.coverage(a)?.data?.reason).toBe('unknown')
    expect(pool.coverage(a)?.data?.uncoveredMs).toBeGreaterThanOrEqual(5 * HOUR)
  })
})

describe('an ENOSPC the guest names reaches the coverage signal', () => {
  test('the guest 500 body is classified, recorded on the VM and ticked with its reason', async () => {
    // Exactly the body `packages/agent-runtime/src/export-failure.ts` sends
    // (92caf1cd's shape: the spool filled, nothing ever said so). The host has
    // to read `code` off the JSON, not just the text.
    const body = JSON.stringify({
      error: 'ENOSPC: no space left on device, write (/app/.shogo-spool has 2048 bytes free)',
      code: 'disk_full',
      spoolFreeBytes: 2048,
    })
    server = Bun.serve({
      port: 0,
      fetch: () => new Response(body, { status: 500, headers: { 'content-type': 'application/json' } }),
    })
    const a = pool.add('dddddddd-0000-0000-0000-000000000004', {
      handle: { id: 'vm-1', agentUrl: `http://127.0.0.1:${server.port}`, guestIp: '127.0.0.1' } as any,
    })
    const failedBefore = metrics.getCounter(M.dataBackupFailed, { reason: 'disk_full' })

    // The real `fetchDataExport` → real `exportError` → real classifier.
    expect(await pool.exportAllProjectData()).toBe(0)

    expect(a.dataBackupFailure?.reason).toBe('disk_full')
    expect(a.dataBackupFailure?.message).toContain('no space left on device')
    expect(metrics.getCounter(M.dataBackupFailed, { reason: 'disk_full' })).toBe(failedBefore + 1)

    expect(ticksDuring(() => pool.publish(), [['data', 'disk_full']])[0]).toBe(1)
    expect(pool.coverage(a)?.data?.reason).toBe('disk_full')
  })

  test('a current guest that keeps failing is not covered by a 304 from another member', async () => {
    // 92caf1cd one level down: a workspace whose member database is landing
    // while its home and its `.git` have not been written for a week.
    const MEMBER = 'eeeeeeee-0000-0000-0000-000000000005'
    const a = pool.add(`ws:proj:${MEMBER}`, {
      workspaceMemberIds: [MEMBER],
      memberData: { [MEMBER]: { parentEtag: '"m"', lastUploadAt: Date.now() - MINUTE } },
      repoParentEtag: '"r"',
      repoLastSavedAt: Date.now() - 8 * 24 * HOUR,
      homeLastCoveredAt: Date.now() - 8 * 24 * HOUR,
      publishedSubdomain: undefined,
    })

    const [data, member, repo, home] = ticksDuring(() => pool.publish(), [
      DATA_UNKNOWN,
      ['member_data', 'unknown'],
      ['repo', 'unknown'],
      ['home', 'unknown'],
    ])
    expect(data).toBe(0)
    expect(member).toBe(0)
    expect(repo).toBe(1)
    expect(home).toBe(1)

    const cov = pool.coverage(a)!
    expect(cov.data).toBeUndefined()
    expect(cov.member_data?.uncoveredMs).toBeUndefined()
    expect(cov.repo?.reason).toBe('unknown')
    expect(cov.home?.reason).toBe('unknown')
  })
})
