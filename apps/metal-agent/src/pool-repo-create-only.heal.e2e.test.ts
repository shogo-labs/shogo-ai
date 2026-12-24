// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * End-to-end: a create-only VM that finds an existing durable repo.
 *
 * This is the shape behind 2,286 `etag=none` refusals a day. A VM is assigned
 * when the project has no durable repo, so it is create-only (`repoLinked`, no
 * parent etag). A durable repo then appears — another VM of the same workspace
 * wrote it, or the project was restored — and from that moment every export is
 * refused: promotion is skipped because the VM's history began on its own boot,
 * so superseding would discard the durable history, and nothing else ran. Every
 * sweep and every rotation wrote one more `conflict/` copy and the repo never
 * advanced again (SHO-711 §3).
 *
 * Real here: the pool, the S3 conditional writer against an object store that
 * enforces If-Match/If-None-Match, the guest's bundle export and its
 * `/pool/repo-reconcile` (the SHO-442 heal). Fake: the VM.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MetalWarmPool } from './pool'
import type { SnapshotStore } from './snapshot-store'
import {
  FakeHost,
  FakeS3,
  fakeHostConfig,
  git,
  putRepoBundles,
  useFakeS3Env,
  type FakeGuest,
  type GuestKind,
} from './test-harness/fake-metal-host'

const ENV = { RUNTIME_AUTH_SECRET: 'tok' }
const MANIFEST = 'p1/repo/manifest.json'

let restoreEnv: () => void
const cleanups: Array<() => void> = []
beforeAll(() => {
  restoreEnv = useFakeS3Env()
})
afterAll(() => restoreEnv())
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

function rig(guestKind: GuestKind = 'deferring', overlay: Record<string, unknown> = {}) {
  const s3 = new FakeS3()
  const host = new FakeHost(undefined, guestKind)
  const dir = mkdtempSync(join(tmpdir(), 'repo-create-only-'))
  const cfg = fakeHostConfig(dir, s3, overlay)
  const pool = new MetalWarmPool(host.manager(), cfg, { kind: 'none' } as unknown as SnapshotStore)
  cleanups.push(
    () => s3.stop(),
    () => host.stopAll(),
    () => rmSync(dir, { recursive: true, force: true }),
  )
  return { s3, host, pool }
}

describe('a create-only VM that finds a durable repo (SHO-711 §3)', () => {
  test('is marked untrusted once, then healed back into a normal writer', async () => {
    const { s3, host, pool } = rig()
    // No durable state yet, so this VM owns the repo it is about to write.
    const a = await pool.assign('p1', ENV)
    const guest = host.guestFor(a.handle) as FakeGuest
    expect(a.repoParentEtag).toBeUndefined()
    expect(a.repoLinked).toBe(true)

    // The durable repo appears after this VM booted: history this VM's `.git`
    // never contained, so it may not overwrite it.
    const durable = await putRepoBundles(s3, 'p1', { 'src/App.tsx': 'durable history\n' }, Date.now() - 60_000)
    const seeded = Buffer.from(s3.body(MANIFEST)!).toString('base64')
    guest.edit('src/App.tsx', 'this VM’s own history\n')

    expect(await pool.saveRepoToStore(a)).toBe(false)
    expect(a.repoUntrustedReason).toBe('create-only VM found an existing durable repo (etag=none)')
    // Nothing was written over the durable repo.
    expect(Buffer.from(s3.body(MANIFEST)!).toString('base64')).toBe(seeded)

    // The next sweep quarantines what this VM holds and heals it: a reconcile
    // commit with parents [durable HEAD, live HEAD], then the durable lineage.
    await pool.exportAllRepos()

    expect(guest.reconciles).toHaveLength(1)
    expect(guest.reconciles[0].durableHead).toBe(durable.sha)
    expect(a.repoUntrustedReason).toBeUndefined()
    expect(a.repoParentEtag).toBe(durable.manifestEtag)
    expect(a.repoLinked).toBe(true)

    // And now it writes: the durable manifest advances past the reconcile
    // commit, carrying both histories (the refused work is NOT lost).
    guest.edit('src/App.tsx', 'after the heal\n')
    expect(await pool.saveRepoToStore(a)).toBe(true)
    const after = JSON.parse(new TextDecoder().decode(s3.body(MANIFEST)!))
    expect(after.refs['refs/heads/main']).toBe(git(guest.ws, 'rev-parse', 'HEAD'))
    expect(after.refs['refs/heads/main']).not.toBe(durable.sha)
  }, 60_000)

  test('a published runtime never writes a repo, on a rotation or on a sweep', async () => {
    // 1,573 of the 2,286 refusals in 24 h were `published:*` keys: the recycle's
    // `repo` step called `storeRepoBundles` with no published guard, and a
    // published runtime never commits, so it could only ever refuse.
    const { s3, host, pool } = rig('current')
    const key = 'published:6692ddbf-80c8-48d1-b58e-4a231d06c4d5'
    const a = await pool.assign(key, ENV)
    const guest = host.guestFor(a.handle) as FakeGuest
    await putRepoBundles(s3, key, { 'src/App.tsx': 'the project’s read-only copy\n' }, Date.now() - 60_000)
    const before = Buffer.from(s3.body(`${key}/repo/manifest.json`)!).toString('base64')

    const r = await pool.recycle(key, { reason: 'stale-rootfs' })
    expect(r.aborted).toBe(false)
    expect(r.steps.find((s) => s.step === 'repo')).toMatchObject({ ok: true })

    await pool.exportAllRepos()
    expect(Buffer.from(s3.body(`${key}/repo/manifest.json`)!).toString('base64')).toBe(before)
    expect(a.repoParentEtag).toBeUndefined()
    expect(guest.calls.some((c) => c.includes('export-repo') || c.includes('export-repo-bundle'))).toBe(false)
  }, 60_000)
})
