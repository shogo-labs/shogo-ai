// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-594 acceptance (QA): the thin edge of a codec change on a store that
 * already holds artifacts written by the codec it replaces.
 *
 * The dev's own test pins the new codec on an empty store and hydrates a
 * hand-built legacy fixture. What a host actually hits is narrower and nastier:
 * its durable dir (or bucket) already holds `<project>/rootfs.diff.gz` and a
 * `meta.json` that says `codec: gzip`, and the first suspend after the upgrade
 * writes a `rootfs.diff.tar.gz` into the SAME directory. If push and pull ever
 * disagree about which of those two keys is live, the host either hydrates the
 * stale gzip for a `sparse-gzip` meta or skips the project's new snapshot
 * entirely — and both look like "the VM came back empty", hours later, on a
 * different host from the one that wrote it.
 *
 * Also pins AC3's shape: the push must cost the data in the diff, not its
 * apparent size. A 16 GiB diff with nothing in it has to pack to a few KiB of
 * tar headers in well under the 2 s the card allows, which no gzip-of-the-device
 * can do (it reads and compresses all 16 GiB).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import { config } from './config'
import { allocatedBytes } from './disk'
import { createSnapshotStore, type SnapshotMeta } from './snapshot-store'

const GiB = 1024 * 1024 * 1024
const MiB = 1024 * 1024
const net = {
  tap: 'fctap0',
  hostIp: '172.16.0.1',
  guestIp: '172.16.0.2',
  netmask: '255.255.255.252',
  guestMac: '06:00:AC:10:00:02',
  bootIpArg: 'ip=...',
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qa594-rootfs-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A CoW diff of `size` bytes with `payload` written at `at`, everything else a hole. */
function makeDiff(path: string, at: number, payload: Buffer, size: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'w')
  try {
    writeSync(fd, payload, 0, payload.length, at)
  } finally {
    closeSync(fd)
  }
  truncateSync(path, size)
}

function readAt(path: string, pos: number, len: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, pos)
    return buf
  } finally {
    closeSync(fd)
  }
}

/** Deterministic, incompressible: a gzip of the device cannot shrink it either. */
function noise(n: number): Buffer {
  const buf = Buffer.alloc(n)
  let x = 0x9e3779b9
  for (let i = 0; i < n; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    buf[i] = x & 0xff
  }
  return buf
}

function slimStore() {
  return createSnapshotStore({
    ...config,
    snapStore: 'fs',
    snapStoreDir: join(dir, 'durable'),
    snapSlim: true,
  } as any)
}

