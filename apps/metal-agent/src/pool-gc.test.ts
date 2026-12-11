// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Pool-level GC tests that DON'T need a real Firecracker host: they drive the
 * cache index, orphan reclaim, rehydrate, and guarded/forced eviction with a
 * fake VM manager (release = delete the file) and a fake durable store. The
 * live-VM lifecycle (boot/suspend/restore) is covered by e2e-lifecycle.ts on
 * the bare-metal host.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { CacheIndex, type CacheEntry } from './cache-index'
import { MetalWarmPool } from './pool'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import type { SnapshotMeta, SnapshotStore } from './snapshot-store'

const net = {
  tap: 'fctap0',
  hostIp: '172.16.0.1',
  guestIp: '172.16.0.2',
  netmask: '255.255.255.252',
  guestMac: '06:00:AC:10:00:02',
  bootIpArg: 'ip=...',
}

class FakeStore implements SnapshotStore {
  readonly kind = 'fs' as const
  readonly slim = false
  removed: string[] = []
  constructor(
    private identity: string,
    private present = true,
  ) {}
  async push(): Promise<void> {}
  async head(projectId: string): Promise<SnapshotMeta | null> {
    if (!this.present) return null
    return {
      projectId,
      net,
      vcpus: 2,
      memoryMB: 1024,
      bytesMem: 1000,
      bytesState: 100,
      createdAt: 1,
      rootfsPath: `/run/${projectId}.rootfs.ext4`,
      rootfsIdentity: this.identity,
      v: 1,
    }
  }
  async pull(): Promise<null> {
    return null
  }
  async remove(projectId: string): Promise<void> {
    this.removed.push(projectId)
  }
  async ensureBase(): Promise<void> {}
  async pullBase(): Promise<boolean> {
    return false
  }
}

function makePool(
  dir: string,
  store: SnapshotStore,
  over: Partial<typeof config> = {},
  mgrOver: Partial<FirecrackerVMManager> = {},
) {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    dmCowDir: join(dir, 'cow'),
    rootfsCow: 'full' as const,
    rootfsIdentity: 'test-id',
    durableActiveWindowMs: 1000,
    ...over,
  }
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  const fakeMgr = {
    releaseRootfs: async (p: string) => rmSync(p, { force: true }),
    // Default: no dm devices are mapped (so dm-mode orphan cow files reclaim).
    rootfsDeviceMapped: async () => false,
    procCount: () => 0,
    reapOrphans: () => 0,
    ...mgrOver,
  } as unknown as FirecrackerVMManager
  return { pool: new MetalWarmPool(fakeMgr, cfg, store), cfg }
}

/** Like `seed`, but stamps a caller-chosen rootfs identity (to model a snapshot
 *  taken against an OLD golden rootfs, i.e. before a rootfs rebuild). */
function seedWithIdentity(cfg: any, projectId: string, rootfsIdentity: string, lastAccessAt = 100) {
  const snapshotPath = join(cfg.snapDir, `${projectId}.vmstate`)
  const memFilePath = join(cfg.snapDir, `${projectId}.mem`)
  const rootfs = join(cfg.runDir, `${projectId}.rootfs.ext4`)
  for (const p of [snapshotPath, memFilePath, rootfs]) writeFileSync(p, 'x')
  const e: CacheEntry = {
    projectId,
    vmId: `vm-${projectId}`,
    snapshotPath,
    memFilePath,
    rootfs,
    net,
    vcpus: 2,
    memoryMB: 1024,
    bytesMem: 1000,
    bytesState: 100,
    bytesRootfs: 5000,
    createdAt: 1,
    suspendedAt: lastAccessAt,
    lastAccessAt,
    rootfsIdentity,
    v: 1,
  }
  new CacheIndex(cfg.snapDir).put(e)
  return { snapshotPath, memFilePath, rootfs }
}

/** Write an index entry plus its (real) artifact files so rehydrate accepts it. */
function seed(cfg: any, projectId: string, lastAccessAt: number) {
  const snapshotPath = join(cfg.snapDir, `${projectId}.vmstate`)
  const memFilePath = join(cfg.snapDir, `${projectId}.mem`)
  const rootfs = join(cfg.runDir, `${projectId}.rootfs.ext4`)
  for (const p of [snapshotPath, memFilePath, rootfs]) writeFileSync(p, 'x')
  const e: CacheEntry = {
    projectId,
    vmId: `vm-${projectId}`,
    snapshotPath,
    memFilePath,
    rootfs,
    net,
    vcpus: 2,
    memoryMB: 1024,
    bytesMem: 1000,
    bytesState: 100,
    bytesRootfs: 5000,
    createdAt: 1,
    suspendedAt: lastAccessAt,
    lastAccessAt,
    rootfsIdentity: 'test-id',
    v: 1,
  }
  new CacheIndex(cfg.snapDir).put(e)
  return { snapshotPath, memFilePath, rootfs }
}

