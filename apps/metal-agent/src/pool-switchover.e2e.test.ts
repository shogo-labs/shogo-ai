// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Rootfs switch-over on one host, through the real pool.
 *
 * A rebuild stages `<base>.staged` beside the live image. The control plane
 * boots recent runtimes on it (`openStaged`) and suspends them into the staged
 * slot while users keep resuming their current snapshots. Activation renames
 * the staged image over the base, promotes the staged snapshots and restarts
 * the agent; every pre-warmed runtime then resumes on the new image with its
 * user's latest work. A VM still running a superseded image is retired on
 * suspend (backed up, no snapshot), so nothing ever resumes old guest code.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { metrics, M } from './metrics'
import { MetalWarmPool, ROTATE_BLOCKED_RETRY_MS, ROTATE_RETRY_MS, StagedRootfsUnavailableError } from './pool'
import { activateStagedImages, stagedRootfsPath } from './self-update'
import { computeRootfsIdentity, type SnapshotStore } from './snapshot-store'
import { FakeHost, FakeS3, fakeHostConfig, git, tarOf, useFakeS3Env } from './test-harness/fake-metal-host'

const ENV = { RUNTIME_AUTH_SECRET: 'tok' }
const NONE = { kind: 'none' } as unknown as SnapshotStore

let restoreEnv: () => void
const cleanups: Array<() => void> = []
beforeAll(() => {
  restoreEnv = useFakeS3Env()
})
afterAll(() => restoreEnv())
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

/** A golden image of `bytes` bytes; mtime set so two images never share an identity. */
function writeImage(path: string, bytes: number, mtimeS: number) {
  writeFileSync(path, Buffer.alloc(bytes))
  utimesSync(path, mtimeS, mtimeS)
}

function rig() {
  const s3 = new FakeS3()
  const host = new FakeHost()
  host.persistSnapshots = true
  const dir = mkdtempSync(join(tmpdir(), 'switchover-'))
  cleanups.push(() => s3.stop(), () => host.stopAll(), () => rmSync(dir, { recursive: true, force: true }))
  const baseRootfs = join(dir, 'rootfs.ext4')
  writeImage(baseRootfs, 1024, 1_700_000_000)
  const cfg = fakeHostConfig(dir, s3, { baseRootfs, rootfsIdentity: '' })
  const pools: MetalWarmPool[] = []
  /** A (re)started agent over the same dirs and VMs. */
  const agent = async () => {
    const pool = new MetalWarmPool(host.manager(), cfg, NONE)
    await pool.start()
    pools.push(pool)
    return pool
  }
  const stage = (bytes = 2048, mtimeS = 1_700_000_100) => {
    writeImage(stagedRootfsPath(baseRootfs), bytes, mtimeS)
    return computeRootfsIdentity(cfg, stagedRootfsPath(baseRootfs))
  }
  const current = () => computeRootfsIdentity(cfg, baseRootfs)
  return { s3, host, cfg, agent, stage, current, baseRootfs }
}

const SRC = 'p1/project-src.tar.gz'

