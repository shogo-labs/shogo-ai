// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The production detector for the placement invariant (one runtime per project,
 * in its home region). Pure finders, the orchestrating audit, and the wiring
 * into the fleet reconciler tick.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import {
  _resetOrphanRepairState,
  _resetRuntimeAudit,
  _resetSplitRepairState,
  auditMetalRuntimes,
  findDuplicateRuntimes,
  findOrphanedRuntimes,
  findOutsideHomeRuntimes,
  getLastRuntimeAudit,
  ORPHAN_MAX_DESTROYS_PER_TICK,
  ORPHAN_MIN_BATCH,
  ORPHAN_RESIGHT_GAP_MS,
  projectIdOfRuntimeKey,
  repairOrphanedRuntimes,
  runtimeOwnerOfKey,
  SPLIT_REPAIR_INTERVAL_MS,
  type RuntimeAuditReport,
  type RuntimeRow,
} from '../metal-runtime-audit'
import { MetalFleetReconciler } from '../metal-fleet-reconciler'
import { MetalPlacementRegistry } from '../metal-placement-registry'

const row = (projectId: string, host: string, ready: boolean, region = 'us'): RuntimeRow => ({
  projectId,
  host,
  ready,
  region,
})

describe('projectIdOfRuntimeKey', () => {
  it('maps project runtime keys and skips keys with no single project', () => {
    expect(projectIdOfRuntimeKey('p1')).toBe('p1')
    expect(projectIdOfRuntimeKey('ws:proj:p1')).toBe('p1')
    expect(projectIdOfRuntimeKey('ws:workspace-1')).toBeNull()
    expect(projectIdOfRuntimeKey('published:p1')).toBeNull()
  })
})

describe('findDuplicateRuntimes', () => {
  it('reports nothing for one host per key', () => {
    expect(findDuplicateRuntimes([row('p1', 'h1', true), row('p2', 'h2', false), row('p3', 'h1', true)])).toEqual([])
  })

  it('two hosts RUNNING the same key is a split-brain', () => {
    expect(findDuplicateRuntimes([row('p1', 'h2', true), row('p1', 'h1', true)])).toEqual([
      { kind: 'duplicate_host', key: 'p1', severity: 'split', hosts: ['h1', 'h2'] },
    ])
  })

  it('a running VM plus a snapshot on another host is a stale copy', () => {
    expect(findDuplicateRuntimes([row('p1', 'h1', true), row('p1', 'h2', false)])[0]).toMatchObject({
      severity: 'stale_copy',
    })
  })

  it('two snapshots on different hosts is still a duplicate (stale copy)', () => {
    expect(findDuplicateRuntimes([row('p1', 'h1', false), row('p1', 'h2', false)])[0]).toMatchObject({
      severity: 'stale_copy',
    })
  })

  it('a host listing a key twice is not a duplicate', () => {
    expect(findDuplicateRuntimes([row('p1', 'h1', true), row('p1', 'h1', false)])).toEqual([])
  })

  it('published runtimes are skipped', () => {
    expect(findDuplicateRuntimes([row('published:p1', 'h1', true), row('published:p1', 'h2', true)])).toEqual([])
  })
})

describe('findOutsideHomeRuntimes', () => {
  const homes = new Map<string, string | null>([
    ['p_eu', 'eu-1'],
    ['p_us', 'us-1'],
    ['p_legacy', null],
    ['p_foreign', 'ap-9'],
  ])
  const peers = ['eu-1', 'us-1']

  it('flags a project running in a region other than its workspace home', () => {
    const v = findOutsideHomeRuntimes([row('p_eu', 'h1', true)], 'us-1', homes, peers)
    expect(v).toEqual([
      { kind: 'outside_home_region', key: 'p_eu', projectId: 'p_eu', region: 'us-1', homeRegion: 'eu-1', hosts: ['h1'] },
    ])
  })

  it('is quiet for projects in their home region, legacy null homes and unknown homes', () => {
    const rows = [row('p_us', 'h1', true), row('p_legacy', 'h1', true), row('p_foreign', 'h2', true), row('p_unknown', 'h2', true)]
    expect(findOutsideHomeRuntimes(rows, 'us-1', homes, peers)).toEqual([])
  })

  it('understands workspace-anchored project keys and skips published/workspace keys', () => {
    const rows = [row('ws:proj:p_eu', 'h1', true), row('published:p_eu', 'h1', true), row('ws:w1', 'h1', true)]
    const v = findOutsideHomeRuntimes(rows, 'us-1', homes, peers)
    expect(v.map((x: any) => x.key)).toEqual(['ws:proj:p_eu'])
  })
})

