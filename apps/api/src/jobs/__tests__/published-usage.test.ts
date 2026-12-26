// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Unit tests for src/jobs/published-usage.ts (SHO-345).
//
// The bug this guards against: `withGlobalJobLock` is a per-region advisory
// lock, so both regions ran the collector, both inserted the same
// (environmentId, minute) key with different ids, and logical replication
// disabled itself with `insert_exists`. The tests below pin the replacement
// contract:
//   * one collection per region-minute (second tick is a no-op: no pod list,
//     no write),
//   * ownership by workspace home region for BOTH collect and bill,
//   * one namespace-wide pod list per tick rather than one per environment,
//   * no row for a scaled-to-zero environment,
//   * unchanged billing totals,
//   * a no-op outside Kubernetes (local / desktop).

import { beforeEach, describe, expect, it, mock } from 'bun:test'

interface FakeEnv {
  id: string
  projectId: string
  name: string
  /** The workspace home region of the environment's project. */
  homeRegion: string | null
  workspaceId: string
  /** Set while the wallet refuses this environment's charge (SHO-670). */
  walletRefusedAt?: Date | null
  walletPausedAt?: Date | null
  preRefusalMinReplicas?: number | null
  preRefusalMaxReplicas?: number | null
}

let envs: FakeEnv[] = []
let lastEnvFindManyArgs: any = null
let lastProjectFindManyArgs: any = null
let homeFilterImpl: any = null

// Region-scoped claim rows, exactly what PlatformSetting holds in prod.
let settings = new Map<string, string>()
let lastSettingsUpdateArgs: any = null

let podCounts = new Map<string, number>()
let podListCalls = 0

let usageRows: any[] = []
let lastUsageCreateMany: any = null
let lastUsageFindManyArgs: any = null
let lastUsageUpdates: any[] = []

let pendingRows: any[] = []

let consumeCalls: any[] = []
let consumeResult: any = { success: true }

let clampCalls: any[] = []
let restoreCalls: string[] = []
let checkBalanceCalls: any[] = []
let checkBalanceResult: { ok: boolean; reason?: string } = { ok: false }

function matchesHome(env: FakeEnv, where: any): boolean {
  if (!where) return true
  // A `Workspace` where-fragment: { homeRegion } | { OR: [{ homeRegion }|{ homeRegion: null }] }
  const workspace = where.project?.workspace
  if (!workspace) return true
  if (Array.isArray(workspace.OR)) {
    return workspace.OR.some((c: any) =>
      c.homeRegion === null ? env.homeRegion === null : env.homeRegion === c.homeRegion,
    )
  }
  return env.homeRegion === workspace.homeRegion
}