describe('staged pre-warm', () => {
  test('a staged boot runs the staged image and suspends into the staged slot; the current snapshot keeps serving', async () => {
    const r = rig()
    r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v1\n' }))
    const pool = await r.agent()
    const A = r.current()
    await pool.open('p1', ENV)
    await pool.suspend('p1')

    const B = r.stage()
    const writes = r.s3.writes.length
    const staged = await pool.openStaged('p1', ENV)
    expect(staged.mode).toBe('assigned')
    expect('bootRootfsIdentity' in staged && staged.bootRootfsIdentity).toBe(B)
    expect(r.host.boots.at(-1)?.rootfsBase).toBe(stagedRootfsPath(r.baseRootfs))
    // While the staged VM runs, the current snapshot is still there.
    expect(pool.getProjectStatus('p1')).toMatchObject({ state: 'assigned', rootfsFresh: false, snapshotRootfsIdentity: B })

    const out = await pool.suspendOrRetire('p1')
    expect(out).toMatchObject({ kind: 'suspended', staged: true })
    // Nobody used it, so it pushed nothing: the current snapshot's backups are still the latest.
    expect(r.s3.writes.length).toBe(writes)
    expect(pool.getProjectStatus('p1')).toMatchObject({
      state: 'suspended',
      rootfsFresh: true,
      snapshotRootfsIdentity: A,
      stagedSnapshotIdentity: B,
    })

    // Asked again, the host says it already holds it.
    expect(await pool.openStaged('p1', ENV)).toEqual({ mode: 'prewarmed', stagedSnapshotIdentity: B })

    // A user open in the meantime resumes the current image, as before.
    const user = await pool.open('p1', ENV)
    expect(user.mode).toBe('resumed')
    expect(user.bootRootfsIdentity).toBe(A)
  }, 30_000)

  test('a user open drops the staged snapshot (it would miss their newer work)', async () => {
    const r = rig()
    const pool = await r.agent()
    await pool.open('p1', ENV)
    await pool.suspend('p1')
    r.stage()
    await pool.openStaged('p1', ENV)
    await pool.suspendOrRetire('p1')
    expect(pool.stagedSnapshot('p1')).toBeDefined()

    await pool.open('p1', ENV)
    expect(pool.stagedSnapshot('p1')).toBeUndefined()
    expect(pool.getProjectStatus('p1').stagedSnapshotIdentity).toBeUndefined()
  }, 30_000)

  test('a staged VM a user worked on is backed up on suspend like any other', async () => {
    const r = rig()
    r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v1\n' }))
    const pool = await r.agent()
    r.stage()
    const staged = await pool.openStaged('p1', ENV)
    if (staged.mode === 'prewarmed') throw new Error('unexpected prewarmed')
    r.host.guestFor(staged.handle)!.edit('src/App.tsx', 'edited on the staged VM\n')
    pool.getAssigned('p1')!.lastRealActivityAt = Date.now() + 1
    await pool.suspendOrRetire('p1')
    expect(r.s3.writes).toContain(SRC)
  }, 30_000)

  test('without a staged image a staged open is refused', async () => {
    const r = rig()
    const pool = await r.agent()
    await expect(pool.openStaged('p1', ENV)).rejects.toBeInstanceOf(StagedRootfsUnavailableError)
  }, 30_000)

  test('a rebuilt staged image discards the older pre-warm, live and across a restart', async () => {
    const r = rig()
    const pool = await r.agent()
    r.stage()
    await pool.openStaged('p1', ENV)
    await pool.suspendOrRetire('p1')
    await pool.openStaged('p2', ENV)
    await pool.suspendOrRetire('p2')

    // The heartbeat's onStaged hook after a rebuild.
    const C = r.stage(4096, 1_700_000_200)
    expect(await pool.dropStagedSnapshots([C])).toBe(2)
    expect(pool.stagedSnapshot('p1')).toBeUndefined()

    // A restart in between rebuilds finds the same: nothing for an old image survives.
    await pool.openStaged('p3', ENV)
    await pool.suspendOrRetire('p3')
    r.stage(8192, 1_700_000_300)
    const next = await r.agent()
    expect(next.stagedSnapshot('p3')).toBeUndefined()
  }, 30_000)
})

