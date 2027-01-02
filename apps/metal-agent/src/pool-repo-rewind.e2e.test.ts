// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * End-to-end: a cold boot must never rewind a project to a stale durable repo.
 *
 * 2026-09-28: a workspace's `repo.git.tar.gz` stopped advancing (its exports
 * were refused) while its source backups kept up with the user. On the next
 * cold boots the guest's repo adopt reset the hydrated tree to that stale
 * HEAD — once after the host had already given up waiting — and the next
 * source backup saved the rewound tree over the user's work.
 *
 * Everything here is real except the VM: the pool, Bun's S3 client and the
 * SigV4 writer against an object store that enforces preconditions and serves
 * `Last-Modified`, `tar` in both directions, and git with the guest's own
 * adopt (`adoptHydratedRepoBefore`). The fake guest only routes HTTP to them.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config, type MetalConfig } from './config'
import type { FcVmHandle } from './firecracker-vm-manager'
import { MetalWarmPool, type AssignedVm } from './pool'
import type { SnapshotStore } from './snapshot-store'
import {
  BUCKET,
  FakeGuest,
  FakeS3,
  git,
  repoArchiveOf,
  tarOf,
  untar,
  type GuestKind,
} from './test-harness/fake-metal-host'

const HOUR = 3_600_000

let s3: FakeS3
const cleanups: Array<() => void> = []
const savedEnv: Record<string, string | undefined> = {}

beforeAll(() => {
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_WORKSPACES_BUCKET']) savedEnv[k] = process.env[k]
  process.env.AWS_ACCESS_KEY_ID = 'test-key'
  process.env.AWS_SECRET_ACCESS_KEY = 'test-secret'
  process.env.S3_WORKSPACES_BUCKET = BUCKET
})

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

class TestPool extends MetalWarmPool {
  setSlack(ms: number): void {
    this.repoHydratedSlackMs = ms
  }

  /** The source backup every suspend (and the periodic sweep) takes. */
  backup(projectId: string): Promise<string> {
    const self = this as any
    return self.saveBackupToStore(self.assigned.get(projectId))
  }
}