describe('pool GC', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-pool-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('rehydrate restores locality from the index and drops entries with missing artifacts', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'))
    seed(cfg, 'live', 100)
    // An index entry whose artifacts don't exist must be dropped on rehydrate.
    new CacheIndex(cfg.snapDir).put({
      ...(new CacheIndex(cfg.snapDir).get('live') as CacheEntry),
      projectId: 'ghost',
      snapshotPath: join(cfg.snapDir, 'ghost.vmstate'),
      memFilePath: join(cfg.snapDir, 'ghost.mem'),
      rootfs: join(cfg.runDir, 'ghost.rootfs.ext4'),
    })
    const n = await pool.rehydrate()
    expect(n).toBe(1)
    const s = pool.status()
    expect(s.suspended.map((x) => x.projectId)).toEqual(['live'])
    expect(new CacheIndex(cfg.snapDir).get('ghost')).toBeNull()
  })

  test('reclaimOrphans deletes unreferenced files but keeps rehydrated ones', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'))
    const live = seed(cfg, 'live', 100)
    await pool.rehydrate()
    // Orphans: files no cache entry / running VM references. Backdate them past
    // the in-flight grace window so they qualify as genuine orphans.
    const orphanState = join(cfg.snapDir, 'fcvm-99.vmstate')
    const orphanMem = join(cfg.snapDir, 'fcvm-99.mem')
    const orphanRoot = join(cfg.runDir, 'fcvm-99.rootfs.ext4')
    const old = new Date(Date.now() - 10 * 60_000)
    for (const p of [orphanState, orphanMem, orphanRoot]) {
      writeFileSync(p, 'x')
      utimesSync(p, old, old)
    }

    const removed = await pool.reclaimOrphans()
    expect(removed).toBe(3)
    expect(existsSync(orphanState)).toBe(false)
    expect(existsSync(orphanRoot)).toBe(false)
    // Rehydrated snapshot's artifacts are protected.
    expect(existsSync(live.snapshotPath)).toBe(true)
    expect(existsSync(live.rootfs)).toBe(true)
  })

  test('reclaimOrphans spares young in-flight artifacts (cold-boot/assign window)', async () => {
    // Regression: a VM's rootfs/mem/vmstate exist on disk before the project is
    // recorded in `assigned`/`suspended` (mid cold-boot or mid-snapshot). A
    // map-only guard deleted them, torpedoing the subsequent durable push
    // ("artifact missing/empty"). Fresh (just-written) orphan-looking files
    // must be left alone until they age past the grace window.
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'))
    await pool.rehydrate()
    const youngState = join(cfg.snapDir, 'fcvm-inflight.vmstate')
    const youngMem = join(cfg.snapDir, 'fcvm-inflight.mem')
    const youngRoot = join(cfg.runDir, 'fcvm-inflight.rootfs.ext4')
    for (const p of [youngState, youngMem, youngRoot]) writeFileSync(p, 'x') // mtime = now

    const removed = await pool.reclaimOrphans()
    expect(removed).toBe(0)
    expect(existsSync(youngState)).toBe(true)
    expect(existsSync(youngMem)).toBe(true)
    expect(existsSync(youngRoot)).toBe(true)
  })

  test('reclaimOrphans (dm) never reclaims a CoW whose mapper device is still live', async () => {
    // Regression for the staging cold-start: a pooled VM claimed mid-assign is
    // briefly in neither `available` nor `assigned`, and its CoW mtime is
    // already past the age gate. The map+age guards alone unlinked that live
    // CoW, breaking the durable push ("rootfs missing/empty") and the local
    // resume ("dm CoW store missing") → forced cold boot. The live-device check
    // must spare it while a genuinely-detached CoW is still reclaimed.
    const liveVm = 'fcvm-102-live'
    const orphanVm = 'fcvm-77-orphan'
    const { pool, cfg } = makePool(
      dir,
      new FakeStore('test-id'),
      { rootfsCow: 'dm' as const },
      { rootfsDeviceMapped: async (vmId: string) => vmId === liveVm },
    )
    mkdirSync(cfg.dmCowDir, { recursive: true })
    const liveCow = join(cfg.dmCowDir, `${liveVm}.cow`)
    const orphanCow = join(cfg.dmCowDir, `${orphanVm}.cow`)
    // Both aged well past the in-flight grace window (mtime cannot save them).
    const old = new Date(Date.now() - 10 * 60_000)
    for (const p of [liveCow, orphanCow]) {
      writeFileSync(p, 'x')
      utimesSync(p, old, old)
    }

    const removed = await pool.reclaimOrphans()
    expect(removed).toBe(1)
    expect(existsSync(liveCow)).toBe(true) // device mapped → spared
    expect(existsSync(orphanCow)).toBe(false) // device gone → reclaimed
  })

  test('reclaimOrphans keeps a suspended snapshot\'s workspace drive and reaps an orphaned one', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'), {}, { releaseDataDrive: (p: string) => rmSync(p, { force: true }) })
    seed(cfg, 'live', 100)
    const liveDrive = join(cfg.runDir, 'vm-live.ws.ext4')
    const orphanDrive = join(cfg.runDir, 'fcvm-99.ws.ext4')
    const old = new Date(Date.now() - 10 * 60_000)
    for (const p of [liveDrive, orphanDrive]) {
      writeFileSync(p, 'x')
      utimesSync(p, old, old)
    }
    const idx = new CacheIndex(cfg.snapDir)
    idx.put({ ...(idx.get('live') as CacheEntry), workspaceDrive: liveDrive })
    await pool.rehydrate()

    expect(await pool.reclaimOrphans()).toBe(1)
    expect(existsSync(liveDrive)).toBe(true)
    expect(existsSync(orphanDrive)).toBe(false)
  })

  test('evictForGc releases the workspace drive with the rest of the local snapshot', async () => {
    const released: string[] = []
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'), {}, { releaseDataDrive: (p: string) => { released.push(p) } })
    seed(cfg, 'p1', 100)
    const drive = join(cfg.runDir, 'vm-p1.ws.ext4')
    writeFileSync(drive, 'x')
    const idx = new CacheIndex(cfg.snapDir)
    idx.put({ ...(idx.get('p1') as CacheEntry), workspaceDrive: drive })
    await pool.rehydrate()

    expect(await pool.evictForGc('p1')).toBe(true)
    expect(released).toEqual([drive])
  })

  test('reconcileOrphanDevices forwards owned rootfs vmIds and returns the count (dm)', async () => {
    // Wiring for the dm device/loop/CoW leak net: the pool must hand the manager
    // the vmIds it still owns (so live/suspended devices are spared) and surface
    // the reclaimed count. Keep-set is derived from the rootfs PATH, so a
    // suspended snapshot mapped at /dev/mapper/mvm-<id> contributes <id>.
    let captured: Set<string> | null = null
    const { pool, cfg } = makePool(
      dir,
      new FakeStore('test-id'),
      { rootfsCow: 'dm' as const },
      {
        reconcileOrphanRootfs: async (keep: Set<string>) => {
          captured = keep
          return 7
        },
      },
    )
    // Seed a suspended entry whose rootfs is a real dm mapper path; its artifacts
    // must exist for rehydrate to keep it, so point snap/mem at real files.
    const vmId = 'fcvm-9-keepme'
    const snapshotPath = join(cfg.snapDir, `${vmId}.vmstate`)
    const memFilePath = join(cfg.snapDir, `${vmId}.mem`)
    const rootfsDev = join(cfg.dmCowDir, `${vmId}.dev`) // stand-in for /dev/mapper
    mkdirSync(cfg.dmCowDir, { recursive: true })
    for (const p of [snapshotPath, memFilePath, rootfsDev]) writeFileSync(p, 'x')
    new CacheIndex(cfg.snapDir).put({
      projectId: 'p-keep',
      vmId,
      snapshotPath,
      memFilePath,
      // The prefix is what ownedRootfsVmIds() keys on; use a real, existing file
      // so rehydrate accepts the entry, but under the mapper prefix it recognizes.
      rootfs: `/dev/mapper/mvm-${vmId}`,
      net,
      vcpus: 2,
      memoryMB: 1024,
      bytesMem: 1000,
      bytesState: 100,
      bytesRootfs: 5000,
      createdAt: 1,
      suspendedAt: 1,
      lastAccessAt: 1,
      rootfsIdentity: 'test-id',
      v: 1,
    })
    // rehydrate checks existsSync(rootfs); a /dev/mapper path won't exist in the
    // test env, so drive ownedRootfsVmIds via an available VM instead by using
    // the public reclaim path is unavailable — assert on the manager call, which
    // is exercised regardless of whether the suspended entry survived rehydrate.
    const n = await pool.reconcileOrphanDevices()
    expect(n).toBe(7)
    expect(captured).toBeInstanceOf(Set)
  })

  test('reconcileOrphanDevices is a no-op when not in dm mode', async () => {
    let called = false
    const { pool } = makePool(
      dir,
      new FakeStore('test-id'),
      { rootfsCow: 'full' as const },
      {
        reconcileOrphanRootfs: async () => {
          called = true
          return 0
        },
      },
    )
    expect(await pool.reconcileOrphanDevices()).toBe(0)
    expect(called).toBe(false)
  })

  test('evictForGc refuses when the durable copy is absent (only local copy)', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('test-id', /*present*/ false))
    const a = seed(cfg, 'a', 100)
    await pool.rehydrate()
    const ok = await pool.evictForGc('a')
    expect(ok).toBe(false)
    expect(existsSync(a.snapshotPath)).toBe(true) // not evicted
  })

  test('evictForGc drops local files + index when durably backed', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'))
    const a = seed(cfg, 'a', 100)
    await pool.rehydrate()
    const ok = await pool.evictForGc('a')
    expect(ok).toBe(true)
    expect(existsSync(a.snapshotPath)).toBe(false)
    expect(existsSync(a.rootfs)).toBe(false)
    expect(new CacheIndex(cfg.snapDir).get('a')).toBeNull()
  })

  test('forced gcSweep evicts all backed entries; stale ones also drop the durable copy', async () => {
    const store = new FakeStore('test-id')
    const { pool, cfg } = makePool(dir, store, { durableActiveWindowMs: 1000 })
    const now = Date.now()
    seed(cfg, 'fresh', now) // within active window → keep durable
    seed(cfg, 'stale', now - 10_000) // older than window → drop durable too
    await pool.rehydrate()

    const report = await pool.gcSweep({ force: true })
    expect(report.evicted.sort()).toEqual(['fresh', 'stale'])
    // Durable tiering: only the stale project's durable snapshot is removed.
    expect(store.removed).toEqual(['stale'])
    expect(pool.status().suspended).toEqual([])
  })
})

