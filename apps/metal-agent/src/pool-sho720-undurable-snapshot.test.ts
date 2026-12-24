// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-720 section E — a refused retire must not park the only copy of unsaved
 * work in a snapshot that the next open throws away.
 *
 * The prod case (`ws:proj:e058f60b…`, dal-2, 2026-12-12): a stale-rootfs recycle
 * ABORTED at the data step (`class=data_untrusted`), so `suspendOrRetire` fell
 * back to a plain suspend — its own comment called that safe. Ninety seconds
 * later the next open saw a snapshot from a superseded rootfs, evicted it "for
 * fresh guest code", cold-booted from older durable state and wrote that back as
 * the newest archive. The refused retire had been protecting exactly the copy the
 * eviction deleted.
 *
 * These tests pin the four parts of the fix: the mark, the resume on the old
 * rootfs, the GC/eviction refusal, and the mark clearing only after a full
 * backup.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CacheIndex, type CacheEntry } from './cache-index'
import { config } from './config'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import { M, metrics } from './metrics'
import { MetalWarmPool, markAfterSuspend, type AssignedVm, type SuspendedVm } from './pool'
import { dropSpareGenerations, prevRootfsPath, setPrevRootfsKeepGuard } from './self-update'
import { computeRootfsIdentity } from './snapshot-store'
import type { SnapshotStore } from './snapshot-store'

const dirs: string[] = []
const MARK = { step: 'data', reason: 'data_untrusted: database not persisted', since: 1_700_000_000_000 }

const saved = { agentDir: config.agentDir, baseRootfs: config.baseRootfs, dockerBase: config.dockerClass.baseRootfs }

function makeCfg() {
  const dir = mkdtempSync(join(tmpdir(), 'sho720e-'))
  dirs.push(dir)
  const cfg: any = {
    ...config,
    work: dir,
    agentDir: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    dmCowDir: join(dir, 'cow'),
    rootfsCow: 'full' as const,
    snapStore: 'none' as const,
    rootfsIdentity: undefined,
    baseRootfs: join(dir, 'runtime.ext4'),
    poolSize: 0,
  }
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  // The image the host runs now, and the one a marked snapshot was frozen on.
  writeFileSync(cfg.baseRootfs, 'new-image')
  writeFileSync(prevRootfsPath(cfg.baseRootfs), 'the-old-image-generation')
  return cfg
}

/** A pool with fakes for everything that needs a real Firecracker host. */
class TestPool extends MetalWarmPool {
  restores: Array<Record<string, unknown>> = []
  boots = 0
  protected override async isGuestHealthy(): Promise<boolean> {
    return true
  }
  seedSuspended(id: string, s: SuspendedVm): void {
    ;(this as any).suspended.set(id, s)
    ;(this as any).writeIndex(s)
  }
  peekSuspended(id: string): SuspendedVm | undefined {
    return (this as any).suspended.get(id)
  }
}

function makePool(cfg: any): TestPool {
  const fakeMgr = {
    procCount: () => 0,
    isRunning: () => true,
    adoptVM: () => {},
    reapHostOrphans: () => 0,
    stopVM: async () => {},
    rootfsDeviceMapped: async () => false,
    restoreVM: async (snap: Record<string, unknown>) => {
      pool.restores.push(snap)
      throw new Error('restore-reached')
    },
  } as unknown as FirecrackerVMManager
  const pool = new TestPool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
  ;(pool as any).assign = async () => {
    pool.boots++
    throw new Error('cold boot or resume must not happen')
  }
  return pool
}

function suspendedVm(cfg: any, id: string, rootfsIdentity: string, over: Partial<SuspendedVm> = {}): SuspendedVm {
  const snapshotPath = join(cfg.snapDir, `${id}.vmstate`)
  const memFilePath = join(cfg.snapDir, `${id}.mem`)
  writeFileSync(snapshotPath, 'state')
  writeFileSync(memFilePath, 'mem')
  return {
    projectId: id,
    snapshot: {
      vmId: id,
      snapshotPath,
      memFilePath,
      rootfs: cfg.baseRootfs,
      net: { tap: 'fctap1', guestIp: '127.0.0.1' },
      vcpus: 2,
      memoryMB: 4096,
      bytesMem: 4,
      bytesState: 5,
      bytesRootfs: 6,
      createdAt: 1,
    } as any,
    suspendedAt: 1,
    lastAccessAt: Date.now(),
    rootfsIdentity,
    ...over,
  }
}