function makePool(guest: FakeGuest, opts: { hydrateTimeoutMs?: number; slackMs?: number; adoptWaitMs?: number; keepStore?: boolean } = {}): TestPool {
  if (!opts.keepStore) {
    s3 = new FakeS3()
    const store = s3
    cleanups.push(() => store.stop())
  }
  const dir = mkdtempSync(join(tmpdir(), 'rewind-host-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    poolSize: 0,
    snapStore: 'none',
    s3Endpoint: s3.endpoint,
    s3Region: 'us-east-1',
    hydrateTimeoutMs: opts.hydrateTimeoutMs ?? 10_000,
    repoAdoptWaitMs: opts.adoptWaitMs ?? 0,
  } as MetalConfig
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  const handle = {
    id: 'vm-1',
    agentUrl: guest.url,
    guestIp: '127.0.0.1',
    net: { tap: 'fctap1', guestIp: '127.0.0.1' },
    pid: 4242,
    platform: 'linux',
    rootfs: join(dir, 'rootfs'),
    socketPath: join(dir, 'fc.sock'),
    serialLog: join(dir, 'serial'),
    vcpus: 2,
    memoryMB: 1024,
    vmClass: 'standard',
  } as unknown as FcVmHandle
  const mgr = {
    startVM: async () => handle,
    restoreVM: async () => handle,
    stopVM: async () => {},
    isRunning: () => true,
    procCount: () => 0,
    reapHostOrphans: () => 0,
    snapshotVM: async (h: FcVmHandle) => ({
      vmId: h.id,
      snapshotPath: join(dir, 'x.vmstate'),
      memFilePath: join(dir, 'x.mem'),
      net: h.net,
      rootfs: h.rootfs,
      vcpus: h.vcpus,
      memoryMB: h.memoryMB,
      createdAt: Date.now(),
      bytesMem: 0,
      bytesState: 0,
      bytesRootfs: 0,
      vmClass: h.vmClass,
    }),
    durableRootfs: () => ({ path: join(dir, 'x.rootfs'), mode: 'full' }),
    restoreRootfsArtifactPath: (p: string) => p,
  }
  const pool = new TestPool(mgr as any, cfg, { kind: 'none' } as unknown as SnapshotStore)
  if (opts.slackMs !== undefined) pool.setSlack(opts.slackMs)
  return pool
}

function newGuest(kind: GuestKind, opts: { gitReady?: boolean } = {}): FakeGuest {
  const guest = new FakeGuest(kind, { template: { 'src/App.tsx': 'Project Ready (template)\n' } }, opts)
  cleanups.push(() => guest.stop())
  return guest
}

const ENV = { RUNTIME_AUTH_SECRET: 'tok' }
const T0 = Date.now() - 48 * HOUR

describe('a cold boot never rewinds newer source to a stale durable repo', () => {
  /** The incident's durable state: the repo stopped at v1, the source backup carried on to v2. */
  async function seedStaleRepo(projectId: string) {
    const repo = await repoArchiveOf({ 'src/App.tsx': 'v1\n' })
    s3.put(`${projectId}/repo.git.tar.gz`, repo.bytes, T0)
    const srcEtag = s3.put(
      `${projectId}/project-src.tar.gz`,
      tarOf({ 'src/App.tsx': 'v2 — a day of the user’s work\n', 'src/Login.tsx': 'login\n' }),
      T0 + 24 * HOUR,
    )
    return { repoSha: repo.sha, srcEtag }
  }

  test('this guest keeps the newer tree on top of the durable history, and the next backup descends from it', async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    const { repoSha, srcEtag } = await seedStaleRepo('p1')

    const a = await pool.assign('p1', ENV)

    expect(guest.read('src/App.tsx')).toBe('v2 — a day of the user’s work\n')
    expect(git(guest.ws, 'rev-parse', 'HEAD^')).toBe(repoSha)
    expect(git(guest.ws, 'show', 'HEAD:src/App.tsx')).toBe('v2 — a day of the user’s work')
    expect(a.repoParentEtag).toBeDefined()
    expect(a.repoUntrustedReason).toBeUndefined()
    expect(a.sourceUntrustedReason).toBeUndefined()
    expect(a.backupParentEtag).toBe(srcEtag)

    expect(await pool.backup('p1')).toBe('written')
    expect(untar(s3.body('p1/project-src.tar.gz')!)['src/App.tsx']).toBe('v2 — a day of the user’s work\n')
  })

  test('the kept tree reaches the durable repo, so the next cold boot (repo now newest) lands on it too', async () => {
    const first = newGuest('current')
    const pool1 = makePool(first)
    await seedStaleRepo('p1')
    const a = await pool1.assign('p1', ENV)
    expect(await pool1.saveRepoToStore(a)).toBe(true)

    // A later boot elsewhere: the repo was just written, so it is the newer side.
    const second = newGuest('current')
    const pool2 = makePool(second, { keepStore: true })
    await pool2.assign('p1', ENV)
    expect(second.read('src/App.tsx')).toBe('v2 — a day of the user’s work\n')
    expect(second.read('src/Login.tsx')).toBe('login\n')
  })

  test('the incident guest is never asked to adopt a stale repo: the tree stays, only the repo is distrusted', async () => {
    const guest = newGuest('legacy')
    const pool = makePool(guest)
    await seedStaleRepo('p1')
    const seed = guest.head()

    const a = await pool.assign('p1', ENV)

    expect(guest.read('src/App.tsx')).toBe('v2 — a day of the user’s work\n')
    expect(guest.head()).toBe(seed)
    expect(existsSync(join(guest.ws, '.shogo/local/repo-staging'))).toBe(false)
    expect(a.repoUntrustedReason).toMatch(/older than the source/)
    expect(a.sourceUntrustedReason).toBeUndefined()
  })

  test('a repo newer than the source still resets the tree to its HEAD', async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    const repo = await repoArchiveOf({ 'src/App.tsx': 'v3 (committed after the last source backup)\n' })
    s3.put('p1/project-src.tar.gz', tarOf({ 'src/App.tsx': 'v2\n' }), T0)
    s3.put('p1/repo.git.tar.gz', repo.bytes, T0 + HOUR)

    await pool.assign('p1', ENV)

    expect(guest.head()).toBe(repo.sha)
    expect(guest.read('src/App.tsx')).toBe('v3 (committed after the last source backup)\n')
  })
})

