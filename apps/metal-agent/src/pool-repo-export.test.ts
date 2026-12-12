// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * pool — `.git` export cost: the periodic sweep skips a HEAD that is already
 * durable and backs off failures, and the guest's export is spooled to disk
 * under a size cap rather than buffered in the agent's heap.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import {
  ExportTooLargeError,
  MetalWarmPool,
  spoolResponse,
  type AssignedVm,
  type RepoExport,
} from './pool'
import type { RepoBody, RepoLineage, RepoWriteOutcome } from './repo-archive'
import type { FirecrackerVMManager, FcVmHandle } from './firecracker-vm-manager'
import type { SnapshotStore } from './snapshot-store'

const HANDLE = { id: 'vm-1', agentUrl: 'http://10.0.0.9:8080', guestIp: '10.0.0.9' } as any

class SweepPool extends MetalWarmPool {
  exports = 0
  uploads = 0
  failExport: Error | null = null
  payload = new Uint8Array([1, 2, 3])
  outcome: RepoWriteOutcome = { status: 'written', etag: '"e"' }

  protected override async guestHasRepoBundles(): Promise<boolean> {
    return false
  }

  protected override async fetchRepoExport(_handle: FcVmHandle, _token?: string): Promise<RepoExport | null> {
    this.exports++
    if (this.failExport) throw this.failExport
    return { bytes: this.payload, rootCommitAt: null }
  }

  protected override async uploadRepoGuarded(
    _projectId: string,
    _bytes: RepoBody,
    _opts: { lineage: RepoLineage; preserveOnRefusal?: boolean },
  ): Promise<RepoWriteOutcome> {
    this.uploads++
    return this.outcome
  }

  add(projectId: string, extra: Partial<AssignedVm> = {}): AssignedVm {
    const a = {
      projectId,
      handle: HANDLE,
      assignedAt: Date.now(),
      lastTouchedAt: Date.now(),
      runtimeToken: 'tok',
      ...extra,
    } as AssignedVm
    ;(this as any).assigned.set(projectId, a)
    return a
  }
}

/** Uses the real `fetchRepoExport`; captures what reaches the uploader. */
class SpoolPool extends SweepPool {
  uploaded: Array<{ size: number; text: string; path?: string }> = []

  protected override fetchRepoExport(handle: FcVmHandle, token?: string): Promise<RepoExport | null> {
    return (MetalWarmPool.prototype as any).fetchRepoExport.call(this, handle, token)
  }

  protected override async uploadRepoGuarded(
    _projectId: string,
    bytes: RepoBody,
    _opts: { lineage: RepoLineage },
  ): Promise<RepoWriteOutcome> {
    if (bytes instanceof Uint8Array) throw new Error('expected a file-backed export')
    this.uploaded.push({ size: bytes.size, text: await bytes.text(), path: bytes.name })
    return this.outcome
  }

  get spoolDir(): string {
    return this.exportSpoolDir
  }
}

function makeCfg(dir: string): typeof config {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  return cfg
}

function makePool<T extends MetalWarmPool>(Ctor: new (...args: any[]) => T, dir: string): T {
  const fakeMgr = { procCount: () => 0, isRunning: () => true } as unknown as FirecrackerVMManager
  return new Ctor(fakeMgr, makeCfg(dir), { kind: 'none' } as unknown as SnapshotStore)
}

