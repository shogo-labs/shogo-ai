// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * pool — how long the host waits for a guest to hand back its git history.
 *
 * That deadline used to be `hydrateTimeoutMs`, which is the wrong quantity: a
 * hydrate is one archive transfer, while `/pool/export-repo` asks the guest to
 * flush git, wait (bounded) on the LFS push, pack the whole `.git` and *then*
 * stream it. The guest's own two pre-pack allowances can eat 40 s of a 60 s
 * deadline. On 2026-12-04 that showed up as 52 failed exports and zero successes
 * in 24 hours for one `latitude-dal-1` workspace — whose git had therefore never
 * been captured durably — on a host that moved a 766 MB archive inside 60 s
 * every half hour. So the bytes were never the problem; the extra work was.
 *
 * These pin the new budget: its floor, the size term, the ceiling, and — the
 * point of the exercise — that it is neither the hydrate deadline nor the
 * plain-archive one, so the three cannot silently converge again.
 *
 * Timing runs on Bun's fake clock at production scale (a 90 s guest), so the
 * suite proves the 90 s case without spending 90 s on it.
 */

import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import { MetalWarmPool, type AssignedVm, type RepoExport } from './pool'
import type { RepoWriteOutcome } from './repo-archive'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import type { SnapshotStore } from './snapshot-store'

const HANDLE = { id: 'vm-1', agentUrl: 'http://10.0.0.9:8080', guestIp: '10.0.0.9' } as any
const MiB = 1024 * 1024
const realFetch = globalThis.fetch

/** Reaches the two seams the pool drives, and the budget itself. */
class BudgetPool extends MetalWarmPool {
  budget(prevBytes?: number): number {
    return (this as any).repoExportBudgetMs(prevBytes)
  }

  exportRepo(prevBytes?: number): Promise<RepoExport | null> {
    return (this as any).fetchRepoExport(HANDLE, 'tok', prevBytes === undefined ? {} : { prevBytes })
  }

  exportData(token?: string) {
    return (this as any).fetchDataExport(HANDLE, token)
  }
}

/** A guest too old for bundles, so the sweep takes the tarball path under test. */
class SweepPool extends BudgetPool {
  uploads = 0

  protected override async guestHasRepoBundles(): Promise<boolean> {
    return false
  }

  protected override async uploadRepoGuarded(): Promise<RepoWriteOutcome> {
    this.uploads++
    return { status: 'written', etag: '"e"' }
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

function makePoolCfg(dir: string, over: Partial<typeof config> = {}): typeof config {
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    ...over,
  } as typeof config
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  return cfg
}

function makePool(dir: string, over: Partial<typeof config> = {}): BudgetPool {
  const fakeMgr = { procCount: () => 0 } as unknown as FirecrackerVMManager
  return new BudgetPool(fakeMgr, makePoolCfg(dir, over), { kind: 'none' } as unknown as SnapshotStore)
}

/** Resolves after `ms` of fake-clock time, or rejects the moment `signal` trips. */
function sleepOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

/**
 * A guest that answers `route` only after `delayMs`, so a deadline can be
 * observed deciding whether to keep waiting. Any other route fails the test.
 */
function guestAfter(route: string, delayMs: number, res: () => Response): { calls: () => number } {
  let calls = 0
  globalThis.fetch = mock(async (url: any, init: any) => {
    if (!String(url).endsWith(route)) throw new Error(`unexpected fetch: ${url}`)
    calls++
    await sleepOrAbort(delayMs, init?.signal)
    return res()
  }) as any
  return { calls: () => calls }
}

/** Watch a promise's outcome without awaiting it, so the fake clock can move. */
function observed<T>(p: Promise<T>): () => { value?: T; error?: any } | null {
  let outcome: { value?: T; error?: any } | null = null
  p.then(
    (value) => {
      outcome = { value }
    },
    (error) => {
      outcome = { error }
    },
  )
  return () => outcome
}

/** Let the pending chain run to its next await. */
async function flush(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

/**
 * Move the fake clock and let the chain catch up. Timer boundaries are avoided
 * on purpose: a deadline and the guest's own delay landing on the same instant
 * makes the test depend on which one the fake clock fires first.
 */
async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms)
  await flush()
}

