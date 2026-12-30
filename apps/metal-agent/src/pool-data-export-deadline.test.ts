// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * pool — how long a writable-state export may take.
 *
 * Nada App's 1.9 GB archive needs ~90 s to pack. Its deadline was sized from the
 * VM's own `dataLastBytes`, which a workspace runtime never sets, so every
 * export got the flat 60 s and failed: 56 times in 17 hours.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ArchiveBody } from './archive-body'
import type { ArchiveRef } from './archive-ref'
import { config } from './config'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import { MetalWarmPool, exportDeadlineMs, type AssignedVm } from './pool'
import type { DataWriteOutcome } from './project-data-archive'
import type { SnapshotStore } from './snapshot-store'

const GB = 1024 ** 3
const BASE = 60_000

class TestPool extends MetalWarmPool {
  deadlines: Array<number | undefined> = []
  lookups: string[] = []
  ref: ArchiveRef | null | Error = null
  /** The guest needs this long; a shorter deadline times out. */
  needsMs = 0

  protected override async fetchDataExport(
    _handle: any,
    _token?: string,
    _tag?: string,
    _dir?: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<any> {
    this.deadlines.push(opts.timeoutMs)
    if ((opts.timeoutMs ?? 0) < this.needsMs) throw new Error(`export timed out after ${opts.timeoutMs}ms`)
    return { body: new Uint8Array([1, 2, 3, 4]), tag: null }
  }

  protected override async projectDataRef(projectId: string): Promise<ArchiveRef | null> {
    this.lookups.push(projectId)
    if (this.ref instanceof Error) throw this.ref
    return this.ref
  }

  protected override async uploadDataGuarded(_id: string, _bytes: ArchiveBody): Promise<DataWriteOutcome> {
    return { status: 'written', etag: '"new"' }
  }

  add(projectId: string, extra: Partial<AssignedVm> = {}): AssignedVm {
    const a = {
      projectId,
      handle: { id: 'vm-1', agentUrl: 'http://10.0.0.9:8080', guestIp: '10.0.0.9' },
      assignedAt: Date.now(),
      lastTouchedAt: Date.now(),
      runtimeToken: 'tok',
      workspaceMemberIds: ['m1'],
      ...extra,
    } as unknown as AssignedVm
    ;(this as any).assigned.set(projectId, a)
    return a
  }

  save(a: AssignedVm): Promise<unknown> {
    return this.saveProjectDataToStore(a, { final: true } as any).catch((e: unknown) => e)
  }
}

describe('writable-state export deadline', () => {
  let dir: string
  let pool: TestPool
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-export-deadline-'))
    const cfg = { ...config, work: dir, snapDir: join(dir, 'snap'), runDir: join(dir, 'run'), hydrateTimeoutMs: BASE }
    mkdirSync(cfg.snapDir, { recursive: true })
    mkdirSync(cfg.runDir, { recursive: true })
    pool = new TestPool(
      { procCount: () => 0 } as unknown as FirecrackerVMManager,
      cfg as typeof config,
      { kind: 'none' } as unknown as SnapshotStore,
    )
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test("a workspace member is given time for its own archive, not the VM's", async () => {
    const a = pool.add('ws:proj:m1', { memberData: { m1: { parentEtag: '"e"', lastBytes: 2 * GB } } })
    await pool.save(a)
    expect(pool.deadlines).toEqual([exportDeadlineMs(BASE, 2 * GB)])
    expect(pool.deadlines[0]!).toBeGreaterThan(120_000)
  })

  test('a resumed VM that forgot the size asks the durable archive, once', async () => {
    pool.ref = { url: 'u', bytes: 2 * GB, etag: '"e"' } as unknown as ArchiveRef
    pool.needsMs = 100_000
    const a = pool.add('ws:proj:m1', { memberData: { m1: { parentEtag: '"e"' } } })
    await pool.save(a)
    expect(a.memberData?.m1.lastUploadAt).toBeGreaterThan(0)
    await pool.save(a)
    expect(pool.lookups).toEqual(['m1'])
  })

  test('a single-project VM with no archive looks it up once, not every cycle', async () => {
    pool.needsMs = Infinity
    const a = pool.add('p1')
    await pool.save(a)
    await pool.save(a)
    expect(pool.lookups).toEqual(['p1'])
  })

  test('a failed lookup still attempts the backup and is retried', async () => {
    pool.ref = new Error('store down')
    pool.needsMs = Infinity
    const a = pool.add('ws:proj:m1')
    await pool.save(a)
    await pool.save(a)
    expect(pool.deadlines[0]).toBe(BASE)
    expect(pool.lookups).toEqual(['m1', 'm1'])
  })

  test('with no size to go on, each timeout buys the next try more time until it lands', async () => {
    pool.needsMs = 200_000
    const a = pool.add('ws:proj:m1')
    for (let i = 0; i < 3; i++) await pool.save(a)
    expect(pool.deadlines).toEqual([60_000, 120_000, 240_000])
    expect(a.memberData?.m1.lastUploadAt).toBeGreaterThan(0)
    await pool.save(a)
    expect(pool.deadlines[3]).toBeLessThan(120_000)
  })

  test('the deadline never grows past the ceiling', async () => {
    pool.needsMs = Infinity
    const a = pool.add('ws:proj:m1')
    for (let i = 0; i < 8; i++) await pool.save(a)
    expect(pool.deadlines.at(-1)).toBe(600_000)
  })
})

describe('source export deadline', () => {
  test('a member with no data archive keeps the size its last source export had', async () => {
    const realFetch = globalThis.fetch
    const dir = mkdtempSync(join(tmpdir(), 'metal-source-deadline-'))
    const seen: number[] = []
    const realTimeout = globalThis.setTimeout
    try {
      const cfg = { ...config, work: dir, snapDir: join(dir, 'snap'), runDir: join(dir, 'run'), hydrateTimeoutMs: BASE }
      mkdirSync(cfg.snapDir, { recursive: true })
      mkdirSync(cfg.runDir, { recursive: true })
      const p = new TestPool(
        { procCount: () => 0 } as unknown as FirecrackerVMManager,
        cfg as typeof config,
        { kind: 'none' } as unknown as SnapshotStore,
      )
      ;(p as any).lastExportBytes.set('source:vm-1:/app/workspace/m1', 2 * GB)
      globalThis.fetch = (async () => new Response(null, { status: 204 })) as any
      globalThis.setTimeout = ((fn: any, ms: number, ...rest: any[]) => {
        seen.push(ms)
        return realTimeout(fn, ms, ...rest)
      }) as any
      await (p as any).fetchExport({ id: 'vm-1', agentUrl: 'http://10.0.0.9' }, 'tok', '/app/workspace/m1', { knownBytes: 0 })
      expect(seen).toContain(exportDeadlineMs(BASE, 2 * GB))
    } finally {
      globalThis.fetch = realFetch
      globalThis.setTimeout = realTimeout
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
