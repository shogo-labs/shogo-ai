// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The shared read-only stack cache (SHO-650).
 *
 * The expo-app / expo-three bun caches left the runtime image for one ext4 per
 * host, attached read-only to every VM. Two things keep that honest and are what
 * these tests pin down:
 *
 *   1. Pairing — a VM booted from a staged/previous image gets THAT generation's
 *      cache, never the one the live rootfs is using, and a host with no cache
 *      file attaches nothing (guests install cold, no error).
 *   2. Lifecycle — the cache is kept, activated, rolled back and collected with
 *      the image it was built beside, so a rollback never pairs the restored
 *      image with the cache of the build that failed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  config,
  rootfsGenerationSuffix,
  stackCacheGeneration,
  type MetalConfig,
} from './config'
import { CacheIndex } from './cache-index'
import { MetalWarmPool } from './pool'
import { FirecrackerVMManager } from './firecracker-vm-manager'
import { writePrevious } from './rootfs-rollback'
import {
  activateStagedImages,
  dropSpareGenerations,
  failedRootfsPath,
  imagesToKeep,
  prevRootfsPath,
  rollbackRootfs,
  stackCacheImage,
  stagedRootfsPath,
} from './self-update'

describe('stackCacheGeneration', () => {
  test('the live image pairs with the live cache', () => {
    expect(stackCacheGeneration('/w/img/stack-cache.ext4', '/w/img/rootfs.ext4')).toBe('/w/img/stack-cache.ext4')
  })

  test('a staged / previous / failed image pairs with that generation of cache', () => {
    const live = '/w/img/stack-cache.ext4'
    expect(stackCacheGeneration(live, '/w/img/rootfs.ext4.staged')).toBe('/w/img/stack-cache.ext4.staged')
    expect(stackCacheGeneration(live, '/w/img/rootfs.ext4.prev')).toBe('/w/img/stack-cache.ext4.prev')
    expect(stackCacheGeneration(live, '/w/img/rootfs.ext4.failed')).toBe('/w/img/stack-cache.ext4.failed')
  })

  test('the docker class image in another directory still pairs with the one host cache', () => {
    // One ext4 per host backs every VM read-only, whatever class it boots as.
    expect(stackCacheGeneration('/w/img/stack-cache.ext4', '/other/docker.ext4')).toBe('/w/img/stack-cache.ext4')
  })

  test('rootfsGenerationSuffix only knows the three generation suffixes', () => {
    expect(rootfsGenerationSuffix('/w/rootfs.ext4')).toBe('')
    expect(rootfsGenerationSuffix('/w/rootfs.ext4.staged')).toBe('.staged')
    expect(rootfsGenerationSuffix('/w/rootfs.ext4.docker.staged')).toBe('.staged')
    expect(rootfsGenerationSuffix('/w/rootfs.staging.ext4')).toBe('')
  })
})

