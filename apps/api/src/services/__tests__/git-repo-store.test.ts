// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit tests for the API-side hydrate-only repo store.
 *
 * Focus: the ETag-freshness contract. In the pod-owned model the pod
 * updates the durable object out-of-band, so a warm API pod must
 * re-hydrate when the object's ETag advances and otherwise serve its
 * local copy. We back the S3 client with an in-memory store (real `tar` +
 * real `git reset --hard`) so the tarball genuinely round-trips.
 */

import { describe, test, expect, beforeAll, mock } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'

// In-memory object store keyed by S3 key → { body, etag }.
const objects = new Map<string, { body: Buffer; etag: string }>()

mock.module('@aws-sdk/client-s3', () => {
  class GetObjectCommand { constructor(public input: any) {} }
  class HeadObjectCommand { constructor(public input: any) {} }
  class S3Client {
    constructor(public cfg: any) {}
    async send(cmd: any): Promise<any> {
      if (cmd instanceof HeadObjectCommand) {
        const o = objects.get(cmd.input.Key)
        if (!o) throw new Error('NotFound')
        return { ETag: o.etag }
      }
      if (cmd instanceof GetObjectCommand) {
        const o = objects.get(cmd.input.Key)
        if (!o) throw new Error('NoSuchKey')
        return { Body: Readable.from(o.body), ETag: o.etag }
      }
      throw new Error(`unexpected command ${cmd?.constructor?.name}`)
    }
  }
  return { S3Client, GetObjectCommand, HeadObjectCommand }
})

const { hydrateRepo } = await import('../git-repo-store')
const { safeGitEnv } = await import('../../lib/git-safety')
const { buildRepoBundle, parseRepoManifest, readRepoSnapshotFields, REPO_MANIFEST_VERSION } = await import(
  '@shogo/shared-runtime/repo-bundles'
)

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Build a `.git` tarball buffer from a fresh repo containing `file`/`contents`. */
function makeRepoTarball(file: string, contents: string): { buf: Buffer; sha: string } {
  const repo = tmp('hydrate-src-')
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo, stdio: 'pipe' })
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo, stdio: 'pipe' })
    writeFileSync(join(repo, file), contents)
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' })
    execFileSync('git', ['commit', '-m', 'c', '--no-verify'], { cwd: repo, stdio: 'pipe' })
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf-8' }).trim()
    const tar = join(tmp('hydrate-tar-'), 't.tar.gz')
    execFileSync('tar', ['-czf', tar, '-C', repo, '.git'], { stdio: 'pipe' })
    return { buf: readFileSync(tar), sha }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

beforeAll(() => {
  process.env.S3_WORKSPACES_BUCKET = 'ws-bucket'
})

