// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-736 §B / SHO-737 §A acceptance — the wire between the metal host and its
 * guest, and the key the bytes land under.
 *
 * The card's invariant is one sentence: **the key the pod reads is the key the
 * publish wrote**. A published pod hydrates
 * `<projectId>/published/<environment>/repo.git.tar.gz` into `WORKSPACE_DIR` and
 * expects the project at the ROOT, so a metal-edited publish has to upload a
 * project-rooted repo under the PROJECT id and the publishing ENVIRONMENT — not
 * under the runtime key (`ws:proj:<id>`) the host uses for its own durable repo,
 * and not under the project alone, where a staging publish would overwrite the
 * source production boots.
 *
 * The unit tests either side of this seam stub the other side out: the pool test
 * stubs `savePublishedSourceRepo`, the shared-runtime test unpacks the tarball by
 * hand. This one runs the real host path against a guest stub that speaks the
 * real contract (a POST to `/pool/export-published-repo`, the sha in
 * `x-shogo-published-source-sha`, a gzipped `.git` body) and then restores what
 * was uploaded the way the pod does. It would catch a drifted header name, the
 * wrong object key, or a tarball that nests the app one directory down.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { MetalWarmPool, type AssignedVm } from './pool'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import type { SnapshotStore } from './snapshot-store'

const TAG = 'published/my-site'
/** Must match PUBLISHED_SOURCE_SHA_HEADER in pool.ts / server.ts. */
const SHA_HEADER = 'x-shogo-published-source-sha'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/** A project-rooted single-commit repo at `TAG`, packed the way the guest packs it. */
function guestRepo(dir: string): { sha: string; tarball: string } {
  const stage = join(dir, 'guest-stage')
  mkdirSync(join(stage, 'src'), { recursive: true })
  writeFileSync(join(stage, 'package.json'), '{"name":"app"}\n')
  writeFileSync(join(stage, 'src', 'index.ts'), 'export const answer = 42\n')
  git(stage, 'init', '--quiet', '--initial-branch=main')
  // A bare CI runner has no global git identity, and `git commit` refuses
  // without one. Set it on this throwaway repo, not on the checkout.
  git(stage, 'config', 'user.email', 'guest@example.invalid')
  git(stage, 'config', 'user.name', 'Guest')
  git(stage, 'add', '-A')
  git(stage, 'commit', '--quiet', '-m', `Published source (${TAG})`)
  git(stage, 'tag', TAG)
  const sha = git(stage, 'rev-parse', 'HEAD')
  const tarball = join(dir, 'guest-repo.git.tar.gz')
  execFileSync('tar', ['-czf', tarball, '-C', stage, '.git'])
  return { sha, tarball }
}

class TestPool extends MetalWarmPool {
  uploads: Array<{ projectId: string; key: string; path: string }> = []

  protected override async fetchRepoExport() {
    return null
  }

  protected override async guestHasRepoBundles() {
    return false
  }

  /** Capture what the host would have PUT: which object key, and which bytes. */
  protected override async uploadRepoGuarded(projectId: string, bytes: any, opts: any = {}): Promise<any> {
    const path = join((this as any).cfg.runDir, `uploaded-${this.uploads.length}.tar.gz`)
    await Bun.write(path, bytes)
    this.uploads.push({ projectId, key: opts.key ?? `${projectId}/repo.git.tar.gz`, path })
    return { status: 'written', etag: '"uploaded-1"' }
  }

  seed(projectId: string, fields: Partial<AssignedVm>): AssignedVm {
    const now = Date.now()
    const a: AssignedVm = {
      projectId,
      handle: { id: 'vm-1', agentUrl: 'http://127.0.0.1:1', guestIp: '127.0.0.1' } as any,
      assignedAt: now,
      lastTouchedAt: now,
      lastRealActivityAt: now,
      alwaysOn: false,
      ...fields,
    }
    ;(this as any).assigned.set(projectId, a)
    return a
  }
}

function makePool(dir: string): TestPool {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    sourceBackupIntervalMs: 60_000,
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  const fakeMgr = { procCount: () => 0, isRunning: () => true } as unknown as FirecrackerVMManager
  return new TestPool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
}