describe('activation', () => {
  test('rename + promote + restart: the pre-warmed runtime resumes on the new image with the latest work', async () => {
    const r = rig()
    r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v1\n' }))
    const pool = await r.agent()
    await pool.open('p1', ENV)
    await pool.suspend('p1')

    // The user edits after the staged image lands; the pre-warm then picks it up from durable state.
    const B = r.stage()
    r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v2 (edited before the pre-warm)\n' }))
    await pool.openStaged('p1', ENV)
    await pool.suspendOrRetire('p1')

    const promotedBefore = metrics.getCounter(M.stagedSnapshotsPromoted)
    activateStagedImages(r.baseRootfs)
    expect(r.current()).toBe(B)
    expect(await pool.promoteStagedSnapshots([B])).toBe(1)
    expect(metrics.getCounter(M.stagedSnapshotsPromoted)).toBe(promotedBefore + 1)

    const next = await r.agent()
    expect(next.getProjectStatus('p1')).toMatchObject({ state: 'suspended', rootfsFresh: true, snapshotRootfsIdentity: B })
    expect(next.getProjectStatus('p1').stagedSnapshotIdentity).toBeUndefined()
    const woke = await next.open('p1', ENV)
    expect(woke.mode).toBe('resumed')
    expect(woke.bootRootfsIdentity).toBe(B)
    expect(r.host.guestFor(woke.handle)!.read('src/App.tsx')).toBe('v2 (edited before the pre-warm)\n')
  }, 30_000)

  test('a GC sweep between promotion and the restart keeps the promoted snapshots', async () => {
    const r = rig()
    const pool = await r.agent()
    await pool.open('p1', ENV)
    await pool.suspend('p1')
    const B = r.stage()
    await pool.openStaged('p1', ENV)
    await pool.suspendOrRetire('p1')
    await pool.open('p2', ENV)
    await pool.suspend('p2')

    activateStagedImages(r.baseRootfs)
    expect(await pool.promoteStagedSnapshots([B])).toBe(1)
    // The draining agent's last sweep: the old-image snapshot goes, the promoted one stays.
    const gc = await pool.gcSweep()
    expect(gc.staleReclaimed).toEqual(['p2'])
    expect(pool.getProjectStatus('p1')).toMatchObject({ state: 'suspended', rootfsFresh: true, snapshotRootfsIdentity: B })

    const next = await r.agent()
    expect(next.getProjectStatus('p1')).toMatchObject({ state: 'suspended', rootfsFresh: true, snapshotRootfsIdentity: B })
    expect((await next.open('p1', ENV)).mode).toBe('resumed')
  }, 30_000)

  test('a runtime not pre-warmed loses its old-image snapshot at activation and cold-boots on the new image', async () => {
    const r = rig()
    r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v1\n' }))
    const pool = await r.agent()
    await pool.open('p1', ENV)
    await pool.suspend('p1')
    const B = r.stage()
    activateStagedImages(r.baseRootfs)
    await pool.promoteStagedSnapshots([B])

    const next = await r.agent()
    expect(next.getProjectStatus('p1').rootfsFresh).toBe(false)
    const woke = await next.open('p1', ENV)
    expect(woke.mode).toBe('assigned')
    expect(woke.bootRootfsIdentity).toBe(B)
    expect(r.host.guestFor(woke.handle)!.read('src/App.tsx')).toBe('v1\n')
  }, 30_000)

  test('a staged snapshot whose runtime is running at activation is dropped, not promoted over it', async () => {
    const r = rig()
    const pool = await r.agent()
    const B = r.stage()
    await pool.openStaged('p1', ENV)
    await pool.suspendOrRetire('p1')
    // Re-opened through a path that kept the staged snapshot (it can't via
    // open(), which drops it): promotion must still never stomp a live VM.
    const held = pool.stagedSnapshot('p1')!
    await pool.open('p1', ENV)
    ;(pool as any).stagedSuspended.set('p1', held)
    activateStagedImages(r.baseRootfs)
    expect(await pool.promoteStagedSnapshots([B])).toBe(0)
    expect(pool.getAssigned('p1')).toBeDefined()
  }, 30_000)
})