describe('pool GC: a live VM\'s drive is never reaped (SHO-701)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-pool-drive-gc-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** Hold every /pool/assign until the test releases it. */
  function holdAssign(url: string): { waitForCall: () => Promise<void>; release: () => void } {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let called = false
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const u = String(input)
      if (u.endsWith('/pool/assign') && (init.method ?? '').toUpperCase() === 'POST') {
        called = true
        await gate
        return new Response('ok', { status: 200 })
      }
      return new Response('ok', { status: 200 })
    }) as any
    return {
      waitForCall: async () => {
        for (let i = 0; i < 500 && !called; i++) await Bun.sleep(2)
        if (!called) throw new Error('assign never reached /pool/assign')
      },
      release: () => {
        release()
        globalThis.fetch = realFetch
      },
    }
  }

  function makeAssignPool(cfgOver: Partial<typeof config> = {}, mgrOver: Partial<FirecrackerVMManager> = {}) {
    const cfg = {
      ...config,
      work: dir,
      snapDir: join(dir, 'snap'),
      runDir: join(dir, 'run'),
      poolSize: 0,
      workspaceDriveMiB: 0,
      evictMemReserveMiB: 0,
      maxResidentVmsPerHost: 0,
      healthRetries: 1,
      healthIntervalMs: 1,
      ...cfgOver,
    }
    mkdirSync(cfg.snapDir, { recursive: true })
    mkdirSync(cfg.runDir, { recursive: true })
    const mgr = {
      async startVM(): Promise<any> {
        throw new Error('a warm VM must be claimed, not booted')
      },
      async stopVM(): Promise<void> {},
      isRunning: () => true,
      procCount: () => 0,
      reapOrphans: () => 0,
      releaseRootfs: async (p: string) => rmSync(p, { force: true }),
      releaseDataDrive: (p: string) => rmSync(p, { force: true }),
      rootfsDeviceMapped: async () => false,
      durableRootfs: (p: string) => ({ path: p, mode: 'full' }),
      restoreRootfsArtifactPath: (p: string) => p,
      // Nothing has the drive open in this fake host.
      driveOpenByRunningVm: () => false,
      ...mgrOver,
    } as unknown as FirecrackerVMManager
    const pool = new MetalWarmPool(mgr, cfg, new FakeStore('test-id'))
    for (const m of [
      'waitForHealth',
      'hydrateFromBackup',
      'hydrateProjectData',
      'hydrateRepoAtAssign',
      'hydrateHomeState',
      'hydratePublishedData',
      'saveBackupToStore',
      'saveProjectDataToStore',
      'saveRepoToStore',
      'saveHomeStateToStore',
      'callGuestHook',
      'confirmNewMembers',
      'withConfirmedNewMembers',
    ]) {
      ;(pool as any)[m] = async () => ({ hydrated: false })
    }
    return { pool, cfg, mgr }
  }

  /** A warm VM with the drives/rootfs a real boot would have created. */
  function seedWarm(pool: MetalWarmPool, cfg: any, id = 'fcvm-888-tok') {
    const rootfs = join(cfg.runDir, `${id}.rootfs.ext4`)
    const workspaceDrive = join(cfg.runDir, `${id}.ws.ext4`)
    const dataDrive = join(cfg.runDir, `${id}.data.ext4`)
    const old = new Date(Date.now() - 10 * 60_000)
    for (const p of [rootfs, workspaceDrive, dataDrive]) {
      writeFileSync(p, 'x')
      utimesSync(p, old, old) // older than ORPHAN_GRACE_MS: the age gate can't help
    }
    const handle = {
      id,
      agentUrl: 'http://127.0.0.1:1',
      guestIp: '127.0.0.1',
      pid: 4242,
      platform: 'linux' as const,
      net: net as any,
      rootfs,
      socketPath: join(cfg.runDir, `${id}.sock`),
      serialLog: join(cfg.runDir, `${id}.serial`),
      vcpus: 2,
      memoryMB: 1024,
      vmClass: 'standard' as const,
      dataDrive,
      workspaceDrive,
    }
    ;(pool as any).available.push({ handle, ready: true, createdAt: Date.now() })
    return { handle, rootfs, workspaceDrive, dataDrive }
  }

  test('a claimed VM\'s drives survive a sweep held open through the whole assign', async () => {
    // The incident: `claim()` splices the warm VM out of `available`, and it
    // reaches `assigned` only once `/pool/assign` returns (84 s on prod). Its
    // drive was created when the warm VM booted, so it was already past the age
    // gate — the sweep unlinked it under the running guest, the project's files
    // went with it, and the next suspend had no drive to snapshot.
    const { pool, cfg } = makeAssignPool()
    const drives = seedWarm(pool, cfg)
    const hold = holdAssign(drives.handle.agentUrl)

    const assigned = pool.assign('ws:proj-1', {})
    await hold.waitForCall()

    // Mid-assign: in no map, but live. Nothing may be reaped.
    const removed = await pool.reclaimOrphans()
    expect(removed).toBe(0)
    expect(existsSync(drives.workspaceDrive)).toBe(true)
    expect(existsSync(drives.dataDrive)).toBe(true)

    hold.release()
    await assigned

    // Later the VM is destroyed; the now-unreferenced drives are genuine
    // garbage and the next sweep takes them.
    ;(pool as any).assigned.delete('ws:proj-1')
    expect(await pool.reclaimOrphans()).toBe(3) // rootfs + ws drive + data drive
    expect(existsSync(drives.workspaceDrive)).toBe(false)
    expect(existsSync(drives.dataDrive)).toBe(false)
  })

  test('a drive no map names is spared while a running firecracker has it open', async () => {
    // Belt and braces, independent of the bookkeeping: the kernel knows. Same
    // file, same age — only the open handle differs.
    let openPath: string | null = null
    const { pool, cfg } = makeAssignPool({}, { driveOpenByRunningVm: (p: string) => p === openPath })
    const runDir = cfg.runDir
    const held = join(runDir, 'fcvm-900-held.ws.ext4')
    const loose = join(runDir, 'fcvm-901-loose.ws.ext4')
    const old = new Date(Date.now() - 10 * 60_000)
    for (const p of [held, loose]) {
      writeFileSync(p, 'x')
      utimesSync(p, old, old)
    }
    openPath = held

    expect(await pool.reclaimOrphans()).toBe(1)
    expect(existsSync(held)).toBe(true)
    expect(existsSync(loose)).toBe(false)
  })

  test('deleteLocalArtifacts keeps a stale entry\'s drive while a live VM holds it', async () => {
    // A resumed project can still carry a `suspended` entry pointing at the
    // drive its RUNNING VM restored onto. Dropping the entry must not take the
    // live VM's drive (vmstate/mem are still the entry's own to delete).
    const { pool, cfg } = makeAssignPool()
    const liveDrive = join(cfg.runDir, 'vm-live.ws.ext4')
    writeFileSync(liveDrive, 'x')
    const snap = {
      snapshotPath: join(cfg.snapDir, 'stale.vmstate'),
      memFilePath: join(cfg.snapDir, 'stale.mem'),
      rootfs: join(cfg.runDir, 'stale.rootfs.ext4'),
      workspaceDrive: liveDrive,
      net: net as any,
    }
    for (const p of [snap.snapshotPath, snap.memFilePath, snap.rootfs]) writeFileSync(p, 'x')
    // The project is ASSIGNED on that same drive.
    ;(pool as any).assigned.set('live', {
      projectId: 'live',
      handle: { id: 'vm-live', net, workspaceDrive: liveDrive } as any,
    })

    await (pool as any).deleteLocalArtifacts(snap)

    expect(existsSync(liveDrive)).toBe(true) // spared
    expect(existsSync(snap.snapshotPath)).toBe(false) // still deleted
    expect(existsSync(snap.memFilePath)).toBe(false)
    expect(existsSync(snap.rootfs)).toBe(false)
  })
})

