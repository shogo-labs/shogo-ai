// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-720 — a restart must never cause a second VM for a key it is about to
 * adopt.
 *
 * The loss: on the v2.7.6 deploy the metal agent served an `/assign` before
 * `adopt()` had re-attached the VMs that survived the restart. `open()` could
 * not see the running VM, restored the project's (33-minute-old) backup into a
 * NEW VM, and `adopt()` then adopted the original — which the port forward was
 * re-pointed away from, orphaning its never-saved work.
 *
 * These tests pin the three guards:
 *   1. the startup gate refuses placement calls until adoption is done,
 *   2. `open()` re-attaches a live-registry VM instead of booting over it,
 *   3. an assign that finishes anyway is refused, and the open serves the VM
 *      that already exists.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { config } from './config'
import type { FirecrackerVMManager } from './firecracker-vm-manager'
import { LiveRegistry, type LiveVmEntry } from './live-registry'
import { M, metrics } from './metrics'
import { DuplicateOpenError, MetalWarmPool, exportDeadlineMs, type AssignedVm } from './pool'
import type { SnapshotStore } from './snapshot-store'
import { heartbeatRestarting, payload as registerPayload } from './register'
import { StartupGate } from './startup-gate'

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

function makeCfg(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sho720-'))
  dirs.push(dir)
  const cfg = {
    ...config,
    work: dir,
    snapDir: join(dir, 'snap'),
    runDir: join(dir, 'run'),
    dmCowDir: join(dir, 'cow'),
    rootfsCow: 'full' as const,
    snapStore: 'none' as const,
    poolSize: 0,
    hydrateTimeoutMs: 60_000,
    ...over,
  }
  mkdirSync(cfg.snapDir, { recursive: true })
  mkdirSync(cfg.runDir, { recursive: true })
  return cfg
}

function liveEntry(cfg: any, projectId: string, pid: number, agentUrl: string): LiveVmEntry {
  const socketPath = join(cfg.runDir, `${projectId}.sock`)
  writeFileSync(socketPath, '')
  return {
    projectId,
    vmId: `fcvm-${projectId}`,
    pid,
    guestIp: '127.0.0.1',
    agentUrl,
    socketPath,
    serialLog: join(cfg.runDir, `${projectId}.serial`),
    net: { tap: 'fctap1', guestIp: '127.0.0.1' } as any,
    rootfs: join(cfg.runDir, `${projectId}.rootfs.ext4`),
    vcpus: 2,
    memoryMB: 4096,
    assignedAt: 1000,
    lastTouchedAt: 2000,
    v: 1,
  }
}

/** A pool whose liveness/health answers are fakes — no Firecracker host needed. */
class TestPool extends MetalWarmPool {
  stopped: string[] = []
  protected override async isGuestHealthy(): Promise<boolean> {
    return true
  }
  seed(projectId: string, handleId: string): AssignedVm {
    const a: AssignedVm = {
      projectId,
      handle: { id: handleId, agentUrl: 'http://10.0.0.9:8080', guestIp: '10.0.0.9', pid: 1 } as any,
      assignedAt: Date.now(),
      lastTouchedAt: Date.now(),
      meter: { agentMs: 0, appMs: 0, idleMs: 0, advancedAt: Date.now() },
    }
    ;(this as any).assigned.set(projectId, a)
    return a
  }
  peek(projectId: string): AssignedVm | undefined {
    return (this as any).assigned.get(projectId)
  }
}