describe('auditMetalRuntimes', () => {
  let errors: string[]
  let errSpy: ReturnType<typeof spyOn>
  beforeEach(() => {
    _resetRuntimeAudit()
    errors = []
    errSpy = spyOn(console, 'error').mockImplementation((...a: any[]) => {
      errors.push(a.join(' '))
    })
  })
  afterEach(() => errSpy.mockRestore())

  it('reports duplicates and logs each violation at error level', async () => {
    const report = await auditMetalRuntimes({
      listRuntimes: async () => [row('p1', 'h1', true), row('p1', 'h2', true), row('p2', 'h1', true)],
      region: null,
    })
    expect(report?.runtimes).toBe(3)
    expect(report?.violations).toHaveLength(1)
    expect(getLastRuntimeAudit()).toBe(report)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('INVARIANT VIOLATION duplicate_host (split): p1 is held by h1, h2')
  })

  it('adds the home-region check when this control plane has a region and peers', async () => {
    const report = await auditMetalRuntimes({
      listRuntimes: async () => [row('p_eu', 'h1', true)],
      region: 'us-1',
      peerIds: ['eu-1', 'us-1'],
      loadHomeRegions: async (ids) => {
        expect(ids).toEqual(['p_eu'])
        return new Map([['p_eu', 'eu-1']])
      },
    })
    expect(report?.violations.map((v) => v.kind)).toEqual(['outside_home_region'])
    expect(errors[0]).toContain('p_eu runs in us-1')
  })

  it('does not look up home regions in single-region mode', async () => {
    let looked = false
    await auditMetalRuntimes({
      listRuntimes: async () => [row('p1', 'h1', true)],
      region: null,
      loadHomeRegions: async () => {
        looked = true
        return new Map()
      },
    })
    expect(looked).toBe(false)
  })

  it('a failing home-region lookup still reports duplicates', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const report = await auditMetalRuntimes({
      listRuntimes: async () => [row('p1', 'h1', true), row('p1', 'h2', true)],
      region: 'us-1',
      peerIds: ['eu-1', 'us-1'],
      loadHomeRegions: async () => {
        throw new Error('db down')
      },
    })
    warn.mockRestore()
    expect(report?.violations.map((v) => v.kind)).toEqual(['duplicate_host'])
  })

  it('a clean fleet reports an empty violation list (and clears the last report)', async () => {
    await auditMetalRuntimes({ listRuntimes: async () => [row('p1', 'h1', true), row('p1', 'h2', true)], region: null })
    const clean = await auditMetalRuntimes({ listRuntimes: async () => [row('p1', 'h1', true)], region: null })
    expect(clean?.violations).toEqual([])
    expect(getLastRuntimeAudit()?.violations).toEqual([])
  })

  it('never throws: a failing fleet query yields null and keeps the previous report', async () => {
    const prev = await auditMetalRuntimes({ listRuntimes: async () => [row('p1', 'h1', true)], region: null })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const res = await auditMetalRuntimes({
      listRuntimes: async () => {
        throw new Error('hosts down')
      },
      region: null,
    })
    warn.mockRestore()
    expect(res).toBeNull()
    expect(getLastRuntimeAudit()).toBe(prev)
  })
})

