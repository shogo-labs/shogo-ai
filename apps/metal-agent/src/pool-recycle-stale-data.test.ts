// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * pool.recycle — the writable-state gate (SHO-710).
 *
 * Two behaviours, both about the same mistake: replacing a VM whose database
 * never made it out of the guest.
 *
 *   1. When the guest cannot export, the HOST captures from the disks, so the
 *      rotation can proceed (the deadlock that pinned four workspaces).
 *   2. When even that cannot produce a canonical archive and the durable one is
 *      older than retention (or missing), the recycle REFUSES — `force` too,
 *      because a cold boot restores that archive and would roll the project
 *      back weeks with a successful exit code.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { MetalWarmPool, SQLITE_SNAPSHOT_FAILED, type AssignedVm, type HostCaptureReport } from './pool'
import type { FirecrackerVMManager, FcVmHandle } from './firecracker-vm-manager'
import type { SnapshotStore } from './snapshot-store'

const HANDLE = { id: 'vm-1', agentUrl: 'http://10.0.0.9:8080', guestIp: '10.0.0.9' } as any
const DAY = 24 * 60 * 60 * 1000

class TestPool extends MetalWarmPool {
  events: string[] = []
  guestDataFails = true
  captured: Partial<HostCaptureReport> | null = null
  captureCalls = 0
  archive: { at: number | null; etag: string | null } = { at: null, etag: null }

  protected override async guestHasRepoBundles(): Promise<boolean> {
    return false
  }
  protected override async checkpointGuest(): Promise<string | null> {
    return null
  }
  protected override async fetchRepoExport(): Promise<any> {
    return { bytes: new Uint8Array([2]), rootCommitAt: null }
  }
  protected override async fetchExport(): Promise<Uint8Array | null> {
    return new Uint8Array([1])
  }
  protected override async fetchHomeExport(): Promise<any> {
    return null
  }
  protected override async uploadBackupGuarded(projectId: string): Promise<any> {
    this.events.push(`source ${projectId}`)
    return { status: 'written', etag: '"s"' }
  }
  protected override async uploadRepoGuarded(projectId: string): Promise<any> {
    this.events.push(`repo ${projectId}`)
    return { status: 'written', etag: '"r"' }
  }
  protected override async uploadDataGuarded(projectId: string): Promise<any> {
    this.events.push(`data ${projectId}`)
    return { status: 'written', etag: '"d"' }
  }
  protected override async fetchDataExport(): Promise<any> {
    if (this.guestDataFails) {
      throw Object.assign(new Error('/pool/export-data failed (500): database disk image is malformed'), {
        code: SQLITE_SNAPSHOT_FAILED,
      })
    }
    return { body: new Uint8Array([1]), tag: 't1' }
  }
  protected override projectDataRef(): Promise<any> {
    if (this.archive.at === null) return Promise.resolve(null)
    return Promise.resolve({
      etag: this.archive.etag,
      bytes: 1000,
      lastModified: this.archive.at,
      url: null,
      load: async () => new Uint8Array(),
    })
  }

  thaws: string[] = []
  destroyFails = false

  /** A destroy that throws leaves a frozen VM behind — the one abort we must undo. */
  override async destroy(projectId: string) {
    this.events.push(`destroy ${projectId}`)
    if (this.destroyFails) throw new Error('fc destroy failed')
    return super.destroy(projectId)
  }

  /** A thaw is only ever called by the pool when IT holds the quiesce. */
  protected override async thawGuest(_a: AssignedVm, how: HostCaptureReport['quiesce']): Promise<void> {
    this.thaws.push(String(how))
  }

  /** The host capture, driven directly: these tests are about the gate. */
  override async captureDataFromDisks(): Promise<HostCaptureReport> {
    this.captureCalls++
    this.events.push('capture')
    const base: HostCaptureReport = {
      runtimeKey: 'p1',
      ok: true,
      dryRun: false,
      quiesce: 'guest-freeze',
      reason: 'recycle',
      targets: [{ storageId: 'p1', integrity: 'ok' }],
      durationMs: 5,
    }
    return { ...base, ...(this.captured ?? {}) } as HostCaptureReport
  }