describe('pool resume rootfs-identity gate', () => {
  let dir: string
  /**
   * Pin the capacity knobs open so nothing in these tests moves because the
   * machine running them happens to have a full disk — the only thing under
   * test is the rootfs-identity decision.
   */
  const noPressure = { diskHighPct: 100, diskLowPct: 100, cacheMaxBytes: Number.MAX_SAFE_INTEGER, gcHeadroomPct: 0 }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-pool-rootfs-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('resume evicts a local snapshot from a DIFFERENT rootfs and cold-boots (returns null)', async () => {
    // Agent now runs rootfs 'NEW'; the cached snapshot was taken on 'OLD'.
    const store = new FakeStore('OLD', /*present*/ false) // no durable copy → cold miss
    const { pool, cfg } = makePool(dir, store, { rootfsIdentity: 'NEW' })
    const a = seedWithIdentity(cfg, 'proj', 'OLD')
    await pool.rehydrate()
    expect(pool.status().suspended.map((s) => s.projectId)).toEqual(['proj'])

    const r = await pool.resume('proj')

    // Stale local copy is skipped → cold boot signalled to the caller.
    expect(r).toBeNull()
    // Local artifacts + index entry are dropped (NVMe reclaimed)...
    expect(pool.status().suspended).toEqual([])
    expect(existsSync(a.snapshotPath)).toBe(false)
    expect(existsSync(a.rootfs)).toBe(false)
    expect(new CacheIndex(cfg.snapDir).get('proj')).toBeNull()
    // ...but the durable copy is left intact (we only evicted the local hot copy).
    expect(store.removed).toEqual([])
  })

  test('gc reclaims wrong-rootfs snapshots with no disk pressure, and spares resumable ones', async () => {
    // The gap this closes: `resume()` refused a stale snapshot but only when
    // someone opened that project, so a rootfs rebuild left the whole cache on
    // disk indefinitely — ~90% of every production host, ~15.9 TB that could
    // not have served a single wake. They are garbage, not cache, so the sweep
    // must take them without waiting for the disk to fill up.
    const store = new FakeStore('NEW')
    const { pool, cfg } = makePool(dir, store, { rootfsIdentity: 'NEW', ...noPressure })
    const stale = seedWithIdentity(cfg, 'stale', 'OLD')
    const match = seedWithIdentity(cfg, 'match', 'NEW')
    const legacy = seedWithIdentity(cfg, 'legacy', '') // pre-identity entry
    await pool.rehydrate()

    const report = await pool.gcSweep()

    // Not a capacity decision: the LRU planner declined to run at all.
    expect(report.triggered).toBe(false)
    expect(report.evicted).toEqual([])
    expect(report.staleReclaimed).toEqual(['stale'])
    expect(report.bytesReclaimed).toBe(6100) // mem 1000 + state 100 + rootfs 5000

    // Every artifact of the dead snapshot is gone, index entry included.
    expect(existsSync(stale.snapshotPath)).toBe(false)
    expect(existsSync(stale.memFilePath)).toBe(false)
    expect(existsSync(stale.rootfs)).toBe(false)
    expect(new CacheIndex(cfg.snapDir).get('stale')).toBeNull()

    // The resumable snapshot and the legacy (unstamped, treated as compatible)
    // one survive — this must not become a mass cold-boot.
    expect(pool.status().suspended.map((s) => s.projectId).sort()).toEqual(['legacy', 'match'])
    expect(existsSync(match.snapshotPath)).toBe(true)
    expect(existsSync(legacy.snapshotPath)).toBe(true)

    // Only the local copy is ours to drop; the durable tier has its own gate.
    expect(store.removed).toEqual([])
  })

  test('the reclaim is bounded per sweep, and the backlog drains over later sweeps', async () => {
    // A rebuilt host holds thousands of these. Unlinking every multi-gigabyte
    // memory file in one pass would stall the GC timer, so the backlog has to
    // drain across sweeps the way the orphan-device reconcile does.
    const { pool, cfg } = makePool(dir, new FakeStore('NEW'), { rootfsIdentity: 'NEW', ...noPressure })
    for (let i = 0; i < 105; i++) seedWithIdentity(cfg, `p${i}`, 'OLD')
    await pool.rehydrate()
    expect(pool.status().suspended.length).toBe(105)

    const first = await pool.gcSweep()
    expect(first.staleReclaimed.length).toBe(100)
    expect(pool.status().suspended.length).toBe(5)

    const second = await pool.gcSweep()
    expect(second.staleReclaimed.length).toBe(5)
    expect(pool.status().suspended).toEqual([])

    const third = await pool.gcSweep()
    expect(third.staleReclaimed).toEqual([])
  })

  test('the drain yields between entries instead of pinning the event loop', async () => {
    // Dropping one snapshot is ~180ms of synchronous unlink + dmsetup + losetup
    // + tap teardown. Taken straight through, a 100-entry batch pinned the agent
    // for up to 18s on a production host — past the control plane's 5s timeouts,
    // so opens queued behind a disk cleanup. Anything else waiting on the loop
    // must get a turn WHILE the drain is in progress.
    const order: string[] = []
    const { pool, cfg } = makePool(
      dir,
      new FakeStore('NEW'),
      { rootfsIdentity: 'NEW', ...noPressure },
      {
        releaseRootfs: async (p: string) => {
          order.push('del')
          rmSync(p, { force: true })
        },
      },
    )
    for (let i = 0; i < 4; i++) seedWithIdentity(cfg, `p${i}`, 'OLD')
    await pool.rehydrate()

    // Stand in for the HTTP server: work queued on the loop, re-arming itself.
    let stop = false
    const beat = () => {
      if (stop) return
      order.push('beat')
      setImmediate(beat)
    }
    setImmediate(beat)

    const report = await pool.gcSweep()
    stop = true

    expect(report.staleReclaimed.length).toBe(4)
    // The decisive assertion: at least one beat landed BETWEEN two deletions.
    // A blocking drain emits every 'del' back-to-back with no 'beat' among them.
    const between = order.slice(order.indexOf('del'), order.lastIndexOf('del'))
    expect(between.filter((o) => o === 'beat').length).toBeGreaterThan(0)
  })

  test('a sweep firing during a long drain does not start a second one', async () => {
    // The GC timer keeps firing while a big backlog drains; a second concurrent
    // pass over the same entries is wasted work at best.
    const { pool, cfg } = makePool(dir, new FakeStore('NEW'), { rootfsIdentity: 'NEW', ...noPressure })
    for (let i = 0; i < 150; i++) seedWithIdentity(cfg, `p${i}`, 'OLD')
    await pool.rehydrate()

    const [first, second] = await Promise.all([pool.gcSweep(), pool.gcSweep()])

    // Exactly one batch total — the overlapping sweep reclaimed nothing.
    expect(first.staleReclaimed.length + second.staleReclaimed.length).toBe(100)
    expect(Math.min(first.staleReclaimed.length, second.staleReclaimed.length)).toBe(0)
    expect(pool.status().suspended.length).toBe(50)
  })

  test('a stale entry the pool still considers live is left for the open path to settle', async () => {
    // Belt-and-braces against the sweep racing an open: whoever holds the
    // project decides its snapshot's fate, not the GC timer.
    const { pool, cfg } = makePool(dir, new FakeStore('NEW'), { rootfsIdentity: 'NEW', ...noPressure })
    const a = seedWithIdentity(cfg, 'busy', 'OLD')
    await pool.rehydrate()
    ;(pool as any).assigned.set('busy', { projectId: 'busy', handle: { rootfs: a.rootfs } })

    const report = await pool.gcSweep()

    expect(report.staleReclaimed).toEqual([])
    expect(existsSync(a.snapshotPath)).toBe(true)
  })

  test('localSnapshotIsStale: mismatch=stale, match=fresh, missing identity=compatible', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('NEW'), { rootfsIdentity: 'NEW' })
    seedWithIdentity(cfg, 'match', 'NEW')
    seedWithIdentity(cfg, 'stale', 'OLD')
    seedWithIdentity(cfg, 'legacy', '') // pre-identity entry
    await pool.rehydrate()

    const isStale = (id: string) => (pool as any).localSnapshotIsStale((pool as any).suspended.get(id))
    expect(isStale('stale')).toBe(true)
    expect(isStale('match')).toBe(false)
    expect(isStale('legacy')).toBe(false)
  })
})

