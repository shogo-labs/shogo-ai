// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * pool.discardCopy — the node-agent half of the split-brain repair (SHO-666).
 *
 * The whole point of this path is that it writes NOTHING durable: no snapshot
 * push, no source/state/home archive, no `remove()` of the durable copy. Every
 * other stop path is wrong for a split's extra copy — `/stop` uploads its
 * snapshot and state over the good copy's objects, `/recycle` backs everything
 * up, `/destroy` deletes the durable copy — so these tests assert the absence of
 * writes as hard as they assert the VM stopped.
 *
 * It must also refuse to drop a copy that holds work the durable objects do not
 * (git history or writable state), because that copy may be the only copy.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { CacheIndex, type CacheEntry } from './cache-index'
import { MetalWarmPool, type AssignedVm } from './pool'
import type { FcVmHandle, FirecrackerVMManager } from './firecracker-vm-manager'
import type { SnapshotMeta, SnapshotStore } from './snapshot-store'

const net = {
  tap: 'fctap0',
  hostIp: '172.16.0.1',
  guestIp: '172.16.0.2',
  netmask: '255.255.255.252',
  guestMac: '06:00:AC:10:00:02',
  bootIpArg: 'ip=...',
}

/** Records every durable write, so a test can assert that there were none. */
class RecordingStore implements SnapshotStore {
  readonly kind = 'fs' as const
  readonly slim = false
  pushes: string[] = []
  removes: string[] = []
  puts: string[] = []
  async push(files: any, meta: SnapshotMeta): Promise<void> {
    this.pushes.push(meta.projectId)
  }
  async head(): Promise<SnapshotMeta | null> {
    return null
  }
  async pull(): Promise<null> {
    return null
  }
  async remove(projectId: string): Promise<void> {
    this.removes.push(projectId)
  }
  async ensureBase(): Promise<void> {}
  async pullBase(): Promise<boolean> {
    return false
  }
  /** The quarantine harvest path (S3Store implements ObjectSink). */
  async putFile(key: string, _srcPath: string): Promise<void> {
    this.puts.push(key)
  }
  /** Every durable write this store has seen, of any kind. */
  get writes(): string[] {
    return [...this.pushes, ...this.removes, ...this.puts]
  }
}

class FakeMgr {
  stopped: string[] = []
  async stopVM(handle: FcVmHandle): Promise<void> {
    this.stopped.push(handle.id)
  }
  releaseRootfs(p: string): void {
    rmSync(p, { force: true })
  }
  rootfsDeviceMapped(): boolean {
    return false
  }
  procCount(): number {
    return 0
  }
  reapOrphans(): number {
    return 0
  }
}

function makePool(dir: string, store: SnapshotStore) {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    dmCowDir: join(dir, 'cow'),
    rootfsCow: 'full' as const,
    rootfsIdentity: 'test-id',
  }
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  const mgr = new FakeMgr()
  const pool = new MetalWarmPool(mgr as unknown as FirecrackerVMManager, cfg, store)
  return { pool, cfg, mgr }
}

/** Install an ASSIGNED VM as a real cold boot would have left it. */
function seedAssigned(pool: MetalWarmPool, projectId: string, overrides: Partial<AssignedVm> = {}): AssignedVm {
  const handle = {
    id: `vm-${projectId}`,
    agentUrl: `http://172.16.0.9:8080`,
    guestIp: '172.16.0.9',
  } as unknown as FcVmHandle
  const a = {
    projectId,
    handle,
    assignedAt: 1_000,
    lastTouchedAt: 1_000,
    runtimeToken: 'tok',
    ...overrides,
  } as AssignedVm
  ;(pool as any).assigned.set(projectId, a)
  return a
}

/** A local snapshot (i.e. a copy that is only cached here). */
function seedSuspended(cfg: any, projectId: string) {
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
    suspendedAt: 100,
    lastAccessAt: 100,
    rootfsIdentity: 'test-id',
    v: 1,
  }
  new CacheIndex(cfg.snapDir).put(e)
  return { snapshotPath, memFilePath, rootfs }
}

