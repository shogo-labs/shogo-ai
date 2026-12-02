// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-650 acceptance — the shared read-only stack cache, on the paths that can
 * still break without a staging metal host.
 *
 * `stackCache.test.ts` pins which file a boot ATTACHES. What it cannot see is
 * what happens afterwards, and that is the half that fails on real hardware:
 *
 *   1. a restore reattaches the drive the vmstate names — Firecracker bakes the
 *      block-device path into the vmstate, so a handle that drops it hands the
 *      guest a dangling device and a resume "succeeds" with no expo cache;
 *   2. a restore whose cache file is gone fails loudly BEFORE LoadSnapshot and
 *      names the file (the whole point of the guard: FC's own error is a bare
 *      path with no project context);
 *   3. a durable resume on a host that does not have that generation cold-boots
 *      instead of failing — the cache is host-wide and never pushed to the
 *      durable store, so a snapshot taken on a host with one may name a device
 *      this host does not have. Cold-booting installs cold, which is what a host
 *      without a cache does anyway; failing the resume takes the project down.
 *
 * 1–2 drive the REAL `FirecrackerVMManager.restoreVM` against a stubbed FC socket
 * (only the tap and the FC child stand in, as in
 * firecracker-vm-manager.restore-deflate.test.ts). 3 drives the real pool
 * `resume()` with a fake snapshot store.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config, type MetalConfig } from './config'
import { FirecrackerVMManager, type FcSnapshot, type FcVmHandle } from './firecracker-vm-manager'
import { MetalWarmPool } from './pool'
import type { SnapshotMeta, SnapshotStore } from './snapshot-store'

const dirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const c of cleanups.splice(0)) c()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

// --- restoreVM against a stubbed Firecracker socket -------------------------

/** A manager whose FC child and tap are stubbed away; everything else is real. */
class StubMgr extends FirecrackerVMManager {
  async setupRestoreTap(): Promise<void> {}
  spawnFc(id: string, _socketPath: string, _serialLog: string): any {
    const proc = { pid: 4242, kill: () => {} }
    ;(this as any).procs.set(id, proc)
    return proc
  }
  async waitForSocket() {}
}

const NET = {
  tap: 'fctap0',
  hostIp: '172.16.0.1',
  guestIp: '172.16.0.2',
  netmask: '255.255.255.252',
  guestMac: '06:00:AC:10:00:02',
  bootIpArg: 'ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off',
}

function makeRestoreHost() {
  const dir = tmp('qa650-restore-')
  const rootfs = join(dir, 'rootfs.img')
  writeFileSync(rootfs, 'rootfs')
  const mgr = new StubMgr({
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    balloonReclaim: false,
    idleReclaim: false,
  } as MetalConfig)
  mkdirSync(join(dir, 'snap'), { recursive: true })
  mkdirSync(join(dir, 'run'), { recursive: true })
  return { dir, mgr, rootfs }
}

function snapshotFor(rootfs: string, stackCache?: string): FcSnapshot {
  return {
    vmId: 'vm-suspended',
    snapshotPath: '/tmp/fake.vmstate',
    memFilePath: '/tmp/fake.mem',
    net: NET as any,
    rootfs,
    vcpus: 2,
    memoryMB: 4096,
    createdAt: Date.now(),
    bytesMem: 0,
    bytesState: 0,
    bytesRootfs: 0,
    vmClass: 'standard',
    stackCache,
  } as FcSnapshot
}

/** Record every FC API call the restore makes; answer 204 to all of them. */
async function restore(
  mgr: FirecrackerVMManager,
  snap: FcSnapshot,
): Promise<{ handle?: FcVmHandle; error?: Error; paths: string[] }> {
  const realFetch = globalThis.fetch
  const paths: string[] = []
  globalThis.fetch = (async (url: any) => {
    paths.push(String(url).replace(/^http:\/\/localhost/, ''))
    return new Response(null, { status: 204 })
  }) as any
  try {
    const handle = await mgr.restoreVM(snap)
    return { handle, paths }
  } catch (err: any) {
    return { error: err, paths }
  } finally {
    globalThis.fetch = realFetch
  }
}

describe('a resume reattaches the stack cache its vmstate names', () => {
  test('the restored handle carries the drive, so the guest keeps /opt/stack-cache', async () => {
    const { dir, mgr, rootfs } = makeRestoreHost()
    const cache = join(dir, 'stack-cache.ext4')
    writeFileSync(cache, 'cache')

    const { handle, error } = await restore(mgr, snapshotFor(rootfs, cache))

    expect(error).toBeUndefined()
    expect(handle!.stackCache).toBe(cache)
  })

  test('a snapshot with no cache drive restores exactly as before', async () => {
    const { mgr, rootfs } = makeRestoreHost()

    const { handle, error } = await restore(mgr, snapshotFor(rootfs))

    expect(error).toBeUndefined()
    expect(handle!.stackCache).toBeUndefined()
  })
})

describe('a restore whose cache generation is gone fails before LoadSnapshot', () => {
  test('it names the missing file and never asks Firecracker to load the vmstate', async () => {
    const { dir, mgr, rootfs } = makeRestoreHost()
    // The path the vmstate names, on a host that no longer has that generation
    // (a GC that collected a stale cache, or a snapshot restored cross-host).
    const gone = join(dir, 'stack-cache.ext4.prev')

    const { handle, error, paths } = await restore(mgr, snapshotFor(rootfs, gone))

    expect(handle).toBeUndefined()
    expect(error?.message).toBe(`stack-cache drive missing on restore: ${gone}`)
    // Nothing was handed to Firecracker: LoadSnapshot with a dangling drive is
    // exactly the failure this guard exists to pre-empt.
    expect(paths).toEqual([])
  })
})