describe('hydrateRepo — no object storage configured', () => {
  test('returns no-object-storage when bucket unset', async () => {
    const saved = process.env.S3_WORKSPACES_BUCKET
    delete process.env.S3_WORKSPACES_BUCKET
    const dir = tmp('hydrate-nob-')
    try {
      const r = await hydrateRepo('p-nob', dir)
      expect(r.ok).toBe(true)
      expect(r.reason).toBe('no-object-storage')
    } finally {
      process.env.S3_WORKSPACES_BUCKET = saved
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('hydrateRepo — ETag freshness', () => {
  test('downloads on first hydrate, serves warm copy when ETag unchanged, re-hydrates when it advances', async () => {
    objects.clear()
    const projectId = 'p-fresh'
    const key = `${projectId}/repo.git.tar.gz`
    const dst = tmp('hydrate-dst-')
    try {
      // v1 in the store.
      const v1 = makeRepoTarball('app.ts', 'v1\n')
      objects.set(key, { body: v1.buf, etag: '"v1"' })

      // First hydrate → downloads + extracts.
      const r1 = await hydrateRepo(projectId, dst)
      expect(r1.changed).toBe(true)
      expect(existsSync(join(dst, '.git'))).toBe(true)
      expect(readFileSync(join(dst, 'app.ts'), 'utf-8')).toBe('v1\n')

      // Second hydrate, same ETag → warm reuse, no re-download.
      const r2 = await hydrateRepo(projectId, dst)
      expect(r2.changed).toBe(false)
      expect(r2.reason).toBe('already-local-fresh')

      // Advance the object (new ETag) → must re-hydrate the newer tree.
      const v2 = makeRepoTarball('app.ts', 'v2-updated\n')
      objects.set(key, { body: v2.buf, etag: '"v2"' })
      const r3 = await hydrateRepo(projectId, dst)
      expect(r3.changed).toBe(true)
      expect(readFileSync(join(dst, 'app.ts'), 'utf-8')).toBe('v2-updated\n')
    } finally {
      rmSync(dst, { recursive: true, force: true })
    }
  })

  test('no-remote-repo when the object is absent', async () => {
    objects.clear()
    const dir = tmp('hydrate-missing-')
    try {
      const r = await hydrateRepo('p-missing', dir)
      expect(r.ok).toBe(true)
      expect(r.reason).toBe('no-remote-repo')
      expect(existsSync(join(dir, '.git'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * Store a repo in the incremental format: one base bundle plus a manifest, the
 * way the metal writer does. Returns the work dir so tests can clean it up.
 */
async function putIncrementalRepo(projectId: string, repo: string): Promise<void> {
  const work = tmp('hydrate-bundle-work-')
  const built = await buildRepoBundle(repo, { previous: null, workDir: work })
  if (!built) throw new Error('expected a bundle for a non-empty repo')
  const bundle = readFileSync(built.path)
  objects.set(`${projectId}/repo/bundles/${built.entry.sha256}.bundle`, { body: bundle, etag: '"b"' })
  const fields = await readRepoSnapshotFields(repo)
  const manifest = parseRepoManifest({
    v: REPO_MANIFEST_VERSION,
    head: fields.head,
    refs: fields.refs,
    config: fields.config,
    rootCommitAt: null,
    bundles: [built.entry],
  })
  objects.set(`${projectId}/repo/manifest.json`, {
    body: Buffer.from(JSON.stringify(manifest)),
    etag: '"m1"',
  })
  rmSync(work, { recursive: true, force: true })
}

function makeSourceRepo(file: string, contents: string): string {
  const repo = tmp('hydrate-manifest-src-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo, stdio: 'pipe' })
  writeFileSync(join(repo, file), contents)
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'c', '--no-verify'], { cwd: repo, stdio: 'pipe' })
  return repo
}

/**
 * A repo whose config and hooks would write `marker` if git ever honored them
 * during hydrate: a smudge filter on every file, an fsmonitor command, and a
 * post-checkout hook. Configured after the commit so the source repo itself
 * never runs them.
 */
function makeHostileRepo(marker: string): string {
  const repo = tmp('hydrate-hostile-src-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo, stdio: 'pipe' })
  writeFileSync(join(repo, '.gitattributes'), '* filter=evil\n')
  writeFileSync(join(repo, 'app.ts'), 'safe\n')
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'c', '--no-verify'], { cwd: repo, stdio: 'pipe' })
  const touch = `sh -c 'touch ${marker}; cat'`
  execFileSync('git', ['config', 'filter.evil.smudge', touch], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'filter.evil.required', 'true'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['config', 'core.fsmonitor', touch], { cwd: repo, stdio: 'pipe' })
  const hook = join(repo, '.git', 'hooks', 'post-checkout')
  writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`)
  chmodSync(hook, 0o755)
  return repo
}

function expectSanitized(dst: string, marker: string): void {
  expect(existsSync(marker)).toBe(false)
  expect(readFileSync(join(dst, 'app.ts'), 'utf-8')).toBe('safe\n')
  expect(existsSync(join(dst, '.git', 'hooks'))).toBe(false)
  const config = readFileSync(join(dst, '.git', 'config'), 'utf-8')
  expect(config).not.toContain('fsmonitor')
  expect(config).not.toContain('evil')
  expect(execFileSync('git', ['config', 'user.name'], { cwd: dst, encoding: 'utf-8' }).trim()).toBe('t')
}

describe('hydrateRepo — untrusted repo contents', () => {
  test('a legacy tarball cannot run hooks or config commands, or place files outside .git', async () => {
    objects.clear()
    const marker = join(tmp('hydrate-marker-'), 'pwned')
    const src = makeHostileRepo(marker)
    writeFileSync(join(src, 'planted.txt'), 'not from git\n')
    const tar = join(tmp('hydrate-hostile-tar-'), 't.tar.gz')
    execFileSync('tar', ['-czf', tar, '-C', src, '.git', 'planted.txt'], { stdio: 'pipe' })
    objects.set('p-hostile/repo.git.tar.gz', { body: readFileSync(tar), etag: '"h"' })
    const dst = tmp('hydrate-hostile-dst-')
    try {
      const r = await hydrateRepo('p-hostile', dst)
      expect(r).toEqual({ ok: true, changed: true })
      expectSanitized(dst, marker)
      expect(existsSync(join(dst, 'planted.txt'))).toBe(false)
    } finally {
      rmSync(src, { recursive: true, force: true })
      rmSync(dst, { recursive: true, force: true })
    }
  })

  test('git children get a scrubbed environment with hooks forced off', () => {
    process.env.SHOGO_TEST_SECRET = 'do-not-leak'
    try {
      const env = safeGitEnv({ PATH_INFO: '/p/.git/info/refs' })
      expect(env.SHOGO_TEST_SECRET).toBeUndefined()
      expect(env.PATH).toBe(process.env.PATH)
      expect(env.PATH_INFO).toBe('/p/.git/info/refs')
      const out = execFileSync('git', ['config', '--get', 'core.hooksPath'], { env, encoding: 'utf-8' })
      expect(out.trim()).toBe('/dev/null')
    } finally {
      delete process.env.SHOGO_TEST_SECRET
    }
  })
})

describe('hydrateRepo — incremental manifest', () => {
  test('restores the repo from the manifest and its bundles', async () => {
    objects.clear()
    const src = makeSourceRepo('app.ts', 'from-bundle\n')
    const dst = tmp('hydrate-manifest-dst-')
    try {
      await putIncrementalRepo('p-manifest', src)
      const r = await hydrateRepo('p-manifest', dst)
      expect(r).toEqual({ ok: true, changed: true })
      expect(readFileSync(join(dst, 'app.ts'), 'utf-8')).toBe('from-bundle\n')
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dst, encoding: 'utf-8' }).trim()).toBe(
        execFileSync('git', ['rev-parse', 'HEAD'], { cwd: src, encoding: 'utf-8' }).trim(),
      )
      // Same manifest etag again: serve the warm copy.
      expect((await hydrateRepo('p-manifest', dst)).reason).toBe('already-local-fresh')
    } finally {
      rmSync(src, { recursive: true, force: true })
      rmSync(dst, { recursive: true, force: true })
    }
  })

  test('the manifest wins over a legacy tarball that is older', async () => {
    objects.clear()
    const stale = makeRepoTarball('app.ts', 'stale-tarball\n')
    objects.set('p-precedence/repo.git.tar.gz', { body: stale.buf, etag: '"tar"' })
    const src = makeSourceRepo('app.ts', 'current\n')
    const dst = tmp('hydrate-precedence-dst-')
    try {
      await putIncrementalRepo('p-precedence', src)
      await hydrateRepo('p-precedence', dst)
      expect(readFileSync(join(dst, 'app.ts'), 'utf-8')).toBe('current\n')
    } finally {
      rmSync(src, { recursive: true, force: true })
      rmSync(dst, { recursive: true, force: true })
    }
  })

  test('a corrupt bundle fails closed and leaves no .git behind', async () => {
    objects.clear()
    const src = makeSourceRepo('app.ts', 'x\n')
    const dst = tmp('hydrate-corrupt-dst-')
    try {
      await putIncrementalRepo('p-corrupt', src)
      const manifest = JSON.parse(objects.get('p-corrupt/repo/manifest.json')!.body.toString())
      const key = `p-corrupt/repo/bundles/${manifest.bundles[0].sha256}.bundle`
      objects.set(key, { body: Buffer.from('not a bundle'), etag: '"bad"' })
      const r = await hydrateRepo('p-corrupt', dst)
      expect(r.ok).toBe(false)
      expect(r.reason).toMatch(/checksum|bytes/)
      expect(existsSync(join(dst, '.git'))).toBe(false)
    } finally {
      rmSync(src, { recursive: true, force: true })
      rmSync(dst, { recursive: true, force: true })
    }
  })

  test('a manifest config that names commands is stripped before checkout', async () => {
    objects.clear()
    const marker = join(tmp('hydrate-marker-'), 'pwned')
    const src = makeHostileRepo(marker)
    const dst = tmp('hydrate-hostile-manifest-dst-')
    try {
      await putIncrementalRepo('p-hostile-manifest', src)
      expect(objects.get('p-hostile-manifest/repo/manifest.json')!.body.toString()).toContain('fsmonitor')
      const r = await hydrateRepo('p-hostile-manifest', dst)
      expect(r).toEqual({ ok: true, changed: true })
      expectSanitized(dst, marker)
    } finally {
      rmSync(src, { recursive: true, force: true })
      rmSync(dst, { recursive: true, force: true })
    }
  })

  test('an unreadable manifest fails closed instead of falling back to the tarball', async () => {
    objects.clear()
    const legacy = makeRepoTarball('app.ts', 'legacy\n')
    objects.set('p-broken/repo.git.tar.gz', { body: legacy.buf, etag: '"tar"' })
    objects.set('p-broken/repo/manifest.json', { body: Buffer.from('{"v":99}'), etag: '"m"' })
    const dst = tmp('hydrate-broken-dst-')
    try {
      const r = await hydrateRepo('p-broken', dst)
      expect(r.ok).toBe(false)
      expect(r.reason).toMatch(/manifest unreadable/)
      expect(existsSync(join(dst, '.git'))).toBe(false)
    } finally {
      rmSync(dst, { recursive: true, force: true })
    }
  })
})
