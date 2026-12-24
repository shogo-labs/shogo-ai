// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-737 acceptance — the source a published pod boots belongs to one published
 * ENVIRONMENT, not to the project.
 *
 * The unit tests either side of this seam assert the pieces: `repo-store.test.ts`
 * that a pod of an environment restores that environment's repo, and
 * `published-source-verdict.test.ts` that a pod which hydrated another commit is
 * not ready. Neither says the sentence the card is about, which is about a POD:
 *
 *   publish staging, then cold-boot production → ready, serving production's commit
 *   (and the reverse), with no staging publish able to darken production.
 *
 * So this composes the real boot decision end to end, the way
 * `initializePublished` makes it: hydrate from the store → read what it actually
 * got (the repo's HEAD, or the archive's stamp) → judge it against the sha the
 * publish stamped on the pod (`SHOGO_PUBLISHED_COMMIT_SHA`) → ask the readiness
 * gate. The regression it pins is the one that shipped: both environments wrote
 * `<projectId>/…`, so whichever published last was the only one that could boot.
 */

import { afterEach, describe, expect, test, mock } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import * as realS3 from '@aws-sdk/client-s3'

// --- in-memory S3 mock (registered before repo-store is imported) ------------

const s3store = new Map<string, Buffer>()

/**
 * Only the transport is faked: every command class stays the real one, so the
 * module keeps every named export the import graph links against (`s3-sync` and
 * `repo-store` name a dozen of them) and `instanceof` here still matches what the
 * production code constructs.
 */
class FakeS3Client {
  constructor(public cfg: any) {}
  async send(cmd: any): Promise<any> {
    if (cmd instanceof realS3.PutObjectCommand) {
      const body = cmd.input.Body
      if (Buffer.isBuffer(body)) {
        s3store.set(cmd.input.Key, body)
        return {}
      }
      const chunks: Buffer[] = []
      for await (const c of body as AsyncIterable<Buffer>) chunks.push(Buffer.from(c))
      s3store.set(cmd.input.Key, Buffer.concat(chunks))
      return {}
    }
    if (cmd instanceof realS3.HeadObjectCommand) {
      if (!s3store.has(cmd.input.Key)) throw new Error('NotFound')
      return { ETag: `"${s3store.get(cmd.input.Key)!.length}"` }
    }
    if (cmd instanceof realS3.GetObjectCommand) {
      const v = s3store.get(cmd.input.Key)
      if (!v) throw new Error('NoSuchKey')
      return { Body: Readable.from(v) }
    }
    throw new Error(`unexpected command: ${cmd?.constructor?.name}`)
  }
}

mock.module('@aws-sdk/client-s3', () => ({ ...realS3, S3Client: FakeS3Client }))

const {
  getHeadSha,
  packRepoArchive,
  publishedSourceArchiveExists,
  publishedSourceArchiveKey,
  publishedSourceRepoKey,
  publishedSourceStampKey,
  readPublishedSourceStamp,
  restorePublishedRepoFromStore,
} = await import('@shogo/shared-runtime/repo-store')
const { publishedSourceVerdict } = await import('./preview-manager')
const { computePublishedReadiness } = await import('./published-readiness')

// ---------------------------------------------------------------------------

const PROJECT = 'p1'
const NOOP = { log: () => {}, warn: () => {}, error: () => {} }
const cfg = { projectId: PROJECT, bucket: 'workspaces', logger: NOOP }

const dirs: string[] = []
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/** A committed source tree whose one tracked file names the environment it is. */
async function source(label: string): Promise<{ dir: string; sha: string }> {
  const dir = tmp(`qa737-src-${label}-`)
  git(dir, 'init', '--quiet', '--initial-branch=main')
  git(dir, 'config', 'user.email', 'qa@example.invalid')
  git(dir, 'config', 'user.name', 'QA')
  writeFileSync(join(dir, 'source.txt'), `${label}\n`)
  git(dir, 'add', '-A')
  git(dir, 'commit', '--quiet', '-m', `source: ${label}`)
  return { dir, sha: git(dir, 'rev-parse', 'HEAD') }
}

/** Put `dir`'s `.git` into the store at `key`, the way a publish writes it. */
async function storeRepo(dir: string, key: string): Promise<void> {
  const tar = join(tmpdir(), `qa737-${randomUUID()}.tar.gz`)
  await packRepoArchive(dir, tar)
  s3store.set(key, readFileSync(tar))
  rmSync(tar, { force: true })
}