// --- a durable resume onto a host with no cache -----------------------------

function makeGuest(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response('ok') })
  cleanups.push(() => server.stop(true))
  if (server.port === undefined) throw new Error('guest server did not bind a port')
  return server.port
}

interface Harness {
  pool: MetalWarmPool
  restored: FcSnapshot[]
  boots: number
}

/**
 * A pool over a durable store that holds one snapshot, on a host whose cache is
 * (or is not) at `cachePath`. The snapshot was taken on a host that had a cache
 * at exactly that path — the meta is what a pull from the store hands back.
 */
function makePool(guestPort: number, cachePath: string): Harness {
  const dir = tmp('qa650-resume-')
  const snapDir = join(dir, 'snap')
  const runDir = join(dir, 'run')
  mkdirSync(snapDir, { recursive: true })
  mkdirSync(runDir, { recursive: true })

  const pulledFiles = {
    vmstate: join(snapDir, 'pulled.vmstate'),
    mem: join(snapDir, 'pulled.mem'),
    rootfs: join(snapDir, 'pulled.rootfs'),
  }
  for (const p of Object.values(pulledFiles)) writeFileSync(p, 'artifact')

  const cfg = {
    ...config,
    work: dir,
    snapDir,
    runDir,
    poolSize: 0,
    idleSuspendMs: 1000,
    maxResidentVmsPerHost: 0,
    evictMemReserveMiB: 0,
    healthRetries: 1,
    healthIntervalMs: 1,
  } as MetalConfig

  const restored: FcSnapshot[] = []
  let boots = 0
  const mgr = {
    async startVM(): Promise<FcVmHandle> {
      boots++
      return {
        id: `vm-cold-${boots}`,
        agentUrl: `http://127.0.0.1:${guestPort}`,
        guestIp: '127.0.0.1',
        pid: 1000 + boots,
        platform: 'linux',
        net: { tap: `fctap${boots}`, guestIp: '127.0.0.1' } as any,
        rootfs: join(runDir, `cold-${boots}.ext4`),
        socketPath: join(runDir, `cold-${boots}.sock`),
        serialLog: join(runDir, `cold-${boots}.serial`),
        vcpus: 2,
        memoryMB: 1024,
        vmClass: 'standard',
      } as FcVmHandle
    },
    async restoreVM(snap: FcSnapshot): Promise<FcVmHandle> {
      restored.push(snap)
      return {
        id: 'vm-restored',
        agentUrl: `http://127.0.0.1:${guestPort}`,
        guestIp: '127.0.0.1',
        pid: 4242,
        platform: 'linux',
        net: snap.net,
        rootfs: snap.rootfs,
        socketPath: join(runDir, 'restored.sock'),
        serialLog: join(runDir, 'restored.serial'),
        vcpus: snap.vcpus,
        memoryMB: snap.memoryMB,
        vmClass: 'standard',
        stackCache: snap.stackCache,
      } as FcVmHandle
    },
    async stopVM(): Promise<void> {},
    isRunning: () => true,
    procCount: () => 0,
    reapHostOrphans: () => 0,
    adoptVM: () => {},
    durableRootfs: (p: string) => ({ path: p, mode: 'full' as const }),
    restoreRootfsArtifactPath: (p: string) => p,
  }

  const meta = {
    projectId: 'ws:proj:p1',
    net: NET,
    vcpus: 2,
    memoryMB: 4096,
    bytesMem: 0,
    bytesState: 0,
    createdAt: Date.now() - 60_000,
    rootfsPath: pulledFiles.rootfs,
    rootfsIdentity: 'identity-at-snapshot-time',
    stackCache: cachePath,
  } as SnapshotMeta

  const store = {
    kind: 's3',
    slim: false,
    head: async () => meta,
    pull: async () => ({ files: pulledFiles, meta }),
    push: async () => {},
    remove: async () => {},
  } as unknown as SnapshotStore

  const pool = new MetalWarmPool(mgr as unknown as FirecrackerVMManager, cfg, store)
  // Only the guest-facing and durable sidecars are stubbed: everything this file
  // asserts (identity gate → store head/pull → artifact check → cache check →
  // restore) is the real code.
  ;(pool as any).waitForHealth = async () => 1
  ;(pool as any).callGuestHook = async () => true
  ;(pool as any).refreshGuestEnv = async () => {}
  ;(pool as any).ensureWorkspaceDriveSize = async () => {}
  return { pool, restored, boots }
}

describe('a durable resume onto a host without the cache cold-boots', () => {
  test('the snapshot names a cache file this host does not have → no restore', async () => {
    const guest = makeGuest()
    const dir = tmp('qa650-nocache-')
    const missing = join(dir, 'stack-cache.ext4')
    const { pool, restored, boots } = makePool(guest, missing)

    const res = await pool.resume('ws:proj:p1', {}, undefined, 'user_open')

    // Cold boot, not a failed LoadSnapshot: the caller assigns a fresh VM.
    expect(res).toBeNull()
    expect(restored).toEqual([])
    expect(boots).toBe(0)
  })

  test('the same snapshot on a host that HAS the cache restores with it attached', async () => {
    const guest = makeGuest()
    const dir = tmp('qa650-hascache-')
    const cache = join(dir, 'stack-cache.ext4')
    writeFileSync(cache, 'cache')
    const { pool, restored } = makePool(guest, cache)

    const res = await pool.resume('ws:proj:p1', {}, undefined, 'user_open')

    expect(res).not.toBeNull()
    expect(res!.source).toBe('store')
    // The generation the snapshot was taken with, not whatever is live now.
    expect(restored).toHaveLength(1)
    expect(restored[0].stackCache).toBe(cache)
    expect(res!.assigned.handle.stackCache).toBe(cache)
  })
})