describe('exportAllRepos', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-repo-sweep-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('skips a VM whose reported HEAD is already durable', async () => {
    const pool = makePool(SweepPool, dir)
    const a = pool.add('p1', { repoParentEtag: '"old"', repoHeadSha: 'aaa' })

    expect(await pool.exportAllRepos()).toBe(1)
    expect(a.repoExportedHeadSha).toBe('aaa')
    expect(await pool.exportAllRepos()).toBe(0)
    expect(pool.exports).toBe(1)

    a.repoHeadSha = 'bbb'
    pool.payload = new Uint8Array([4, 5, 6])
    expect(await pool.exportAllRepos()).toBe(1)
    expect(pool.exports).toBe(2)
    expect(a.repoExportedHeadSha).toBe('bbb')
  })

  test('a guest that reports no HEAD is exported every sweep, but unchanged bytes are not re-uploaded', async () => {
    const pool = makePool(SweepPool, dir)
    pool.add('p1', { repoParentEtag: '"old"' })
    expect(await pool.exportAllRepos()).toBe(1)
    expect(await pool.exportAllRepos()).toBe(0)
    expect(pool.exports).toBe(2)
    expect(pool.uploads).toBe(1)

    pool.payload = new Uint8Array([9])
    expect(await pool.exportAllRepos()).toBe(1)
    expect(pool.uploads).toBe(2)
  })

  test('unchanged bytes under a new HEAD are not re-uploaded, and the HEAD counts as durable', async () => {
    const pool = makePool(SweepPool, dir)
    const a = pool.add('p1', { repoParentEtag: '"old"', repoHeadSha: 'aaa' })
    await pool.exportAllRepos()
    a.repoHeadSha = 'bbb'
    expect(await pool.exportAllRepos()).toBe(0)
    expect(pool.uploads).toBe(1)
    expect(a.repoExportedHeadSha).toBe('bbb')
  })

  test('a quarantined export also counts as handled for that HEAD', async () => {
    const pool = makePool(SweepPool, dir)
    pool.outcome = { status: 'conflict', quarantineKey: 'conflict/p1/x', reason: 'lineage' }
    const a = pool.add('p1', { repoParentEtag: '"old"', repoHeadSha: 'aaa' })
    await pool.exportAllRepos()
    await pool.exportAllRepos()
    expect(pool.exports).toBe(1)
    expect(a.repoExportedHeadSha).toBe('aaa')
  })

  test('a quarantined export is not quarantined again with the same bytes', async () => {
    const pool = makePool(SweepPool, dir)
    pool.outcome = { status: 'conflict', quarantineKey: 'conflict/p1/x', reason: 'lineage' }
    pool.add('p1', { repoParentEtag: '"old"' })
    await pool.exportAllRepos()
    await pool.exportAllRepos()
    expect(pool.uploads).toBe(1)
  })

  test('a lost export is retried on the next sweep', async () => {
    const pool = makePool(SweepPool, dir)
    pool.outcome = { status: 'skipped' }
    const a = pool.add('p1', { repoParentEtag: '"old"', repoHeadSha: 'aaa' })
    await pool.exportAllRepos()
    await pool.exportAllRepos()
    expect(pool.exports).toBe(2)
    expect(pool.uploads).toBe(2)
    expect(a.repoExportedHeadSha).toBeUndefined()
    expect(a.repoExportSha).toBeUndefined()
  })

  test('failures back off exponentially and reset on success', async () => {
    const pool = makePool(SweepPool, dir)
    pool.failExport = new Error('timed out')
    const a = pool.add('p1', { repoParentEtag: '"old"', repoHeadSha: 'aaa' })
    const t0 = 1_000_000

    await pool.exportAllRepos(t0)
    expect(a.repoExportFailures).toBe(1)
    expect(a.repoExportRetryAt).toBe(t0 + 60_000)

    await pool.exportAllRepos(t0 + 30_000)
    expect(pool.exports).toBe(1)

    await pool.exportAllRepos(t0 + 60_000)
    expect(pool.exports).toBe(2)
    expect(a.repoExportRetryAt).toBe(t0 + 60_000 + 120_000)

    a.repoExportFailures = 10
    await pool.exportAllRepos(t0 + 10 * 60 * 60_000)
    expect(a.repoExportRetryAt).toBe(t0 + 10 * 60 * 60_000 + 30 * 60_000)

    pool.failExport = null
    await pool.exportAllRepos(t0 + 24 * 60 * 60_000)
    expect(a.repoExportFailures).toBe(0)
    expect(a.repoExportRetryAt).toBeUndefined()
    expect(a.repoExportedHeadSha).toBe('aaa')
  })
})