mock.module('../../lib/prisma', () => ({
  prisma: {
    publishedEnvironment: {
      findMany: async (args: any) => {
        lastEnvFindManyArgs = args
        // The refused-stretch sweep asks for rows with a set `walletRefusedAt`;
        // every other caller wants the region's environments.
        if (args?.where?.walletRefusedAt) {
          return envs
            .filter((e) => e.walletRefusedAt != null)
            .filter((e) => !args.where.id?.in || args.where.id.in.includes(e.id))
            .map((e) => ({ ...e }))
        }
        return envs.map((e) => ({ id: e.id, projectId: e.projectId, name: e.name }))
      },
      findUnique: async (args: any) => {
        const env = envs.find((e) => e.id === args.where.id)
        return env
          ? { ...env, minReplicas: 0, maxReplicas: 1, size: 's' }
          : null
      },
    },
    project: {
      findMany: async (args: any) => {
        lastProjectFindManyArgs = args
        const ids: string[] = args.where.id?.in ?? []
        const workspace = args.where.workspace
        return envs
          .filter((e) => ids.includes(e.projectId) && matchesHome(e, { project: { workspace } }))
          .map((e) => ({ id: e.projectId }))
      },
      findUnique: async (args: any) => {
        const env = envs.find((e) => e.projectId === args.where.id)
        return env ? { workspaceId: env.workspaceId } : null
      },
    },
    platformSetting: {
      createMany: async (args: any) => {
        let count = 0
        for (const row of args.data) {
          if (settings.has(row.key)) continue
          settings.set(row.key, row.value)
          count++
        }
        return { count }
      },
      create: async (args: any) => {
        if (settings.has(args.data.key)) {
          const err: any = new Error('Unique constraint failed on the fields: (`key`)')
          err.code = 'P2002'
          throw err
        }
        settings.set(args.data.key, args.data.value)
        return args.data
      },
      // SHO-714: a lost claim is a read, so `claimRegionPeriod` asks for the row
      // before it considers inserting one.
      findUnique: async (args: any) => (settings.has(args.where.key) ? { key: args.where.key } : null),
      updateMany: async (args: any) => {
        lastSettingsUpdateArgs = args
        const current = settings.get(args.where.key)
        if (current === undefined) return { count: 0 }
        // Mirror `value < args.data.value` (lexicographic on fixed-width ISO).
        if (!(current < args.data.value)) return { count: 0 }
        settings.set(args.where.key, args.data.value)
        return { count: 1 }
      },
    },
    publishedUsageMinute: {
      createMany: async (args: any) => {
        lastUsageCreateMany = args
        for (const row of args.data) {
          usageRows.push({ id: `row-${usageRows.length}`, ...row })
        }
        return { count: args.data.length }
      },
      findMany: async (args: any) => {
        lastUsageFindManyArgs = args
        // `environmentId: <id>` (the restore sweep prices one environment's own
        // backlog) and `environmentId: { in: [...] }` (the region's bill) both
        // narrow the rows.
        const only: string | undefined =
          typeof args.where.environmentId === 'string' ? args.where.environmentId : undefined
        const allowed: string[] | undefined = args.where.environmentId?.in
        return pendingRows.filter(
          (r) =>
            r.billedAt === null &&
            (!only || r.environmentId === only) &&
            (!allowed || allowed.includes(r.environmentId)) &&
            r.minute < args.where.minute.lt,
        )
      },
      create: async (args: any) => {
        if (settings.has(args.data.key)) {
          const err: any = new Error('Unique constraint failed on the fields: (`key`)')
          err.code = 'P2002'
          throw err
        }
        settings.set(args.data.key, args.data.value)
        return args.data
      },
      updateMany: async (args: any) => {
        lastUsageUpdates.push(args)
        for (const row of pendingRows) {
          if (args.where.id.in.includes(row.id)) row.billedAt = args.data.billedAt
        }
        return { count: args.where.id.in.length }
      },
    },
  },
}))

mock.module('../../lib/region', () => ({
  REGION_ID: 'eu-frankfurt-1',
  homeRegionWorkspaceWhere: () => homeFilterImpl,
}))

// The lock is kept only as a region-local serialiser; in tests run the body.
mock.module('../../lib/global-job-lock', () => ({
  withGlobalJobLock: async (_name: string, body: () => Promise<any>) => ({
    acquired: true,
    result: await body(),
  }),
}))

mock.module('../../lib/knative-project-manager', () => ({
  getKnativeProjectManager: () => ({
    listPublishedPodCounts: async () => {
      podListCalls++
      return podCounts
    },
    listPublishedPods: async () => {
      throw new Error('listPublishedPods must not be called per environment any more')
    },
  }),
}))

mock.module('../../services/published-environments.service', () => ({
  scaleSettingsOf: () => ({ size: 's', minReplicas: 0, maxReplicas: 1 }),
}))

mock.module('../../services/billing.service', () => ({
  consumeUsage: async (args: any) => {
    consumeCalls.push(args)
    return consumeResult
  },
  checkUsageBalance: async (workspaceId: string, amountUsd: number, memberId: string) => {
    checkBalanceCalls.push({ workspaceId, amountUsd, memberId })
    return checkBalanceResult
  },
}))

mock.module('../../services/published-ops.service', () => ({
  applyExhaustedWalletClamp: async (projectId: string, opts: any) => {
    clampCalls.push({ projectId, opts })
    return []
  },
  applyWalletRestore: async (projectId: string) => {
    restoreCalls.push(projectId)
    return [{ environment: { id: projectId }, settings: {}, applied: true }]
  },
}))

mock.module('../../lib/project-user-context', () => ({
  getProjectOwnerUserId: async () => 'member-1',
}))