describe('the host deadline on the repo adopt', () => {
  async function seedNewerRepo(projectId: string) {
    const repo = await repoArchiveOf({ 'src/App.tsx': 'repo HEAD\n' })
    s3.put(`${projectId}/project-src.tar.gz`, tarOf({ 'src/App.tsx': 'hydrated source\n' }), T0)
    s3.put(`${projectId}/repo.git.tar.gz`, repo.bytes, T0 + HOUR)
  }

  test('a git layer still busy at the deadline gets a decline, and the tree is not touched when it frees up', async () => {
    const guest = newGuest('current', { gitReady: false })
    const pool = makePool(guest, { hydrateTimeoutMs: 300 })
    await seedNewerRepo('p1')
    const seed = guest.head()

    const a = await pool.assign('p1', ENV)
    expect(a.repoUntrustedReason).toMatch(/504/)
    expect(a.sourceUntrustedReason).toBeUndefined()

    guest.releaseGitLayer()
    await Promise.all(guest.adopts)
    expect(guest.head()).toBe(seed)
    expect(guest.read('src/App.tsx')).toBe('hydrated source\n')

    // Its tree is exactly what the host hydrated, so it may still back it up.
    expect(await pool.backup('p1')).toBe('written')
  })

  test('a guest that resets after the host stopped waiting can never overwrite the backup (the incident)', async () => {
    const guest = newGuest('legacy', { gitReady: false })
    const pool = makePool(guest, { hydrateTimeoutMs: 200, slackMs: 100 })
    await seedNewerRepo('p1')
    const backup = s3.body('p1/project-src.tar.gz')

    const a = await pool.assign('p1', ENV)
    expect(a.repoUntrustedReason).toMatch(/did not answer/)
    expect(a.sourceUntrustedReason).toMatch(/did not answer/)

    // The guest resets behind the host's back: the tree the host hydrated is gone.
    guest.releaseGitLayer()
    await Promise.all(guest.adopts)
    expect(guest.read('src/App.tsx')).toBe('repo HEAD\n')

    expect(await pool.backup('p1')).toBe('quarantined')
    expect(s3.body('p1/project-src.tar.gz')).toEqual(backup!)
    expect(s3.keys('conflict/p1/')).toHaveLength(1)
  })

  test('a swap that started in time but finishes late is waited for, not distrusted', async () => {
    // KIF, 2027-01-01: the reset plus a ~1 GB LFS pull outlasted the host's 75 s
    // by about ten seconds, so a good restore was written off.
    const guest = newGuest('legacy', { gitReady: false })
    const pool = makePool(guest, { hydrateTimeoutMs: 200, slackMs: 100, adoptWaitMs: 5_000 })
    await seedNewerRepo('p1')
    setTimeout(() => guest.releaseGitLayer(), 800)

    const a = await pool.assign('p1', ENV)
    expect(a.repoUntrustedReason).toBeUndefined()
    expect(a.sourceUntrustedReason).toBeUndefined()
    expect(guest.read('src/App.tsx')).toBe('repo HEAD\n')
  })

  test('an untrusted tree is never kept as a snapshot, so it cannot come back by resume', async () => {
    const guest = newGuest('legacy', { gitReady: false })
    const pool = makePool(guest, { hydrateTimeoutMs: 200, slackMs: 100 })
    await seedNewerRepo('p1')
    const backup = s3.body('p1/project-src.tar.gz')

    await pool.assign('p1', ENV)
    guest.releaseGitLayer()
    await Promise.all(guest.adopts)

    await pool.suspend('p1')
    expect(await pool.canResume('p1')).toBe(false)
    expect(s3.body('p1/project-src.tar.gz')).toEqual(backup!)
  })
})