describe('a repo export is not bounded by the hydrate timeout', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-repo-budget-'))
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  })

  test('a 90 s export no longer dies at 60 s', async () => {
    // The hydrate deadline stays at the shipped 60 s, exactly as in production.
    // Under the old code that number governed this route and the export below
    // was the 52-failures-a-day case.
    const pool = makePool(dir, {
      hydrateTimeoutMs: 60_000,
      repoExportTimeoutMs: 600_000,
      repoExportTimeoutPerMiBMs: 0,
    })
    const guest = guestAfter(
      '/pool/export-repo',
      90_000,
      () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    )

    const seen = observed(pool.exportRepo())
    await flush()
    await advance(60_000)
    // Still running: this is the instant the old deadline aborted.
    expect(seen()).toBeNull()

    await advance(31_000)
    const outcome = seen()
    expect(outcome?.error).toBeUndefined()
    expect(guest.calls()).toBe(1)
    expect(new Uint8Array(await outcome!.value!.bytes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    outcome?.value?.dispose?.()
  })

  test('the deadline follows the size of the last export this VM made', async () => {
    // Floor 60 s + 400 ms/MiB. An unmeasured repo gets the floor and times out;
    // the same 90 s guest is comfortably inside the budget for a 300 MiB history.
    const pool = makePool(dir, {
      hydrateTimeoutMs: 60_000,
      repoExportTimeoutMs: 60_000,
      repoExportTimeoutPerMiBMs: 400,
    })
    guestAfter('/pool/export-repo', 90_000, () => new Response(new Uint8Array([1]), { status: 200 }))

    const unsized = observed(pool.exportRepo())
    await flush()
    await advance(60_000)
    expect(String(unsized()?.error?.message)).toContain('export timed out after 60000ms')

    const sized = observed(pool.exportRepo(300 * MiB))
    await flush()
    await advance(91_000)
    const outcome = sized()
    expect(outcome?.error).toBeUndefined()
    expect(new Uint8Array(await outcome!.value!.bytes.arrayBuffer())).toEqual(new Uint8Array([1]))
    outcome?.value?.dispose?.()
  })

  test('writable state keeps its own deadline, so the two cannot converge', async () => {
    // A repo budget an order of magnitude larger, and the plain-archive knob on
    // its own 60 s: the same 90 s guest must be fatal for one and fine for the
    // other. If these ever share a number again, one of these two flips.
    const pool = makePool(dir, {
      hydrateTimeoutMs: 60_000,
      exportTimeoutMs: 60_000,
      repoExportTimeoutMs: 600_000,
      repoExportTimeoutPerMiBMs: 0,
    })
    guestAfter('/pool/export-data', 90_000, () => new Response(new Uint8Array([1, 2]), { status: 200 }))

    const data = observed(pool.exportData('tok'))
    await flush()
    await advance(60_000)
    expect(String(data()?.error?.message)).toContain('export timed out after 60000ms')

    guestAfter('/pool/export-repo', 90_000, () => new Response(new Uint8Array([1]), { status: 200 }))
    const repo = observed(pool.exportRepo())
    await flush()
    await advance(91_000)
    const outcome = repo()
    expect(outcome?.error).toBeUndefined()
    outcome?.value?.dispose?.()
  })
})