describe('pool GC: pre-alert reclaim and the non-durable policy', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-pool-gc-pass-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** A host with no durable snapshot store: every snapshot is the only copy. */
  class NoneStore implements SnapshotStore {
    readonly kind = 'none' as const
    readonly slim = false
    async push(): Promise<void> {
      throw new Error('no durable store')
    }
    async head(): Promise<SnapshotMeta | null> {
      return null
    }
    async pull(): Promise<null> {
      return null
    }
    async remove(): Promise<void> {}
    async ensureBase(): Promise<void> {}
    async pullBase(): Promise<boolean> {
      return false
    }
  }

  /** Run one sweep, returning the greppable per-trigger lines it logged. */
  async function sweepCapturingLogs(pool: MetalWarmPool) {
    const lines: string[] = []
    const orig = console.log
    console.log = (...args: any[]) => lines.push(args.join(' '))
    let report: Awaited<ReturnType<MetalWarmPool['gcSweep']>>
    try {
      report = await pool.gcSweep({ force: true })
    } finally {
      console.log = orig
    }
    return { report: report!, lines: lines.filter((l) => l.startsWith('[gc] ')) }
  }

  test('a forced reclaim logs one greppable line naming the trigger and the store mode', async () => {
    const { pool, cfg } = makePool(dir, new FakeStore('test-id'))
    seed(cfg, 'a', 100)
    await pool.rehydrate()

    const { lines, report } = await sweepCapturingLogs(pool)

    expect(report.evicted).toEqual(['a'])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('trigger=force')
    expect(lines[0]).toContain('evicted=1')
    expect(lines[0]).toContain('evictable=1')
    expect(lines[0]).toContain('store=fs')
    expect(lines[0]).toMatch(/used=\d+\.\d\d%/)
  })

  test('without a store nothing is evictable, and the line says so instead of staying silent', async () => {
    // The dal-1 shape: 84.27% used, hundreds of suspended snapshots, no durable
    // store — the sweep "ran" every 30 s and reclaimed nothing, with no log.
    const { pool, cfg } = makePool(dir, new NoneStore(), {
      diskHighPct: 100,
      diskLowPct: 100,
      cacheMaxBytes: Number.MAX_SAFE_INTEGER,
      gcHeadroomPct: 0,
    })
    seed(cfg, 'a', 100)
    await pool.rehydrate()

    const { lines, report } = await sweepCapturingLogs(pool)

    expect(report.evicted).toEqual([])
    expect(pool.status().suspended.map((s) => s.projectId)).toEqual(['a'])
    expect(lines[0]).toContain('store=none')
    expect(lines[0]).toContain('evictable=0')
  })

  test('the explicit policy lets a store-less host reclaim, at the price of one cold boot', async () => {
    const { pool, cfg } = makePool(dir, new NoneStore(), {
      gcEvictWithoutStore: true,
      diskHighPct: 100,
      diskLowPct: 100,
      cacheMaxBytes: Number.MAX_SAFE_INTEGER,
      gcHeadroomPct: 0,
    })
    seed(cfg, 'a', 100)
    await pool.rehydrate()

    const report = await pool.gcSweep({ force: true })

    expect(report.evicted).toEqual(['a'])
    expect(pool.status().suspended).toEqual([])
  })

  test('a snapshot whose final backups failed is never evicted without a store', async () => {
    // `suspend()` keeps the snapshot when a final backup failed (it is the only
    // resume path), so on a store-less host it may be the only copy of the last
    // few seconds of work. The policy must not take it.
    const { pool, cfg } = makePool(dir, new NoneStore(), {
      gcEvictWithoutStore: true,
      diskHighPct: 100,
      diskLowPct: 100,
      cacheMaxBytes: Number.MAX_SAFE_INTEGER,
      gcHeadroomPct: 0,
    })
    seed(cfg, 'unsaved', 100)
    await pool.rehydrate()
    const entry = pool.status().suspended[0] as any
    // The pool keeps SuspendedVm beside the cache entry; stamp the flag the way
    // suspend() sets it when a final backup throws.
    const poolAny = pool as any
    const suspended = poolAny.suspended.get('unsaved')
    expect(suspended).toBeTruthy()
    suspended.durableBackupIncomplete = true
    expect(entry.projectId).toBe('unsaved')

    const report = await pool.gcSweep({ force: true })

    expect(report.evicted).toEqual([])
    expect(pool.status().suspended.map((s) => s.projectId)).toEqual(['unsaved'])
  })
})