describe('retire on a superseded image', () => {
  test('a VM still on the old image is backed up and stopped with no snapshot; the next open runs the new image with its work', async () => {
    const r = rig()
    r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v1\n' }))
    const pool = await r.agent()
    const a = await pool.open('p1', ENV)
    r.host.guestFor(a.handle)!.edit('src/App.tsx', 'edited on the old image\n')

    // The switch happens under it (this VM keeps running across the restart).
    const B = r.stage()
    renameSync(stagedRootfsPath(r.baseRootfs), r.baseRootfs)
    ;(pool as any).rootfsIds.standard = B
    expect(pool.getProjectStatus('p1').rootfsFresh).toBe(false)

    const retiredBefore = metrics.getCounter(M.suspendRetiredStale)
    const out = await pool.suspendOrRetire('p1')
    expect(out).toEqual({ kind: 'retired' })
    expect(metrics.getCounter(M.suspendRetiredStale)).toBe(retiredBefore + 1)
    expect(pool.getProjectStatus('p1').state).toBe('none')

    const woke = await pool.open('p1', ENV)
    expect(woke.mode).toBe('assigned')
    expect(woke.bootRootfsIdentity).toBe(B)
    expect(r.host.guestFor(woke.handle)!.read('src/App.tsx')).toBe('edited on the old image\n')
  }, 30_000)

  describe('rollout rotation', () => {
    const MIN = 60_000
    /** p1 running on the old image, which has just been replaced under it. */
    async function onReplacedImage(opts: { alwaysOn?: boolean } = {}) {
      const r = rig()
      ;(r.cfg as any).rolloutIdleMs = 15 * MIN
      ;(r.cfg as any).rolloutDeadlineMs = 24 * 60 * MIN
      r.s3.put(SRC, tarOf({ 'src/App.tsx': 'v1\n' }))
      const pool = await r.agent()
      const a = await pool.open('p1', opts.alwaysOn ? { ...ENV, SHOGO_ALWAYS_ON: '1' } : ENV)
      r.host.guestFor(a.handle)!.edit('src/App.tsx', 'edited on the old image\n')
      const B = r.stage()
      renameSync(stagedRootfsPath(r.baseRootfs), r.baseRootfs)
      ;(pool as any).rootfsIds.standard = B
      return { r, pool, B, vm: pool.getAssigned('p1')! }
    }

    test('an idle VM on a replaced image is retired, and its next open runs the new image with its work', async () => {
      const { r, pool, B, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.lastRealActivityAt = t0
      expect(await pool.rotateStale(t0 + 14 * MIN)).toEqual({ retired: [], alwaysOn: [] })
      expect(pool.getAssigned('p1')).toBeDefined()

      const before = metrics.getCounter(M.rolloutRotated)
      expect(await pool.rotateStale(t0 + 15 * MIN)).toEqual({ retired: ['p1'], alwaysOn: [] })
      expect(metrics.getCounter(M.rolloutRotated)).toBe(before + 1)
      expect(pool.getProjectStatus('p1').state).toBe('none')

      const woke = await pool.open('p1', ENV)
      expect(woke.bootRootfsIdentity).toBe(B)
      expect(r.host.guestFor(woke.handle)!.read('src/App.tsx')).toBe('edited on the old image\n')
    }, 30_000)

    test('an always-on VM rotates too, and is reported apart so it is booted again', async () => {
      const { pool, vm } = await onReplacedImage({ alwaysOn: true })
      expect(vm.alwaysOn).toBe(true)
      vm.lastRealActivityAt = Date.now() - 20 * MIN
      expect(await pool.rotateStale()).toEqual({ retired: [], alwaysOn: ['p1'] })
    }, 30_000)

    test('a VM mid agent turn is never rotated, even past the deadline', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.lastRealActivityAt = t0 - 60 * MIN
      vm.activeStreams = 1
      await pool.rotateStale(t0)
      expect(await pool.rotateStale(t0 + 25 * 60 * MIN)).toEqual({ retired: [], alwaysOn: [] })
      expect(pool.getAssigned('p1')).toBeDefined()
    }, 30_000)

    test('a VM that is never idle for long is rotated at the deadline, between turns', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.lastRealActivityAt = t0
      expect((await pool.rotateStale(t0)).retired).toEqual([])
      vm.lastRealActivityAt = t0 + 24 * 60 * MIN - MIN
      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: ['p1'], alwaysOn: [] })
    }, 30_000)

    test('a rotation whose backup fails leaves the VM running and waits before trying again', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.lastRealActivityAt = t0 - 20 * MIN
      let attempts = 0
      const recycle = pool.recycle.bind(pool)
      ;(pool as any).recycle = async () => {
        attempts++
        return { aborted: true, steps: [{ step: 'repo', ok: false, detail: 'lfs push failed' }] }
      }
      expect(await pool.rotateStale(t0)).toEqual({ retired: [], alwaysOn: [] })
      expect(await pool.rotateStale(t0 + ROTATE_RETRY_MS - 1)).toEqual({ retired: [], alwaysOn: [] })
      expect(attempts).toBe(1)
      expect(pool.getAssigned('p1')).toBeDefined()

      ;(pool as any).recycle = recycle
      expect(await pool.rotateStale(t0 + ROTATE_RETRY_MS)).toEqual({ retired: ['p1'], alwaysOn: [] })
    }, 30_000)

    /**
     * A database the guest cannot snapshot (SHO-541). Rotation needs a final
     * backup, so this still blocks: there is no proof the durable archive holds
     * the data, and a VM that has never completed an export can still be full
     * of writes only it holds — Samsara's EU VM had 336 failed exports over four
     * days of live use. What changed is that it is now NAMED and ALERTED, and
     * the retry backs off instead of re-uploading a 1.7 GB source bundle every
     * ten minutes forever.
     */
    describe('when only the database snapshot fails', () => {
      const SNAPSHOT_FAILURE = {
        step: 'data',
        ok: false,
        detail: 'database not persisted — Could not snapshot the project database: database disk image is malformed',
      }

      /**
       * The shape a REAL aborted rotation reports: `firstFailure` is the one step
       * that failed, and every step after it is a `skipped:` entry (a non-forced
       * recycle stops at the first failure, SHO-584). Stubbing only the failed
       * step is what hid the fact that `failed.every((s) => s.step === 'data')`
       * could never be true.
       */
      function aborted(first: { step: string; detail: string }, rest: string[]): any {
        return {
          aborted: true,
          firstFailure: { ...first, ok: false },
          steps: [
            { ...first, ok: false },
            ...rest.map((step) => ({ step, ok: false, detail: `skipped: ${first.step} failed` })),
          ],
        }
      }

      /** A VM on a replaced image whose export keeps failing, with `recycle` stubbed. */
      async function withFailingSnapshot(extra: Record<string, unknown> = {}) {
        const { pool, vm } = await onReplacedImage()
        const t0 = Date.now()
        vm.lastRealActivityAt = t0 - 20 * MIN
        Object.assign(vm, {
          dataSnapshotFailure: {
            code: 'sqlite_snapshot_failed',
            message: 'Could not snapshot the project database: database disk image is malformed',
            since: t0,
            attempts: 4,
          },
          ...extra,
        })
        let calls = 0
        ;(pool as any).recycle = async () => {
          calls++
          return aborted(SNAPSHOT_FAILURE, ['stop-tasks', 'source'])
        }
        return { pool, vm, t0, calls: () => calls }
      }

      test('refuses, reports stale_rootfs_blocked once, and backs off instead of retrying every 10 minutes', async () => {
        const { pool, t0, calls } = await withFailingSnapshot({ dataParentEtag: '"arch"' })
        const before = metrics.getCounter(M.rotationBlocked)

        await pool.rotateStale(t0)
        const blocked = pool.getProjectStatus('p1').rotationBlocked
        expect(blocked?.code).toBe('stale_rootfs_blocked')
        expect(blocked?.reason).toMatch(/database disk image is malformed/)
        // Counted once, not once per pass: the alert reads the gauge, the
        // journal gets one line.
        expect(metrics.getCounter(M.rotationBlocked) - before).toBe(1)
        expect(pool.getAssigned('p1')).toBeDefined()

        // The short retry is gone: a blocked rotation waits hours, because the
        // database will not heal and each attempt re-exports the whole source.
        await pool.rotateStale(t0 + ROTATE_RETRY_MS)
        expect(calls()).toBe(1)
        await pool.rotateStale(t0 + ROTATE_BLOCKED_RETRY_MS)
        expect(calls()).toBe(2)
        expect(pool.getProjectStatus('p1').rotationBlocked?.since).toBe(blocked!.since)
      }, 30_000)

      test('says so when the VM had newer writes, not just when it never saved', async () => {
        const { pool, vm, t0 } = await withFailingSnapshot({ dataParentEtag: '"arch"' })
        vm.dataLastUploadAt = t0 - 60_000

        await pool.rotateStale(t0)
        expect(pool.getProjectStatus('p1').rotationBlocked?.code).toBe('stale_rootfs_blocked')
        expect(pool.getAssigned('p1')).toBeDefined()
      }, 30_000)

      test('a failure that is not the database is not the database block', async () => {
        const { pool, vm } = await onReplacedImage()
        const t0 = Date.now()
        vm.lastRealActivityAt = t0 - 20 * MIN
        Object.assign(vm, {
          dataSnapshotFailure: { code: 'sqlite_snapshot_failed', message: 'malformed', since: t0, attempts: 9 },
        })
        let attempts = 0
        ;(pool as any).recycle = async () => {
          attempts++
          // This pass got PAST `data` and died on the source backup: the block is
          // permanent only for the step that cannot ever succeed, so a sticky
          // `dataSnapshotFailure` from an earlier streak must not trigger it.
          return aborted({ step: 'source', detail: 'S3 503' }, ['checkpoint'])
        }

        for (let i = 0; i < 4; i++) await pool.rotateStale(t0 + i * ROTATE_RETRY_MS)
        expect(attempts).toBe(4)
        expect(pool.getAssigned('p1')).toBeDefined()
        // A source backup can come good, so this is not the blocked state.
        expect(pool.getProjectStatus('p1').rotationBlocked).toBeUndefined()
      }, 30_000)

      /**
       * The one that would have caught the dead loop. Everything above stubs
       * `recycle`, and a stub that hands back a step list with nothing but
       * `data` in it is exactly the shape production never produces — `source`
       * always follows, so the real report is `[data, stop-tasks(skipped),
       * source(skipped)]` and the old `every(...)` gate was never true. This runs
       * the REAL recycle against a guest whose database cannot be snapshotted.
       */
      test('blocks through the REAL recycle, not a stubbed step list', async () => {
        const { r, pool, vm } = await onReplacedImage()
        const t0 = Date.now()
        vm.lastRealActivityAt = t0 - 20 * MIN
        const guest = r.host.guestFor(vm.handle)!
        guest.dataExportFailure = { message: 'database disk image is malformed' }

        const before = metrics.getCounter(M.rotationBlocked)
        await pool.rotateStale(t0)

        const blocked = pool.getProjectStatus('p1').rotationBlocked
        expect(blocked?.code).toBe('stale_rootfs_blocked')
        expect(blocked?.reason).toMatch(/database disk image is malformed/)
        expect(metrics.getCounter(M.rotationBlocked) - before).toBe(1)
        // The guest really was asked, the failure is named as `data`, and the VM
        // stays. The data step now runs LAST (SHO-710 review) — a host capture of
        // the disks is the fallback, and a capture the guest can still write past
        // is not a backup — so `stop-tasks` and `source` legitimately ran before
        // it. What the loop test really guards is that this does not repeat every
        // ten minutes: the blocked backoff is what stops 1.7 GB of source being
        // exported per pass, so assert that instead of step order.
        expect(guest.calls).toContain('/pool/export-data')
        const callsAfterFirst = guest.calls.length
        await pool.rotateStale(t0 + 10 * MIN)
        expect(guest.calls.length).toBe(callsAfterFirst)
        expect(metrics.getCounter(M.rotationBlocked) - before).toBe(1)
        expect(pool.getAssigned('p1')).toBeDefined()
      }, 30_000)
    })

    test('a VM whose only work is a background task is rotated at the deadline, not before (SHO-399)', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      // What a pinned VM looked like in prod: the guest says busy, because a
      // stray background command keeps `tasks > 0`, but no person is waiting.
      vm.busy = true
      vm.activeTurns = 0
      vm.liveStreams = 0
      vm.lastRealActivityAt = t0

      expect(await pool.rotateStale(t0)).toEqual({ retired: [], alwaysOn: [] })
      expect(pool.getAssigned('p1')).toBeDefined()

      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: ['p1'], alwaysOn: [] })
      expect(pool.getProjectStatus('p1').state).toBe('none')
    }, 30_000)

    test('a stale VM with a turn in flight is never rotated, deadline or not', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.busy = true
      vm.activeTurns = 1
      vm.liveStreams = 1
      vm.lastRealActivityAt = t0 - 2 * 24 * 60 * MIN

      expect(await pool.rotateStale(t0)).toEqual({ retired: [], alwaysOn: [] })
      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: [], alwaysOn: [] })
      expect(pool.getAssigned('p1')).toBeDefined()
    }, 30_000)

    test('a guest too old to report turns keeps today\'s behaviour: busy blocks rotation', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.busy = true
      vm.activeTurns = undefined
      vm.liveStreams = undefined
      vm.lastRealActivityAt = t0 - 2 * 24 * 60 * MIN

      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: [], alwaysOn: [] })
      expect(pool.getAssigned('p1')).toBeDefined()
    }, 30_000)

    test('the rotation asks the guest to stop its background tasks, so they end with the release as their reason', async () => {
      const { pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.busy = true
      vm.activeTurns = 0
      vm.liveStreams = 0
      vm.lastRealActivityAt = t0

      const recycle = pool.recycle.bind(pool)
      const seen: Array<Record<string, unknown>> = []
      // First pass only records when this host first saw the VM stale.
      expect((await pool.rotateStale(t0)).retired).toEqual([])
      ;(pool as any).recycle = async (id: string, opts: Record<string, unknown> = {}) => {
        seen.push(opts)
        return recycle(id, opts as any)
      }
      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: ['p1'], alwaysOn: [] })
      expect(seen).toHaveLength(1)
      expect(seen[0]!.stopBackgroundTasks).toBe(true)
      expect(seen[0]!.reason).toBe('stale-rootfs')
    }, 30_000)

    test('the rotation stops background tasks BEFORE it backs up source, so the verdict reaches the next VM (SHO-399)', async () => {
      const { r, pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.busy = true
      vm.activeTurns = 0
      vm.liveStreams = 0
      vm.lastRealActivityAt = t0
      const guest = r.host.guestFor(vm.handle)!
      // The first pass only records when this host saw the VM stale.
      expect((await pool.rotateStale(t0)).retired).toEqual([])
      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: ['p1'], alwaysOn: [] })

      const stop = guest.calls.indexOf('/pool/stop-background-tasks')
      const source = guest.calls.indexOf('/pool/export')
      expect(stop).toBeGreaterThanOrEqual(0)
      expect(source).toBeGreaterThanOrEqual(0)
      // `.shogo/sessions.db` travels in the source archive; stopping after the
      // export would write the verdict onto a VM that is about to be destroyed.
      expect(stop).toBeLessThan(source)
      expect(guest.stopTaskBodies[0]!.reason).toContain('the new release')
    }, 30_000)

    test('the recycle report names what `.tmp/` held, so the owner chat can be told (SHO-399)', async () => {
      const { r, pool, vm } = await onReplacedImage()
      const guest = r.host.guestFor(vm.handle)!
      // What KIF's `.tmp` held when it was recycled by hand.
      guest.tmpDropped = { files: 3, bytes: 3.6 * 1024 ** 3, entries: ['series/', 'wa-gateway.ts', 'tunnel.env'] }

      const report = await pool.recycle('p1', { reason: 'stale-rootfs', stopBackgroundTasks: true })
      expect(report.aborted).toBe(false)
      // The guest measures it because nothing backs `.tmp/` up; the report is
      // what a caller passes on, since the task notes only exist when a task
      // was stopped and a manual recycle may have none.
      expect(report.tmp).toEqual({ files: 3, bytes: 3.6 * 1024 ** 3, entries: ['series/', 'wa-gateway.ts', 'tunnel.env'] })
      expect(report.notices?.[0]).toContain('.tmp/ (3 files, 3.6 GB: series/, wa-gateway.ts, tunnel.env)')
      expect(report.notices?.[0]).toContain('not part of the backup')
    }, 30_000)

    test('the rotation checkpoints the working tree before it exports the repo, so edits made since the last auto-commit survive (SHO-399)', async () => {
      const { r, pool, vm } = await onReplacedImage()
      const t0 = Date.now()
      vm.busy = true
      vm.activeTurns = 0
      vm.liveStreams = 0
      vm.lastRealActivityAt = t0
      const guest = r.host.guestFor(vm.handle)!
      // Shogo moved KIF's 3.6 GB `.tmp/` into a normal folder, then recycled;
      // no turn ran in between, so nothing had committed it and it was lost.
      guest.writeWorkspace('kept/after-last-turn.txt', 'survives\n')
      expect(git(guest.ws, 'status', '--porcelain')).not.toBe('')
      expect((await pool.rotateStale(t0)).retired).toEqual([])

      expect(await pool.rotateStale(t0 + 24 * 60 * MIN)).toEqual({ retired: ['p1'], alwaysOn: [] })

      const checkpoint = guest.calls.indexOf('/pool/checkpoint-commit')
      const repo = guest.calls.findIndex((p) => p.startsWith('/pool/export-repo'))
      expect(checkpoint).toBeGreaterThanOrEqual(0)
      expect(repo).toBeGreaterThanOrEqual(0)
      // The repo backup bundles commits that already exist; committing after it
      // would leave the file out of the copy the next VM restores.
      expect(checkpoint).toBeLessThan(repo)
      // The repo backup the next VM restores must carry it: extract the durable
      // `.git` and read its HEAD tree.
      const tarball = r.s3.body('p1/repo.git.tar.gz')
      expect(tarball).toBeDefined()
      const extracted = mkdtempSync(join(tmpdir(), 'sho399-repo-'))
      cleanups.push(() => rmSync(extracted, { recursive: true, force: true }))
      const tgz = join(extracted, 'repo.tgz')
      writeFileSync(tgz, tarball!)
      execFileSync('tar', ['-xzf', tgz, '-C', extracted])
      const gitDir = existsSync(join(extracted, '.git')) ? join(extracted, '.git') : extracted
      expect(git(extracted, `--git-dir=${gitDir}`, 'ls-tree', '-r', '--name-only', 'HEAD')).toContain(
        'kept/after-last-turn.txt',
      )
    }, 30_000)

    test('a checkpoint that fails aborts a non-forced recycle and leaves the VM running (SHO-399)', async () => {
      const { r, pool, vm } = await onReplacedImage()
      const guest = r.host.guestFor(vm.handle)!
      guest.writeWorkspace('kept/uncommitted.txt', 'x\n')
      guest.checkpointFailure = 'index.lock exists'

      const report = await pool.recycle('p1', { reason: 'manual' })
      expect(report.aborted).toBe(true)
      expect(report.steps.find((s) => s.step === 'checkpoint')).toMatchObject({ ok: false })
      // Nothing was removed: the next rotation attempt retries.
      expect(pool.getAssigned('p1')).toBeDefined()
      expect(guest.alive).toBe(true)
    }, 30_000)

    test('a guest too old to take a checkpoint still recycles, as before (SHO-399)', async () => {
      const { r, pool, vm } = await onReplacedImage()
      const guest = r.host.guestFor(vm.handle)!
      guest.checkpointSupported = false

      const report = await pool.recycle('p1', { reason: 'manual' })
      expect(report.aborted).toBe(false)
      expect(report.steps.find((s) => s.step === 'checkpoint')).toMatchObject({ ok: true })
    }, 30_000)

    test('a VM on the current image is left alone', async () => {
      const r = rig()
      ;(r.cfg as any).rolloutIdleMs = 15 * MIN
      const pool = await r.agent()
      await pool.open('p1', ENV)
      pool.getAssigned('p1')!.lastRealActivityAt = Date.now() - 60 * MIN
      expect(await pool.rotateStale()).toEqual({ retired: [], alwaysOn: [] })
      expect(pool.getAssigned('p1')).toBeDefined()
    }, 30_000)
  })

  test('a VM on the current image suspends normally', async () => {
    const r = rig()
    const pool = await r.agent()
    await pool.open('p1', ENV)
    const out = await pool.suspendOrRetire('p1')
    expect(out).toMatchObject({ kind: 'suspended', staged: false })
    expect(pool.getProjectStatus('p1')).toMatchObject({ state: 'suspended', rootfsFresh: true })
  }, 30_000)
})
