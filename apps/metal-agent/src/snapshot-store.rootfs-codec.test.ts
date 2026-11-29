// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * A slim suspend pushes a CoW rootfs diff, which is a large sparse file holding
 * a little data. The codec decides whether that push costs the data or the
 * holes: gzipping the device reads and compresses all 16 GiB (39.6 s on
 * staging), packing it sparse-aware costs the 10 MiB it holds (130 ms, SHO-594).
 *
 * These pin the new codec end to end, and pin that artifacts written BEFORE it
 * (whole-device `gzip`, or raw) still hydrate — a durable store keeps them.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { config } from './config'
import { allocatedBytes } from './disk'
import {
  createSnapshotStore,
  packSparseFile,
  pushPackedSparseObject,
  rootfsArtifactName,
  unpackSparseFile,
  type SnapshotMeta,
} from './snapshot-store'

const net = {
  tap: 'fctap0',
  hostIp: '172.16.0.1',
  guestIp: '172.16.0.2',
  netmask: '255.255.255.252',
  guestMac: '06:00:AC:10:00:02',
  bootIpArg: 'ip=...',
}

const MARK_AT = 300 * 1024 * 1024
const SIZE = 512 * 1024 * 1024
const SLOW = 60_000

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rootfs-codec-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A sparse CoW diff of `size` bytes with `marker` written deep inside it. */
function makeDiff(path: string, marker: string, size = SIZE, at = MARK_AT): void {
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'w')
  try {
    writeSync(fd, Buffer.from(marker), 0, marker.length, at)
    if (size > at + marker.length) writeSync(fd, Buffer.from('tail'), 0, 4, size - 4)
  } finally {
    closeSync(fd)
  }
  truncateSync(path, size)
}

function readAt(path: string, pos: number, len: number): string {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(len)
    require('fs').readSync(fd, buf, 0, len, pos)
    return buf.toString()
  } finally {
    closeSync(fd)
  }
}

function slimStore() {
  return createSnapshotStore({
    ...config,
    snapStore: 'fs',
    snapStoreDir: join(dir, 'durable'),
    snapSlim: true,
  } as any)
}

/** vmstate/mem are tiny here; the rootfs is the sparse diff under test. */
function artifacts(name: string, rootfs: string) {
  const local = join(dir, 'local')
  mkdirSync(local, { recursive: true })
  const files = {
    vmstate: join(local, `${name}.vmstate`),
    mem: join(local, `${name}.mem`),
    rootfs,
  }
  writeFileSync(files.vmstate, `${name}-vmstate`)
  writeFileSync(files.mem, `${name}-mem`)
  return files
}

function meta(projectId: string, rootfsPath: string): SnapshotMeta {
  return {
    projectId,
    net,
    vcpus: 2,
    memoryMB: 1024,
    bytesMem: 1,
    bytesState: 1,
    createdAt: 1,
    rootfsPath,
    rootfsIdentity: 'id-1',
    rootfsMode: 'diff',
    v: 1,
  }
}

/** A durable dir exactly as a pre-SHO-594 push left it: meta + named artifacts. */
function writeLegacySnapshot(
  projectId: string,
  opts: { codec: 'gzip' | 'none'; deviceBytes: Buffer },
): { rootfsPath: string; devicePath: string } {
  const rootfsPath = join(dir, 'run', `${projectId}.cow`)
  mkdirSync(dirname(rootfsPath), { recursive: true })
  const devicePath = join(dir, `${projectId}.device`)
  writeFileSync(devicePath, opts.deviceBytes)

  const durable = join(dir, 'durable', config.snapStorePrefix, projectId)
  mkdirSync(durable, { recursive: true })
  writeFileSync(join(durable, 'vmstate'), `${projectId}-vmstate`)
  writeFileSync(join(durable, 'mem'), `${projectId}-mem`)
  const m: SnapshotMeta = {
    ...meta(projectId, rootfsPath),
    // The old meta shape: a mode + a codec, and the spread of everything else.
    rootfsMode: opts.codec === 'gzip' ? 'diff' : 'full',
    ...(opts.codec === 'gzip' ? { rootfsCodec: 'gzip' as const } : {}),
  }
  writeFileSync(join(durable, 'meta.json'), JSON.stringify(m))
  return { rootfsPath, devicePath }
}