describe('pool.discardCopy: the split repair path', () => {
  let dir: string
  let realFetch: typeof fetch
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-discard-'))
    realFetch = globalThis.fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  })

  test('discards an idle, clean copy WITHOUT writing anything durable', async () => {
    const store = new RecordingStore()
    const { pool, mgr } = makePool(dir, store)
    // A guest that made no commits and reported activity before its last export.
    seedAssigned(pool, 'ws:proj:p1', { lastRealActivityAt: 900, dataLastUploadAt: 950 })

    const r = await pool.discardCopy('ws:proj:p1')

    expect(r.discarded).toBe(true)
    expect(mgr.stopped).toEqual(['vm-ws:proj:p1'])
    expect((pool as any).assigned.has('ws:proj:p1')).toBe(false)
    // The point of the whole path: not one durable write.
    expect(store.writes).toEqual([])
  })

  test('refuses a copy whose HEAD is not in the durable repo, and leaves it running', async () => {
    const store = new RecordingStore()
    const { pool, mgr } = makePool(dir, store)
    seedAssigned(pool, 'ws:proj:p1', {
      repoHeadSha: 'aaaaaaaaaaaa1111',
      repoExportedHeadSha: 'bbbbbbbbbbbb2222',
    })

    const r = await pool.discardCopy('ws:proj:p1')

    expect(r.discarded).toBe(false)
    expect(r.refused).toBe(true)
    expect(r.reason).toContain('not in the durable repo')
    expect(mgr.stopped).toEqual([])
    expect((pool as any).assigned.has('ws:proj:p1')).toBe(true)
    expect(store.writes).toEqual([])
  })

  test('refuses a copy whose writable state changed after its last export', async () => {
    const store = new RecordingStore()
    const { pool, mgr } = makePool(dir, store)
    seedAssigned(pool, 'ws:proj:p1', { lastRealActivityAt: 2_000, dataLastUploadAt: 1_500 })

    const r = await pool.discardCopy('ws:proj:p1')

    expect(r.refused).toBe(true)
    expect(r.reason).toContain('writable state changed')
    expect(mgr.stopped).toEqual([])
    expect(store.writes).toEqual([])
  })

  test('with harvestTo it parks the unique work under quarantine/ and only then discards', async () => {
    const store = new RecordingStore()
    const { pool, mgr } = makePool(dir, store)
    seedAssigned(pool, 'ws:proj:p1', {
      repoHeadSha: 'aaaaaaaaaaaa1111',
      repoExportedHeadSha: 'bbbbbbbbbbbb2222',
    })
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3]))) as unknown as typeof fetch

    const r = await pool.discardCopy('ws:proj:p1', { harvestTo: 'quarantine/split/ws:proj:p1/dal-2/1764672000000' })

    expect(r.discarded).toBe(true)
    expect(mgr.stopped).toEqual(['vm-ws:proj:p1'])
    // Everything written went to the quarantine prefix — never a live key.
    expect(store.puts.length).toBeGreaterThan(0)
    for (const key of store.puts) expect(key.startsWith('quarantine/split/')).toBe(true)
    expect(store.removes).toEqual([])
    expect(store.pushes).toEqual([])
  })

  test('a copy that is only a local snapshot is dropped, durable untouched', async () => {
    const store = new RecordingStore()
    const { pool, cfg } = makePool(dir, store)
    const files = seedSuspended(cfg, 'ws:proj:p2')
    await pool.rehydrate()

    const r = await pool.discardCopy('ws:proj:p2')

    expect(r.discarded).toBe(true)
    expect(r.alreadyStopped).toBe(true)
    expect(existsSync(files.snapshotPath)).toBe(false)
    expect(new CacheIndex(cfg.snapDir).get('ws:proj:p2')).toBeNull()
    expect(store.writes).toEqual([])
  })
})