function storeStamp(environment: string, sha: string): void {
  s3store.set(publishedSourceStampKey(PROJECT, environment), Buffer.from(`${sha}\n`))
}

interface Boot {
  restored: boolean
  /** What the pod can prove it hydrated: the repo's HEAD. */
  actual: string | null
  sourceFile: string | null
  verdict: { ok: boolean; reason: string | null }
  readiness: ReturnType<typeof computePublishedReadiness>
}

/**
 * Cold-boot a published pod of `environment` the way `initializePublished` does:
 * restore that environment's repo, then judge the HEAD against the sha this
 * publish stamped on the pod. `expected: null` is a pod rolled by an API that
 * predates the stamp.
 */
async function coldBootGit(environment: string, expected: string | null): Promise<Boot> {
  const pod = tmp(`qa737-pod-${environment}-`)
  const r = await restorePublishedRepoFromStore(pod, cfg, environment)
  const actual = r.restored ? await getHeadSha(pod) : null
  const verdict = publishedSourceVerdict({ expected, actual, source: 'git' })
  const readiness = computePublishedReadiness({
    apiReady: true,
    apiServerPhase: 'healthy',
    source: { expected, actual, ...verdict },
  })
  const sourceFile = r.restored ? readFileSync(join(pod, 'source.txt'), 'utf8').trim() : null
  return { restored: r.restored, actual, sourceFile, verdict, readiness }
}

/**
 * The archive fallback, as the pod decides it: its OWN environment's archive when
 * one exists, otherwise the legacy per-project object (a project published before
 * per-environment keying), then the stamp the same way.
 */
async function coldBootArchive(
  environment: string,
  expected: string | null,
): Promise<{ archiveKey: string; actual: string | null; readiness: ReturnType<typeof computePublishedReadiness> }> {
  const own = await publishedSourceArchiveExists(cfg, environment)
  const archiveKey = own
    ? publishedSourceArchiveKey(PROJECT, environment)
    : `${PROJECT}/project-src.tar.gz`
  const actual = await readPublishedSourceStamp(cfg, environment)
  const verdict = publishedSourceVerdict({ expected, actual, source: 's3' })
  const readiness = computePublishedReadiness({
    apiReady: true,
    apiServerPhase: 'healthy',
    source: { expected, actual, ...verdict },
  })
  return { archiveKey, actual, readiness }
}

// ---------------------------------------------------------------------------