describe('sparse rootfs codec', () => {
  test('a CoW diff is packed sparse-aware and the pull restores it hole-preserving', async () => {
    const store = slimStore()
    const rootfsPath = join(dir, 'run', 'fcvm-1', 'rootfs.cow')
    makeDiff(rootfsPath, 'DIFFDATA')
    await store.push(artifacts('p1', rootfsPath), meta('p1', rootfsPath))

    const head = await store.head('p1')
    // AC2: head() reports the codec the artifact was actually written with.
    expect(head?.rootfsCodec).toBe('sparse-gzip')
    expect(head?.rootfsMode).toBe('diff')

    const durable = join(dir, 'durable', config.snapStorePrefix, 'p1')
    const packed = join(durable, 'rootfs.diff.tar.gz')
    expect(existsSync(packed)).toBe(true)
    expect(existsSync(join(durable, 'rootfs.diff.gz'))).toBe(false)
    // The artifact carries the data, not the 512 MiB of holes around it.
    expect(statSync(packed).size).toBeLessThan(1024 * 1024)

    // Another host: nothing local survives.
    rmSync(join(dir, 'run'), { recursive: true, force: true })
    rmSync(join(dir, 'local'), { recursive: true, force: true })

    const pulled = await store.pull('p1', join(dir, 'pulled'), 'id-1')
    expect(pulled?.meta.rootfsCodec).toBe('sparse-gzip')
    expect(statSync(rootfsPath).size).toBe(SIZE)
    expect(readAt(rootfsPath, MARK_AT, 8)).toBe('DIFFDATA')
    expect(readAt(rootfsPath, SIZE - 4, 4)).toBe('tail')
    // Unpacked sparse, not dense: a dense restore would cost the full size in
    // host NVMe on every cross-host wake.
    expect(allocatedBytes(rootfsPath)).toBeLessThan(64 * 1024 * 1024)
  }, SLOW)

  test('a pre-SHO-594 gzip artifact still hydrates', async () => {
    const store = slimStore()
    const deviceBytes = Buffer.alloc(64 * 1024, 7)
    const { rootfsPath, devicePath } = writeLegacySnapshot('p2', { codec: 'gzip', deviceBytes })
    // The old push wrote `rootfs.diff.gz` = gzip of the whole device.
    await Bun.spawn(['sh', '-c', 'gzip -c "$0" > "$1"', devicePath, join(dir, 'durable', config.snapStorePrefix, 'p2', 'rootfs.diff.gz')]).exited

    const pulled = await store.pull('p2', join(dir, 'pulled'), 'id-1')
    expect(pulled?.meta.rootfsCodec).toBe('gzip')
    expect(Buffer.from(readFileSync(rootfsPath)).equals(deviceBytes)).toBe(true)
  })

  test('a snapshot written with no codec fields (raw artifact) still hydrates', async () => {
    const store = slimStore()
    const deviceBytes = Buffer.from('legacy-raw-rootfs-bytes')
    const { rootfsPath } = writeLegacySnapshot('p3', { codec: 'none', deviceBytes })
    writeFileSync(join(dir, 'durable', config.snapStorePrefix, 'p3', 'rootfs.ext4'), deviceBytes)

    const pulled = await store.pull('p3', join(dir, 'pulled'), 'id-1')
    expect(pulled?.meta.rootfsCodec).toBeUndefined()
    expect(readFileSync(rootfsPath).toString()).toBe(deviceBytes.toString())
  })

  test('names each codec’s artifact the way that codec was written', () => {
    // Old artifacts keep the keys they were pushed under; only the new codec
    // gets a new suffix, so a rollback still finds pre-change snapshots.
    expect(rootfsArtifactName('diff', 'gzip')).toBe('rootfs.diff.gz')
    expect(rootfsArtifactName('diff', 'sparse-gzip')).toBe('rootfs.diff.tar.gz')
    expect(rootfsArtifactName('diff', 'none')).toBe('rootfs.diff')
    expect(rootfsArtifactName('full', 'none')).toBe('rootfs.ext4')
  })
})