function artifacts(name: string, rootfs: string) {
  const local = join(dir, 'local')
  mkdirSync(local, { recursive: true })
  const files = { vmstate: join(local, `${name}.vmstate`), mem: join(local, `${name}.mem`), rootfs }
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

/**
 * The durable dir a pre-SHO-594 host leaves behind: the device gzipped whole,
 * under the name that codec derives, and a meta.json that says `gzip`.
 */
function seedLegacyGzipPush(projectId: string, device: Buffer): { rootfsPath: string; durable: string } {
  const rootfsPath = join(dir, 'run', `${projectId}.cow`)
  mkdirSync(dirname(rootfsPath), { recursive: true })
  writeFileSync(rootfsPath, device)
  const durable = join(dir, 'durable', config.snapStorePrefix, projectId)
  mkdirSync(durable, { recursive: true })
  writeFileSync(join(durable, 'vmstate'), `${projectId}-vmstate`)
  writeFileSync(join(durable, 'mem'), `${projectId}-mem`)
  const legacy: SnapshotMeta = {
    ...meta(projectId, rootfsPath),
    rootfsMode: 'diff',
    rootfsCodec: 'gzip',
  }
  writeFileSync(join(durable, 'meta.json'), JSON.stringify(legacy))
  // Byte-for-byte what the old push wrote: `gzip -c` of the device.
  const gz = Bun.spawnSync(['gzip', '-c'], { stdin: device, stdout: 'pipe' })
  writeFileSync(join(durable, 'rootfs.diff.gz'), gz.stdout)
  return { rootfsPath, durable }
}

describe('a store that already holds a pre-change artifact', () => {
  test('a new push over it hydrates the new artifact, and the stale gzip is not consulted', async () => {
    const store = slimStore()
    const device = Buffer.concat([noise(4096), Buffer.from('LEGACYDEVICE')])
    const { rootfsPath, durable } = seedLegacyGzipPush('up1', device)
    expect(existsSync(join(durable, 'rootfs.diff.gz'))).toBe(true)

    // Same durable dir, same project: the first suspend after the upgrade.
    const payload = noise(256 * 1024)
    makeDiff(rootfsPath, 200 * MiB, payload, 512 * MiB)
    await store.push(artifacts('up1', rootfsPath), meta('up1', rootfsPath))

    const head = await store.head('up1')
    expect(head?.rootfsCodec).toBe('sparse-gzip')
    expect(existsSync(join(durable, 'rootfs.diff.tar.gz'))).toBe(true)

    // Wake on another host: nothing local survives.
    rmSync(join(dir, 'run'), { recursive: true, force: true })
    rmSync(join(dir, 'local'), { recursive: true, force: true })

    const pulled = await store.pull('up1', join(dir, 'pulled'), 'id-1')
    expect(pulled?.meta.rootfsCodec).toBe('sparse-gzip')
    // The new artifact, not the gzip of the superseded device that is still sat
    // in the same directory.
    expect(readAt(rootfsPath, 200 * MiB, payload.length).equals(payload)).toBe(true)
    expect(statSync(rootfsPath).size).toBe(512 * MiB)
    expect(allocatedBytes(rootfsPath)).toBeLessThan(64 * MiB)
  })

  test('the pre-change artifact alone still hydrates after the upgrade', async () => {
    const store = slimStore()
    const device = Buffer.concat([noise(64 * 1024), Buffer.from('ONLYLEGACY')])
    const { rootfsPath } = seedLegacyGzipPush('up2', device)

    rmSync(join(dir, 'local'), { recursive: true, force: true })
    const pulled = await store.pull('up2', join(dir, 'pulled'), 'id-1')
    expect(pulled?.meta.rootfsCodec).toBe('gzip')
    expect(readFileSync(rootfsPath).equals(device)).toBe(true)
  })
})

describe('the packed artifact is a one-member tar the pull side can trust', () => {
  test('exactly one entry, named for the device, so a diff push cannot extract a directory', async () => {
    const store = slimStore()
    const rootfsPath = join(dir, 'run', 'fcvm-1', 'rootfs.cow')
    makeDiff(rootfsPath, 300 * MiB, Buffer.from('MEMBERS'), 512 * MiB)
    await store.push(artifacts('t1', rootfsPath), meta('t1', rootfsPath))

    const packed = join(dir, 'durable', config.snapStorePrefix, 't1', 'rootfs.diff.tar.gz')
    const listed = Bun.spawnSync(['tar', '-tzf', packed], { stdout: 'pipe' })
    expect(listed.exitCode).toBe(0)
    const entries = listed.stdout.toString().trim().split('\n').filter(Boolean)
    // unpackSparseFile throws unless the archive holds exactly one file, and the
    // S3 pull would surface that as a failed wake, not a bad restore.
    expect(entries).toEqual([basename(rootfsPath)])
  })
})

describe('AC3: the push costs the data, not the apparent size', () => {
  test('a 16 GiB diff that holds nothing packs to headers, not 16 GiB of zeros', async () => {
    const store = slimStore()
    const size = 16 * GiB
    const rootfsPath = join(dir, 'run', 'fcvm-empty', 'rootfs.cow')
    makeDiff(rootfsPath, size - 64, Buffer.from('EMPTYDIFF'), size)
    expect(allocatedBytes(rootfsPath)).toBeLessThan(1 * MiB)

    const started = performance.now()
    await store.push(artifacts('empty', rootfsPath), meta('empty', rootfsPath))
    const elapsed = performance.now() - started

    const packed = statSync(join(dir, 'durable', config.snapStorePrefix, 'empty', 'rootfs.diff.tar.gz')).size
    // A gzip of the device cannot be this small or this quick: it reads all
    // 16 GiB and writes ~16 MiB of zero-run output (39.6 s on staging).
    expect(packed).toBeLessThan(1 * MiB)
    expect(elapsed).toBeLessThan(2000)
  }, 60_000)

  test('data in the last GiB survives the pack, with the hole before it preserved', async () => {
    const store = slimStore()
    const size = 2 * GiB
    const rootfsPath = join(dir, 'run', 'fcvm-tail', 'rootfs.cow')
    const payload = noise(128 * 1024)
    const at = size - 1 * MiB
    makeDiff(rootfsPath, at, payload, size)
    await store.push(artifacts('tail', rootfsPath), meta('tail', rootfsPath))

    rmSync(join(dir, 'run'), { recursive: true, force: true })
    rmSync(join(dir, 'local'), { recursive: true, force: true })
    await store.pull('tail', join(dir, 'pulled'), 'id-1')

    expect(statSync(rootfsPath).size).toBe(size)
    expect(readAt(rootfsPath, at, payload.length).equals(payload)).toBe(true)
    // The 2 GiB between offset 0 and the tail is still a hole on the new host.
    expect(readAt(rootfsPath, 0, 64).every((b) => b === 0)).toBe(true)
    expect(allocatedBytes(rootfsPath)).toBeLessThan(32 * MiB)
  }, 60_000)
})