  add(projectId: string, extra: Partial<AssignedVm> = {}): AssignedVm {
    const a = {
      projectId,
      handle: HANDLE,
      assignedAt: Date.now(),
      lastTouchedAt: Date.now(),
      runtimeToken: 'tok',
      workspaceOrigin: 'backup',
      backupParentEtag: '"s0"',
      ...extra,
    } as AssignedVm
    ;(this as any).assigned.set(projectId, a)
    return a
  }
}

let dir: string
let stopped: string[]

function makePool(): TestPool {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    snapStore: 'none',
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  const fakeMgr = {
    procCount: () => 0,
    stopVM: async (h: FcVmHandle) => {
      stopped.push(h.id)
    },
  } as unknown as FirecrackerVMManager
  return new TestPool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metal-recycle-stale-'))
  stopped = []
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const step = (r: { steps: Array<{ step: string; ok: boolean; detail?: string }> }, name: string) =>
  r.steps.find((s) => s.step === name)

describe('recycle when the guest cannot export its database', () => {
  test('a host capture satisfies the data step so the VM can rotate', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.archive = { at: Date.now() - 20 * DAY, etag: '"old"' }

    const r = await pool.recycle('p1', { reason: 'stale-rootfs' })

    expect(pool.captureCalls).toBe(1)
    expect(step(r, 'data')).toEqual({ step: 'data', ok: true })
    expect(r.aborted).toBe(false)
    expect(stopped).toEqual(['vm-1'])
  })

  test('a failed capture on a FRESH archive still recycles: the durable copy is current', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.captured = { ok: false, error: 'no_reflink' }
    pool.archive = { at: Date.now() - 60_000, etag: '"fresh"' }

    const r = await pool.recycle('p1', { force: true })

    expect(step(r, 'data')?.ok).toBe(false)
    expect(step(r, 'data-stale')).toBeUndefined()
    expect(r.aborted).toBe(false)
    expect(stopped).toEqual(['vm-1'])
  })
})

describe('recycle refuses a stale durable archive', () => {
  test('force with a 20-day-old archive is refused and nothing is removed', async () => {
    const pool = makePool()
    const a = pool.add('p1')
    pool.captured = { ok: false, error: 'no_reflink' }
    pool.archive = { at: Date.now() - 20 * DAY, etag: '"9884b1a76783797695807604307c15b3"' }

    const r = await pool.recycle('p1', { force: true, reason: 'operator' })

    expect(r.aborted).toBe(true)
    expect(stopped).toEqual([])
    const stale = step(r, 'data-stale')
    expect(stale?.ok).toBe(false)
    expect(stale?.detail).toContain('9884b1a76783797695807604307c15b3')
    expect(stale?.detail).toContain('acceptStaleDataArchive')
    expect(a.staleDataRefused?.etag).toBe('"9884b1a76783797695807604307c15b3"')
  })

  test('an archive that expired out from under a covered VM is refused the same way', async () => {
    const pool = makePool()
    pool.add('p1', { dataParentEtag: '"expired"' })
    pool.captured = { ok: false, error: 'no_workspace_drive' }
    pool.archive = { at: null, etag: null }

    const r = await pool.recycle('p1', { force: true })

    expect(r.aborted).toBe(true)
    expect(stopped).toEqual([])
    expect(step(r, 'data-stale')?.detail).toContain('does not exist')
  })

  test('a VM that never had an archive keeps force as its escape hatch', async () => {
    // The opposite reading of "no archive": a fresh or empty project has
    // nothing to roll back to, so there is no stale data to refuse. Refusing
    // here would make a wedged VM unrecoverable, which is the deadlock
    // SHO-710 exists to break.
    const pool = makePool()
    pool.add('p1')
    pool.captured = { ok: false, error: 'no_workspace_drive' }
    pool.archive = { at: null, etag: null }

    const r = await pool.recycle('p1', { force: true })

    expect(r.aborted).toBe(false)
    expect(step(r, 'data')?.ok).toBe(false)
    expect(step(r, 'data-stale')).toBeUndefined()
    expect(stopped).toEqual(['vm-1'])
  })

  test('a WRONG etag is still refused', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.captured = { ok: false, error: 'no_reflink' }
    pool.archive = { at: Date.now() - 20 * DAY, etag: '"real-etag"' }

    const r = await pool.recycle('p1', { force: true, acceptStaleDataArchive: '"guessed-etag"' })

    expect(r.aborted).toBe(true)
    expect(stopped).toEqual([])
  })

  test('the exact etag an operator accepted lets it through', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.captured = { ok: false, error: 'no_reflink' }
    pool.archive = { at: Date.now() - 20 * DAY, etag: '"real-etag"' }

    const r = await pool.recycle('p1', { force: true, acceptStaleDataArchive: '"real-etag"' })

    expect(r.aborted).toBe(false)
    expect(step(r, 'data-stale')).toEqual({
      step: 'data-stale',
      ok: true,
      detail: 'operator accepted the stale archive "real-etag" (is 480h old)',
    })
    expect(stopped).toEqual(['vm-1'])
  })
})

