// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * A published runtime can never make a repo durable, so the gate that guards
 * every stop must not ask it to.
 *
 * `saveRepoInner` returns before exporting for `published:` ids by design: a
 * published microVM's source is the project's read-only copy, hydrated from
 * `{id}/project-src.tar.gz`. It still runs the `git_only` cloud-sync checkout,
 * so the guest reports a HEAD — and `repoDurable()` compared that HEAD against a
 * `repoExportedHeadSha` that never gets stamped. `undefined === '<sha>'` is
 * false forever, so `suspend()` refused the same ~600 idle VMs on every sweep
 * (606/h flat, two adjacent hours intersecting completely) and `exportPublishedData`
 * — their one durable write — sat behind that refusal.
 *
 * Driven with fakes — no real Firecracker host.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { M, metrics } from './metrics'
import { MetalWarmPool, publishedSourceId, type AssignedVm } from './pool'
import type { FcSnapshot, FcVmHandle, FirecrackerVMManager } from './firecracker-vm-manager'
import type { SnapshotStore } from './snapshot-store'

const PUBLISHED = 'published:august-29th-celebration-portal'
const HEAD = 'a1b2c3d4e5f6'

class TestPool extends MetalWarmPool {
  /** Projects whose published-data export ran, in order with `snapshots`. */
  publishedExports: string[] = []
  snapshots: string[] = []
  exportResult: () => Promise<boolean> = async () => true

  override async exportPublishedData(a: AssignedVm): Promise<boolean> {
    this.publishedExports.push(a.projectId)
    return this.exportResult()
  }

  protected override async callGuestHook(): Promise<boolean> {
    return true
  }

  seed(projectId: string, fields: Partial<AssignedVm> = {}): AssignedVm {
    const now = Date.now()
    const a: AssignedVm = {
      projectId,
      handle: {
        id: `vm-${projectId}`,
        agentUrl: 'http://172.16.0.9:8080',
        guestIp: '172.16.0.9',
      } as unknown as FcVmHandle,
      assignedAt: now,
      lastTouchedAt: now,
      ...fields,
    }
    ;(this as any).assigned.set(projectId, a)
    return a
  }

  peek(projectId: string): AssignedVm | undefined {
    return (this as any).assigned.get(projectId)
  }
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metal-pub-durable-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makePool(): TestPool {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    poolSize: 0,
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })

  const pool = new TestPool(
    {
      procCount: () => 0,
      isRunning: () => true,
      snapshotVM: async (h: FcVmHandle): Promise<FcSnapshot> => {
        pool.snapshots.push(h.id)
        return {
          vmId: h.id,
          snapshotPath: join(dir, `${h.id}.vmstate`),
          memFilePath: join(dir, `${h.id}.mem`),
          net: h.net ?? { tap: 'fctap0', guestIp: '172.16.0.9' },
          rootfs: join(dir, `${h.id}.cow`),
          vcpus: 2,
          memoryMB: 1024,
          createdAt: Date.now(),
          bytesMem: 0,
          bytesState: 0,
          bytesRootfs: 0,
          vmClass: 'standard',
        } as unknown as FcSnapshot
      },
      durableRootfs: (p: string) => ({ path: p, mode: 'full' }),
      restoreRootfsArtifactPath: (p: string) => p,
    } as unknown as FirecrackerVMManager,
    cfg,
    { kind: 'none' } as unknown as SnapshotStore,
  )
  // A published runtime's source never reaches these: for this class they are
  // no-ops in production too (see the header of `saveRepoInner`).
  for (const m of ['saveRepoToStore', 'saveBackupToStore', 'saveProjectDataToStore', 'saveHomeStateToStore']) {
    ;(pool as any)[m] = async () => undefined
  }
  return pool
}

describe('a published runtime is trivially git-durable', () => {
  test('repoDurable is true for published:<id> with a HEAD and no exported sha', () => {
    const pool = makePool()
    const a = pool.seed(PUBLISHED, { repoHeadSha: HEAD, publishedSubdomain: 'august-29th-celebration-portal' })

    // Fails before the fix: `undefined === 'a1b2c3d4e5f6'` -> false, forever.
    expect(pool.repoDurable(a)).toBe(true)
  })

  test('the old comparison still refuses an ordinary project VM', () => {
    const pool = makePool()
    const a = pool.seed('7f3c1a2b-ordinary-project', { repoHeadSha: HEAD })

    // The SHO-442 invariant: a real workspace whose HEAD has not reached the
    // durable repo must still be refused. Only the `published:` class changed.
    expect(pool.repoDurable(a)).toBe(false)
  })

  test('an idle published VM actually suspends and exports its writable state', async () => {
    const pool = makePool()
    const a = pool.seed(PUBLISHED, { repoHeadSha: HEAD, publishedSubdomain: 'august-29th-celebration-portal' })

    const s = await pool.suspend(a.projectId)

    // The refusal is what the fix removes; today this throws RepoNotDurableError.
    expect(pool.peek(a.projectId)).toBeUndefined()
    expect(s.projectId).toBe(PUBLISHED)
    expect(pool.snapshots).toHaveLength(1)
    // The one durable write for this class ran, and ran BEFORE the snapshot
    // stopped the guest — after it, the bytes are only in the snapshot.
    expect(pool.publishedExports).toEqual([PUBLISHED])
  })

  test('a failed published-data export is counted instead of silently swallowed', async () => {
    const pool = makePool()
    const a = pool.seed(PUBLISHED, { repoHeadSha: HEAD, publishedSubdomain: 'august-29th-celebration-portal' })
    pool.exportResult = async () => {
      throw new Error('data.tar.gz PUT failed (503)')
    }
    const before = metrics.getCounter(M.publishedDataExportFailing)

    // Best-effort on this host (the snapshot carries the state), but never
    // silent: the counter is what a rule can read.
    await pool.suspend(a.projectId)

    expect(metrics.getCounter(M.publishedDataExportFailing) - before).toBe(1)
    expect(pool.peek(a.projectId)).toBeUndefined()
  })

  test('publishedSourceId keys the class off the runtime id, not the subdomain', () => {
    // Documents the discriminator the fix relies on: a plain project id with a
    // published subdomain is still an ordinary VM and keeps the old gate.
    expect(publishedSourceId(PUBLISHED)).toBe('august-29th-celebration-portal')
    expect(publishedSourceId('7f3c1a2b-ordinary-project')).toBeNull()
  })
})
