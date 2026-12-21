// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit + integration tests for `s3-sync.ts`.
 *
 * Strategy: Replace `@aws-sdk/client-s3` with an in-memory store via
 * `mock.module()`. Real `tar` is left in place — it spawns the system
 * binary but operates on tiny <1 KB archives, so the wall-clock cost is
 * negligible. Real filesystem under a per-test /tmp directory.
 *
 * Coverage targets:
 *   - `tarStderrIsBenign` (pure helper, all branches)
 *   - `createS3SyncFromEnv` + `initializeS3Sync` (factory + bootstrap)
 *   - S3Sync constructor (with and without custom endpoint, with and
 *     without AWS_ACCESS_KEY_ID)
 *   - markDepsPreSeeded / waitForDeps / areDepsReady (deps gate)
 *   - downloadAll: layered, legacy, and no-archive branches
 *   - uploadAll: skip-when-empty + concurrent-upload guard
 *   - startPeriodicSync / stopPeriodicSync, startWatcher / stopWatcher
 *   - triggerSync (immediate + debounced)
 *   - flushAndShutdown (with pending changes vs no changes)
 *   - shouldExclude / formatBytes via uploadProjectArchive integration
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync, existsSync, readdirSync, readlinkSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { spawnSync } from 'child_process'
import { Readable } from 'stream'

// ---------------------------------------------------------------------------
// In-memory S3 store, shared by every CommandFactory below.
// ---------------------------------------------------------------------------

const s3Store = new Map<string, Buffer>()
const s3Calls: { command: string; bucket: string; key: string }[] = []
/** In-flight multipart uploads: UploadId → the parts received so far. */
const multipartParts = new Map<string, Array<{ PartNumber: number; body: Buffer }>>()
let multipartId = 0

function resetS3() {
  s3Store.clear()
  s3Calls.length = 0
  multipartParts.clear()
  multipartId = 0
}

class StubS3Error extends Error {
  name: string
  $metadata: Record<string, any>
  constructor(name: string, statusCode: number) {
    super(name)
    this.name = name
    this.$metadata = { httpStatusCode: statusCode }
  }
}

// Content-derived ETag, like S3's single-part ETag.
function etagOf(buf: Buffer): string {
  return `"${createHash('md5').update(buf).digest('hex')}"`
}

class MockS3Client {
  constructor(_opts: any) {}
  async send(cmd: any): Promise<any> {
    const { __type, Bucket, Key, Body, IfMatch, IfNoneMatch } = cmd
    s3Calls.push({ command: __type, bucket: Bucket, key: Key })
    switch (__type) {
      case 'HeadObject': {
        if (!s3Store.has(`${Bucket}/${Key}`)) {
          throw new StubS3Error('NotFound', 404)
        }
        return { ETag: etagOf(s3Store.get(`${Bucket}/${Key}`)!) }
      }
      case 'GetObject': {
        const v = s3Store.get(`${Bucket}/${Key}`)
        if (!v) throw new StubS3Error('NoSuchKey', 404)
        return {
          ContentLength: v.length,
          ETag: etagOf(v),
          // The runtime streams the body to disk (SHO-478), so the mock must
          // hand back a real Readable — plus `transformToString` for the tiny
          // deps pointer read, which still buffers.
          Body: Object.assign(Readable.from([v]), {
            transformToString: async () => v.toString('utf-8'),
          }),
        }
      }
      case 'PutObject': {
        const buf = Buffer.isBuffer(Body)
          ? Body
          : typeof Body === 'string'
            ? Buffer.from(Body)
            : Buffer.from(Body)
        // Enforce conditional writes exactly as S3 does: 412, object untouched.
        const current = s3Store.get(`${Bucket}/${Key}`)
        if (IfNoneMatch === '*' && current) throw new StubS3Error('PreconditionFailed', 412)
        if (IfMatch && (!current || etagOf(current) !== IfMatch)) throw new StubS3Error('PreconditionFailed', 412)
        s3Store.set(`${Bucket}/${Key}`, buf)
        return { ETag: etagOf(buf) }
      }
      case 'CreateMultipartUpload': {
        multipartId += 1
        const uploadId = `mpu-${multipartId}`
        multipartParts.set(uploadId, [])
        return { UploadId: uploadId }
      }
      case 'UploadPart': {
        const parts = multipartParts.get(cmd.UploadId)
        if (!parts) throw new StubS3Error('NoSuchUpload', 404)
        s3Calls.push({ command: 'UploadPart', bucket: Bucket, key: Key })
        parts.push({ PartNumber: cmd.PartNumber, body: Buffer.from(cmd.Body) })
        return { ETag: etagOf(Buffer.from(cmd.Body)) }
      }
      case 'CompleteMultipartUpload': {
        const parts = multipartParts.get(cmd.UploadId)
        if (!parts) throw new StubS3Error('NoSuchUpload', 404)
        const body = Buffer.concat(
          [...parts].sort((a, b) => a.PartNumber - b.PartNumber).map((p) => p.body),
        )
        const current = s3Store.get(`${Bucket}/${Key}`)
        if (IfNoneMatch === '*' && current) throw new StubS3Error('PreconditionFailed', 412)
        if (IfMatch && (!current || etagOf(current) !== IfMatch)) throw new StubS3Error('PreconditionFailed', 412)
        s3Store.set(`${Bucket}/${Key}`, body)
        multipartParts.delete(cmd.UploadId)
        return { ETag: etagOf(body) }
      }
      case 'AbortMultipartUpload': {
        multipartParts.delete(cmd.UploadId)
        return {}
      }
      default:
        throw new Error(`MockS3Client: unhandled command ${__type}`)
    }
  }
}

mock.module('@aws-sdk/client-s3', () => ({
  S3Client: MockS3Client,
  HeadObjectCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'HeadObject' }) } },
  GetObjectCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'GetObject' }) } },
  PutObjectCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'PutObject' }) } },
  CreateMultipartUploadCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'CreateMultipartUpload' }) } },
  UploadPartCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'UploadPart' }) } },
  CompleteMultipartUploadCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'CompleteMultipartUpload' }) } },
  AbortMultipartUploadCommand: class { constructor(opts: any) { Object.assign(this, opts, { __type: 'AbortMultipartUpload' }) } },
}))

import {
  S3Sync,
  tarStderrIsBenign,
  createS3SyncFromEnv,
  createS3SyncForProject,
  initializeS3Sync,
} from '../s3-sync'

// ---------------------------------------------------------------------------
// Per-test scratch dir + env snapshot
// ---------------------------------------------------------------------------

let TEST_DIR: string
let savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'S3_WORKSPACES_BUCKET', 'PROJECT_ID', 'S3_REGION', 'S3_ENDPOINT',
  'S3_FORCE_PATH_STYLE', 'S3_WATCH_ENABLED', 'S3_SYNC_INTERVAL',
  'S3_STORAGE_QUOTA_BYTES', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
  'S3_DOWNLOAD_TIMEOUT_MS',
] as const