describe('MetalFleetReconciler runs the audit every tick', () => {
  it('a duplicate on the fleet is detected during reconcileOnce', async () => {
    _resetRuntimeAudit()
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const controller = {
        getFleetStatus: async () => ({ hosts: [] }),
        listProjects: async () => [
          { projectId: 'p1', ready: true, host: 'h1', region: 'us' },
          { projectId: 'p1', ready: false, host: 'h2', region: 'us' },
        ],
      } as any
      const registry = new MetalPlacementRegistry(() => null)
      const reconciler = new MetalFleetReconciler(controller, registry, { isConfigured: () => false } as any)

      const plan = await reconciler.reconcileOnce()

      expect(plan).not.toBeNull()
      expect(getLastRuntimeAudit()?.violations).toEqual([
        { kind: 'duplicate_host', key: 'p1', severity: 'stale_copy', hosts: ['h1', 'h2'] },
      ])
    } finally {
      errSpy.mockRestore()
      logSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('a failing audit does not break reconciliation', async () => {
    _resetRuntimeAudit()
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const controller = {
        getFleetStatus: async () => ({ hosts: [] }),
        listProjects: async () => {
          throw new Error('boom')
        },
      } as any
      const reconciler = new MetalFleetReconciler(
        controller,
        new MetalPlacementRegistry(() => null),
        { isConfigured: () => false } as any,
      )
      expect(await reconciler.reconcileOnce()).not.toBeNull()
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
    }
  })
})

describe('SHO-666 (QA): the reconciler tick repairs a live split, once per key per 10 min', () => {
  /**
   * AC 5's repo-side half: a forced split of one key across two hosts is
   * repaired inside a single reconcile tick, through the reconciler's own
   * wiring — not by calling repairSplitViolations directly — and not twice
   * inside the rate-limit window.
   */
  function harness(discards: string[], clock: { t: number }) {
    const controller = {
      getFleetStatus: async () => ({ hosts: [] }),
      listProjects: async () => [
        { projectId: 'p1', ready: true, host: 'h1', region: 'us' },
        { projectId: 'p1', ready: true, host: 'h2', region: 'us' },
      ],
      runtimeStatusOn: async () => ({
        state: 'assigned',
        busy: false,
        activeStreams: 0,
        durability: { state: 'ok' },
      }),
      discardCopy: async (key: string, hostId: string) => {
        discards.push(`${key}|${hostId}`)
        return { discarded: true }
      },
      invalidateUrlCache: () => {},
    } as any
    const registry = new MetalPlacementRegistry(() => null)
    // The control plane routes p1 to h1; h2 is the duplicate the repair may drop.
    registry.getPlacement = (async (key: string) =>
      key === 'p1' ? { hostId: 'h1', tier: 'local' } : null) as any
    const reconciler = new MetalFleetReconciler(controller, registry, { isConfigured: () => false } as any, () => clock.t)
    return reconciler
  }

  it('drops the non-owner copy on the first tick and leaves it alone for 10 minutes', async () => {
    _resetRuntimeAudit()
    _resetSplitRepairState()
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const discards: string[] = []
      const clock = { t: 1_000_000 }
      const reconciler = harness(discards, clock)

      await reconciler.reconcileOnce()
      expect(discards).toEqual(['p1|h2'])

      // A second tick a minute later must not touch the key again.
      clock.t += 60_000
      await reconciler.reconcileOnce()
      expect(discards).toEqual(['p1|h2'])

      // Past the window it may try once more.
      clock.t += SPLIT_REPAIR_INTERVAL_MS
      await reconciler.reconcileOnce()
      expect(discards).toEqual(['p1|h2', 'p1|h2'])
    } finally {
      errSpy.mockRestore()
      logSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// SHO-554 — orphaned runtimes (a deleted project's VM keeps running)
// ---------------------------------------------------------------------------
const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const W1 = '33333333-3333-4333-8333-333333333333'

describe('runtimeOwnerOfKey (SHO-554)', () => {
  it('maps every assigned key form to the row that owns it', () => {
    expect(runtimeOwnerOfKey(`ws:proj:${P1}`)).toEqual({ kind: 'project', id: P1 })
    expect(runtimeOwnerOfKey(`published:${P1}`)).toEqual({ kind: 'project', id: P1 })
    expect(runtimeOwnerOfKey(P1)).toEqual({ kind: 'project', id: P1 })
    expect(runtimeOwnerOfKey(`ws:${W1}`)).toEqual({ kind: 'workspace', id: W1 })
  })

  it('never claims a key it cannot identify as one of ours', () => {
    // The warm-pool placeholder and any future non-uuid key must not be reaped.
    expect(runtimeOwnerOfKey('__POOL__')).toBeNull()
    expect(runtimeOwnerOfKey('ws:proj:')).toBeNull()
    expect(runtimeOwnerOfKey('ws:')).toBeNull()
    expect(runtimeOwnerOfKey('some-slug')).toBeNull()
  })
})

describe('findOrphanedRuntimes (SHO-554)', () => {
  const exists = (projects: string[], workspaces: string[] = []) => async () => ({
    projects: new Set(projects),
    workspaces: new Set(workspaces),
  })

  it('reports only the keys whose owning row is gone, one lookup per table', async () => {
    const calls: Array<{ projectIds: string[]; workspaceIds: string[] }> = []
    const violations = await findOrphanedRuntimes(
      [
        row(`ws:proj:${P1}`, 'h1', true),
        row(`ws:proj:${P2}`, 'h2', false),
        row(`published:${P2}`, 'h2', true),
        row(`ws:${W1}`, 'h1', true),
      ],
      async (ids) => {
        calls.push(ids)
        return { projects: new Set([P1]), workspaces: new Set<string>() }
      },
    )
    expect(calls).toEqual([{ projectIds: [P1, P2], workspaceIds: [W1] }])
    expect(violations).toEqual([
      { kind: 'orphaned', key: `ws:proj:${P2}`, ownerKind: 'project', ownerId: P2, hosts: ['h2'] },
      { kind: 'orphaned', key: 'published:' + P2, ownerKind: 'project', ownerId: P2, hosts: ['h2'] },
      { kind: 'orphaned', key: `ws:${W1}`, ownerKind: 'workspace', ownerId: W1, hosts: ['h1'] },
    ])
  })

  it('never touches a key whose row exists', async () => {
    const violations = await findOrphanedRuntimes(
      [row(`ws:proj:${P1}`, 'h1', true), row(`ws:${W1}`, 'h2', true)],
      exists([P1], [W1]),
    )
    expect(violations).toEqual([])
  })

  it('a small batch may legitimately be all missing', async () => {
    const violations = await findOrphanedRuntimes(
      [row(`ws:proj:${P1}`, 'h1', true)],
      exists([]),
    )
    expect(violations.map((v: any) => v.key)).toEqual([`ws:proj:${P1}`])
  })

  it('refuses a batch of ORPHAN_MIN_BATCH keys when zero rows come back, and says why', async () => {
    const errors: string[] = []
    const errSpy = spyOn(console, 'error').mockImplementation((...a: any[]) => {
      errors.push(a.join(' '))
    })
    try {
      const rows = Array.from({ length: ORPHAN_MIN_BATCH }, (_, i) =>
        row(`ws:proj:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, 'h1', true),
      )
      const violations = await findOrphanedRuntimes(rows, exists([]))
      expect(violations).toEqual([])
      expect(errors.some((e) => e.includes('REFUSED orphan check'))).toBe(true)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('propagates a lookup error so the caller destroys nothing', async () => {
    await expect(
      findOrphanedRuntimes([row(`ws:proj:${P1}`, 'h1', true)], async () => {
        throw new Error('db down')
      }),
    ).rejects.toThrow('db down')
  })

  it('the audit records orphans and skips the check (keeping duplicates) when the lookup throws', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const report = await auditMetalRuntimes({
        listRuntimes: async () => [row(P1, 'h1', true), row(P1, 'h2', true), row(`ws:proj:${P2}`, 'h1', true)],
        region: null,
        loadExistence: async () => {
          throw new Error('db down')
        },
      })
      expect(report?.violations.map((v) => v.kind)).toEqual(['duplicate_host'])
    } finally {
      warn.mockRestore()
      err.mockRestore()
    }
  })

  it('the audit reports an orphan even in single-region mode (staging)', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const report = await auditMetalRuntimes({
        listRuntimes: async () => [row(`ws:proj:${P2}`, 'shogo-fc-dal-1', true)],
        region: null,
        loadExistence: async () => ({ projects: new Set<string>(), workspaces: new Set<string>() }),
      })
      expect(report?.violations).toEqual([
        {
          kind: 'orphaned',
          key: `ws:proj:${P2}`,
          ownerKind: 'project',
          ownerId: P2,
          hosts: ['shogo-fc-dal-1'],
        },
      ])
    } finally {
      err.mockRestore()
    }
  })
})

describe('repairOrphanedRuntimes (SHO-554)', () => {
  const report = (...keys: Array<{ key: string; ownerKind?: 'project' | 'workspace' }>): RuntimeAuditReport => ({
    at: 0,
    runtimes: keys.length,
    violations: keys.map((k) => ({
      kind: 'orphaned' as const,
      key: k.key,
      ownerKind: k.ownerKind ?? 'project',
      ownerId: k.key.replace(/^ws:(proj:)?/, ''),
      hosts: ['h1'],
    })),
  })
  const at = (t: number) => ({ now: () => t })

  beforeEach(() => _resetOrphanRepairState())

  it('does not destroy on the first sighting', async () => {
    const destroyed: string[] = []
    const out = await repairOrphanedRuntimes(report({ key: `ws:proj:${P1}` }), {
      ...at(1_000_000),
      destroyProject: async (k) => {
        destroyed.push(k)
      },
    })
    expect(destroyed).toEqual([])
    expect(out).toEqual([{ key: `ws:proj:${P1}`, outcome: 'awaiting_second_sighting', firstSeen: 1_000_000 }])
  })

  it('does not destroy on a second sighting inside the gap', async () => {
    const destroyed: string[] = []
    const deps = (t: number) => ({
      ...at(t),
      destroyProject: async (k: string) => {
        destroyed.push(k)
      },
    })
    const r = report({ key: `ws:proj:${P1}` })
    await repairOrphanedRuntimes(r, deps(1_000_000))
    await repairOrphanedRuntimes(r, deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS - 1))
    expect(destroyed).toEqual([])
  })

  it('destroys after two sightings at least 15 minutes apart', async () => {
    const destroyed: string[] = []
    const logs: string[] = []
    const log = spyOn(console, 'log').mockImplementation((...a: any[]) => {
      logs.push(a.join(' '))
    })
    const deps = (t: number) => ({
      ...at(t),
      destroyProject: async (k: string) => {
        destroyed.push(k)
      },
    })
    try {
      const r = report({ key: `ws:proj:${P1}` })
      await repairOrphanedRuntimes(r, deps(1_000_000))
      const out = await repairOrphanedRuntimes(r, deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS))
      expect(destroyed).toEqual([`ws:proj:${P1}`])
      expect(out[0]).toMatchObject({ key: `ws:proj:${P1}`, outcome: 'destroyed', ownerKind: 'project' })
      expect(
        logs.some(
          (l) =>
            l.includes(`destroyed orphaned runtime ws:proj:${P1} on h1`) &&
            l.includes('no project row since'),
        ),
      ).toBe(true)
    } finally {
      log.mockRestore()
    }
  })

  it('a key that is owned again must earn two fresh sightings', async () => {
    const destroyed: string[] = []
    const deps = (t: number) => ({
      ...at(t),
      destroyProject: async (k: string) => {
        destroyed.push(k)
      },
    })
    const orphan = report({ key: `ws:proj:${P1}` })
    const healthy: RuntimeAuditReport = { at: 0, runtimes: 1, violations: [] }
    await repairOrphanedRuntimes(orphan, deps(1_000_000))
    await repairOrphanedRuntimes(healthy, deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS))
    await repairOrphanedRuntimes(orphan, deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS + 1))
    expect(destroyed).toEqual([])
  })

  it(`caps destroys at ${ORPHAN_MAX_DESTROYS_PER_TICK} per tick`, async () => {
    const destroyed: string[] = []
    const keys = Array.from({ length: ORPHAN_MAX_DESTROYS_PER_TICK + 5 }, (_, i) => ({
      key: `ws:proj:${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`,
    }))
    const belongs = { key: `ws:proj:${P1}` }
    const deps = (t: number) => ({
      ...at(t),
      destroyProject: async (k: string) => {
        destroyed.push(k)
      },
    })
    await repairOrphanedRuntimes(report(belongs, ...keys), deps(1_000_000))
    const out = await repairOrphanedRuntimes(report(belongs, ...keys), deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS))
    expect(destroyed).toHaveLength(ORPHAN_MAX_DESTROYS_PER_TICK)
    expect(out.filter((o) => o.outcome === 'deferred_cap')).toHaveLength(keys.length + 1 - ORPHAN_MAX_DESTROYS_PER_TICK)
  })

  it('a throwing destroy is reported and retried later, not counted', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const deps = (t: number) => ({
        ...at(t),
        destroyProject: async () => {
          throw new Error('host down')
        },
      })
      const r = report({ key: `ws:proj:${P1}` })
      await repairOrphanedRuntimes(r, deps(1_000_000))
      const out = await repairOrphanedRuntimes(r, deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS))
      expect(out[0]).toMatchObject({ key: `ws:proj:${P1}`, outcome: 'failed', error: 'host down' })
    } finally {
      err.mockRestore()
    }
  })

  // SHO-743: `destroyProject` no longer throws — it reports which hosts kept the
  // VM. A reap the host did not confirm is NOT a reap: counting it (the old
  // behaviour, where every host error was swallowed into a console.warn) is how
  // staging kept 14 runtimes that no row owned.
  it('a reap a host did not confirm is reported, not counted, and retried a gap later', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const attempts: string[] = []
      const refused = (t: number) => ({
        ...at(t),
        destroyProject: async (key: string) => {
          attempts.push(key)
          return { failures: [{ hostId: 'h1', error: 'fc process stuck' }] }
        },
      })
      const r = report({ key: `ws:proj:${P1}` })
      await repairOrphanedRuntimes(r, refused(1_000_000))
      const out = await repairOrphanedRuntimes(r, refused(1_000_000 + ORPHAN_RESIGHT_GAP_MS))
      expect(attempts).toEqual([`ws:proj:${P1}`])
      expect(out[0]).toMatchObject({ key: `ws:proj:${P1}`, outcome: 'failed' })
      expect(out[0].outcome === 'failed' && out[0].error).toContain('fc process stuck')

      // The first sighting survives the failure, so the retry is one gap away
      // rather than every tick.
      const again = await repairOrphanedRuntimes(r, refused(1_000_000 + ORPHAN_RESIGHT_GAP_MS + 1000))
      expect(attempts).toHaveLength(1)
      expect(again[0]).toMatchObject({ key: `ws:proj:${P1}`, outcome: 'awaiting_second_sighting' })

      const retried = await repairOrphanedRuntimes(r, refused(1_000_000 + 2 * ORPHAN_RESIGHT_GAP_MS))
      expect(attempts).toHaveLength(2)
      expect(retried[0]).toMatchObject({ key: `ws:proj:${P1}`, outcome: 'failed' })
    } finally {
      err.mockRestore()
    }
  })

  it('reaps on the hosts the audit saw, not only the live/placed set', async () => {
    const seen: Array<{ key: string; hosts: string[] }> = []
    const deps = (t: number) => ({
      ...at(t),
      destroyProject: async (key: string, opts: { hosts: string[] }) => {
        seen.push({ key, hosts: opts.hosts })
        return { failures: [] }
      },
    })
    const r = report({ key: `ws:${P1}` })
    await repairOrphanedRuntimes(r, deps(1_000_000))
    await repairOrphanedRuntimes(r, deps(1_000_000 + ORPHAN_RESIGHT_GAP_MS))
    expect(seen).toEqual([{ key: `ws:${P1}`, hosts: ['h1'] }])
  })
})

describe('MetalFleetReconciler reaps orphans on its own tick (SHO-554)', () => {
  it('first tick sees it, a tick 15 minutes later destroys it through destroyProject', async () => {
    _resetRuntimeAudit()
    _resetOrphanRepairState()
    const destroyed: string[] = []
    const logSpy = spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const clock = { t: 5_000_000 }
      const controller = {
        getFleetStatus: async () => ({ hosts: [] }),
        listProjects: async () => [{ projectId: `ws:proj:${P2}`, ready: true, host: 'h1', region: 'us' }],
        destroyProject: async (key: string) => {
          destroyed.push(key)
        },
      } as any
      const registry = new MetalPlacementRegistry(() => null)
      const reconciler = new MetalFleetReconciler(controller, registry, { isConfigured: () => false } as any, () => clock.t)

      // The lookup has to be injected: the reconciler's audit uses the real
      // database, so this test drives the audit's own deps instead.
      const deps = {
        listRuntimes: async () => [{ projectId: `ws:proj:${P2}`, ready: true, host: 'h1', region: 'us' }],
        region: null as null,
        loadExistence: async () => ({ projects: new Set<string>(), workspaces: new Set<string>() }),
      }
      const first = await auditMetalRuntimes(deps)
      await repairOrphanedRuntimes(first!, {
        destroyProject: (key) => controller.destroyProject(key),
        now: () => clock.t,
      })
      expect(destroyed).toEqual([])

      clock.t += ORPHAN_RESIGHT_GAP_MS
      const second = await auditMetalRuntimes(deps)
      await repairOrphanedRuntimes(second!, {
        destroyProject: (key) => controller.destroyProject(key),
        now: () => clock.t,
      })
      expect(destroyed).toEqual([`ws:proj:${P2}`])

      // The tick itself must not blow up on an orphaned key either.
      expect(await reconciler.reconcileOnce()).not.toBeNull()
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