const { runPublishedUsageCollect, runPublishedUsageBill, restoreProbeUsd } = await import('../published-usage')
const { publishedServiceName } = await import('../../lib/published-scale')
const { USAGE_GATE_MINIMUM_USD } = await import('../../services/usage-limits')

const MINUTE = new Date('2026-11-05T15:54:00.000Z')

function env(id: string, homeRegion: string | null = null): FakeEnv {
  return { id, projectId: `p-${id}`, name: 'production', homeRegion, workspaceId: `w-${id}` }
}

beforeEach(() => {
  delete process.env.KUBERNETES_SERVICE_HOST
  process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1'
  envs = []
  lastEnvFindManyArgs = null
  lastProjectFindManyArgs = null
  homeFilterImpl = null
  settings = new Map()
  lastSettingsUpdateArgs = null
  podCounts = new Map()
  podListCalls = 0
  usageRows = []
  lastUsageCreateMany = null
  lastUsageFindManyArgs = null
  lastUsageUpdates = []
  pendingRows = []
  consumeCalls = []
  consumeResult = { success: true }
  clampCalls = []
  restoreCalls = []
  checkBalanceCalls = []
  checkBalanceResult = { ok: false }
})

describe('runPublishedUsageCollect', () => {
  it('is a no-op outside Kubernetes (local / desktop)', async () => {
    delete process.env.KUBERNETES_SERVICE_HOST
    const s = await runPublishedUsageCollect(MINUTE)
    expect(s).toEqual({ environments: 0, rowsWritten: 0, skipped: true })
    expect(podListCalls).toBe(0)
    expect(lastUsageCreateMany).toBeNull()
  })

  it('collects a minute once: the second pod in the same region and minute is skipped with no pod list and no write', async () => {
    envs = [env('penv_1')]
    podCounts = new Map([[publishedServiceName('p-penv_1', 'production'), 2]])

    const first = await runPublishedUsageCollect(MINUTE)
    expect(first).toEqual({ environments: 1, rowsWritten: 1, skipped: false })
    expect(podListCalls).toBe(1)
    expect(usageRows).toHaveLength(1)
    expect(usageRows[0]).toMatchObject({ environmentId: 'penv_1', podSeconds: 120 })

    podListCalls = 0
    lastUsageCreateMany = null
    const second = await runPublishedUsageCollect(MINUTE)
    expect(second.skipped).toBe(true)
    expect(second.rowsWritten).toBe(0)
    expect(podListCalls).toBe(0)
    expect(lastUsageCreateMany).toBeNull()
  })

  it('claims via a per-region PlatformSetting key', async () => {
    envs = [env('penv_1')]
    podCounts = new Map([[publishedServiceName('p-penv_1', 'production'), 1]])
    await runPublishedUsageCollect(MINUTE)
    expect(settings.get('published-usage-collect:last-claimed:eu-frankfurt-1')).toBe(
      MINUTE.toISOString(),
    )
  })

  it('re-collects a later minute after an earlier claim', async () => {
    envs = [env('penv_1')]
    podCounts = new Map([[publishedServiceName('p-penv_1', 'production'), 1]])
    expect((await runPublishedUsageCollect(MINUTE)).rowsWritten).toBe(1)
    expect((await runPublishedUsageCollect(new Date('2026-11-05T15:55:00.000Z'))).rowsWritten).toBe(1)
    expect(lastSettingsUpdateArgs.where.value.lt).toBe('2026-11-05T15:55:00.000Z')
  })

  it('lists pods once per tick regardless of environment count', async () => {
    envs = [env('a'), env('b'), env('c'), env('d')]
    podCounts = new Map([
      [publishedServiceName('p-a', 'production'), 1],
      [publishedServiceName('p-b', 'production'), 1],
    ])
    const s = await runPublishedUsageCollect(MINUTE)
    expect(podListCalls).toBe(1)
    expect(s.environments).toBe(4)
    expect(s.rowsWritten).toBe(2)
  })

  it('writes no row for an environment with zero ready pods', async () => {
    envs = [env('idle')]
    podCounts = new Map()
    const s = await runPublishedUsageCollect(MINUTE)
    expect(s.rowsWritten).toBe(0)
    expect(lastUsageCreateMany).toBeNull()
    expect(usageRows).toHaveLength(0)
  })

  it('collects only environments homed in this region; null-homeRegion belongs to the primary', async () => {
    homeFilterImpl = { homeRegion: 'eu-frankfurt-1' }
    envs = [env('eu', 'eu-frankfurt-1'), env('us', 'us-ashburn-1'), env('legacy', null)]
    podCounts = new Map([
      [publishedServiceName('p-eu', 'production'), 1],
      [publishedServiceName('p-us', 'production'), 1],
      [publishedServiceName('p-legacy', 'production'), 1],
    ])
    await runPublishedUsageCollect(MINUTE)

    expect(lastProjectFindManyArgs.where).toEqual({
      id: { in: ['p-eu', 'p-us', 'p-legacy'] },
      workspace: { homeRegion: 'eu-frankfurt-1' },
    })
    expect(usageRows.map((r) => r.environmentId)).toEqual(['eu'])

    // ...and the primary also owns the null-homeRegion rows.
    homeFilterImpl = { OR: [{ homeRegion: 'us-ashburn-1' }, { homeRegion: null }] }
    usageRows = []
    settings = new Map()
    const s = await runPublishedUsageCollect(MINUTE)
    expect(s.rowsWritten).toBe(2) // 'us' + 'legacy'
  })

  it('applies no home filter in single-region / local mode', async () => {
    homeFilterImpl = null
    envs = [env('a')]
    podCounts = new Map([[publishedServiceName('p-a', 'production'), 1]])
    await runPublishedUsageCollect(MINUTE)
    expect(lastEnvFindManyArgs.where).toBeUndefined()
    expect(lastProjectFindManyArgs).toBeNull()
  })
})

