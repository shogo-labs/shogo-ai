// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Unit tests for the published-data sync — the writable-state durability seam
// for SERVER-BACKED published apps. It persists ONLY mutable runtime state
// (the SQLite DB + upload dirs) to `shogo-published-data-{env}/{subdomain}/`,
// separate from the read-only source archive.
//
// These tests avoid real network I/O by exercising the env-driven factory and
// the local-filesystem behaviors (restore no-op on a missing archive, flush
// no-op when there's nothing writable to archive) with the S3 client stubbed.

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs'
import { readFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import * as tar from 'tar'
import { PublishedDataSync, createPublishedDataSyncFromEnv } from '../published-data-sync'

const ENV_KEYS = [
  'S3_PUBLISHED_DATA_BUCKET',
  'PUBLISH_DATA_BUCKET',
  'PUBLISHED_SUBDOMAIN',
  'PUBLISHED_DATA_PATHS',
  'S3_REGION',
  'S3_ENDPOINT',
  'S3_FORCE_PATH_STYLE',
  'PUBLISHED_DATA_SYNC_INTERVAL',
  'PUBLISHED_DATA_WATCH',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
] as const

let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = {}
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('createPublishedDataSyncFromEnv', () => {
  test('returns null when the data bucket is unset', () => {
    process.env.PUBLISHED_SUBDOMAIN = 'my-app'
    expect(createPublishedDataSyncFromEnv('/tmp/x')).toBeNull()
  })

  test('returns null when the subdomain is unset', () => {
    process.env.S3_PUBLISHED_DATA_BUCKET = 'shogo-published-data-staging'
    expect(createPublishedDataSyncFromEnv('/tmp/x')).toBeNull()
  })

  test('returns an instance when bucket + subdomain are set', () => {
    process.env.S3_PUBLISHED_DATA_BUCKET = 'shogo-published-data-staging'
    process.env.PUBLISHED_SUBDOMAIN = 'august-29th-celebration-portal'
    const sync = createPublishedDataSyncFromEnv('/tmp/x')
    expect(sync).not.toBeNull()
  })

  test('PUBLISH_DATA_BUCKET is accepted as a fallback bucket name', () => {
    process.env.PUBLISH_DATA_BUCKET = 'shogo-published-data-production'
    process.env.PUBLISHED_SUBDOMAIN = 'my-app'
    expect(createPublishedDataSyncFromEnv('/tmp/x')).not.toBeNull()
  })
})

describe('PublishedDataSync archive layout', () => {
  test('archive key is {subdomain}/data.tar.gz', () => {
    const sync = new PublishedDataSync({
      bucket: 'shogo-published-data-staging',
      prefix: 'my-app',
      localDir: '/tmp/x',
    }) as any
    expect(sync.archiveKey).toBe('my-app/data.tar.gz')
  })

  test('existingPaths only returns writable paths that exist on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-test-'))
    try {
      mkdirSync(join(dir, 'prisma'), { recursive: true })
      writeFileSync(join(dir, 'prisma', 'dev.db'), 'sqlite')
      const sync = new PublishedDataSync({
        bucket: 'b',
        prefix: 'p',
        localDir: dir,
      }) as any
      const paths = sync.existingPaths() as string[]
      expect(paths).toContain('prisma/dev.db')
      // Upload dirs that don't exist must NOT be listed.
      expect(paths).not.toContain('uploads')
      expect(paths).not.toContain('public/uploads')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('PublishedDataSync.flush', () => {
  test('no-ops (returns false) when there is no writable state on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-empty-'))
    try {
      const sync = new PublishedDataSync({ bucket: 'b', prefix: 'p', localDir: dir })
      // No prisma/dev.db, no upload dirs → nothing to archive, no S3 call.
      const uploaded = await sync.flush()
      expect(uploaded).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('PublishedDataSync.restore', () => {
  test('returns false (not an error) when the archive does not exist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-restore-'))
    try {
      const sync = new PublishedDataSync({ bucket: 'b', prefix: 'p', localDir: dir }) as any
      // Stub the S3 client to simulate a missing object (NoSuchKey).
      sync.client = {
        send: async () => {
          const err: any = new Error('not found')
          err.name = 'NoSuchKey'
          throw err
        },
      }
      const restored = await sync.restore()
      expect(restored).toBe(false)
      // A missing archive is the first-boot case, not a fault.
      expect(sync.lastRestoreOutcome).toBe('missing')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a hard read failure is distinguishable from a missing archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-hard-'))
    try {
      const sync = new PublishedDataSync({
        bucket: 'b',
        prefix: 'p',
        localDir: dir,
        endpoint: 'https://ns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com',
      }) as any
      sync.client = {
        send: async () => {
          const err: any = new Error('Hostname/IP does not match certificate altnames')
          err.code = 'ERR_TLS_CERT_ALTNAME_INVALID'
          throw err
        },
      }
      const restored = await sync.restore()
      // Before this field existed, both branches answered the same `false` and
      // "the archive is unreadable" was invisible in every plane.
      expect(restored).toBe(false)
      expect(sync.lastRestoreOutcome).toBe('failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('after a hard restore failure, flush never uploads the seed over the saved state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-hard-flush-'))
    const realError = console.error
    console.error = () => {}
    try {
      mkdirSync(join(dir, 'prisma'), { recursive: true })
      writeFileSync(join(dir, 'prisma', 'dev.db'), 'seed')
      const sent: string[] = []
      const sync = new PublishedDataSync({ bucket: 'b', prefix: 'p', localDir: dir }) as any
      sync.client = {
        send: async (cmd: any) => {
          sent.push(cmd.constructor.name)
          const err: any = new Error('The secret key required to complete authentication could not be found.')
          err.name = 'SignatureDoesNotMatch'
          throw err
        },
      }
      await sync.restore()
      expect(sync.lastRestoreOutcome).toBe('failed')
      expect(await sync.flush()).toBe(false)
      await sync.flushAndShutdown(1000)
      expect(sent).toEqual(['GetObjectCommand'])
    } finally {
      console.error = realError
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a successful restore reports itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-ok-'))
    const src = mkdtempSync(join(tmpdir(), 'pubdata-ok-src-'))
    try {
      mkdirSync(join(src, 'prisma'), { recursive: true })
      writeFileSync(join(src, 'prisma', 'dev.db'), 'sqlite-state')
      const archive = join(src, 'data.tar.gz')
      await tar.create({ gzip: true, file: archive, cwd: src, portable: true }, ['prisma/dev.db'])
      const payload = await readFile(archive)

      const sync = new PublishedDataSync({ bucket: 'b', prefix: 'p', localDir: dir }) as any
      sync.client = { send: async () => ({ Body: { transformToByteArray: async () => payload } }) }

      expect(await sync.restore()).toBe(true)
      expect(sync.lastRestoreOutcome).toBe('restored')
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(src, { recursive: true, force: true })
    }
  })
})

describe('PublishedDataSync flush failure accounting', () => {
  test('consecutive flush failures accumulate and reset on success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-flush-'))
    const logs: string[] = []
    const realError = console.error
    try {
      mkdirSync(join(dir, 'prisma'), { recursive: true })
      writeFileSync(join(dir, 'prisma', 'dev.db'), 'sqlite-state')

      const sync = new PublishedDataSync({ bucket: 'b', prefix: 'p', localDir: dir }) as any
      sync.client = {
        send: async () => {
          const err: any = new Error('Hostname/IP does not match certificate altnames')
          err.code = 'ERR_TLS_CERT_ALTNAME_INVALID'
          throw err
        },
      }
      console.error = (...args: unknown[]) => void logs.push(args.map(String).join(' '))

      expect(await sync.flush()).toBe(false)
      expect(sync.consecutiveFlushFailures).toBe(1)
      expect(await sync.flush()).toBe(false)
      expect(sync.consecutiveFlushFailures).toBe(2)
      // The alert's match string, and the count that separates a blip from
      // "nothing has persisted since publish".
      expect(logs.some((l) => l.includes('[PublishedDataSync] flush() failed (consecutive=2)'))).toBe(true)
      expect(logs.some((l) => l.includes('ERR_TLS_CERT_ALTNAME_INVALID') || l.includes('certificate altnames'))).toBe(true)

      // A PUT that works clears the streak.
      sync.client = { send: async () => ({}) }
      expect(await sync.flush()).toBe(true)
      expect(sync.consecutiveFlushFailures).toBe(0)
    } finally {
      console.error = realError
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the init line names the transport the client actually uses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pubdata-init-'))
    const logs: string[] = []
    const realLog = console.log
    try {
      console.log = (...args: unknown[]) => void logs.push(args.map(String).join(' '))
      new PublishedDataSync({
        bucket: 'shogo-published-data-staging',
        prefix: 'august-29th-celebration-portal',
        localDir: dir,
        endpoint: 'https://ns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com',
      })
      console.log = realLog
      const init = logs.find((l) => l.includes('Initialized for')) ?? ''
      // One grep answers "is this pod addressing the endpoint path-style?" —
      // virtual-hosted addressing against OCI is the cert failure this class
      // spent days misreading.
      expect(init).toContain('pathStyle=true')
      expect(init).toContain('endpoint=ns.compat.objectstorage.eu-frankfurt-1.oraclecloud.com')
    } finally {
      console.log = realLog
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