/**
 * The capture has to be the LAST thing that touches the guest (SHO-710 review).
 *
 * It used to run before `home`, `published-data`, `stop-tasks` and `source`, all
 * of which work on the LIVE VM — so a rotation dropped everything written
 * between the capture point and `destroy()`, while the commit message and the
 * runbook claimed "pause → capture → destroy without ever resuming". Two things
 * make the claim true: `data` runs last, and a successful capture HOLDS the
 * freeze so the destroy is the next thing that happens to that VM.
 */
describe('the data capture is the last thing that touches the guest', () => {
  test('a held capture destroys without ever thawing, and nothing runs after it', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.guestDataFails = true
    pool.captured = { ok: true, quiesceHeld: 'guest-freeze' }
    pool.archive = { at: Date.now() - 60 * 60 * 1000, etag: '"fresh"' }

    const r = await pool.recycle('p1')

    expect(r.aborted).toBe(false)
    // The capture is the last thing before the destroy: every other step that
    // works on the live VM (repo, home, source) already ran, so there is no
    // window in which the guest can write past the captured point.
    expect(pool.events).toEqual(['repo p1', 'source p1', 'capture', 'destroy p1'])
    expect(pool.thaws).toEqual([])
    expect(stopped).toEqual(['vm-1'])
    expect(step(r, 'thaw')).toBeUndefined()
  })

  test('a destroy that fails hands the guest back, or it stays frozen forever', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.guestDataFails = true
    pool.captured = { ok: true, quiesceHeld: 'guest-freeze' }
    pool.archive = { at: Date.now() - 60_000, etag: '"fresh"' }
    // The only way to reach the destroy with the guest still frozen — and then
    // fail at it — is a bad teardown. The VM is still there and still frozen, so
    // this is the one abort that MUST thaw.
    pool.destroyFails = true

    await expect(pool.recycle('p1')).rejects.toThrow('fc destroy failed')

    expect(pool.thaws).toEqual(['guest-freeze'])
  })

  test('a capture that failed holds nothing, so the pool does not double-thaw', async () => {
    const pool = makePool()
    pool.add('p1')
    pool.guestDataFails = true
    // `ok: false` never sets `quiesceHeld`: the capture already thawed itself in
    // its own `finally`, and thawing again would thaw a guest that may have been
    // re-frozen for the next attempt.
    pool.captured = { ok: false, error: 'no_workspace_drive' }
    pool.archive = { at: Date.now() - 20 * DAY, etag: '"old"' }

    const r = await pool.recycle('p1')

    expect(r.aborted).toBe(true)
    expect(pool.thaws).toEqual([])
    expect(step(r, 'thaw')).toBeUndefined()
  })
})