function makePool(cfg: any, mgrOver: Record<string, unknown> = {}): TestPool {
  const fakeMgr = {
    procCount: () => 0,
    isRunning: () => true,
    adoptVM: () => {},
    reapHostOrphans: () => 0,
    stopVM: async (h: any) => {
      stopped.push(h.id)
    },
    ...mgrOver,
  } as unknown as FirecrackerVMManager
  const stopped: string[] = []
  const pool = new TestPool(fakeMgr, cfg, { kind: 'none' } as unknown as SnapshotStore)
  ;(pool as any).stopped = stopped
  return pool
}

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('startup gate: no placement call before adopt()', () => {
  test('placement calls are refused until adoption finishes; reads and /touch are not', () => {
    let adopted = false
    const gate = new StartupGate(() => adopted)
    for (const path of ['/assign', '/resume', '/stop', '/suspend', '/recycle', '/destroy', '/backup-source']) {
      expect(gate.refuses(path, 'POST')).toBe(true)
    }
    expect(gate.refuses('/runtimes/ws%3Aproj%3Aabc/members', 'POST')).toBe(true)
    expect(gate.refuses('/runtimes/ws%3Aproj%3Aabc/members/proj', 'DELETE')).toBe(true)
    // A read cannot start a VM, and the control plane must still see the host.
    expect(gate.refuses('/vms', 'GET')).toBe(false)
    expect(gate.refuses('/status', 'POST')).toBe(false)
    expect(gate.refuses('/touch', 'POST')).toBe(false)
    expect(gate.refuses('/healthz', 'GET')).toBe(false)

    adopted = true
    expect(gate.refuses('/assign', 'POST')).toBe(false)
  })

  test('with adopt() held open the gate refuses /assign; once it finishes, open() reuses the adopted VM', async () => {
    const cfg = makeCfg()
    // A live sibling process stands in for the firecracker that survived the
    // restart, and a real HTTP server stands in for its guest.
    const child = Bun.spawn(['sleep', '30'])
    cleanups.push(() => child.kill('SIGKILL'))
    const guest = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    cleanups.push(() => guest.stop(true))

    const reg = new LiveRegistry(cfg.runDir)
    reg.put(liveEntry(cfg, 'c7d51ded', child.pid, `http://localhost:${guest.port}`))

    const pool = makePool(cfg)
    const gate = new StartupGate(() => pool.adoptionComplete)

    // adopt() is still running (nothing adopted yet): the server would have
    // answered 503 here, which is exactly what stops the cold boot.
    expect(pool.adoptionComplete).toBe(false)
    expect(gate.refuses('/assign', 'POST')).toBe(true)

    await pool.adopt()
    expect(pool.adoptionComplete).toBe(true)
    expect(gate.refuses('/assign', 'POST')).toBe(false)

    // The retried /assign after adoption hands back the SURVIVING VM and boots
    // nothing: reused=true, same pid as the registry entry.
    const r = await pool.open('c7d51ded')
    expect(r.reused).toBe(true)
    expect(r.handle.pid).toBe(child.pid)
    expect(pool.peek('c7d51ded')?.handle.id).toBe('fcvm-c7d51ded')
  })
})

describe('a restart stays marked restarting until it has adopted (round 2)', () => {
  test('the heartbeat keeps `restarting: true` until adopt() finishes, then clears it', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)

    // Before adoption the heartbeat must keep the flag the shutting-down process
    // set: the controller then retries /assign into this host for its 60 s
    // restart budget instead of the 20 s it gives an ordinary failure. Clearing
    // it early is what lets a placement move to another host while this one is
    // still refusing calls (SHO-720).
    expect(heartbeatRestarting(pool)).toBe(true)
    const before = await registerPayload(pool, { restarting: heartbeatRestarting(pool) })
    expect(before.restarting).toBe(true)

    await pool.adopt()

    expect(heartbeatRestarting(pool)).toBe(false)
    const after = await registerPayload(pool, { restarting: heartbeatRestarting(pool) })
    expect('restarting' in after).toBe(false)
  })

  test('an adopted VM carries the SHO-710/711 state that adopt() must not forget', async () => {
    const cfg = makeCfg()
    const child = Bun.spawn(['sleep', '30'])
    cleanups.push(() => child.kill('SIGKILL'))
    const guest = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    cleanups.push(() => guest.stop(true))

    // Everything main's adopt() reads off the live registry after SHO-710/711:
    // coverage clocks, the host-capture cursor, uncovered backups, the refused
    // stale-data marker and the rotation streak/failure. A resolution that took
    // the branch side of pool.ts would silently drop them and every adopted VM
    // would restart its rotation and coverage from zero.
    const entry = {
      ...liveEntry(cfg, 'nada', child.pid, `http://localhost:${guest.port}`),
      dataBackupFailure: {
        reason: 'unknown' as const,
        message: 'export timed out after 60000ms',
        since: 1234,
        attempts: 7,
      },
      dataLastCoveredAt: 1111,
      dataHostCaptureAt: 2222,
      dataHostCaptureRetryAt: 3333,
      homeLastCoveredAt: 4444,
      backupUncovered: { data: { firstSeenAt: 5000 } },
      staleDataRefused: { since: 5555, archiveAt: 6666, etag: 'abc' },
      rotationFailure: { step: 'stop', class: 'transient' as any, detail: 'guest busy', since: 7777, attempts: 3 },
    }
    new LiveRegistry(cfg.runDir).put(entry)

    const pool = makePool(cfg)
    await pool.adopt()

    const a = pool.peek('nada')!
    expect(a).toBeDefined()
    expect(a.dataBackupFailure?.attempts).toBe(7)
    expect(a.dataLastCoveredAt).toBe(1111)
    expect(a.dataHostCaptureAt).toBe(2222)
    expect(a.dataHostCaptureRetryAt).toBe(3333)
    expect(a.homeLastCoveredAt).toBe(4444)
    expect(a.backupUncovered?.data?.firstSeenAt).toBe(5000)
    expect(a.staleDataRefused?.etag).toBe('abc')
    expect(a.rotationFailure?.attempts).toBe(3)
  })
})