describe('SHO-737: a published pod boots its own environment’s source', () => {
  test('production is ready on production’s commit after staging published last', async () => {
    s3store.clear()
    const prod = await source('production')
    const stg = await source('staging')
    // Production published, then staging published — the order that used to leave
    // production's repo and stamp holding staging's source.
    await storeRepo(prod.dir, publishedSourceRepoKey(PROJECT, 'production'))
    storeStamp('production', prod.sha)
    await storeRepo(stg.dir, publishedSourceRepoKey(PROJECT, 'staging'))
    storeStamp('staging', stg.sha)

    const boot = await coldBootGit('production', prod.sha)

    expect(boot.restored).toBe(true)
    expect(boot.actual).toBe(prod.sha)
    expect(boot.sourceFile).toBe('production')
    expect(boot.verdict).toEqual({ ok: true, reason: null })
    expect(boot.readiness.status).toBe(200)
    expect(boot.readiness.body).toEqual({ ready: true, apiServerPhase: 'healthy' })
  })

  test('staging is ready on staging’s commit after production published last', async () => {
    s3store.clear()
    const prod = await source('production')
    const stg = await source('staging')
    await storeRepo(stg.dir, publishedSourceRepoKey(PROJECT, 'staging'))
    storeStamp('staging', stg.sha)
    await storeRepo(prod.dir, publishedSourceRepoKey(PROJECT, 'production'))
    storeStamp('production', prod.sha)

    const boot = await coldBootGit('staging', stg.sha)

    expect(boot.actual).toBe(stg.sha)
    expect(boot.sourceFile).toBe('staging')
    expect(boot.readiness.status).toBe(200)
  })

  test('a production pod that hydrated staging’s source refuses to serve (the regression)', async () => {
    s3store.clear()
    const prod = await source('production')
    const stg = await source('staging')
    // What one shared `<projectId>/repo.git.tar.gz` did: staging's publish landed
    // on the object production boots, and production's stamp still named its own.
    await storeRepo(stg.dir, publishedSourceRepoKey(PROJECT, 'production'))
    storeStamp('production', prod.sha)

    const boot = await coldBootGit('production', prod.sha)

    expect(boot.actual).toBe(stg.sha)
    expect(boot.verdict.ok).toBe(false)
    expect(boot.verdict.reason).toContain('PUBLISHED_SOURCE_STALE')
    expect(boot.readiness.status).toBe(503)
    expect(boot.readiness.body).toMatchObject({ ready: false })
  })

  test('the archive fallback reads the environment’s own archive and stamp, not the other’s', async () => {
    s3store.clear()
    const prod = await source('production')
    const stg = await source('staging')
    s3store.set(publishedSourceArchiveKey(PROJECT, 'production'), Buffer.from('prod-archive'))
    storeStamp('production', prod.sha)
    s3store.set(publishedSourceArchiveKey(PROJECT, 'staging'), Buffer.from('stg-archive'))
    storeStamp('staging', stg.sha)

    const asProduction = await coldBootArchive('production', prod.sha)
    expect(asProduction.archiveKey).toBe(publishedSourceArchiveKey(PROJECT, 'production'))
    expect(asProduction.actual).toBe(prod.sha)
    expect(asProduction.readiness.status).toBe(200)

    const asStaging = await coldBootArchive('staging', stg.sha)
    expect(asStaging.archiveKey).toBe(publishedSourceArchiveKey(PROJECT, 'staging'))
    expect(asStaging.actual).toBe(stg.sha)
    expect(asStaging.readiness.status).toBe(200)
  })

  test('a staging publish does not make a production archive pod ready', async () => {
    s3store.clear()
    const prod = await source('production')
    const stg = await source('staging')
    // Only staging published: production has no archive of its own and no stamp,
    // so it must not boot staging's bytes and call them production.
    s3store.set(publishedSourceArchiveKey(PROJECT, 'staging'), Buffer.from('stg-archive'))
    storeStamp('staging', stg.sha)

    const boot = await coldBootArchive('production', prod.sha)

    expect(boot.actual).toBeNull()
    expect(boot.readiness.status).toBe(503)
    expect(JSON.stringify(boot.readiness.body)).toContain('PUBLISHED_SOURCE_UNVERIFIED')
  })

  test('a per-environment stamp wins over a legacy stamp that disagrees', async () => {
    s3store.clear()
    const prod = await source('production')
    const stg = await source('staging')
    // A source written before per-environment keying left `<projectId>/project-src.sha`
    // holding the last publisher's sha; the environment's own stamp is the truth.
    s3store.set(`${PROJECT}/project-src.sha`, Buffer.from(`${stg.sha}\n`))
    s3store.set(publishedSourceArchiveKey(PROJECT, 'production'), Buffer.from('prod-archive'))
    storeStamp('production', prod.sha)

    const boot = await coldBootArchive('production', prod.sha)

    expect(boot.actual).toBe(prod.sha)
    expect(boot.readiness.status).toBe(200)
  })

  test('back-compat: only the legacy keys exist ⇒ warn and serve (a pod rolled by an older API)', async () => {
    s3store.clear()
    const legacy = await source('legacy')
    await storeRepo(legacy.dir, `${PROJECT}/repo.git.tar.gz`)
    s3store.set(`${PROJECT}/project-src.sha`, Buffer.from(`${legacy.sha}\n`))

    const boot = await coldBootGit('production', null)

    expect(boot.actual).toBe(legacy.sha)
    expect(boot.verdict.ok).toBe(true)
    // Serving is right; silent serving is not.
    expect(boot.verdict.reason).toContain('no SHOGO_PUBLISHED_COMMIT_SHA')
    expect(boot.readiness.status).toBe(200)
  })

  test('the keys the pod reads are the keys the publish writes', async () => {
    // The invariant in one assertion: every published object a pod of `env` looks
    // at lives under that env's prefix, and the editing runtime's keys are a
    // different namespace entirely.
    for (const environment of ['production', 'staging']) {
      for (const key of [
        publishedSourceRepoKey(PROJECT, environment),
        publishedSourceArchiveKey(PROJECT, environment),
        publishedSourceStampKey(PROJECT, environment),
      ]) {
        expect(key.startsWith(`${PROJECT}/published/${environment}/`)).toBe(true)
      }
    }
    expect(publishedSourceRepoKey(PROJECT, 'production')).not.toBe(
      publishedSourceRepoKey(PROJECT, 'staging'),
    )
    expect(publishedSourceRepoKey(PROJECT, 'production')).not.toBe(`${PROJECT}/repo.git.tar.gz`)
  })
})