describe('spoolResponse', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-spool-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('writes a streamed body to disk and returns its size', async () => {
    const chunks = [new Uint8Array(1000).fill(1), new Uint8Array(500).fill(2)]
    const body = new ReadableStream({
      start(c) {
        for (const ch of chunks) c.enqueue(ch)
        c.close()
      },
    })
    const path = join(dir, 'out')
    const spooled = await spoolResponse(new Response(body), path, 10_000)
    expect(spooled.size).toBe(1500)
    const written = new Uint8Array(await Bun.file(path).arrayBuffer())
    expect(written.byteLength).toBe(1500)
    expect(spooled.sha256).toBe(new Bun.CryptoHasher('sha256').update(written).digest('hex'))
    expect(written[999]).toBe(1)
    expect(written[1000]).toBe(2)
  })

  test('refuses a declared Content-Length over the cap without reading', async () => {
    const res = new Response('x'.repeat(100), { headers: { 'content-length': '100' } })
    await expect(spoolResponse(res, join(dir, 'out'), 10)).rejects.toBeInstanceOf(ExportTooLargeError)
    expect(existsSync(join(dir, 'out'))).toBe(false)
  })

  test('stops reading a chunked body once it passes the cap', async () => {
    let pulled = 0
    const body = new ReadableStream({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(64))
      },
    })
    const err = await spoolResponse(new Response(body), join(dir, 'out'), 200).catch((e) => e)
    expect(err).toBeInstanceOf(ExportTooLargeError)
    expect(err.bytes).toBe(256)
    expect(pulled).toBeLessThan(10)
  })
})

describe('fetchRepoExport spools to disk', () => {
  let dir: string
  let server: ReturnType<typeof Bun.serve>
  let reply: () => Response | Promise<Response>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-repo-spool-'))
    server = Bun.serve({ port: 0, fetch: () => reply() })
  })
  afterEach(() => {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })

  const handle = () => ({ ...HANDLE, agentUrl: `http://127.0.0.1:${server.port}` })

  test('uploads the export from a spool file and removes it afterwards', async () => {
    reply = () => new Response('repo-bytes', { headers: { 'x-shogo-repo-root-commit-at': '0' } })
    const pool = makePool(SpoolPool, dir)
    const a = pool.add('p1', { handle: handle(), repoParentEtag: '"old"' })

    expect(await pool.saveRepoToStore(a)).toBe(true)
    expect(pool.uploaded).toHaveLength(1)
    expect(pool.uploaded[0].text).toBe('repo-bytes')
    expect(pool.uploaded[0].size).toBe(10)
    expect(pool.uploaded[0].path!.startsWith(pool.spoolDir)).toBe(true)
    expect(readdirSync(pool.spoolDir)).toEqual([])
  })

  test('a slow export is measured against the repo-export clock, not the hydrate one', async () => {
    // The repo route bills more than a transfer (git flush, LFS push, pack,
    // then spooling here), so a repo that takes longer than a hydrate round
    // trip must still export. Before the fix this aborted at hydrateTimeoutMs.
    reply = async () => {
      await Bun.sleep(250)
      return new Response('repo-bytes')
    }
    const cfg = { ...makeCfg(dir), hydrateTimeoutMs: 50, exportTimeoutMs: 5_000 } as typeof config
    const fakeMgr = { procCount: () => 0, isRunning: () => true } as unknown as FirecrackerVMManager
    const pool = new SpoolPool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
    const a = pool.add('p1', { handle: handle(), repoParentEtag: '"old"' })

    expect(await pool.saveRepoToStore(a)).toBe(true)
    expect(pool.uploaded).toHaveLength(1)
  })

  test('an identical spooled export is not uploaded again', async () => {
    reply = () => new Response('repo-bytes')
    const pool = makePool(SpoolPool, dir)
    const a = pool.add('p1', { handle: handle(), repoParentEtag: '"old"' })

    expect(await pool.saveRepoToStore(a)).toBe(true)
    expect(await pool.saveRepoToStore(a)).toBe(false)
    expect(pool.uploaded).toHaveLength(1)
    expect(readdirSync(pool.spoolDir)).toEqual([])

    reply = () => new Response('repo-bytes-2')
    expect(await pool.saveRepoToStore(a)).toBe(true)
    expect(pool.uploaded).toHaveLength(2)
  })

  test('an empty export uploads nothing and leaves no spool file', async () => {
    reply = () => new Response('')
    const pool = makePool(SpoolPool, dir)
    const a = pool.add('p1', { handle: handle(), repoParentEtag: '"old"' })

    expect(await pool.saveRepoToStore(a)).toBe(false)
    expect(pool.uploaded).toHaveLength(0)
    expect(readdirSync(pool.spoolDir)).toEqual([])
  })

  test('the spool file is removed when the upload throws', async () => {
    reply = () => new Response('repo-bytes')
    const pool = makePool(SpoolPool, dir)
    ;(pool as any).uploadRepoGuarded = async () => {
      throw new Error('s3 down')
    }
    const a = pool.add('p1', { handle: handle(), repoParentEtag: '"old"' })

    await expect(pool.saveRepoToStore(a)).rejects.toThrow('s3 down')
    expect(readdirSync(pool.spoolDir)).toEqual([])
  })

  test('a stale spool dir is emptied when the pool starts', () => {
    const cfg = makeCfg(dir)
    const stale = join(cfg.runDir, 'exports')
    mkdirSync(stale, { recursive: true })
    writeFileSync(join(stale, 'old.tar.gz'), 'x')
    const fakeMgr = { procCount: () => 0, isRunning: () => true } as unknown as FirecrackerVMManager
    new SpoolPool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
    expect(existsSync(stale)).toBe(false)
  })
})