describe('pool.repoExportBudgetMs (the deadline is sized by the export)', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-repo-budget-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('an unmeasured repo gets the floor, and the floor is not the hydrate timeout', () => {
    const pool = makePool(dir, { hydrateTimeoutMs: 5_000, repoExportTimeoutMs: 600_000 })
    expect(pool.budget()).toBe(600_000)
    expect(pool.budget(0)).toBe(600_000)
    // The export that used to fail took more than 60 s; it must now be inside.
    expect(pool.budget()).toBeGreaterThan(90_000)
  })

  test('a measured history extends the floor', () => {
    const pool = makePool(dir, { repoExportTimeoutMs: 600_000, repoExportTimeoutPerMiBMs: 400 })
    expect(pool.budget(100 * MiB)).toBe(600_000 + 100 * 400)
    expect(pool.budget(900 * MiB)).toBeGreaterThan(pool.budget(100 * MiB))
  })

  test('setting the per-MiB term to zero restores the flat floor', () => {
    // An operator who sets METAL_REPO_EXPORT_TIMEOUT_PER_MIB_MS=0 gets a flat
    // deadline, which is the escape hatch if sizing ever misjudges a repo.
    const pool = makePool(dir, { repoExportTimeoutMs: 600_000, repoExportTimeoutPerMiBMs: 0 })
    expect(pool.budget(900 * MiB)).toBe(600_000)
  })

  test('the largest legal archive gets minutes, and the ceiling still binds', () => {
    const pool = makePool(dir, { repoExportTimeoutMs: 600_000, repoExportTimeoutPerMiBMs: 400 })
    // REPO_MAX_BYTES is 4 GiB; a repo that big is worth waiting for.
    expect(pool.budget(4 * 1024 * MiB)).toBe(30 * 60_000)
    // ...but a wedged guest cannot pin a sweep slot past the ceiling.
    expect(pool.budget(100 * 1024 * MiB)).toBe(30 * 60_000)
    // ...and the clamp does not distort sizes below it.
    expect(pool.budget(500 * MiB)).toBe(600_000 + 500 * 400)
  })
})

describe('the sweep exports what the budget let through', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'metal-repo-budget-'))
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
    globalThis.fetch = realFetch
    rmSync(dir, { recursive: true, force: true })
  })

  test('a slow export is spooled to disk, not dropped', async () => {
    const pool = makePool(dir, { hydrateTimeoutMs: 60_000, repoExportTimeoutMs: 600_000 })
    guestAfter('/pool/export-repo', 120_000, () => new Response(new Uint8Array([7, 7, 7]), { status: 200 }))

    const seen = observed(pool.exportRepo())
    await flush()
    await advance(121_000)
    const exported = seen()?.value
    expect(seen()?.error).toBeUndefined()
    expect(exported?.bytes.size).toBe(3)
    expect(existsSync(exported?.bytes.name ?? '')).toBe(true)
    exported?.dispose?.()
    expect(existsSync(exported?.bytes.name ?? '')).toBe(false)
  })

  test('the sweep marks a 90 s export durable, and remembers its size for the next one', async () => {
    // The end of the reported failure: the sweep could never get past the
    // export, so `repoExportedHeadSha` never caught up and the VM's git was
    // never durable. This drives the whole chain, not just the seam.
    const pool = new SweepPool({ procCount: () => 0 } as unknown as FirecrackerVMManager, makePoolCfg(dir, {
      hydrateTimeoutMs: 60_000,
      repoExportTimeoutMs: 600_000,
      repoExportTimeoutPerMiBMs: 0,
    }), { kind: 'none' } as unknown as SnapshotStore)
    guestAfter('/pool/export-repo', 90_000, () => new Response(new Uint8Array([4, 5, 6]), { status: 200 }))
    const a = pool.add('p1', { repoHeadSha: 'aaa' })

    const sweep = observed(pool.exportAllRepos())
    await flush()
    await advance(91_000)
    expect(sweep()?.error).toBeUndefined()
    expect(sweep()?.value).toBe(1)
    expect(a.repoExportedHeadSha).toBe('aaa')
    expect(a.repoExportBytes).toBe(3)
  })
})