beforeEach(() => {
  ;(config as any).agentDir = join(tmpdir(), 'sho720e-agents')
})

afterEach(() => {
  setPrevRootfsKeepGuard(null)
  ;(config as any).agentDir = saved.agentDir
  ;(config as any).baseRootfs = saved.baseRootfs
  ;(config as any).dockerClass = { ...config.dockerClass, baseRootfs: saved.dockerBase }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('a snapshot that holds the only copy of unsaved work', () => {
  test('is resumed on its OLD rootfs instead of evicted, and nothing durable is written (AC 10)', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    const prevImage = prevRootfsPath(cfg.baseRootfs)
    const prevIdentity = computeRootfsIdentity(cfg as any, prevImage)
    pool.seedSuspended(
      'e058f60b',
      suspendedVm(cfg, 'e058f60b', prevIdentity, { holdsUndurableWork: { ...MARK } }),
    )
    const resumed = metrics.getCounter(M.undurableSnapshotResumedOldRootfs)

    // The open reaches the restore, and we stop it there — a real resume needs a
    // Firecracker host. Everything before and after that point is what matters.
    await expect(pool.resume('e058f60b')).rejects.toThrow('restore-reached')

    expect(pool.restores.length).toBe(1)
    expect(pool.restores[0].rootfs).toBe(prevImage) // the OLD image, not the current one
    expect(pool.boots).toBe(0) // no cold boot
    expect(pool.peekSuspended('e058f60b')).toBeDefined() // not evicted either
    expect(metrics.getCounter(M.undurableSnapshotResumedOldRootfs)).toBe(resumed + 1)
  })

  test('keeps a snapshot the host can no longer resume, rather than destroying it (AC 10)', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    // Two generations back: no image on this host matches, so it cannot resume.
    pool.seedSuspended('be7448b6', suspendedVm(cfg, 'be7448b6', 'sz1-mt1', { holdsUndurableWork: { ...MARK } }))

    expect(await pool.resume('be7448b6')).toBeNull()

    expect(pool.restores.length).toBe(0)
    expect(pool.boots).toBe(0)
    expect(pool.peekSuspended('be7448b6')).toBeDefined() // the only copy survives
    expect(existsSync(join(cfg.snapDir, 'be7448b6.mem'))).toBe(true)
  })

  test('is marked when a retire aborts and the pool falls back to a suspend (AC 10)', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    pool.seedSuspended('e058f60b', suspendedVm(cfg, 'e058f60b', 'sz1-mt1'))
    const marked = metrics.getCounter(M.undurableSnapshotMarked)

    // What suspendOrRetire does after `recycle` refuses: the step that aborted is
    // the reason the snapshot is now the only copy.
    ;(pool as any).markHoldsUndurableWork('e058f60b', {
      step: 'data',
      ok: false,
      detail: 'data_untrusted: database not persisted',
    })

    const s = pool.peekSuspended('e058f60b')!
    expect(s.holdsUndurableWork?.step).toBe('data')
    expect(s.holdsUndurableWork?.reason).toContain('data_untrusted')
    expect(metrics.getCounter(M.undurableSnapshotMarked)).toBe(marked + 1)
    const entry = new CacheIndex(cfg.snapDir).get('e058f60b') as CacheEntry | null
    expect(entry?.holdsUndurableWork?.step).toBe('data')
  })

  test('survives an agent restart through the cache index (AC 10)', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    pool.seedSuspended('ee375010', suspendedVm(cfg, 'ee375010', 'sz1-mt1', { holdsUndurableWork: { ...MARK } }))

    // A restart rehydrates `suspended` from the index beside the hot files.
    const entry = new CacheIndex(cfg.snapDir).get('ee375010') as CacheEntry | null

    expect(entry?.holdsUndurableWork).toEqual(MARK)
  })

  test('is never evicted, and eviction works again once the mark clears (AC 11)', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    const s = suspendedVm(cfg, 'e058f60b', 'sz1-mt1', { holdsUndurableWork: { ...MARK } })
    pool.seedSuspended('e058f60b', s)
    const refused = metrics.getCounter(M.undurableSnapshotEvictRefused)

    expect(await pool.evictLocal('e058f60b')).toBe(false)
    expect(pool.peekSuspended('e058f60b')).toBeDefined()
    expect(existsSync(join(cfg.snapDir, 'e058f60b.mem'))).toBe(true)
    expect(metrics.getCounter(M.undurableSnapshotEvictRefused)).toBe(refused + 1)

    // A full backup succeeding is what clears the mark (see markAfterSuspend):
    // from then on the normal stale-rootfs eviction applies again.
    s.holdsUndurableWork = markAfterSuspend(s.holdsUndurableWork, false)
    expect(s.holdsUndurableWork).toBeUndefined()
    expect(await pool.evictLocal('e058f60b')).toBe(true)
    expect(pool.peekSuspended('e058f60b')).toBeUndefined()
    expect(existsSync(join(cfg.snapDir, 'e058f60b.mem'))).toBe(false)
  })

  test('a failed final backup keeps the mark, a successful one drops it', () => {
    expect(markAfterSuspend(MARK, true)).toEqual(MARK)
    expect(markAfterSuspend(MARK, false)).toBeUndefined()
    expect(markAfterSuspend(undefined, true)).toBeUndefined()
  })

  test('reclaimOrphans keeps its files, and frees them once nothing references them (AC 11)', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    pool.seedSuspended('e058f60b', suspendedVm(cfg, 'e058f60b', 'sz1-mt1', { holdsUndurableWork: { ...MARK } }))
    const old = new Date(Date.now() - 60 * 60_000)
    utimesSync(join(cfg.snapDir, 'e058f60b.mem'), old, old)
    utimesSync(join(cfg.snapDir, 'e058f60b.vmstate'), old, old)

    await pool.reclaimOrphans()
    expect(existsSync(join(cfg.snapDir, 'e058f60b.mem'))).toBe(true)

    // No entry references it any more: the same sweep collects it.
    ;(pool as any).suspended.delete('e058f60b')
    ;(pool as any).index.remove('e058f60b')
    await pool.reclaimOrphans()
    expect(existsSync(join(cfg.snapDir, 'e058f60b.mem'))).toBe(false)
  })

  test('keeps the previous golden rootfs while a marked snapshot boots from it (AC 11)', () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    const prevImage = prevRootfsPath(cfg.baseRootfs)
    const prevIdentity = computeRootfsIdentity(cfg as any, prevImage)

    expect(pool.rootfsReferencedByMarkedSnapshot(prevImage)).toBe(false)
    pool.seedSuspended('e058f60b', suspendedVm(cfg, 'e058f60b', prevIdentity, { holdsUndurableWork: { ...MARK } }))
    expect(pool.rootfsReferencedByMarkedSnapshot(prevImage)).toBe(true)

    // Wire the guard the way server.ts does, then make the image GC run at
    // disk pressure: the image it would have freed is the one this snapshot
    // can only be resumed on.
    ;(config as any).baseRootfs = cfg.baseRootfs
    ;(config as any).dockerClass = { ...config.dockerClass, baseRootfs: undefined }
    setPrevRootfsKeepGuard((path) => pool.rootfsReferencedByMarkedSnapshot(path))
    expect(existsSync(prevImage)).toBe(true)
    dropSpareGenerations(97)
    expect(existsSync(prevImage)).toBe(true)

    // Once the mark is gone, the GC is free to reclaim the generation again.
    ;(pool as any).suspended.clear()
    dropSpareGenerations(97)
    expect(existsSync(prevImage)).toBe(false)
  })
})