describe('workspace runtimes', () => {
  const ANCHOR = 'ws:proj:m1'
  const WS_ENV = { ...ENV, WORKSPACE_PROJECT_IDS: 'm1' }

  async function seedWorkspace(sourceAt = T0 + 2 * HOUR) {
    const repo = await repoArchiveOf({ 'm1/App.tsx': 'm1 v1\n' })
    s3.put(`${ANCHOR}/repo.git.tar.gz`, repo.bytes, T0 + HOUR)
    const m1Etag = s3.put('m1/project-src.tar.gz', tarOf({ 'App.tsx': 'm1 v2 (newer than the repo)\n' }), sourceAt)
    return { repo, m1Etag }
  }

  test('a member whose source is newer than the merged repo keeps its tree', async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    const { repo, m1Etag } = await seedWorkspace()

    const a = await pool.assign(ANCHOR, WS_ENV)

    expect(git(guest.ws, 'rev-parse', 'HEAD^')).toBe(repo.sha)
    expect(guest.read('m1/App.tsx')).toBe('m1 v2 (newer than the repo)\n')
    expect(a.memberData?.m1).toMatchObject({ sourceParentEtag: m1Etag, sourceLinked: true })
  })

  test('a member older than the merged repo is reset to its HEAD, and a legacy foreign member is never hydrated', async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    await seedWorkspace(T0)
    s3.put('m2/project-src.tar.gz', tarOf({ 'App.tsx': 'm2 v2\n' }), T0)

    const a = await pool.assign(ANCHOR, { ...WS_ENV, WORKSPACE_PROJECT_IDS: 'm1,m2' })

    expect(guest.read('m1/App.tsx')).toBe('m1 v1\n')
    expect(existsSync(join(guest.ws, 'm2'))).toBe(false)
    expect(a.workspaceMemberIds).toEqual(['m1'])
    expect(a.memberData?.m2).toBeUndefined()
  })

  test('a member backup another writer moved on is quarantined, not overwritten', async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    await seedWorkspace()
    const a = await pool.assign(ANCHOR, WS_ENV)

    // Another writer (another host, or a VM from before the single-runtime rule) saves meanwhile.
    s3.put('m1/project-src.tar.gz', tarOf({ 'App.tsx': 'm1 v4 from the other writer\n' }))

    const failed = await (pool as any).saveWorkspaceMembersToStore(a as AssignedVm)
    expect(failed).toEqual([{ projectId: 'm1', reason: 'not promoted (conflict)' }])
    expect(untar(s3.body('m1/project-src.tar.gz')!)['App.tsx']).toBe('m1 v4 from the other writer\n')
    expect(s3.keys('conflict/m1/')).toHaveLength(1)

    // A quarantine never re-anchors lineage, so the next save is refused too —
    // and because it is the same bytes, the copy is deduped, not written twice
    // (SHO-584: one stuck VM must not fill conflict/ with identical copies).
    expect(await (pool as any).saveWorkspaceMembersToStore(a)).toEqual([{ projectId: 'm1', reason: 'not promoted (conflict)' }])
    expect(s3.keys('conflict/m1/')).toHaveLength(1)
  })

  test("suspend and resume carry the member's source lineage", async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    await seedWorkspace()
    const a = await pool.assign(ANCHOR, WS_ENV)
    await (pool as any).saveWorkspaceMembersToStore(a)

    await pool.suspend(ANCHOR)
    const m1 = s3.objects.get('m1/project-src.tar.gz')!.etag
    const r = await pool.resume(ANCHOR, WS_ENV)
    expect(r?.source).toBe('local')
    const resumed = (pool as any).assigned.get(ANCHOR) as AssignedVm
    expect(resumed.memberData?.m1).toMatchObject({ sourceParentEtag: m1, sourceLinked: true })

    expect(await (pool as any).saveWorkspaceMembersToStore(resumed)).toEqual([])
    expect(s3.keys('conflict/')).toHaveLength(0)
  })

  test('a snapshot is not resumed once a member backup has moved past it', async () => {
    const guest = newGuest('current')
    const pool = makePool(guest)
    await seedWorkspace()
    const a = await pool.assign(ANCHOR, WS_ENV)
    await (pool as any).saveWorkspaceMembersToStore(a)
    await pool.suspend(ANCHOR)

    s3.put('m1/project-src.tar.gz', tarOf({ 'App.tsx': 'm1 v4 from the other writer\n' }))

    expect(await pool.resume(ANCHOR, WS_ENV)).toBeNull()
  })

  test('an uncertain adopt fails the open, and the member is not overwritten', async () => {
    const guest = newGuest('legacy', { gitReady: false })
    const pool = makePool(guest, { hydrateTimeoutMs: 200, slackMs: 100 })
    const repo = await repoArchiveOf({ 'm1/App.tsx': 'm1 repo\n' })
    s3.put(`${ANCHOR}/repo.git.tar.gz`, repo.bytes, T0 + HOUR)
    s3.put('m1/project-src.tar.gz', tarOf({ 'App.tsx': 'm1 src\n' }), T0)

    await expect(pool.assign(ANCHOR, WS_ENV)).rejects.toThrow(/did not answer/)
    guest.releaseGitLayer()
    await Promise.all(guest.adopts)

    expect(pool.getAssigned(ANCHOR)).toBeUndefined()
    expect(untar(s3.body('m1/project-src.tar.gz')!)['App.tsx']).toBe('m1 src\n')
  })
})