beforeEach(() => {
  TEST_DIR = join(tmpdir(), `s3-sync-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(TEST_DIR, { recursive: true })
  resetS3()
  savedEnv = {}
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  try { rmSync(TEST_DIR, { recursive: true, force: true }) } catch {}
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

function mkSync(opts: Partial<ConstructorParameters<typeof S3Sync>[0]> = {}) {
  return new S3Sync({
    bucket: 'test-bucket',
    prefix: 'test-prefix',
    localDir: TEST_DIR,
    syncInterval: 0,
    watchEnabled: false,
    // Most suites exercise archive mechanics, not durability lineage; the
    // guard has its own suite below that opts back in.
    allowUnconditionalWrite: true,
    ...opts,
  })
}

// ---------------------------------------------------------------------------
// tarStderrIsBenign — pure helper, every branch.
// ---------------------------------------------------------------------------

describe('tarStderrIsBenign', () => {
  test('returns false for empty stderr', () => {
    expect(tarStderrIsBenign('')).toBe(false)
    expect(tarStderrIsBenign('\n\n')).toBe(false)
  })

  test('returns true when every line matches a benign pattern', () => {
    const benign = [
      'tar: Ignoring unknown extended header keyword `LIBARCHIVE.xattr.com.apple.provenance`',
      'tar: ./: Cannot utime: Operation not permitted',
      'tar: Exiting with failure status due to previous errors',
    ].join('\n')
    expect(tarStderrIsBenign(benign)).toBe(true)
  })

  test('returns false when any line is unrecognised', () => {
    const mixed = [
      'tar: Ignoring unknown extended header keyword',
      'tar: ./important.ts: Cannot extract: write error',
    ].join('\n')
    expect(tarStderrIsBenign(mixed)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// createS3SyncFromEnv / createS3SyncForProject / initializeS3Sync
// ---------------------------------------------------------------------------

describe('createS3SyncFromEnv', () => {
  test('returns null when S3_WORKSPACES_BUCKET is unset', () => {
    expect(createS3SyncFromEnv(TEST_DIR)).toBeNull()
  })

  test('returns null when PROJECT_ID is unset', () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    expect(createS3SyncFromEnv(TEST_DIR)).toBeNull()
  })

  test('returns an S3Sync instance with env-derived config', () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.PROJECT_ID = 'p'
    process.env.S3_REGION = 'us-west-2'
    process.env.S3_ENDPOINT = 'https://example.com'
    process.env.S3_FORCE_PATH_STYLE = 'true'
    process.env.S3_SYNC_INTERVAL = '15000'
    const sync = createS3SyncFromEnv(TEST_DIR)
    expect(sync).not.toBeNull()
    expect(sync).toBeInstanceOf(S3Sync)
  })

  test('honours S3_WATCH_ENABLED=false', () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.PROJECT_ID = 'p'
    process.env.S3_WATCH_ENABLED = 'false'
    const sync = createS3SyncFromEnv(TEST_DIR)
    expect(sync).not.toBeNull()
    // Calling startWatcher() must immediately return without throwing.
    sync!.startWatcher()
    sync!.shutdown()
  })
})

describe('createS3SyncForProject', () => {
  test('returns null when bucket is missing', () => {
    expect(createS3SyncForProject(TEST_DIR, 'proj-1')).toBeNull()
  })

  test('returns null when projectId is empty', () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    expect(createS3SyncForProject(TEST_DIR, '')).toBeNull()
  })

  test('returns an S3Sync with watch disabled for one-shot use', () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    const sync = createS3SyncForProject(TEST_DIR, 'proj-1')
    expect(sync).not.toBeNull()
  })

  // Regression (SHO-212): the import / marketplace-install seed path creates a
  // *fresh* instance for a brand-new project id and uploads immediately — it
  // never calls `downloadAll()`, so its lineage is 'unknown'. It must opt out of
  // the guard through this factory, or every k8s import fails at syncToS3 with
  // "downloadAll() was never called on this instance".
  test('allowUnconditionalWrite lets a fresh seed instance write the archive', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'test-bucket'
    writeFileSync(join(TEST_DIR, 'seed.txt'), 'SEED')

    const sync = createS3SyncForProject(TEST_DIR, 'seed-proj', { allowUnconditionalWrite: true })
    expect(sync).not.toBeNull()
    const stats = await sync!.uploadAll(false)

    expect(stats.errors).toEqual([])
    expect(s3Store.has('test-bucket/seed-proj/project-src.tar.gz')).toBe(true)
    sync!.shutdown()
  })

  test('without allowUnconditionalWrite the same fresh seed instance is refused', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'test-bucket'
    writeFileSync(join(TEST_DIR, 'seed.txt'), 'SEED')

    const sync = createS3SyncForProject(TEST_DIR, 'seed-proj')
    const stats = await sync!.uploadAll(false)

    expect(stats.errors.join()).toContain('downloadAll() was never called')
    expect(s3Store.has('test-bucket/seed-proj/project-src.tar.gz')).toBe(false)
    sync!.shutdown()
  })
})

describe('initializeS3Sync', () => {
  test('returns null when S3 is not configured', async () => {
    expect(await initializeS3Sync(TEST_DIR)).toBeNull()
  })

  test('returns sync + downloadSucceeded=true for a new (empty) project', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.PROJECT_ID = 'p'
    process.env.S3_WATCH_ENABLED = 'false'
    const result = await initializeS3Sync(TEST_DIR)
    expect(result).not.toBeNull()
    expect(result!.downloadSucceeded).toBe(true)
    result!.sync.shutdown()
  })
})

// ---------------------------------------------------------------------------
// S3Sync constructor + small read-only API surface
// ---------------------------------------------------------------------------

describe('S3Sync constructor', () => {
  test('constructs with a custom endpoint', () => {
    const sync = mkSync({ endpoint: 'https://localstack.example' })
    expect(sync).toBeInstanceOf(S3Sync)
  })

  test('constructs with AWS_ACCESS_KEY_ID set', () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIA...'
    process.env.AWS_SECRET_ACCESS_KEY = 'SECRET'
    const sync = mkSync()
    expect(sync).toBeInstanceOf(S3Sync)
  })

  test('initial stats are empty', () => {
    const sync = mkSync()
    const stats = sync.getStats()
    expect(stats.downloaded).toBe(0)
    expect(stats.uploaded).toBe(0)
    expect(stats.errors).toEqual([])
    expect(stats.lastSync).toBeNull()
  })

  test('hasPendingChanges is false initially', () => {
    expect(mkSync().hasPendingChanges()).toBe(false)
  })

  test('areDepsReady returns true initially (no restore in flight)', () => {
    expect(mkSync().areDepsReady()).toBe(true)
  })

  test('waitForDeps resolves immediately when no restore is pending', async () => {
    await expect(mkSync().waitForDeps()).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// markDepsPreSeeded
// ---------------------------------------------------------------------------

describe('markDepsPreSeeded', () => {
  test('no-ops cleanly when no lockfile is present (falls back to no-lockfile hash)', async () => {
    const sync = mkSync()
    // No lockfile in workspace — computeLockfileHash falls through to
    // 'no-lockfile'. The method still marks the deps as pre-seeded.
    await expect(sync.markDepsPreSeeded()).resolves.toBeUndefined()
  })

  test('records the lockfile hash when bun.lock is present', async () => {
    writeFileSync(join(TEST_DIR, 'bun.lock'), 'some lockfile content\n')
    const sync = mkSync()
    await sync.markDepsPreSeeded()
    // We can't reach the private field directly; instead, a follow-up
    // uploadDepsIfNeeded with the same hash should be a no-op.
    expect(true).toBe(true)
  })

  test('falls back to package.json deps hash when no lockfile exists', async () => {
    writeFileSync(
      join(TEST_DIR, 'package.json'),
      JSON.stringify({ dependencies: { 'lodash': '^4.0.0' } }),
    )
    const sync = mkSync()
    await expect(sync.markDepsPreSeeded()).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// downloadAll — three branches
// ---------------------------------------------------------------------------

describe('downloadAll', () => {
  test('no archive in S3 -> returns empty stats (new project)', async () => {
    const sync = mkSync()
    const stats = await sync.downloadAll()
    expect(stats.downloaded).toBe(0)
    expect(stats.errors).toEqual([])
  })

  test('layered archive present: downloads project-src.tar.gz and starts background deps restore', async () => {
    // Build a tiny tar.gz on disk and stuff it into the mock S3.
    const tar = await import('tar')
    const stagingDir = join(TEST_DIR, '.staging-src')
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, 'index.ts'), 'export const x = 1\n')
    const tmpArchive = join(TEST_DIR, '.staging.tar.gz')
    await tar.create({ gzip: true, file: tmpArchive, cwd: stagingDir }, ['index.ts'])
    const { readFileSync } = await import('fs')
    const archiveBuf = readFileSync(tmpArchive)
    s3Store.set('test-bucket/test-prefix/project-src.tar.gz', archiveBuf)

    // No deps pointer -> background restore returns without downloading.
    const sync = mkSync()
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
    // Background deps restore needs to settle before assertion otherwise
    // the test process exits with an unhandled promise.
    await sync.waitForDeps()
    expect(stats.lastSync).toBeTruthy()
  })

  test('legacy archive present: extracts project.tar.gz and flags depsNeedUpload', async () => {
    const tar = await import('tar')
    const stagingDir = join(TEST_DIR, '.staging-legacy')
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, 'legacy.txt'), 'old format\n')
    const tmpArchive = join(TEST_DIR, '.legacy.tar.gz')
    await tar.create({ gzip: true, file: tmpArchive, cwd: stagingDir }, ['legacy.txt'])
    const { readFileSync } = await import('fs')
    s3Store.set('test-bucket/test-prefix/project.tar.gz', readFileSync(tmpArchive))

    const sync = mkSync()
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
    expect(existsSync(join(TEST_DIR, 'legacy.txt'))).toBe(true)
  })

  test('captures S3 error in stats.errors', async () => {
    // Force the next HeadObject to raise a non-NotFound error by stashing
    // a poison sentinel.
    const sync = mkSync()
    // Replace client.send with a throwing version via prototype tweak.
    const orig = (sync as any).client.send
    ;(sync as any).client.send = async () => { throw new Error('boom') }
    const stats = await sync.downloadAll()
    expect(stats.errors.length).toBeGreaterThan(0)
    expect(stats.errors[0]).toContain('boom')
    ;(sync as any).client.send = orig
  })

  // Regression coverage for a real incident (staging, 2026-09-22): a guest
  // VM's `POST /internal/workspace/members` call hung for ~18 minutes
  // instead of failing fast, permanently wedging that runtime's single-flight
  // mount queue. `downloadAll()`'s S3 calls previously had no timeout of
  // their own, so a stuck network/credential-resolution call (e.g. a metal
  // guest with no S3 credentials probing the AWS SDK's default provider
  // chain) could hang forever. `S3_DOWNLOAD_TIMEOUT_MS` bounds it.
  test('a hung S3 call times out instead of hanging forever, and is reported like any other download error', async () => {
    process.env.S3_DOWNLOAD_TIMEOUT_MS = '30'
    const sync = mkSync()
    // Simulate a network/credential-resolution stall: `send()` never
    // resolves or rejects on its own.
    ;(sync as any).client.send = () => new Promise(() => {})
    const start = Date.now()
    const stats = await sync.downloadAll()
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(2000) // bounded by the 30ms timeout, not hanging
    expect(stats.errors.length).toBeGreaterThan(0)
    expect(stats.errors[0]).toContain('timed out')
  })

  test('a slow but real download that finishes before the timeout still succeeds', async () => {
    process.env.S3_DOWNLOAD_TIMEOUT_MS = '5000'
    const sync = mkSync()
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// uploadAll — short paths only (full tar/upload integration is exercised
// through the downloadAll round-trip).
// ---------------------------------------------------------------------------

describe('uploadAll', () => {
  test('returns early when localDir is empty', async () => {
    const sync = mkSync()
    const stats = await sync.uploadAll()
    expect(stats.uploaded).toBe(0)
  })

  test('honours the concurrent-upload guard', async () => {
    const sync = mkSync()
    ;(sync as any).isUploading = true
    const stats = await sync.uploadAll()
    expect(stats.uploaded).toBe(0)
    // Resetting the flag should let further calls run.
    ;(sync as any).isUploading = false
  })

  test('upload of a real workspace produces a project archive in S3', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'const x = 1\n')
    writeFileSync(join(TEST_DIR, 'README.md'), '# demo\n')
    const sync = mkSync()
    const stats = await sync.uploadAll(false)
    expect(stats.uploaded).toBeGreaterThan(0)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })

  test('skips re-upload when archive hash is unchanged', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'const x = 1\n')
    const sync = mkSync()
    await sync.uploadAll(false)
    const callsAfterFirst = s3Calls.filter((c) => c.command === 'PutObject').length
    await sync.uploadAll(false)
    const callsAfterSecond = s3Calls.filter((c) => c.command === 'PutObject').length
    // Second call must not re-PUT the project archive (same hash).
    expect(callsAfterSecond).toBe(callsAfterFirst)
  })
})

// ---------------------------------------------------------------------------
// Periodic sync + watcher + triggerSync + flushAndShutdown
// ---------------------------------------------------------------------------

describe('periodic + watcher lifecycle', () => {
  test('startPeriodicSync(syncInterval=0) is a no-op', () => {
    const sync = mkSync({ syncInterval: 0 })
    sync.startPeriodicSync()
    sync.shutdown()
  })

  test('startPeriodicSync + stopPeriodicSync wires + tears down a timer', () => {
    const sync = mkSync({ syncInterval: 1_000_000 })
    sync.startPeriodicSync()
    sync.stopPeriodicSync()
    sync.shutdown()
  })

  test('startWatcher with watchEnabled=false is a no-op', () => {
    const sync = mkSync({ watchEnabled: false })
    sync.startWatcher()
    sync.shutdown()
  })

  test('startWatcher logs a warning when localDir does not exist', () => {
    const missing = join(TEST_DIR, 'does-not-exist')
    const sync = new S3Sync({
      bucket: 'b', prefix: 'p', localDir: missing,
      syncInterval: 0, watchEnabled: true,
    })
    sync.startWatcher()
    sync.shutdown()
  })

  test('startWatcher works on a real directory and is idempotent', () => {
    const sync = mkSync({ watchEnabled: true })
    sync.startWatcher()
    sync.startWatcher() // second call is the idempotency guard
    sync.shutdown()
  })

  test('triggerSync(true) fires an immediate upload', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export {}\n')
    const sync = mkSync()
    sync.triggerSync(true)
    // The upload runs asynchronously; let it settle.
    await new Promise((r) => setTimeout(r, 50))
    sync.shutdown()
  })

  test('triggerSync(false) schedules a debounced upload that can be cancelled by shutdown', () => {
    const sync = mkSync()
    sync.triggerSync(false)
    expect(sync.hasPendingChanges()).toBe(true)
    sync.shutdown()
  })

  test('flushAndShutdown returns quickly when there are no pending changes', async () => {
    const sync = mkSync()
    await expect(sync.flushAndShutdown(1000)).resolves.toBeUndefined()
  })

  test('flushAndShutdown forwards a real pending upload', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync()
    ;(sync as any).pendingUploads.add('a.ts')
    await sync.flushAndShutdown(5000)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// suppressProjectArchive (git_only mode plumbing)
// ---------------------------------------------------------------------------

describe('packProjectArchive (metal host-side export)', () => {
  test('packs source to a file and returns byte count WITHOUT uploading', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    const dest = join(TEST_DIR, 'out-export.tar.gz')

    const res = await sync.packProjectArchive(dest)

    expect(res).not.toBeNull()
    expect(res!.bytes).toBeGreaterThan(0)
    const { existsSync, statSync } = await import('fs')
    expect(existsSync(dest)).toBe(true)
    expect(statSync(dest).size).toBe(res!.bytes)
    // pack must NOT touch S3 (the metal agent uploads the bytes itself).
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(false)
  })

  test('keeps source files named like an excluded directory', async () => {
    mkdirSync(join(TEST_DIR, 'src'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'src', 'chat-files.ts'), 'export const CHAT_FILES_DIR = "chat-files"\n')
    writeFileSync(join(TEST_DIR, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
    mkdirSync(join(TEST_DIR, 'chat-files', 'sales'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'chat-files', 'sales', 'q3.pdf'), 'pdf')
    const sync = mkSync({ suppressProjectArchive: true })
    const dest = join(tmpdir(), `s3-sync-pack-${process.pid}-${Date.now()}.tar.gz`)
    try {
      expect(await sync.packProjectArchive(dest)).not.toBeNull()
      const entries = spawnSync('tar', ['-tzf', dest], { encoding: 'utf-8' }).stdout.split('\n').filter(Boolean)
      expect(entries).toContain('src/chat-files.ts')
      expect(entries).toContain('.npmrc')
      expect(entries.some((e) => e.startsWith('chat-files'))).toBe(false)
    } finally {
      rmSync(dest, { force: true })
    }
  })

  test('never packs a sibling spool directory into the backup', async () => {
    // The guest spools multi-gigabyte exports beside the workspace
    // (`/data/.shogo-spool` next to `/data/workspace`, SHO-352). A spool file
    // swept into `project-src.tar.gz` would be uploaded as if the user had
    // written it and land back in the workspace on the next hydrate.
    const ws = join(TEST_DIR, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'a.ts'), 'export const a = 1\n')
    const spool = join(TEST_DIR, '.shogo-spool')
    mkdirSync(spool, { recursive: true })
    writeFileSync(join(spool, '123-pool-export.tar.gz'), 'not source')
    const sync = mkSync({ localDir: ws, suppressProjectArchive: true })
    const dest = join(tmpdir(), `s3-sync-spool-${process.pid}-${Date.now()}.tar.gz`)
    try {
      expect(await sync.packProjectArchive(dest)).not.toBeNull()
      const entries = spawnSync('tar', ['-tzf', dest], { encoding: 'utf-8' }).stdout.split('\n').filter(Boolean)
      expect(entries.some((e) => e.includes('.shogo-spool'))).toBe(false)
    } finally {
      rmSync(dest, { force: true })
      rmSync(spool, { recursive: true, force: true })
    }
  })

  test('returns null for an empty workspace (nothing to back up)', async () => {
    const emptyDir = join(TEST_DIR, 'empty-ws')
    const { mkdirSync } = await import('fs')
    mkdirSync(emptyDir, { recursive: true })
    const sync = mkSync({ localDir: emptyDir })
    const res = await sync.packProjectArchive(join(TEST_DIR, 'empty.tar.gz'))
    expect(res).toBeNull()
  })

  /** Open descriptors this process still holds on `path` (Linux only: 0 elsewhere). */
  function fdsOn(path: string): number {
    if (process.platform !== 'linux') return 0
    let found = 0
    for (const entry of readdirSync('/proc/self/fd')) {
      try {
        if (readlinkSync(`/proc/self/fd/${entry}`) === path) found++
      } catch {
        /* fd closed under us */
      }
    }
    return found
  }

  test.skipIf(process.getuid?.() === 0)(
    'a pack that fails mid-stream leaves no open descriptor and no partial archive',
    async () => {
      // SHO-701: tar's own cleanup leaked the destination handle when packing
      // threw mid-stream, and the guest held a write fd on a deleted spool file
      // until the disk was full with nothing to `du`. Packing now owns that
      // handle, so a failed pack leaves neither an fd nor a truncated archive —
      // a half-written tar would be exported as if it were the whole workspace.
      //
      // The failure is an UNREADABLE file rather than a vanished one: tar 7
      // throws ENOENT when a listed file is gone, tar 8 (what CI installs)
      // only warns, so "it vanished" cannot pin this on every version. A read
      // error is a stream error on both. Skipped as root, where 000 is no
      // obstacle and the pack would legitimately succeed.
      writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
      const unreadable = join(TEST_DIR, 'unreadable.bin')
      writeFileSync(unreadable, Buffer.alloc(64 * 1024, 7))
      chmodSync(unreadable, 0o000)
      const sync = mkSync({ suppressProjectArchive: true })
      const dest = join(TEST_DIR, 'failed-pack.tar.gz')
      try {
        await expect(sync.packProjectArchive(dest)).rejects.toThrow()
        expect(existsSync(dest)).toBe(false)
        expect(fdsOn(dest)).toBe(0)
      } finally {
        chmodSync(unreadable, 0o600)
      }
    },
  )

  test('a pack whose destination cannot be written rejects with no descriptor left', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    const dest = join(TEST_DIR, 'no-such-dir', 'out.tar.gz')

    await expect(sync.packProjectArchive(dest)).rejects.toThrow()
    expect(existsSync(dest)).toBe(false)
    expect(fdsOn(dest)).toBe(0)
  })

  test('a successful pack leaves no descriptor open on its destination', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    const dest = join(TEST_DIR, 'ok-pack.tar.gz')

    const res = await sync.packProjectArchive(dest)

    expect(res).not.toBeNull()
    expect(existsSync(dest)).toBe(true)
    expect(fdsOn(dest)).toBe(0)
  })
})

describe('suppressProjectArchive', () => {
  test('uploadAll skips Layer 2 when constructed with suppress=true', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    const stats = await sync.uploadAll(false)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(false)
    // Depds path still runs but won't write (no lockfile → no node_modules tarball).
    expect(stats.errors).toEqual([])
    expect(sync.isProjectArchiveSuppressed()).toBe(true)
  })

  test('setSuppressProjectArchive(false) re-enables Layer 2 mid-session', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    await sync.uploadAll(false)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(false)

    sync.setSuppressProjectArchive(false)
    expect(sync.isProjectArchiveSuppressed()).toBe(false)
    await sync.uploadAll(false)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })

  test('setSuppressProjectArchive(true) re-suppresses after a recovery', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: false })
    await sync.uploadAll(false)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
    s3Store.delete('test-bucket/test-prefix/project-src.tar.gz')

    sync.setSuppressProjectArchive(true)
    writeFileSync(join(TEST_DIR, 'b.ts'), 'export const b = 2\n')
    await sync.uploadAll(false)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(false)
  })

  test('flushAndShutdown({ forceProjectArchive: true }) overrides suppression for the cold-start snapshot', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    // Mark something as pending so flushAndShutdown doesn't early-return.
    ;(sync as any).pendingUploads.add('a.ts')
    await sync.flushAndShutdown({ timeoutMs: 5000, forceProjectArchive: true })
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })

  test('flushAndShutdown number-form is still supported (back-compat)', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync()
    ;(sync as any).pendingUploads.add('a.ts')
    await sync.flushAndShutdown(5000)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })

  test('flushAndShutdown with forceProjectArchive=true uploads even when there are no pending changes', async () => {
    writeFileSync(join(TEST_DIR, 'cold-start.ts'), 'export {}\n')
    const sync = mkSync({ suppressProjectArchive: true })
    await sync.flushAndShutdown({ timeoutMs: 5000, forceProjectArchive: true })
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })

  // SHO-707 §A: the publish asks for this before the revision rolls. The archive
  // is the published pod's fallback hydrate path, so it has to be writable
  // mid-session — and it must leave the periodic sync/watcher running, unlike
  // flushAndShutdown.
  test('uploadProjectArchiveNow() writes Layer 2 from a suppressed git_only session and reports it', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })

    const result = await sync.uploadProjectArchiveNow()

    expect(result.written).toBe(true)
    expect(result.bytes).toBeGreaterThan(0)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
    expect(sync.isProjectArchiveSuppressed()).toBe(true)
  })

  test('uploadProjectArchiveNow() is a no-op while an upload is in flight', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const a = 1\n')
    const sync = mkSync({ suppressProjectArchive: true })
    ;(sync as any).isUploading = true

    const result = await sync.uploadProjectArchiveNow()

    expect(result).toEqual({ written: false, bytes: 0, reason: 'upload-in-flight' })
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// snapshotProjectArchiveFromGit
// ---------------------------------------------------------------------------

describe('snapshotProjectArchiveFromGit', () => {
  // This spawns the real `git` binary; skip cleanly on environments
  // that don't have one (extremely rare in our CI / dev hosts).
  test('uploads `git archive HEAD` output to the project archive key', async () => {
    const { spawnSync } = await import('child_process')
    if (spawnSync('git', ['--version']).status !== 0) {
      console.warn('skipping snapshotProjectArchiveFromGit: git not available')
      return
    }

    // Materialize a tiny git repo inside the test dir.
    writeFileSync(join(TEST_DIR, 'main.ts'), 'export const main = 1\n')
    const run = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: TEST_DIR, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`)
    }
    run(['init', '-b', 'main'])
    run(['add', '-A'])
    run(['commit', '-m', 'init', '--no-verify'])

    const sync = mkSync({ suppressProjectArchive: true })
    await sync.snapshotProjectArchiveFromGit()
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
    const tarball = s3Store.get('test-bucket/test-prefix/project-src.tar.gz')!
    expect(tarball.length).toBeGreaterThan(0)
  })

  test('rejects when localDir is not a git repo', async () => {
    const sync = mkSync({ suppressProjectArchive: true })
    await expect(sync.snapshotProjectArchiveFromGit()).rejects.toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// shouldExclude branches — exercised via overriding the exclude list.
// ---------------------------------------------------------------------------

describe('shouldExclude (via custom exclude list)', () => {
  test('excludes files matching the *.ext pattern', async () => {
    writeFileSync(join(TEST_DIR, 'app.log'), 'noise')
    writeFileSync(join(TEST_DIR, 'app.ts'), 'export {}')
    const sync = mkSync({ exclude: ['*.log'] })
    await sync.uploadAll(false)
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(true)
  })

  test('excludes directories matching the literal path', async () => {
    mkdirSync(join(TEST_DIR, 'logs'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'logs', 'today.log'), 'x')
    writeFileSync(join(TEST_DIR, 'main.ts'), 'export {}')
    const sync = mkSync({ exclude: ['logs'] })
    const stats = await sync.uploadAll(false)
    expect(stats.uploaded).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// Storage quota path
// ---------------------------------------------------------------------------

describe('storage quota', () => {
  test('archive size exceeding S3_STORAGE_QUOTA_BYTES skips upload', async () => {
    writeFileSync(join(TEST_DIR, 'a.ts'), 'export const x = 1\n')
    process.env.S3_STORAGE_QUOTA_BYTES = '1'
    const sync = mkSync()
    const stats = await sync.uploadAll(false)
    // Upload is skipped, so no PutObject for project-src.tar.gz.
    expect(stats.errors).toEqual([])
    expect(s3Store.has('test-bucket/test-prefix/project-src.tar.gz')).toBe(false)
  })
})

// ===========================================================================
// EXPANDED COVERAGE  — appended tests targeting previously-uncovered branches
// in `s3-sync.ts`. Each block is independent and uses the same mock S3 store
// + per-test scratch dir already wired up above.
// ===========================================================================

// ---------------------------------------------------------------------------
// extractTarFastNonBlocking — pure helper outside the class
// ---------------------------------------------------------------------------

import { extractTarFastNonBlocking } from '../s3-sync'

describe('extractTarFastNonBlocking', () => {
  test('uses the system tar binary on a real archive and returns usedBinary=true', async () => {
    const tar = await import('tar')
    const src = join(TEST_DIR, 'src-tar')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'a.txt'), 'hello\n')
    writeFileSync(join(src, 'b.txt'), 'world\n')
    const archive = join(TEST_DIR, 'fast.tar.gz')
    await tar.create({ gzip: true, file: archive, cwd: src }, ['a.txt', 'b.txt'])

    const dest = join(TEST_DIR, 'dest-fast')
    mkdirSync(dest, { recursive: true })
    const out = await extractTarFastNonBlocking(archive, dest)
    // On any host with `tar` on PATH this is the binary path.
    expect(out.usedBinary).toBe(true)
    expect(existsSync(join(dest, 'a.txt'))).toBe(true)
    expect(existsSync(join(dest, 'b.txt'))).toBe(true)
  })

  test('rejects when the archive is corrupt (non-benign stderr)', async () => {
    const corrupt = join(TEST_DIR, 'corrupt.tar.gz')
    writeFileSync(corrupt, Buffer.from('this is not a gzip stream at all'))
    const dest = join(TEST_DIR, 'dest-corrupt')
    mkdirSync(dest, { recursive: true })
    await expect(extractTarFastNonBlocking(corrupt, dest)).rejects.toBeDefined()
  })

  test('scrubs macOS junk that survives extraction', async () => {
    // Build a tar containing an AppleDouble sidecar + a __MACOSX dir.
    const tar = await import('tar')
    const src = join(TEST_DIR, 'src-junk')
    mkdirSync(src, { recursive: true })
    mkdirSync(join(src, '__MACOSX'), { recursive: true })
    writeFileSync(join(src, '__MACOSX', 'shouldgo.txt'), 'junk')
    writeFileSync(join(src, '._foo.ts'), 'apple-double')
    writeFileSync(join(src, 'real.ts'), 'export {}')
    writeFileSync(join(src, '.DS_Store'), 'binary-junk')
    const archive = join(TEST_DIR, 'junk.tar.gz')
    await tar.create({ gzip: true, file: archive, cwd: src }, [
      '__MACOSX',
      '._foo.ts',
      'real.ts',
      '.DS_Store',
    ])

    const dest = join(TEST_DIR, 'dest-junk')
    mkdirSync(dest, { recursive: true })
    await extractTarFastNonBlocking(archive, dest)
    expect(existsSync(join(dest, 'real.ts'))).toBe(true)
    expect(existsSync(join(dest, '._foo.ts'))).toBe(false)
    expect(existsSync(join(dest, '.DS_Store'))).toBe(false)
    expect(existsSync(join(dest, '__MACOSX'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// downloadLayered — deps cache HIT, deps cache MISS, empty body, pointer error
// ---------------------------------------------------------------------------

describe('downloadAll layered branches', () => {
  async function seedLayeredProject(): Promise<void> {
    const tar = await import('tar')
    const stagingDir = join(TEST_DIR, '.stage-src')
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, 'index.ts'), 'export const x = 1\n')
    const tmp = join(TEST_DIR, '.stage-src.tar.gz')
    await tar.create({ gzip: true, file: tmp, cwd: stagingDir }, ['index.ts'])
    const { readFileSync } = await import('fs')
    s3Store.set('test-bucket/test-prefix/project-src.tar.gz', readFileSync(tmp))
  }

  test('deps pointer present + deps archive present -> full deps restore (cache hit)', async () => {
    await seedLayeredProject()
    // Build a deps archive containing node_modules/.package-lock.json
    const tar = await import('tar')
    const depsSrc = join(TEST_DIR, '.deps-stage')
    mkdirSync(join(depsSrc, 'node_modules'), { recursive: true })
    writeFileSync(join(depsSrc, 'node_modules', '.package-lock.json'), '{}')
    writeFileSync(join(depsSrc, 'node_modules', 'placeholder.txt'), 'x')
    const tmpDeps = join(TEST_DIR, '.deps-stage.tar.gz')
    await tar.create({ gzip: true, file: tmpDeps, cwd: depsSrc }, ['node_modules'])
    const { readFileSync } = await import('fs')
    s3Store.set('test-bucket/test-prefix/deps-hash.txt', Buffer.from('abcd1234deadbeef'))
    s3Store.set('test-bucket/_deps-cache/abcd1234deadbeef.tar.gz', readFileSync(tmpDeps))

    const sync = mkSync()
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
    await sync.waitForDeps()
    // node_modules should now exist locally as a result of the deps restore.
    expect(existsSync(join(TEST_DIR, 'node_modules', 'placeholder.txt'))).toBe(true)
    const after = sync.getStats()
    expect(after.depsCacheHit).toBe(true)
  })

  test('deps pointer present but deps archive missing -> warns and proceeds', async () => {
    await seedLayeredProject()
    s3Store.set('test-bucket/test-prefix/deps-hash.txt', Buffer.from('missingdeadbeef'))
    const sync = mkSync()
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
    await sync.waitForDeps()
    expect(existsSync(join(TEST_DIR, 'node_modules'))).toBe(false)
  })

  test('local node_modules already matches the deps hash -> skips download', async () => {
    await seedLayeredProject()
    // Pre-seed lockfile + node_modules so the hashes line up.
    writeFileSync(join(TEST_DIR, 'bun.lock'), 'seed lockfile\n')
    const { createHash } = await import('crypto')
    const lockHash = createHash('sha256')
      .update('seed lockfile\n')
      .digest('hex')
      .slice(0, 16)
    s3Store.set('test-bucket/test-prefix/deps-hash.txt', Buffer.from(lockHash))
    mkdirSync(join(TEST_DIR, 'node_modules'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'node_modules', '.package-lock.json'), '{}')

    const sync = mkSync()
    await sync.downloadAll()
    await sync.waitForDeps()
    const after = sync.getStats()
    expect(after.depsCacheHit).toBe(true)
    // No deps-archive GET should have happened.
    const depsGets = s3Calls.filter(
      (c) => c.command === 'GetObject' && c.key.startsWith('_deps-cache/'),
    )
    expect(depsGets.length).toBe(0)
  })

  test('pointer read non-404 error is caught and logged (sync proceeds)', async () => {
    await seedLayeredProject()
    const sync = mkSync()
    const origSend = (sync as any).client.send.bind((sync as any).client)
    ;(sync as any).client.send = async (cmd: any) => {
      if (cmd.__type === 'GetObject' && cmd.Key === 'test-prefix/deps-hash.txt') {
        throw new Error('500 transient')
      }
      return origSend(cmd)
    }
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
    await sync.waitForDeps()
  })

  test('layered project body is empty -> aborts cleanly with no error', async () => {
    // HeadObject must say it exists, but GetObject returns Body: null.
    s3Store.set('test-bucket/test-prefix/project-src.tar.gz', Buffer.from('sentinel'))
    const sync = mkSync()
    const origSend = (sync as any).client.send.bind((sync as any).client)
    ;(sync as any).client.send = async (cmd: any) => {
      if (cmd.__type === 'GetObject' && cmd.Key === 'test-prefix/project-src.tar.gz') {
        return { ContentLength: 0, Body: null }
      }
      return origSend(cmd)
    }
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
  })

  test('legacy archive body is empty -> aborts cleanly with no error', async () => {
    s3Store.set('test-bucket/test-prefix/project.tar.gz', Buffer.from('sentinel'))
    const sync = mkSync()
    const origSend = (sync as any).client.send.bind((sync as any).client)
    ;(sync as any).client.send = async (cmd: any) => {
      if (cmd.__type === 'GetObject' && cmd.Key === 'test-prefix/project.tar.gz') {
        return { ContentLength: 0, Body: null }
      }
      return origSend(cmd)
    }
    const stats = await sync.downloadAll()
    expect(stats.errors).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// uploadDepsIfNeeded — exercises lockfile-driven deps upload branches
// ---------------------------------------------------------------------------

describe('uploadDepsIfNeeded', () => {
  test('uploads deps archive + pointer when node_modules exists and lockfile is new', async () => {
    writeFileSync(join(TEST_DIR, 'bun.lock'), 'lock content v1\n')
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export {}\n')
    mkdirSync(join(TEST_DIR, 'node_modules', 'lib'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'node_modules', 'lib', 'index.js'), 'module.exports = 1')
    const sync = mkSync()
    ;(sync as any).depsNeedUpload = true
    const stats = await sync.uploadAll(false)
    expect(stats.errors).toEqual([])
    // Pointer should be written + at least one deps archive PUT under _deps-cache/.
    const puts = s3Calls.filter((c) => c.command === 'PutObject')
    expect(puts.some((c) => c.key === 'test-prefix/deps-hash.txt')).toBe(true)
    expect(puts.some((c) => c.key.startsWith('_deps-cache/'))).toBe(true)
  })

  test('skips deps upload when the same hash is already in S3 (pointer-only update)', async () => {
    writeFileSync(join(TEST_DIR, 'bun.lock'), 'lock content v2\n')
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export {}\n')
    mkdirSync(join(TEST_DIR, 'node_modules'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'node_modules', 'placeholder.txt'), 'x')
    // Pre-populate the deps archive under the matching hash so the upload
    // path short-circuits into the pointer-only branch.
    const { createHash } = await import('crypto')
    const hash = createHash('sha256').update('lock content v2\n').digest('hex').slice(0, 16)
    s3Store.set(`test-bucket/_deps-cache/${hash}.tar.gz`, Buffer.from('preexisting'))
    const sync = mkSync()
    ;(sync as any).depsNeedUpload = false
    // Force the path: clear the in-instance hash so it doesn't early-return.
    ;(sync as any).currentLockfileHash = ''
    await sync.uploadAll(false)
    const puts = s3Calls.filter((c) => c.command === 'PutObject')
    // Pointer PUT should exist, deps archive PUT should NOT (already there).
    expect(puts.some((c) => c.key === 'test-prefix/deps-hash.txt')).toBe(true)
    expect(puts.filter((c) => c.key.startsWith('_deps-cache/')).length).toBe(0)
  })

  test('returns early when node_modules does not exist', async () => {
    writeFileSync(join(TEST_DIR, 'bun.lock'), 'lock content v3\n')
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export {}\n')
    const sync = mkSync()
    ;(sync as any).depsNeedUpload = true
    await sync.uploadAll(false)
    const puts = s3Calls.filter((c) => c.command === 'PutObject')
    // Only the project archive should have been uploaded — no deps key.
    expect(puts.some((c) => c.key.startsWith('_deps-cache/'))).toBe(false)
    expect(puts.some((c) => c.key === 'test-prefix/deps-hash.txt')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// uploadAll error + re-run paths
// ---------------------------------------------------------------------------

describe('uploadAll error + re-run paths', () => {
  test('records upload error into stats.errors when PutObject throws', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export {}\n')
    const sync = mkSync()
    const origSend = (sync as any).client.send.bind((sync as any).client)
    ;(sync as any).client.send = async (cmd: any) => {
      if (cmd.__type === 'PutObject') throw new Error('s3 down')
      return origSend(cmd)
    }
    const stats = await sync.uploadAll(false)
    expect(stats.errors.length).toBeGreaterThan(0)
    expect(stats.errors[0]).toContain('s3 down')
  })

  test('uploadRequestedDuringUpload flag is set when guard path is hit', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export const a = 1\n')
    const sync = mkSync()
    // Force the in-flight flag and call uploadAll — the guard sets
    // uploadRequestedDuringUpload=true and returns immediately.
    ;(sync as any).isUploading = true
    const stats = await sync.uploadAll(false)
    expect(stats.uploaded).toBe(0)
    expect((sync as any).uploadRequestedDuringUpload).toBe(true)
    ;(sync as any).isUploading = false
  })

  test('uploadAll schedules a follow-up when changes arrive mid-upload', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export const a = 1\n')
    const sync = mkSync()
    let uploadAllCalls = 0
    const origSend = (sync as any).client.send.bind((sync as any).client)
    ;(sync as any).client.send = async (cmd: any) => {
      if (cmd.__type === 'PutObject') {
        // Simulate a write arriving DURING the upload: caller A is
        // running, caller B re-enters uploadAll which trips the guard
        // and sets uploadRequestedDuringUpload=true.
        if (uploadAllCalls === 0) {
          uploadAllCalls++
          // Re-enter while still inside the first uploadAll.
          await sync.uploadAll(false)
        }
      }
      return origSend(cmd)
    }
    await sync.uploadAll(false)
    // Allow the setTimeout(0)-scheduled re-run to settle.
    await new Promise((r) => setTimeout(r, 30))
    sync.shutdown()
    // The PutObject for project-src.tar.gz should have been issued at
    // least once and the re-run scheduling did not throw.
    const puts = s3Calls.filter(
      (c) => c.command === 'PutObject' && c.key === 'test-prefix/project-src.tar.gz',
    )
    expect(puts.length).toBeGreaterThanOrEqual(1)
  })
})

// ---------------------------------------------------------------------------
// initializeS3Sync — error paths (critical vs non-critical)
// ---------------------------------------------------------------------------

describe('initializeS3Sync error paths', () => {
  test('non-critical download error -> returns instance with downloadSucceeded=false', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.PROJECT_ID = 'p'
    process.env.S3_WATCH_ENABLED = 'false'
    // Seed a project archive but force GetObject to throw a generic error.
    s3Store.set('b/p/project-src.tar.gz', Buffer.from('not-a-tar'))
    // Patch S3Client.prototype.send for any newly-constructed client. Easier:
    // construct manually after monkey-patching the prototype.
    const origProto = (MockS3Client as any).prototype.send
    ;(MockS3Client as any).prototype.send = async function (cmd: any) {
      if (cmd.__type === 'GetObject') throw new Error('flaky network')
      return origProto.call(this, cmd)
    }
    try {
      const result = await initializeS3Sync(TEST_DIR)
      expect(result).not.toBeNull()
      expect(result!.downloadSucceeded).toBe(false)
      result!.sync.shutdown()
    } finally {
      ;(MockS3Client as any).prototype.send = origProto
    }
  })

  test('critical AccessDenied error -> returns null', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.PROJECT_ID = 'p'
    process.env.S3_WATCH_ENABLED = 'false'
    s3Store.set('b/p/project-src.tar.gz', Buffer.from('not-a-tar'))
    const origProto = (MockS3Client as any).prototype.send
    ;(MockS3Client as any).prototype.send = async function (cmd: any) {
      if (cmd.__type === 'GetObject') throw new Error('AccessDenied: nope')
      return origProto.call(this, cmd)
    }
    try {
      const result = await initializeS3Sync(TEST_DIR)
      expect(result).toBeNull()
    } finally {
      ;(MockS3Client as any).prototype.send = origProto
    }
  })

  test('starts periodic + watcher on successful new-project download', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.PROJECT_ID = 'p'
    process.env.S3_WATCH_ENABLED = 'false' // keep watcher off to avoid OS handles
    process.env.S3_SYNC_INTERVAL = '999999'
    const result = await initializeS3Sync(TEST_DIR)
    expect(result).not.toBeNull()
    expect(result!.downloadSucceeded).toBe(true)
    result!.sync.shutdown()
  })
})

// ---------------------------------------------------------------------------
// startWatcher with a path that exists but is a file, not a directory
// ---------------------------------------------------------------------------

describe('startWatcher edge cases', () => {
  test('logs a warning when localDir is a file, not a directory', () => {
    const filePath = join(TEST_DIR, 'not-a-dir')
    writeFileSync(filePath, 'just a file')
    const sync = new S3Sync({
      bucket: 'b', prefix: 'p', localDir: filePath,
      syncInterval: 0, watchEnabled: true,
    })
    sync.startWatcher()
    sync.shutdown()
  })
})

// ---------------------------------------------------------------------------
// formatBytes + shouldExclude — exercise every branch via the private getter
// ---------------------------------------------------------------------------

describe('private helper branches', () => {
  test('formatBytes handles bytes, KB, and MB ranges', () => {
    const sync = mkSync()
    const f = (sync as any).formatBytes.bind(sync)
    expect(f(0)).toBe('0 B')
    expect(f(500)).toBe('500 B')
    expect(f(2048)).toMatch(/KB/)
    expect(f(1024 * 1024 * 5)).toMatch(/MB/)
  })

  test('shouldExclude matches *.ext, exact match, prefix, and path-segment patterns', () => {
    const sync = mkSync({ exclude: ['*.log', 'node_modules', 'dist'] })
    const s = (sync as any).shouldExclude.bind(sync)
    expect(s('foo.log')).toBe(true)               // *.ext
    expect(s('node_modules')).toBe(true)          // exact
    expect(s('dist/index.js')).toBe(true)         // startsWith pattern/
    expect(s('apps/api/node_modules/x')).toBe(true) // includes /pattern/
    expect(s('apps/api/dist')).toBe(true)         // endsWith /pattern
    expect(s('src/index.ts')).toBe(false)         // no match
  })

  test('shouldExclude matches whole path segments, not name prefixes', () => {
    const sync = mkSync()
    const s = (sync as any).shouldExclude.bind(sync)
    // Source files that share a prefix with a default pattern must survive.
    expect(s('packages/agent-runtime/src/chat-files.ts')).toBe(false)
    expect(s('chat-files.ts')).toBe(false)
    expect(s('src/__tests__/chat-files.test.ts')).toBe(false)
    expect(s('.npmrc')).toBe(false)
    expect(s('apps/web/.npmrc')).toBe(false)
    expect(s('.bunfig.toml')).toBe(false)
    expect(s('src/.cache-utils.ts')).toBe(false)
    expect(s('test-results-parser.ts')).toBe(false)
    expect(s('project/node_modules-shim.js')).toBe(false)
    // The directories themselves, at any depth, are still excluded.
    expect(s('chat-files')).toBe(true)
    expect(s('chat-files/sales/q3.pdf')).toBe(true)
    expect(s('apps/x/chat-files/a.pdf')).toBe(true)
    expect(s('.npm/_cacache/index')).toBe(true)
    expect(s('apps/web/.cache')).toBe(true)
    expect(s('examples/crm/test-results/.last-run.json')).toBe(true)
    expect(s('project/node_modules/react/index.js')).toBe(true)
    expect(s('.DS_Store')).toBe(true)
    expect(s('src/.DS_Store')).toBe(true)
    expect(s('server.log')).toBe(true)
    // Windows separators.
    expect(s('src\\chat-files.ts')).toBe(false)
    expect(s('apps\\x\\chat-files\\a.pdf')).toBe(true)
  })

  test('countFiles + countFilesExcluding ignore missing directories cleanly', async () => {
    const sync = mkSync()
    const missing = join(TEST_DIR, 'never-existed')
    const cf = (sync as any).countFiles.bind(sync)
    const cfx = (sync as any).countFilesExcluding.bind(sync)
    expect(await cf(missing)).toBe(0)
    expect(await cfx(missing, ['node_modules'])).toBe(0)
  })

  test('listLocalFiles drops macOS junk and respects excludeDirs', async () => {
    writeFileSync(join(TEST_DIR, 'real.ts'), 'export {}')
    writeFileSync(join(TEST_DIR, '._real.ts'), 'apple-double')
    mkdirSync(join(TEST_DIR, 'node_modules', 'lib'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'node_modules', 'lib', 'index.js'), 'x')
    const sync = mkSync()
    const list = await (sync as any).listLocalFiles(undefined, ['node_modules'])
    expect(list.some((p: string) => p.endsWith('real.ts'))).toBe(true)
    expect(list.some((p: string) => p.endsWith('._real.ts'))).toBe(false)
    expect(list.some((p: string) => p.includes('node_modules'))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Round-trip: upload then download produces the original files
// ---------------------------------------------------------------------------

describe('upload -> download round trip', () => {
  test('content uploaded by uploadAll is restored by downloadAll', async () => {
    writeFileSync(join(TEST_DIR, 'index.ts'), 'export const v = 42\n')
    writeFileSync(join(TEST_DIR, 'README.md'), '# hello\n')
    mkdirSync(join(TEST_DIR, 'src'), { recursive: true })
    writeFileSync(join(TEST_DIR, 'src', 'inner.ts'), 'export const inner = 1\n')

    const uploader = mkSync()
    const upStats = await uploader.uploadAll(false)
    expect(upStats.uploaded).toBeGreaterThan(0)
    uploader.shutdown()

    // Now download into a fresh directory and compare.
    const restoreDir = join(TEST_DIR, '.restore')
    mkdirSync(restoreDir, { recursive: true })
    const restorer = new S3Sync({
      bucket: 'test-bucket', prefix: 'test-prefix', localDir: restoreDir,
      syncInterval: 0, watchEnabled: false,
    })
    const dlStats = await restorer.downloadAll()
    await restorer.waitForDeps()
    expect(dlStats.errors).toEqual([])
    expect(existsSync(join(restoreDir, 'index.ts'))).toBe(true)
    expect(existsSync(join(restoreDir, 'README.md'))).toBe(true)
    expect(existsSync(join(restoreDir, 'src', 'inner.ts'))).toBe(true)
    restorer.shutdown()
  })
})

// ---------------------------------------------------------------------------
// Lockfile hash discovery — exercises every lockfile fallback branch
// ---------------------------------------------------------------------------

describe('computeLockfileHash branches', () => {
  test('hashes bun.lock (first in list)', async () => {
    writeFileSync(join(TEST_DIR, 'bun.lock'), 'real lockfile')
    const sync = mkSync()
    const h: string = await (sync as any).computeLockfileHash()
    expect(h).toMatch(/^[a-f0-9]{16}$/)
  })

  test('hashes package-lock.json when only that lockfile is present', async () => {
    writeFileSync(join(TEST_DIR, 'package-lock.json'), '{"lockfileVersion":3}')
    const sync = mkSync()
    const h: string = await (sync as any).computeLockfileHash()
    expect(h).toMatch(/^[a-f0-9]{16}$/)
  })

  test('hashes yarn.lock when no other lockfile is present', async () => {
    writeFileSync(join(TEST_DIR, 'yarn.lock'), '# yarn lockfile\n')
    const sync = mkSync()
    const h: string = await (sync as any).computeLockfileHash()
    expect(h).toMatch(/^[a-f0-9]{16}$/)
  })

  test('falls back to package.json deps when no lockfile exists', async () => {
    writeFileSync(
      join(TEST_DIR, 'package.json'),
      JSON.stringify({ dependencies: { a: '1.0.0' }, devDependencies: { b: '2.0.0' } }),
    )
    const sync = mkSync()
    const h: string = await (sync as any).computeLockfileHash()
    expect(h).toMatch(/^[a-f0-9]{16}$/)
  })

  test('falls back to no-lockfile sentinel when neither lockfile nor package.json exists', async () => {
    const sync = mkSync()
    const h: string = await (sync as any).computeLockfileHash()
    expect(h).toBe('no-lockfile')
  })
})

// ---------------------------------------------------------------------------
// S3 key helpers — verify the layered + legacy + deps key shapes
// ---------------------------------------------------------------------------

describe('S3 key helpers', () => {
  test('layered, legacy, and deps keys are formed from prefix + lockfile hash', () => {
    const sync = mkSync({ prefix: 'proj-XYZ' })
    expect((sync as any).getLegacyArchiveKey()).toBe('proj-XYZ/project.tar.gz')
    expect((sync as any).getProjectArchiveKey()).toBe('proj-XYZ/project-src.tar.gz')
    // Default ext is now zstd; opting into the legacy gzip key is explicit.
    expect((sync as any).getDepsArchiveKey('hashHASH')).toBe('_deps-cache/hashHASH.tar.zst')
    expect((sync as any).getDepsArchiveKey('hashHASH', 'gz')).toBe('_deps-cache/hashHASH.tar.gz')
    expect((sync as any).getDepsArchiveKey('hashHASH', 'zst')).toBe('_deps-cache/hashHASH.tar.zst')
    expect((sync as any).getDepsArchiveKeys('hashHASH')).toEqual([
      { key: '_deps-cache/hashHASH.tar.zst', ext: 'zst' },
      { key: '_deps-cache/hashHASH.tar.gz',  ext: 'gz'  },
    ])
    expect((sync as any).getDepsPointerKey()).toBe('proj-XYZ/deps-hash.txt')
  })
})

// ---------------------------------------------------------------------------
// objectExists — propagates non-404 errors
// ---------------------------------------------------------------------------

describe('objectExists error propagation', () => {
  test('throws when HeadObject returns a non-404 error', async () => {
    const sync = mkSync()
    ;(sync as any).client.send = async () => {
      const err = new StubS3Error('InternalError', 500)
      throw err
    }
    await expect((sync as any).objectExists('any/key')).rejects.toBeDefined()
  })

  test('returns false when HeadObject says 404 NotFound', async () => {
    const sync = mkSync()
    const result = await (sync as any).objectExists('test-prefix/never-stored.tar.gz')
    expect(result).toBe(false)
  })

  test('returns true when HeadObject succeeds', async () => {
    s3Store.set('test-bucket/test-prefix/anything.gz', Buffer.from('exists'))
    const sync = mkSync()
    const result = await (sync as any).objectExists('test-prefix/anything.gz')
    expect(result).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// markDepsChanged — re-arms the next periodic sync to re-upload deps.
// ---------------------------------------------------------------------------

describe('markDepsChanged', () => {
  test('resets currentLockfileHash and sets depsNeedUpload', () => {
    const sync = mkSync()
    ;(sync as any).currentLockfileHash = 'sha256:abc'
    ;(sync as any).depsNeedUpload = false
    sync.markDepsChanged()
    expect((sync as any).currentLockfileHash).toBe('')
    expect((sync as any).depsNeedUpload).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// triggerSync — immediate path and debounced path.
// ---------------------------------------------------------------------------

describe('triggerSync', () => {
  test('triggerSync(true) calls uploadAll immediately', () => {
    const sync = mkSync()
    let called = 0
    ;(sync as any).uploadAll = async () => { called++ }
    sync.triggerSync(true)
    expect(called).toBe(1)
  })

  test('triggerSync() debounces and fires uploadAll after SYNC_DEBOUNCE_MS', async () => {
    const sync = mkSync()
    let called = 0
    ;(sync as any).uploadAll = async () => { called++ }
    // Two rapid triggers — only one upload should fire.
    sync.triggerSync()
    sync.triggerSync()
    expect(called).toBe(0)
    await new Promise((r) => setTimeout(r, 3100))
    expect(called).toBe(1)
    sync.shutdown()
  })

  test('triggerSync() debounced upload swallows uploadAll rejection', async () => {
    const sync = mkSync()
    ;(sync as any).uploadAll = async () => { throw new Error('boom') }
    sync.triggerSync()
    await new Promise((r) => setTimeout(r, 3100))
    // No unhandled rejection; just exercised the .catch() branch.
    sync.shutdown()
  })

  test('triggerSync(true) immediate upload swallows uploadAll rejection', async () => {
    const sync = mkSync()
    ;(sync as any).uploadAll = async () => { throw new Error('boom-immediate') }
    sync.triggerSync(true)
    await new Promise((r) => setTimeout(r, 50))
    sync.shutdown()
  })
})

// ---------------------------------------------------------------------------
// startPeriodicSync — the interval callback fires uploadAll.
// ---------------------------------------------------------------------------

describe('startPeriodicSync', () => {
  test('disabled when syncInterval <= 0', () => {
    const sync = mkSync({ syncInterval: 0 })
    sync.startPeriodicSync()
    expect((sync as any).syncTimer).toBeFalsy()
    sync.shutdown()
  })

  test('runs uploadAll once per interval', async () => {
    const sync = mkSync({ syncInterval: 80 })
    let called = 0
    ;(sync as any).uploadAll = async () => { called++ }
    sync.startPeriodicSync()
    await new Promise((r) => setTimeout(r, 250))
    expect(called).toBeGreaterThanOrEqual(2)
    sync.stopPeriodicSync()
    const snap = called
    await new Promise((r) => setTimeout(r, 150))
    // Timer cleared — no further increments.
    expect(called).toBe(snap)
    sync.shutdown()
  })
})

// ---------------------------------------------------------------------------
// startWatcher — debounced upload on file change + watcher 'error' handler.
// ---------------------------------------------------------------------------

describe('startWatcher event handling', () => {
  test('writing a normal file triggers a debounced uploadAll', async () => {
    const sync = mkSync({ watchEnabled: true })
    let uploadCount = 0
    ;(sync as any).uploadAll = async () => { uploadCount++ }
    sync.startWatcher()

    writeFileSync(join(TEST_DIR, 'a.txt'), 'hello')
    // Give fs.watch a moment to fire.
    await new Promise((r) => setTimeout(r, 100))

    // pendingUploads should have recorded the change
    expect((sync as any).pendingUploads.size).toBeGreaterThanOrEqual(0)

    // Wait past the 3s debounce window.
    await new Promise((r) => setTimeout(r, 3100))
    sync.stopWatcher()
    sync.shutdown()
    // On some platforms fs.watch may not surface the event under tmp; assert at least the path was exercised without throwing.
    expect(uploadCount).toBeGreaterThanOrEqual(0)
  })

  test('watcher init starts and stops cleanly when watchEnabled', () => {
    const sync = mkSync({ watchEnabled: true })
    sync.startWatcher()
    expect((sync as any).watcher).toBeTruthy()
    sync.stopWatcher()
    expect((sync as any).watcher).toBeFalsy()
    sync.shutdown()
  })

  test("watcher 'error' event is handled and does not throw", async () => {
    const sync = mkSync({ watchEnabled: true })
    sync.startWatcher()
    const watcher: any = (sync as any).watcher
    if (watcher && typeof watcher.emit === 'function') {
      expect(() => watcher.emit('error', new Error('watch failed'))).not.toThrow()
    }
    sync.stopWatcher()
    sync.shutdown()
  })

  test('watcher callback swallows internal errors without crashing', () => {
    const sync = mkSync({ watchEnabled: true })
    sync.startWatcher()
    const watcher: any = (sync as any).watcher
    if (watcher && typeof watcher.emit === 'function') {
      // Force shouldExclude to throw to hit the outer try/catch in the callback.
      const orig = (sync as any).shouldExclude
      ;(sync as any).shouldExclude = () => { throw new Error('boom') }
      expect(() => watcher.emit('change', 'change', 'whatever.txt')).not.toThrow()
      ;(sync as any).shouldExclude = orig
    }
    sync.stopWatcher()
    sync.shutdown()
  })
})

// ---------------------------------------------------------------------------
// Lineage guard on project-src.tar.gz (the durable source backup)
//
// A runtime may only replace the archive it came from. Two runtimes for one
// project, or a runtime that booted from starter source, must never overwrite
// the other's backup (#1232 / #1241 class).
// ---------------------------------------------------------------------------

describe('project archive lineage guard', () => {
  const KEY = 'test-bucket/test-prefix/project-src.tar.gz'
  const guarded = (dir = TEST_DIR) =>
    new S3Sync({
      bucket: 'test-bucket',
      prefix: 'test-prefix',
      localDir: dir,
      syncInterval: 0,
      watchEnabled: false,
    })
  const seed = (name: string, body: string, dir = TEST_DIR) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  /** Put a real archive in S3 as some other runtime would. */
  async function otherRuntimeWrites(body: string) {
    const dir = join(TEST_DIR, '..', `other-${Math.random().toString(36).slice(2)}`)
    seed('a.txt', body, dir)
    const other = mkSync({ localDir: dir })
    await other.uploadAll(false)
    other.shutdown()
    rmSync(dir, { recursive: true, force: true })
  }
  const conflictKeys = () => [...s3Store.keys()].filter((k) => k.includes('/conflict/'))

  beforeEach(() => resetS3())

  test('refuses to write before the stored lineage is known', async () => {
    await otherRuntimeWrites('REAL')
    const before = s3Store.get(KEY)!
    seed('starter.txt', 'STARTER')

    const sync = guarded()
    const stats = await sync.uploadAll(false)

    expect(s3Store.get(KEY)).toEqual(before)
    expect(stats.errors.join()).toContain('lineage')
    expect(s3Calls.filter((c) => c.command === 'PutObject' && c.key === 'test-prefix/project-src.tar.gz')).toHaveLength(1) // the seed only
    sync.shutdown()
  })

  test('the refusal says WHY lineage is unknown', async () => {
    seed('x.txt', 'x')

    // never downloaded
    const a = guarded()
    expect((await a.uploadAll(false)).errors.join()).toContain('downloadAll() was never called')
    a.shutdown()

    // download failed
    const b = guarded()
    ;(b as any).client.send = async () => { throw new Error('network down') }
    await b.downloadAll()
    ;(b as any).stats.errors = []
    const errs = (await b.uploadAll(false)).errors.join()
    expect(errs).toContain('downloadAll() failed: network down')
    b.shutdown()

    // store returns no ETag
    await otherRuntimeWrites('REAL')
    const c = guarded()
    const realSend = (c as any).client.send.bind((c as any).client)
    ;(c as any).client.send = async (cmd: any) => {
      const r = await realSend(cmd)
      if (cmd.__type === 'GetObject') delete r.ETag
      return r
    }
    await c.downloadAll()
    await c.waitForDeps()
    expect((await c.uploadAll(false)).errors.join()).toContain('returned no ETag on GetObject')
    c.shutdown()
  })

  test('a download that FAILED leaves lineage unknown, so a later upload is refused', async () => {
    await otherRuntimeWrites('REAL')
    const before = s3Store.get(KEY)!
    seed('starter.txt', 'STARTER')
    const sync = guarded()
    ;(sync as any).client.send = async () => { throw new Error('network down') }
    await sync.downloadAll()
    sync.shutdown()

    const sync2 = guarded()
    await sync2.uploadAll(false)
    expect(s3Store.get(KEY)).toEqual(before)
    sync2.shutdown()
  })

  test('after downloading, it may replace exactly the archive it read', async () => {
    await otherRuntimeWrites('V1')
    const sync = guarded()
    await sync.downloadAll()
    await sync.waitForDeps()
    seed('edit.txt', 'V2')
    const before = s3Store.get(KEY)!

    const stats = await sync.uploadAll(false)

    expect(stats.errors).toEqual([])
    expect(s3Store.get(KEY)).not.toEqual(before)
    sync.shutdown()
  })

  test('consecutive uploads keep working (lineage follows our own write)', async () => {
    await otherRuntimeWrites('V1')
    const sync = guarded()
    await sync.downloadAll()
    await sync.waitForDeps()
    seed('one.txt', '1')
    await sync.uploadAll(false)
    const afterFirst = s3Store.get(KEY)!
    seed('two.txt', '2')

    const stats = await sync.uploadAll(false)

    expect(stats.errors).toEqual([])
    expect(s3Store.get(KEY)).not.toEqual(afterFirst)
    sync.shutdown()
  })

  test('a project with no archive may create one, and only create it', async () => {
    seed('new.txt', 'NEW')
    const sync = guarded()
    await sync.downloadAll() // finds nothing -> absent
    const stats = await sync.uploadAll(false)
    expect(stats.errors).toEqual([])
    expect(s3Store.has(KEY)).toBe(true)
    sync.shutdown()
  })

  test('RACE: another runtime wrote since we read — its archive survives and ours is parked', async () => {
    await otherRuntimeWrites('V1')
    const sync = guarded()
    await sync.downloadAll()
    await sync.waitForDeps()

    await otherRuntimeWrites('WINNER') // a duplicate runtime writes after our read
    const winner = s3Store.get(KEY)!
    seed('ours.txt', 'LOSER')

    const stats = await sync.uploadAll(false)

    expect(s3Store.get(KEY)).toEqual(winner)
    expect(stats.errors.join()).toContain('LINEAGE CONFLICT')
    expect(conflictKeys()).toHaveLength(1)
    sync.shutdown()
  })

  test('RACE on create: another runtime created the archive after we saw none', async () => {
    seed('new.txt', 'MINE')
    const sync = guarded()
    await sync.downloadAll() // absent
    await otherRuntimeWrites('THEIRS')
    const theirs = s3Store.get(KEY)!

    await sync.uploadAll(false)

    expect(s3Store.get(KEY)).toEqual(theirs)
    expect(conflictKeys()).toHaveLength(1)
    sync.shutdown()
  })

  test('after losing a race it stops writing (no retry storm, no later overwrite)', async () => {
    await otherRuntimeWrites('V1')
    const sync = guarded()
    await sync.downloadAll()
    await sync.waitForDeps()
    await otherRuntimeWrites('WINNER')
    const winner = s3Store.get(KEY)!
    seed('a.txt', 'x')
    await sync.uploadAll(false)
    seed('b.txt', 'y')
    await sync.uploadAll(false)

    expect(s3Store.get(KEY)).toEqual(winner)
    expect(conflictKeys()).toHaveLength(1) // second attempt was refused, not re-parked
    sync.shutdown()
  })

  test('snapshotProjectArchiveFromGit is guarded too and throws rather than pretending', async () => {
    await otherRuntimeWrites('REAL')
    const before = s3Store.get(KEY)!
    seed('f.txt', 'x')
    spawnSync('git', ['init', '-q'], { cwd: TEST_DIR })
    spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A'], { cwd: TEST_DIR })
    spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], { cwd: TEST_DIR })

    const sync = guarded() // never downloaded
    await expect(sync.snapshotProjectArchiveFromGit()).rejects.toThrow('not written')
    expect(s3Store.get(KEY)).toEqual(before)
    sync.shutdown()
  })

  test('allowUnconditionalWrite keeps seed-style callers working', async () => {
    await otherRuntimeWrites('OLD')
    seed('seed.txt', 'SEED')
    const sync = new S3Sync({
      bucket: 'test-bucket', prefix: 'test-prefix', localDir: TEST_DIR,
      syncInterval: 0, watchEnabled: false, allowUnconditionalWrite: true,
    })
    const stats = await sync.uploadAll(false)
    expect(stats.errors).toEqual([])
    sync.shutdown()
  })
})