describe('pushPackedSparseObject', () => {
  test('uploads a tar.gz the pull side unpacks, then removes the temp file', async () => {
    const src = join(dir, 'rootfs.cow')
    makeDiff(src, 'UPLOADED')
    let key = ''
    let uploaded = ''
    await pushPackedSparseObject(
      {
        putFile: async (k, p) => {
          key = k
          uploaded = join(dir, 'uploaded.tar.gz')
          writeFileSync(uploaded, readFileSync(p))
        },
      },
      'proj/snapshot/rootfs.diff.tar.gz',
      src,
    )
    expect(key).toBe('proj/snapshot/rootfs.diff.tar.gz')
    // The body on the wire is the sparse pack, not a gzip of the device.
    expect(statSync(uploaded).size).toBeLessThan(1024 * 1024)
    const restored = join(dir, 'restored', 'rootfs.cow')
    await unpackSparseFile(uploaded, restored)
    expect(readAt(restored, MARK_AT, 8)).toBe('UPLOADED')
    expect(readAt(restored, SIZE - 4, 4)).toBe('tail')
    expect(allocatedBytes(restored)).toBeLessThan(64 * 1024 * 1024)
    // A leaked .tar.gz next to every VM's CoW store would fill the host's NVMe.
    expect(existsSync(`${src}.push.${process.pid}`) || readdirSync(dirname(src)).some((n) => n.includes('.push.'))).toBe(false)
  }, SLOW)

  test('a failed upload still removes the packed temp artifact', async () => {
    const src = join(dir, 'rootfs.cow')
    makeDiff(src, 'FAILED')
    const err = await pushPackedSparseObject(
      {
        putFile: async () => {
          throw new Error('S3 503')
        },
      },
      'proj/snapshot/rootfs.diff.tar.gz',
      src,
    ).catch((e: Error) => e)
    expect((err as Error).message).toContain('S3 503')
    expect(readdirSync(dirname(src)).some((n) => n.includes('.push.'))).toBe(false)
  }, SLOW)
})

/**
 * AC3: the push must cost the data, not the apparent size. The legacy shape
 * (gzip the whole 16 GiB device) took 39.6 s on staging for this exact file; a
 * sparse-aware pack has to be orders of magnitude inside that, or the codec did
 * not take. The bound is deliberately loose so a loaded CI runner cannot flake
 * it while a regression to whole-device gzip still fails it.
 */
describe('16 GiB sparse diff push cost', () => {
  test('pushes a 16 GiB diff holding 10 MiB in seconds, not minutes', async () => {
    const size = 16 * 1024 * 1024 * 1024
    const rootfsPath = join(dir, 'run', 'fcvm-big', 'rootfs.cow')
    mkdirSync(dirname(rootfsPath), { recursive: true })
    makeDiff(rootfsPath, 'BIGDIFF', size, 100 * 1024 * 1024)
    // ~10 MiB of incompressible data, the real diff's payload: a gzip of the
    // whole device spends its time here too, which is why only skipping the
    // holes can move the needle. A cheap PRNG keeps the bytes from compressing.
    const payload = Buffer.alloc(10 * 1024 * 1024)
    let x = 0x9e3779b9
    for (let i = 0; i < payload.length; i++) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      payload[i] = x & 0xff
    }
    const fd = openSync(rootfsPath, 'r+')
    try {
      writeSync(fd, payload, 0, payload.length, 0)
    } finally {
      closeSync(fd)
    }
    expect(allocatedBytes(rootfsPath)).toBeLessThan(64 * 1024 * 1024)

    const store = slimStore()
    const started = performance.now()
    await store.push(artifacts('pbig', rootfsPath), meta('pbig', rootfsPath))
    const elapsed = performance.now() - started

    const packed = statSync(join(dir, 'durable', config.snapStorePrefix, 'pbig', 'rootfs.diff.tar.gz')).size
    // eslint-disable-next-line no-console
    console.log(`[SHO-594] 16 GiB sparse diff: push ${elapsed.toFixed(0)} ms, artifact ${(packed / 1024 / 1024).toFixed(1)} MiB`)
    // The artifact carries the payload, and not the 16 GiB around it.
    expect(packed).toBeGreaterThan(8 * 1024 * 1024)
    expect(packed).toBeLessThan(20 * 1024 * 1024)
    expect(elapsed).toBeLessThan(5000)
  }, SLOW)
})