describe('open() honours the live registry', () => {
  test('a live-registry entry this process never tracked is re-attached, never cold-booted', async () => {
    const cfg = makeCfg()
    const child = Bun.spawn(['sleep', '30'])
    cleanups.push(() => child.kill('SIGKILL'))
    const guest = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    cleanups.push(() => guest.stop(true))
    new LiveRegistry(cfg.runDir).put(liveEntry(cfg, 'nada', child.pid, `http://localhost:${guest.port}`))

    const pool = makePool(cfg)
    // If the open reached the boot path this is what it would do.
    let boots = 0
    ;(pool as any).assign = async () => {
      boots++
      throw new Error('must not boot a second VM')
    }
    ;(pool as any).resume = async () => {
      throw new Error('must not resume over a running VM')
    }

    // No adopt() at all: this is the defence-in-depth path (a placement call
    // that beat adoption, or an entry adopt() skipped).
    const r = await pool.open('nada')

    expect(boots).toBe(0)
    expect(r.mode).toBe('assigned')
    expect(r.reused).toBe(true)
    expect(r.handle.pid).toBe(child.pid)
  })

  test('a dead live-registry entry is pruned, not adopted', async () => {
    const cfg = makeCfg()
    const child = Bun.spawn(['sleep', '1'])
    child.kill('SIGKILL')
    await child.exited
    new LiveRegistry(cfg.runDir).put({ ...liveEntry(cfg, 'gone', child.pid, 'http://127.0.0.1:1'), socketPath: join(cfg.runDir, 'gone.sock') })

    const pool = makePool(cfg)
    ;(pool as any).assign = async () => {
      throw new Error('reach the boot path')
    }
    await expect(pool.open('gone')).rejects.toThrow('reach the boot path')
    expect(pool.peek('gone')).toBeUndefined()
    expect(new LiveRegistry(cfg.runDir).get('gone')).toBeNull()
  })
})

describe('an assign that finishes for a key that already has a VM', () => {
  test('is refused: the existing VM is kept, the new one destroyed, the metric increments', async () => {
    const cfg = makeCfg()
    // The guest the new VM would be assigned on.
    const guest = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) })
    cleanups.push(() => guest.stop(true))

    const pool = makePool(cfg)
    const existing = pool.seed('nada', 'fcvm-existing')
    const before = metrics.getCounter(M.duplicateOpenRefused)

    const newVm = { handle: { id: 'fcvm-new', agentUrl: `http://localhost:${guest.port}`, guestIp: '172.16.0.38', pid: 4242 } }
    await expect(
      (pool as any).assignVm('nada', {}, undefined, { add() {}, time: async (_n: string, fn: any) => fn(), phases: () => ({}), totalMs: () => 0 }, newVm, undefined, 'user_open'),
    ).rejects.toBeInstanceOf(DuplicateOpenError)

    expect(pool.peek('nada')).toBe(existing)
    expect(pool.stopped).toEqual(['fcvm-new'])
    expect(metrics.getCounter(M.duplicateOpenRefused)).toBe(before + 1)
  })

  test('open() recovers from the refusal and serves the VM that exists', async () => {
    const cfg = makeCfg()
    const pool = makePool(cfg)
    const existing = pool.seed('nada', 'fcvm-existing')

    const realOpenOnce = (pool as any).openOnce.bind(pool)
    let calls = 0
    ;(pool as any).openOnce = async (...args: unknown[]) => {
      calls++
      if (calls === 1) throw new DuplicateOpenError('nada', 'fcvm-existing', 'fcvm-new')
      return realOpenOnce(...args)
    }

    const r = await pool.open('nada')

    expect(calls).toBe(2)
    expect(r.reused).toBe(true)
    expect(pool.peek('nada')).toBe(existing)
  })
})