/**
 * Every guest `/pool/export*` route was billed to the hydrate clock (60 s). Export is fail-closed,
 * so a workspace whose export missed that clock could never be backed up or rotated — the largest
 * ones were permanently stuck. Member source and writable state are the two that lose data, so
 * they get their own cover here; the repo route is covered above.
 */
describe('export clock covers every export route', () => {
  let dir: string
  let server: ReturnType<typeof Bun.serve>
  let reply: () => Response | Promise<Response>

  class ExposePool extends MetalWarmPool {
    callExport(h: FcVmHandle, token?: string, d?: string) {
      return (MetalWarmPool.prototype as any).fetchExport.call(this, h, token, d)
    }
    callDataExport(h: FcVmHandle, token?: string) {
      return (MetalWarmPool.prototype as any).fetchDataExport.call(this, h, token)
    }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-export-clock-'))
    server = Bun.serve({ port: 0, fetch: () => reply() })
  })
  afterEach(() => {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })

  const handle = () => ({ ...HANDLE, agentUrl: `http://127.0.0.1:${server.port}` })
  const slowPool = () => {
    const cfg = { ...makeCfg(dir), hydrateTimeoutMs: 50, exportTimeoutMs: 5_000 } as typeof config
    const fakeMgr = { procCount: () => 0, isRunning: () => true } as unknown as FirecrackerVMManager
    return new ExposePool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
  }

  test('a slow member-source export survives a hydrate-short clock', async () => {
    reply = async () => {
      await Bun.sleep(200)
      return new Response('source-bytes')
    }
    const pool = slowPool()

    const body = await pool.callExport(handle(), 'tok', '/app/workspace/p1')
    expect(body).not.toBeNull()
    expect(await (body as any).text()).toBe('source-bytes')
  })

  test('a slow writable-state export survives a hydrate-short clock', async () => {
    reply = async () => {
      await Bun.sleep(200)
      const payload = 'db-bytes'
      return new Response(payload, { headers: { etag: '"db1"', 'content-length': String(payload.length) } })
    }
    const pool = slowPool()

    const res = await pool.callDataExport(handle(), 'tok')
    expect(res).not.toBe('unchanged')
    expect(res).not.toBeNull()
    expect(await (res as any).body.text()).toBe('db-bytes')
    expect((res as any).tag).toBe('"db1"')
  })
})