describe('runPublishedUsageBill', () => {
  const HOUR_LATER = new Date('2026-11-05T16:54:00.000Z')

  it('bills only the environments homed in this region', async () => {
    homeFilterImpl = { homeRegion: 'eu-frankfurt-1' }
    envs = [env('eu', 'eu-frankfurt-1'), env('us', 'us-ashburn-1')]
    pendingRows = [
      { id: 'r1', environmentId: 'eu', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
      { id: 'r2', environmentId: 'us', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]

    const s = await runPublishedUsageBill(HOUR_LATER)

    expect(lastUsageFindManyArgs.where.environmentId).toEqual({ in: ['eu'] })
    expect(consumeCalls).toHaveLength(1)
    expect(consumeCalls[0].projectId).toBe('p-eu')
    expect(s.environmentsCharged).toBe(1)
    expect(s.rowsBilled).toBe(1)
    // The peer's row is untouched: its own region bills it.
    expect(pendingRows.find((r) => r.id === 'r2')!.billedAt).toBeNull()
  })

  it('bills every environment when not multi-region', async () => {
    homeFilterImpl = null
    envs = [env('a'), env('b')]
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
      { id: 'r2', environmentId: 'b', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    const s = await runPublishedUsageBill(HOUR_LATER)
    expect(lastUsageFindManyArgs.where.environmentId).toBeUndefined()
    expect(s.environmentsCharged).toBe(2)
  })

  it('charges the same amount for the same collected pod-seconds, in either home region', async () => {
    const { computePublishedCost, roundUsd } = await import('../../config/published-pricing')
    // 3 rows × 60s = 180 pod-seconds at size s — the aggregation the old
    // per-region job also did, so the amount must not move.
    const expected = roundUsd(
      computePublishedCost({ podSeconds: { s: 180 }, egressBytes: 0, dbStorageBytes: 0, monthFraction: 0 }).podUsd,
    )
    expect(expected).toBeGreaterThan(0)

    for (const home of ['eu-frankfurt-1', 'us-ashburn-1']) {
      consumeCalls = []
      usageRows = []
      pendingRows = []
      // Each region owns its own once-per-hour claim row.
      settings = new Map()
      homeFilterImpl = { homeRegion: home }
      const e = env('shared', home)
      e.projectId = 'p-shared'
      envs = [e]
      pendingRows = [0, 1, 2].map((i) => ({
        id: `r${i}`,
        environmentId: 'shared',
        minute: MINUTE,
        podSeconds: 60,
        egressBytes: 0n,
        dbStorageBytes: 0n,
        billedAt: null,
      }))

      const s = await runPublishedUsageBill(HOUR_LATER)
      expect(consumeCalls).toHaveLength(1)
      expect(consumeCalls[0].billedUsd).toBe(expected)
      expect(consumeCalls[0].actionMetadata.podSeconds).toEqual({ s: 180 })
      expect(s.totalUsd).toBe(expected)
      // Charged once: rows carry billedAt, so a rerun bills nothing.
      const rerun = await runPublishedUsageBill(HOUR_LATER)
      expect(rerun.rowsBilled).toBe(0)
      expect(consumeCalls).toHaveLength(1)
    }
  })

  it('bills a region-hour once: a peer pod in the same hour is skipped even with rows still unbilled', async () => {
    homeFilterImpl = null
    envs = [env('a')]
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    // A transient failure leaves the row unbilled, so only the claim can stop
    // the next pod from charging the same backlog again this hour.
    consumeResult = { success: false, reason: 'provider_error', error: 'peer hiccup' }

    const first = await runPublishedUsageBill(HOUR_LATER)
    expect(first.skipped).toBe(false)
    expect(consumeCalls).toHaveLength(1)

    const second = await runPublishedUsageBill(new Date(HOUR_LATER.getTime() + 5_000))
    expect(second.skipped).toBe(true)
    expect(consumeCalls).toHaveLength(1)

    // The next hour is a new claim, so the retry does happen.
    consumeResult = { success: true }
    const next = await runPublishedUsageBill(new Date(HOUR_LATER.getTime() + 60 * 60_000))
    expect(next.skipped).toBe(false)
    expect(consumeCalls).toHaveLength(2)
    expect(pendingRows[0].billedAt).not.toBeNull()
  })

  it('the first refusal clamps from the oldest unbilled minute and leaves the rows unbilled', async () => {
    homeFilterImpl = null
    envs = [env('a')]
    const oldest = new Date(MINUTE.getTime() - 3 * 3600_000)
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: oldest, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
      { id: 'r2', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    consumeResult = { success: false, reason: 'usage_limit_reached', error: 'wallet empty' }

    const s = await runPublishedUsageBill(HOUR_LATER)

    expect(clampCalls).toHaveLength(1)
    expect(clampCalls[0].projectId).toBe('p-a')
    // Not "now": the grace period is measured from when charging really began
    // to fail, so an already-unpaid site pauses on the first tick after deploy.
    expect(clampCalls[0].opts.refusedSince).toEqual(oldest)
    expect(s.refused).toBe(1)
    expect(pendingRows.every((r) => r.billedAt === null)).toBe(true)
  })

  it('a stretch already refused is probed read-only: no debit, no billed rows, no second refused row', async () => {
    homeFilterImpl = null
    const e = env('a')
    e.walletRefusedAt = new Date(MINUTE.getTime() - 2 * 3600_000)
    envs = [e]
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    checkBalanceResult = { ok: false }

    const s = await runPublishedUsageBill(HOUR_LATER)

    // The stretch wrote its one refused row when it began; an hourly retry that
    // called `consumeUsage` again would write another and re-clamp every hour.
    expect(consumeCalls).toHaveLength(0)
    expect(checkBalanceCalls).toHaveLength(1)
    expect(pendingRows[0].billedAt).toBeNull()
    expect(s.refused).toBe(1)
    // …but the state machine still runs: this is the tick that reaches the end
    // of the grace period, and the one that retries a paused marker whose KV
    // write failed (SHO-670 QA D1). It must not backdate a new stretch.
    expect(clampCalls).toHaveLength(1)
    expect(clampCalls[0].projectId).toBe('p-a')
    expect(clampCalls[0].opts.refusedSince).toBeUndefined()
  })

  it('a successful charge mid-stretch pays the backlog and restores the site', async () => {
    homeFilterImpl = null
    const e = env('a')
    e.walletRefusedAt = new Date(MINUTE.getTime() - 2 * 3600_000)
    e.preRefusalMinReplicas = 1
    e.preRefusalMaxReplicas = 3
    envs = [e]
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    checkBalanceResult = { ok: true }

    const s = await runPublishedUsageBill(HOUR_LATER)

    expect(consumeCalls).toHaveLength(1)
    expect(restoreCalls).toEqual(['p-a'])
    expect(s.restored).toBe(1)
    expect(pendingRows[0].billedAt).not.toBeNull()
  })

  it('restores a refused environment with nothing left to charge once the wallet has room', async () => {
    homeFilterImpl = null
    const e = env('a')
    e.walletRefusedAt = new Date(MINUTE.getTime() - 8 * 24 * 3600_000)
    envs = [e]
    pendingRows = []
    checkBalanceResult = { ok: true }

    const s = await runPublishedUsageBill(HOUR_LATER)

    expect(consumeCalls).toHaveLength(0)
    expect(restoreCalls).toEqual(['p-a'])
    expect(s.restored).toBe(1)
    // The sweep still asks for a real amount even with no backlog to price
    // (SHO-751): a `0` probe is `ok` for a drained window.
    expect(checkBalanceCalls).toHaveLength(1)
    expect(checkBalanceCalls[0].amountUsd).toBe(USAGE_GATE_MINIMUM_USD)
  })

  it('a 24-hour unpaid stretch writes no second refused row and pays the whole backlog once', async () => {
    homeFilterImpl = null
    const e = env('a')
    // The stretch began 24h ago; the six hours of minutes below are its backlog.
    e.walletRefusedAt = new Date(HOUR_LATER.getTime() - 24 * 3600_000)
    envs = [e]
    pendingRows = Array.from({ length: 6 }, (_, i) => ({
      id: `r${i}`,
      environmentId: 'a',
      minute: new Date(HOUR_LATER.getTime() - (6 - i) * 3600_000),
      podSeconds: 60,
      egressBytes: 0n,
      dbStorageBytes: 0n,
      billedAt: null,
    }))
    checkBalanceResult = { ok: false }

    // 24 hourly ticks with the wallet still empty: every one probes read-only,
    // so the one `refused` row the stretch already wrote is never repeated and
    // no debit is attempted.
    const refuseResults: Array<{ ok: boolean }> = []
    for (let hour = 0; hour < 24; hour++) {
      refuseResults.push(await runPublishedUsageBill(new Date(HOUR_LATER.getTime() + hour * 3600_000)))
    }
    expect(consumeCalls).toHaveLength(0)
    expect(checkBalanceCalls).toHaveLength(24)
    expect(refuseResults.every((r) => r.refused === 1)).toBe(true)
    // The clamp ran on every tick, so the grace period is evaluated and an
    // unpaused site pauses the hour it is due — and a failed marker write is
    // re-attempted the next hour (QA D1).
    expect(clampCalls).toHaveLength(24)
    expect(pendingRows.every((r) => r.billedAt === null)).toBe(true)
    expect(restoreCalls).toHaveLength(0)

    // The wallet has room: one debit for the whole backlog, then the site is back.
    checkBalanceResult = { ok: true }
    const paid = await runPublishedUsageBill(new Date(HOUR_LATER.getTime() + 25 * 3600_000))
    expect(consumeCalls).toHaveLength(1)
    // Every unbilled row, in one charge — not one per hour of backlog.
    const { computePublishedCost, roundUsd } = await import('../../config/published-pricing')
    const expected = roundUsd(computePublishedCost({
      podSeconds: { s: 6 * 60 },
      egressBytes: 0,
      dbStorageBytes: 0,
      monthFraction: 0,
    }).podUsd)
    expect(consumeCalls[0].billedUsd).toBe(expected)
    expect(pendingRows.every((r) => r.billedAt !== null)).toBe(true)
    expect(restoreCalls).toEqual(['p-a'])
    expect(paid.restored).toBe(1)
  })

  // SHO-750: a declined card is the most common way a paying customer runs dry,
  // and it was the one refusal reason that neither clamped nor started the grace
  // clock — so the site served for free and every hourly tick re-charged and
  // re-refused (893 rows / $1,646 of hosting on one workspace in 30 days).
  for (const reason of ['overage_payment_pending', 'overage_requires_payment', 'overage_requires_paid_plan'] as const) {
    it(`${reason} starts a refused stretch: one clamp from the oldest minute, one refused row, no debit on the next tick`, async () => {
      homeFilterImpl = null
      const e = env('a')
      envs = [e]
      const oldest = new Date(MINUTE.getTime() - 3 * 3600_000)
      pendingRows = [
        { id: 'r1', environmentId: 'a', minute: oldest, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
        { id: 'r2', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
      ]
      consumeResult = { success: false, reason, error: 'card declined' }

      const first = await runPublishedUsageBill(HOUR_LATER)

      expect(first.refused).toBe(1)
      // The stretch latches: this is what `walletRefusedAt` is written from, and
      // what makes the pause due a week later (it was always null before).
      expect(clampCalls).toHaveLength(1)
      expect(clampCalls[0].projectId).toBe('p-a')
      expect(clampCalls[0].opts.refusedSince).toEqual(oldest)
      expect(pendingRows.every((r) => r.billedAt === null)).toBe(true)

      // Next hour the row is latched (the clamp above wrote it): probe read-only,
      // call no `consumeUsage`, write no second row.
      e.walletRefusedAt = oldest
      checkBalanceResult = { ok: false, reason }
      const second = await runPublishedUsageBill(new Date(HOUR_LATER.getTime() + 3600_000))

      expect(second.refused).toBe(1)
      expect(consumeCalls).toHaveLength(1) // still only the first tick's attempt
      expect(checkBalanceCalls).toHaveLength(1)
      expect(pendingRows.every((r) => r.billedAt === null)).toBe(true)
      // The state machine still runs, so the grace clock keeps being evaluated.
      expect(clampCalls).toHaveLength(2)
      expect(clampCalls[1].opts.refusedSince).toBeUndefined()
    })
  }

  it('a latched stretch cannot write a second row even when the probe admits the charge and the debit then refuses', async () => {
    homeFilterImpl = null
    const e = env('a')
    const stretchStart = new Date(HOUR_LATER.getTime() - 5 * 3600_000)
    e.walletRefusedAt = stretchStart
    envs = [e]
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    // The read-only probe and the debit disagree at the boundary (SHO-747): the
    // probe says the wallet has room, the debit still refuses. The stretch
    // already wrote its one row, so the retry debit must be told not to.
    checkBalanceResult = { ok: true }
    consumeResult = { success: false, reason: 'usage_limit_reached', error: 'raced' }

    for (let hour = 0; hour < 3; hour++) {
      const s = await runPublishedUsageBill(new Date(HOUR_LATER.getTime() + hour * 3600_000))
      expect(s.refused).toBe(1)
      expect(s.restored).toBe(0)
    }

    // Three attempts, every one flagged as a retry of a stretch that already
    // recorded its refusal — that flag is what keeps the row count at one.
    expect(consumeCalls).toHaveLength(3)
    expect(consumeCalls.every((c) => c.refusalAlreadyRecorded === true)).toBe(true)
    expect(restoreCalls).toHaveLength(0)
    // The clamp ran on every tick, so a stretch that reaches the grace period
    // pauses and a failed marker write is retried.
    expect(clampCalls).toHaveLength(3)
    // The site never paid, so its backlog stays unbilled.
    expect(pendingRows[0].billedAt).toBeNull()
  })

  it('the first refusal is not flagged as already recorded, so the stretch still writes its one row', async () => {
    homeFilterImpl = null
    envs = [env('a')]
    pendingRows = [
      { id: 'r1', environmentId: 'a', minute: MINUTE, podSeconds: 60, egressBytes: 0n, dbStorageBytes: 0n, billedAt: null },
    ]
    consumeResult = { success: false, reason: 'overage_payment_pending', error: 'card declined' }

    await runPublishedUsageBill(HOUR_LATER)

    expect(consumeCalls).toHaveLength(1)
    expect(consumeCalls[0].refusalAlreadyRecorded).toBe(false)
  })

  // SHO-751: the restore sweep probed the wallet with `checkUsageBalance(ws, 0)`
  // — and 0 is always admitted for a drained window (its room is exactly 0), so
  // it restored a site that could not pay a cent. The next tick refused its
  // minutes, the stretch latched again, and the site flapped restored → refused
  // every hour, serving for free between flaps (541 refusals / 27 days on one
  // workspace in prod).
  it('a drained wallet leaves a refused environment paused: the sweep asks for a real amount, not 0', async () => {
    homeFilterImpl = null
    const e = env('a')
    e.walletRefusedAt = new Date(MINUTE.getTime() - 8 * 24 * 3600_000)
    envs = [e]
    pendingRows = []
    checkBalanceResult = { ok: false, reason: 'usage_limit_reached' }

    const s = await runPublishedUsageBill(HOUR_LATER)

    expect(checkBalanceCalls).toHaveLength(1)
    // Never 0: the gate admits any window room >= the amount asked for.
    expect(checkBalanceCalls[0].amountUsd).toBe(USAGE_GATE_MINIMUM_USD)
    expect(restoreCalls).toHaveLength(0)
    expect(s.restored).toBe(0)
    // The state machine still runs, so a marker whose KV write failed is retried.
    expect(clampCalls).toHaveLength(1)
    // Nothing to debit, so no charge attempt and no new `refused` row.
    expect(consumeCalls).toHaveLength(0)
  })

  it('does not flap: three ticks on a drained wallet with intermittent traffic write one refused row and end paused', async () => {
    homeFilterImpl = null
    const e = env('a')
    envs = [e]
    const tick = (n: number) => new Date(HOUR_LATER.getTime() + n * 3600_000)
    const minuteRow = (id: string, at: Date) => ({
      id,
      environmentId: 'a',
      minute: at,
      podSeconds: 60,
      egressBytes: 0n,
      dbStorageBytes: 0n,
      billedAt: null,
    })

    // Tick 1: traffic while paused-latched → the charge is refused, the stretch
    // starts and writes its one `refused` row.
    pendingRows = [minuteRow('r1', MINUTE)]
    consumeResult = { success: false, reason: 'usage_limit_reached', error: 'wallet empty' }
    const first = await runPublishedUsageBill(tick(0))
    expect(first.refused).toBe(1)
    expect(consumeCalls).toHaveLength(1)
    e.walletRefusedAt = MINUTE

    // Tick 2: no traffic, so nothing left to charge. This is the tick that used
    // to probe with 0, get `ok`, and restore the site — the flap.
    pendingRows = []
    checkBalanceResult = { ok: false, reason: 'usage_limit_reached' }
    const second = await runPublishedUsageBill(tick(1))
    expect(second.restored).toBe(0)
    expect(restoreCalls).toHaveLength(0)
    expect(checkBalanceCalls).toHaveLength(1)
    expect(checkBalanceCalls[0].amountUsd).toBe(USAGE_GATE_MINIMUM_USD)

    // Tick 3: traffic again → probed read-only, so the stretch cannot accrue a
    // second row.
    pendingRows = [minuteRow('r2', HOUR_LATER)]
    const third = await runPublishedUsageBill(tick(2))
    expect(third.refused).toBe(1)
    expect(third.restored).toBe(0)
    expect(consumeCalls).toHaveLength(1) // still only tick 1's attempt: one row
    expect(checkBalanceCalls).toHaveLength(2)
    expect(restoreCalls).toHaveLength(0)
    expect(pendingRows[0].billedAt).toBeNull()
    // Every tick re-asserts the pause, so the environment ends paused.
    expect(clampCalls).toHaveLength(3)
  })
})

describe('restoreProbeUsd', () => {
  it('asks for the priced backlog, and for the gate minimum when there is none — never 0', async () => {
    const { computePublishedCost, roundUsd } = await import('../../config/published-pricing')
    const expected = roundUsd(
      computePublishedCost({ podSeconds: { s: 180 }, egressBytes: 0, dbStorageBytes: 0, monthFraction: 0 }).podUsd,
    )
    expect(expected).toBeGreaterThan(0)

    // The backlog the debit would take, priced the same way.
    expect(restoreProbeUsd([{ podSeconds: 60 }, { podSeconds: 120 }], 's')).toBe(expected)
    // Nothing to charge: the gate's own minimum.
    expect(restoreProbeUsd([], 's')).toBe(USAGE_GATE_MINIMUM_USD)
    // A backlog that prices to nothing must not fall back to a zero probe.
    expect(restoreProbeUsd([{ podSeconds: 0 }], 's')).toBe(USAGE_GATE_MINIMUM_USD)
    expect(restoreProbeUsd([], 's')).toBeGreaterThan(0)
  })
})