describe('backup durability is visible before the next release', () => {
  test('the export deadline grows with the archive size (and stays bounded)', () => {
    const base = 60_000
    expect(exportDeadlineMs(base)).toBe(base)
    // A first export with no known size behaves exactly as before.
    expect(exportDeadlineMs(base, 0)).toBe(base)
    // 1.87 GB needs ~40 s just to move; 60 s + ~94 s of allowance.
    const big = exportDeadlineMs(base, 1.87 * 1024 * 1024 * 1024)
    expect(big).toBeGreaterThan(150_000)
    expect(exportDeadlineMs(base, 20 * 1024 * 1024)).toBe(base + 1_000)
    // Always capped, so a runaway archive cannot hold a suspend forever.
    expect(exportDeadlineMs(base, 100 * 1024 * 1024 * 1024)).toBe(600_000)
  })

  test('a VM with nothing saved for longer than the window alerts, once per window', async () => {
    const cfg = makeCfg({ backupStaleMs: 15 * 60_000 })
    const pool = makePool(cfg)
    const a = pool.seed('quiet', 'fcvm-quiet')
    a.assignedAt = Date.now() - 20 * 60_000
    const errors: string[] = []
    const realError = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    try {
      const stale = pool.reportBackupStaleness()
      expect(stale.map((s) => s.projectId)).toEqual(['quiet'])
      expect(errors.length).toBe(1)
      expect(errors[0]).toContain('BACKUP STALE')
      expect(metrics.getGauge(`metal_backup_stale_seconds{project="quiet"}`)).toBeGreaterThan(900)

      // Second pass inside the same window: still reported, not logged again.
      pool.reportBackupStaleness()
      expect(errors.length).toBe(1)

      // A fresh backup clears it.
      a.lastBackupAt = Date.now()
      expect(pool.reportBackupStaleness()).toEqual([])
    } finally {
      console.error = realError
    }
  })

  test('a stalled background git hydrate names the stuck step and hands the VM back to the retry loop', async () => {
    const cfg = makeCfg({ repoBackgroundDeadlineMs: 25 })
    const pool = makePool(cfg)
    const a = pool.seed('nada', 'fcvm-nada')
    a.repoUntrustedReason = 'repo hydrate still running'
    // The guest HAS commits (the seeded tree); this is the state that must not
    // be promoted as the project's history.
    a.repoHeadSha = 'deadbeef'

    const errors: string[] = []
    const realError = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    try {
      await (pool as any).finishRepoDeferred(
        a,
        a.handle,
        {},
        { kind: 'staging', bundles: 36, bytes: 64e6, describe: 'from 36 bundle(s) (64000000 bytes, manifest etag=abc', download: new Promise(() => {}), keepPaths: [], canDefer: true },
        performance.now(),
      )
    } finally {
      console.error = realError
    }

    // The download never reported a reason of its own, so the deadline's error
    // has to name what was stuck — that was the whole gap in prod.
    expect(errors.join('\n')).toContain('36 bundle(s)')
    // Still untrusted, so nothing it holds may be promoted over the project's
    // existing durable history ...
    expect(a.repoUntrustedReason).toBeTruthy()
    // ... and no longer "pending", which is what left the heal loop spinning.
    expect(a.repoHydratePending).toBe(false)
    // Those two are exactly what `healUntrustedRepo` gates on: it returns early
    // while `repoHydratePending` is set (the old stuck state), so clearing it is
    // what hands this VM to the heal loop's retry-with-backoff.
    expect(a.repoUntrustedReason).toBeTruthy()
    expect(a.repoHydratePending).toBe(false)
  })
})