describe('stackCacheImage', () => {
  test('rewrites the runtime multiarch tag to the stackcache tag from the same build', () => {
    expect(stackCacheImage('ocir.io/ns/shogo/shogo-runtime:staging-multiarch-abc')).toBe(
      'ocir.io/ns/shogo/shogo-runtime:staging-stackcache-multiarch-abc',
    )
  })

  test('no multiarch tag means no cache image — an older release keeps the cache it has', () => {
    expect(stackCacheImage('example.com/runtime:latest')).toBeUndefined()
    expect(stackCacheImage(undefined)).toBeUndefined()
  })

  test('the collector keeps the cache image, which lives in the runtime repo', () => {
    const keep = imagesToKeep({
      version: 'v1',
      runtimeImage: 'ocir.io/ns/shogo/shogo-runtime:staging-multiarch-abc',
    } as any)
    expect(keep).toContain('ocir.io/ns/shogo/shogo-runtime:staging-stackcache-multiarch-abc')
  })
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stack-cache-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A vmm manager over `dir`, with no real Firecracker on this host. */
function makeMgr(stackCache: string | null): FirecrackerVMManager {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    dmCowDir: join(dir, 'cow'),
    rootfsCow: 'full' as const,
    stackCache,
  }
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  return new FirecrackerVMManager(cfg as MetalConfig)
}

describe('which stack cache a boot attaches', () => {
  test('no host cache means no drive: the boot is unchanged, just cold on expo', () => {
    const mgr = makeMgr(null)
    expect((mgr as any).stackCacheFor('/w/img/rootfs.ext4')).toBeNull()
  })

  test('a live boot attaches the live cache read-only', () => {
    const live = join(dir, 'stack-cache.ext4')
    writeFileSync(live, 'cache')
    const mgr = makeMgr(live)
    expect((mgr as any).stackCacheFor('/w/img/rootfs.ext4')).toBe(live)
  })

  test('a boot off the STAGED image attaches the staged cache, not the live one', () => {
    const live = join(dir, 'stack-cache.ext4')
    const staged = `${live}.staged`
    writeFileSync(live, 'live cache')
    writeFileSync(staged, 'staged cache')
    const mgr = makeMgr(live)
    // The boot probe of a staged rootfs must see the cache that goes live with it.
    expect((mgr as any).stackCacheFor('/w/img/rootfs.ext4.staged')).toBe(staged)
    // A generation whose cache was never built attaches nothing (no stale pairing).
    expect((mgr as any).stackCacheFor('/w/img/rootfs.ext4.prev')).toBeNull()
  })

  test('an explicit override wins, including an explicit null', () => {
    const live = join(dir, 'stack-cache.ext4')
    writeFileSync(live, 'cache')
    const other = join(dir, 'other.ext4')
    writeFileSync(other, 'other')
    const mgr = makeMgr(live)
    expect((mgr as any).stackCacheFor('/w/img/rootfs.ext4', other)).toBe(other)
    expect((mgr as any).stackCacheFor('/w/img/rootfs.ext4', null)).toBeNull()
  })
})

describe('the cache follows the rootfs generation', () => {
  let saved: { stackCache: string | null; baseRootfs: string; agentDir: string }
  let base: string
  let cache: string

  beforeEach(() => {
    saved = {
      stackCache: config.stackCache,
      baseRootfs: config.baseRootfs,
      agentDir: config.agentDir,
    }
    base = join(dir, 'rootfs.ext4')
    cache = join(dir, 'stack-cache.ext4')
    ;(config as any).baseRootfs = base
    ;(config as any).agentDir = dir
    ;(config as any).stackCache = cache
  })

  afterEach(() => {
    ;(config as any).stackCache = saved.stackCache
    ;(config as any).baseRootfs = saved.baseRootfs
    ;(config as any).agentDir = saved.agentDir
  })

  test('activation moves the staged cache over the live one and keeps the outgoing generation', () => {
    writeFileSync(base, 'old image')
    writeFileSync(`${base}.staged`, 'new image')
    writeFileSync(cache, 'old cache')
    writeFileSync(`${cache}.staged`, 'new cache')

    activateStagedImages(base)

    expect(readFileSync(base, 'utf8')).toBe('new image')
    expect(readFileSync(cache, 'utf8')).toBe('new cache')
    expect(readFileSync(`${cache}.prev`, 'utf8')).toBe('old cache')
    expect(existsSync(`${cache}.staged`)).toBe(false)
  })

  test('activation on a host that never built a cache moves only the image', () => {
    writeFileSync(base, 'old image')
    writeFileSync(`${base}.staged`, 'new image')

    activateStagedImages(base)

    expect(readFileSync(base, 'utf8')).toBe('new image')
    expect(existsSync(cache)).toBe(false)
  })

  test('a rollback puts the previous cache back and parks the failed build cache', async () => {
    const prev = prevRootfsPath(base)
    writeFileSync(base, 'bad image')
    writeFileSync(prev, 'good image')
    writeFileSync(cache, 'bad cache')
    writeFileSync(`${cache}.prev`, 'good cache')
    writePrevious(dir, { version: 'v-prev', revision: null, identities: {}, activatedAt: Date.now() })

    const res = await rollbackRootfs('manual', { now: Date.now(), restart: () => {} })

    expect(res.ok).toBe(true)
    expect(readFileSync(base, 'utf8')).toBe('good image')
    // The image that came back is paired with the cache it was built with.
    expect(readFileSync(cache, 'utf8')).toBe('good cache')
    expect(readFileSync(failedRootfsPath(cache), 'utf8')).toBe('bad cache')
  })

  test('a rollback on a host with no cache generations leaves the live one alone', async () => {
    const prev = prevRootfsPath(base)
    writeFileSync(base, 'bad image')
    writeFileSync(prev, 'good image')
    writeFileSync(cache, 'only cache')
    writePrevious(dir, { version: 'v-prev', revision: null, identities: {}, activatedAt: Date.now() })

    const res = await rollbackRootfs('manual', { now: Date.now(), restart: () => {} })

    expect(res.ok).toBe(true)
    expect(readFileSync(cache, 'utf8')).toBe('only cache')
  })

  test('disk pressure collects the spare cache generations with their images', () => {
    writeFileSync(base, 'live image')
    writeFileSync(prevRootfsPath(base), 'previous image')
    writeFileSync(failedRootfsPath(base), 'failed image')
    writeFileSync(cache, 'live cache')
    writeFileSync(`${cache}.prev`, 'previous cache')
    writeFileSync(`${cache}.failed`, 'failed cache')

    dropSpareGenerations(97)

    // Nothing on probation: both spares go, and the live pairing is untouched.
    expect(existsSync(failedRootfsPath(base))).toBe(false)
    expect(existsSync(prevRootfsPath(base))).toBe(false)
    expect(existsSync(`${cache}.failed`)).toBe(false)
    expect(existsSync(`${cache}.prev`)).toBe(false)
    expect(readFileSync(cache, 'utf8')).toBe('live cache')
  })
})

/**
 * The gate exists so the stack cache cannot quietly stop being part of the
 * image contract: `build-runtime-rootfs.sh` refuses a guest init that lost either
 * half — mounting the drive, or merging it into bun's cache overlay.
 */
describe('the fc-init contract covers the stack cache', () => {
  test('both halves are asserted by the build script', () => {
    const script = readFileSync(
      join(import.meta.dir, '..', '..', '..', 'scripts', 'metal-agent', 'build-runtime-rootfs.sh'),
      'utf8',
    )
    expect(script).toContain('blkid -L shogo-stackcache')
    expect(script).toContain("grep -q 'STACK_LOWER' ")
  })
})

/**
 * The drive a VM booted with has to survive the round trip through the local
 * cache: an agent restart (a deploy) rehydrates the `suspended` map from the
 * cache index, and the vmstate names the stack-cache block device. If the path
 * were dropped there, every resume after a deploy would die on a missing drive.
 */
describe('suspend keeps the stack-cache path for the resume', () => {
  test('the cache index entry carries the drive the VM booted with', async () => {
    const snapDir = join(dir, 'snap')
    const runDir = join(dir, 'run')
    mkdirSync(snapDir, { recursive: true })
    mkdirSync(runDir, { recursive: true })
    const cache = join(dir, 'stack-cache.ext4')
    writeFileSync(cache, 'cache')

    const guest = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    try {
      const cfg = {
        ...config,
        work: dir,
        snapDir,
        runDir,
        baseRootfs: join(dir, 'rootfs.ext4'),
        poolSize: 0,
        snapStore: 'none',
        stackCache: cache,
      } as MetalConfig
      const mgr = {
        async startVM(opts: { vmClass?: 'standard' } = {}) {
          return {
            id: 'vm-1',
            agentUrl: `http://127.0.0.1:${guest.port}`,
            guestIp: '127.0.0.1',
            pid: 4242,
            platform: 'linux',
            net: { tap: 'fctap0', guestIp: '127.0.0.1' },
            rootfs: join(runDir, 'vm-1.rootfs.ext4'),
            socketPath: join(runDir, 'vm-1.sock'),
            serialLog: join(runDir, 'vm-1.serial'),
            vcpus: 2,
            memoryMB: 1024,
            vmClass: opts.vmClass ?? 'standard',
            stackCache: cache,
          }
        },
        async stopVM() {},
        isRunning: () => true,
        procCount: () => 0,
        reapHostOrphans: () => 0,
        adoptVM: () => {},
        async snapshotVM(handle: any) {
          return {
            vmId: handle.id,
            snapshotPath: join(snapDir, `${handle.id}.vmstate`),
            memFilePath: join(snapDir, `${handle.id}.mem`),
            net: handle.net,
            rootfs: handle.rootfs,
            vcpus: handle.vcpus,
            memoryMB: handle.memoryMB,
            createdAt: Date.now(),
            bytesMem: 0,
            bytesState: 0,
            bytesRootfs: 0,
            vmClass: handle.vmClass,
            stackCache: handle.stackCache,
          }
        },
        durableRootfs: () => ({ path: join(runDir, 'vm-1.rootfs.ext4'), mode: 'full' }),
        restoreRootfsArtifactPath: (p: string) => p,
      }
      writeFileSync(join(runDir, 'vm-1.rootfs.ext4'), 'rootfs')
      const pool = new MetalWarmPool(mgr as any, cfg, { kind: 'none' } as any)
      await pool.start()
      await pool.assign('ws:proj:p1', {})
      const snap = await pool.suspend('ws:proj:p1')
      expect(snap.snapshot.stackCache).toBe(cache)
      // What a restart reads back, and what restoreVM checks for.
      const entry = new CacheIndex(snapDir).get('ws:proj:p1')
      expect(entry?.stackCache).toBe(cache)
    } finally {
      guest.stop(true)
    }
  })
})