describe('SHO-736 §B: the repo a published pod restores', () => {
  let dir: string
  let server: ReturnType<typeof Bun.serve> | null = null
  let seen: any[] = []
  let repo: { sha: string; tarball: string }
  /** 200 with the repo, 204 for a tree with nothing to commit, 500 for a broken guest. */
  let mode: 'ok' | 'empty' | 'fail' = 'ok'

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qa-sho736-wire-'))
    repo = guestRepo(dir)
    seen = []
    mode = 'ok'
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push(await req.json().catch(() => null))
        if (mode === 'fail') return new Response('ENOSPC: no space left on device', { status: 500 })
        if (mode === 'empty') return new Response(null, { status: 204 })
        return new Response(readFileSync(repo.tarball), {
          headers: { 'content-type': 'application/gzip', [SHA_HEADER]: repo.sha },
        })
      },
    })
  })

  afterEach(() => {
    server?.stop(true)
    server = null
    rmSync(dir, { recursive: true, force: true })
  })

  function seededPool(): TestPool {
    const pool = makePool(dir)
    const a = pool.seed('ws:proj:p1', {})
    ;(a.handle as any).agentUrl = `http://127.0.0.1:${server!.port}`
    ;(pool as any).saveWorkspaceMembersToStore = async () => []
    return pool
  }

  test('uploads the guest repo under the publishing ENVIRONMENT key, at the published tag', async () => {
    const pool = seededPool()

    const out = await pool.backupSourceNow('p1', { publishedTag: TAG, environment: 'production' })

    expect(out.failed).toEqual([])
    // The guest is asked for the project's own subtree — not the merged root,
    // which would ship `<projectId>/…` paths and nest the app one dir down.
    expect(seen).toEqual([{ dir: '/app/workspace/p1', tag: TAG }])
    // The key a published pod of that environment reads, NOT the runtime key the
    // host persists its own durable repo under, and NOT the project alone — that
    // is what let a staging publish overwrite production's source (SHO-737).
    expect(pool.uploads.map((u) => u.key)).toEqual(['p1/published/production/repo.git.tar.gz'])
    // The sha the publish stamps on the pod is the commit the guest created.
    expect(out.repos).toEqual([
      { runtimeKey: 'ws:proj:p1', written: true, etag: '"uploaded-1"', sha: repo.sha },
    ])
  })

  test('publishing staging writes nothing outside staging, and production nothing outside production', async () => {
    const pool = seededPool()

    await pool.backupSourceNow('p1', { publishedTag: TAG, environment: 'staging' })
    await pool.backupSourceNow('p1', { publishedTag: TAG, environment: 'production' })

    // Two publishes, two prefixes, no shared object: whichever environment
    // published last leaves the other one's source intact.
    expect(pool.uploads.map((u) => u.key)).toEqual([
      'p1/published/staging/repo.git.tar.gz',
      'p1/published/production/repo.git.tar.gz',
    ])
    for (const upload of pool.uploads) {
      const environment = upload.key.includes('/staging/') ? 'staging' : 'production'
      expect(upload.key.startsWith(`p1/published/${environment}/`)).toBe(true)
    }
  })

  test('a publish that names no environment writes nothing', async () => {
    const pool = seededPool()

    const out = await pool.backupSourceNow('p1', { publishedTag: TAG })

    expect(out.repos).toEqual([
      { runtimeKey: 'ws:proj:p1', written: false, etag: null, sha: null, reason: 'the publish named no environment' },
    ])
    expect(pool.uploads).toEqual([])
  })

  test('what lands there restores the way the pod restores it', async () => {
    const pool = seededPool()
    await pool.backupSourceNow('p1', { publishedTag: TAG, environment: 'production' })

    // `restoreRepoFromStore` untars into WORKSPACE_DIR and resets to HEAD;
    // `initializePublished` then checks out the published pointer.
    const work = join(dir, 'pod')
    mkdirSync(work, { recursive: true })
    execFileSync('tar', ['-xzf', pool.uploads[0].path, '-C', work])
    git(work, 'reset', '--hard', 'HEAD')
    git(work, 'checkout', '--quiet', TAG)

    expect(git(work, 'rev-parse', 'HEAD')).toBe(repo.sha)
    expect(readFileSync(join(work, 'package.json'), 'utf8')).toContain('app')
    expect(readFileSync(join(work, 'src', 'index.ts'), 'utf8')).toContain('answer = 42')
    // The bug this replaces: the project nested under its own id.
    expect(existsSync(join(work, 'p1'))).toBe(false)
  })

  test('a guest with nothing to commit is an unwritten repo, not a bogus one', async () => {
    mode = 'empty'
    const pool = seededPool()

    const out = await pool.backupSourceNow('p1', { publishedTag: TAG, environment: 'production' })

    expect(out.repos).toEqual([
      {
        runtimeKey: 'ws:proj:p1',
        written: false,
        etag: null,
        sha: null,
        reason: 'the guest exported no published source',
      },
    ])
    // Nothing was uploaded, so the publish refuses instead of rolling a revision
    // that would boot the previous source.
    expect(pool.uploads).toEqual([])
  })

  test('a guest that cannot export reports why, so the publish can refuse', async () => {
    mode = 'fail'
    const pool = seededPool()

    const out = await pool.backupSourceNow('p1', { publishedTag: TAG, environment: 'production' })

    expect(out.repos).toHaveLength(1)
    expect(out.repos[0].written).toBe(false)
    expect(out.repos[0].sha).toBeNull()
    expect(out.repos[0].reason).toContain('/pool/export-published-repo failed (500)')
    expect(out.repos[0].reason).toContain('ENOSPC')
    expect(pool.uploads).toEqual([])
  })
})
