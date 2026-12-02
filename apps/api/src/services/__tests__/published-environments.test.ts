// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test'

type EnvRow = {
  id: string
  projectId: string
  name: string
  subdomain: string
  minReplicas: number
  maxReplicas: number
  size: string
  dbProvider: string | null
  dbName: string | null
  currentDeploymentId: string | null
  // Refused-wallet state (SHO-670).
  walletRefusedAt?: Date | null
  walletPausedAt?: Date | null
  preRefusalMinReplicas?: number | null
  preRefusalMaxReplicas?: number | null
}

let envs: EnvRow[] = []
let planId = 'pro'
/** Every `paused:<subdomain>` this service asked the edge to clear (SHO-670). */
let pausedCleared: string[] = []
let updateCalls = 0

const prismaApi = {
  project: {
    findUnique: async ({ where }: any) => ({ workspaceId: 'ws-1', id: where.id }),
  },
  publishedEnvironment: {
    findMany: async ({ where }: any) => envs.filter((e) => e.projectId === where.projectId),
    findUnique: async ({ where }: any) => {
      if (where.projectId_name) {
        const { projectId, name } = where.projectId_name
        return envs.find((e) => e.projectId === projectId && e.name === name) ?? null
      }
      return envs.find((e) => e.id === where.id) ?? null
    },
    create: async ({ data }: any) => {
      const row: EnvRow = {
        id: `env_${envs.length + 1}`,
        minReplicas: 0,
        maxReplicas: 1,
        size: 's',
        dbProvider: null,
        dbName: null,
        currentDeploymentId: null,
        ...data,
      }
      envs.push(row)
      return row
    },
    update: async ({ where, data }: any) => {
      updateCalls++
      const row = envs.find((e) => e.id === where.id)!
      Object.assign(row, data)
      return row
    },
    delete: async ({ where }: any) => {
      const idx = envs.findIndex((e) => e.id === where.id)
      const [removed] = envs.splice(idx, 1)
      return removed
    },
  },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaApi }))
mock.module('../billing.service', () => ({
  getEffectivePlanId: async () => planId,
}))
// The paused marker lives at the edge; record the calls instead of reaching
// Cloudflare (SHO-670).
mock.module('../../lib/cloudflare-server-backed-kv', () => ({
  clearPublishedPaused: async (subdomain: string) => {
    pausedCleared.push(subdomain)
    return true
  },
  setPublishedPaused: async () => true,
}))

const {
  PUBLISHED_REFUSED_GRACE_MS,
  clampEnvironmentsForExhaustedWallet,
  createStagingEnvironment,
  deleteEnvironmentRow,
  ensureProductionEnvironment,
  getProjectPublishedCaps,
  restoreEnvironmentsAfterWalletPaid,
  setEnvironmentScale,
  setProductionAlwaysOn,
} = await import('../published-environments.service')

// The refusal state machine is reasoned about in fixed dates, so pin the clock:
// a file that seeds a literal and reads the real clock is a bomb that goes off
// in a few days (SHO-505, check-test-clock).
beforeAll(() => setSystemTime(new Date('2026-11-01T00:00:00.000Z')))
afterAll(() => setSystemTime())

beforeEach(() => {
  envs = []
  planId = 'pro'
  pausedCleared = []
  updateCalls = 0
})

describe('ensureProductionEnvironment', () => {
  it('creates the production row on first publish', async () => {
    const env = await ensureProductionEnvironment('p1', 'acme')
    expect(env.name).toBe('production')
    expect(env.subdomain).toBe('acme')
    expect(env.maxReplicas).toBe(1)
  })

  it('translates always-on into min-scale 1', async () => {
    const env = await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })
    expect(env.minReplicas).toBe(1)
  })

  it('is idempotent and re-points the subdomain on a rename', async () => {
    const a = await ensureProductionEnvironment('p1', 'acme')
    const b = await ensureProductionEnvironment('p1', 'acme-2')
    expect(b.id).toBe(a.id)
    expect(b.subdomain).toBe('acme-2')
    expect(envs).toHaveLength(1)
  })

  it('raises an existing scale-to-zero row to one replica for an always-on publish', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    const env = await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })
    expect(env.minReplicas).toBe(1)
    expect(envs[0].minReplicas).toBe(1)
  })

  it('keeps a higher configured minimum for an always-on publish', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    envs[0].minReplicas = 2
    envs[0].maxReplicas = 3
    const env = await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })
    expect(env.minReplicas).toBe(2)
  })

  it('clears a stale paused marker on publish for a site that is not refused', async () => {
    // Unpublish left the marker behind (or an env row was recreated for a
    // reused subdomain): a publish of a site that is not refused must serve
    // its app, not the 503 page (SHO-670 QA D2).
    await ensureProductionEnvironment('p1', 'acme')
    expect(pausedCleared).toEqual(['acme'])

    pausedCleared = []
    await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })
    expect(pausedCleared).toEqual(['acme'])
  })

  it('leaves the paused marker alone while the site is refused', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    Object.assign(envs[0], {
      walletRefusedAt: new Date('2026-11-01T00:00:00.000Z'),
      walletPausedAt: new Date('2026-11-08T00:00:00.000Z'),
      minReplicas: 0,
      maxReplicas: 1,
    })
    pausedCleared = []

    await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })

    // Republishing a refused site must not lift its pause.
    expect(pausedCleared).toEqual([])
  })
})

describe('setProductionAlwaysOn', () => {
  it('turning always-on on persists at least one replica on the production row', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    await setProductionAlwaysOn('p1', true)
    expect(envs[0].minReplicas).toBe(1)
  })

  it('turning always-on off lets the row scale to zero', async () => {
    await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })
    await setProductionAlwaysOn('p1', false)
    expect(envs[0].minReplicas).toBe(0)
  })

  it('is a no-op before the first publish', async () => {
    await setProductionAlwaysOn('p1', true)
    expect(envs).toHaveLength(0)
  })
})

describe('getProjectPublishedCaps', () => {
  it('reads the workspace plan', async () => {
    expect((await getProjectPublishedCaps('p1')).maxReplicas).toBe(5)
    planId = 'free'
    expect((await getProjectPublishedCaps('p1')).maxReplicas).toBe(1)
  })
})

describe('setEnvironmentScale', () => {
  beforeEach(async () => {
    await ensureProductionEnvironment('p1', 'acme')
  })

  it('applies a single-replica scale to an app that still runs local state', async () => {
    const res = await setEnvironmentScale('p1', 'production', { minReplicas: 1, maxReplicas: 1, size: 'm' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.settings).toEqual({ minReplicas: 1, maxReplicas: 1, size: 'm' })
      expect(res.value.environment.maxReplicas).toBe(1)
    }
  })

  it('applies a scale within the plan caps once the app has shared state', async () => {
    envs[0].dbProvider = 'postgres'
    envs[0].dbName = 'project_p1'
    envs[0].uploadsShared = true
    const res = await setEnvironmentScale('p1', 'production', { minReplicas: 1, maxReplicas: 4, size: 'm' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.settings).toEqual({ minReplicas: 1, maxReplicas: 4, size: 'm' })
      expect(res.value.environment.maxReplicas).toBe(4)
    }
  })

  it('refuses a second replica with local_state_in_use while the app is on pod-local SQLite', async () => {
    const res = await setEnvironmentScale('p1', 'production', { maxReplicas: 3 })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('local_state_in_use')
      expect(res.status).toBe(409)
      expect(res.message).toContain('SQLite')
      expect(envs[0].maxReplicas).toBe(1)
    }
  })

  it('still refuses local_state_in_use when only the database is shared', async () => {
    envs[0].dbProvider = 'postgres'
    envs[0].dbName = 'project_p1'
    // Uploads are the remaining per-pod state (§3 moves them to the bucket).
    envs[0].uploadsShared = false
    const res = await setEnvironmentScale('p1', 'production', { maxReplicas: 2 })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('local_state_in_use')
      expect(res.message).toContain('uploads')
    }
  })

  it('lifts the refusal for a Postgres-backed environment (SHO-308 §1)', async () => {
    envs[0].dbProvider = 'postgres'
    envs[0].dbName = 'project_p1'
    const res = await setEnvironmentScale('p1', 'production', { minReplicas: 1, maxReplicas: 3 })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.environment.maxReplicas).toBe(3)
  })

  it('refuses a max above the plan cap with plan_limit', async () => {
    planId = 'pro' // cap 5
    const res = await setEnvironmentScale('p1', 'production', { maxReplicas: 20 })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('plan_limit')
      expect(res.status).toBe(402)
      expect(res.details?.cap).toBe(5)
    }
  })

  it('refuses a size the plan does not include', async () => {
    planId = 'free' // s only
    const res = await setEnvironmentScale('p1', 'production', { size: 'l' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('plan_limit')
  })

  it('rejects an invalid scale shape', async () => {
    const res = await setEnvironmentScale('p1', 'production', { minReplicas: 5, maxReplicas: 2 })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('invalid_scale')
  })

  it('404s for an environment that does not exist', async () => {
    const res = await setEnvironmentScale('p1', 'staging', { maxReplicas: 2 })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.status).toBe(404)
  })
})

describe('createStagingEnvironment', () => {
  it('requires production to exist first', async () => {
    const res = await createStagingEnvironment('p1')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('not_published')
  })

  it('is gated to pro+ plans', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    planId = 'free'
    const res = await createStagingEnvironment('p1')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('plan_limit')
  })

  it('creates a staging environment one label off the base subdomain', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    const res = await createStagingEnvironment('p1')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.name).toBe('staging')
      expect(res.value.subdomain).toBe('acme--staging')
      expect(res.value.minReplicas).toBe(0)
    }
  })

  it('is idempotent', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    const a = await createStagingEnvironment('p1')
    const b = await createStagingEnvironment('p1')
    expect(a.ok && b.ok && a.value.id === b.value.id).toBe(true)
  })
})

describe('deleteEnvironmentRow', () => {
  it('refuses to delete production', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    const res = await deleteEnvironmentRow('p1', 'production')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('cannot_delete_production')
  })

  it('deletes staging and leaves production untouched', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    await createStagingEnvironment('p1')
    const res = await deleteEnvironmentRow('p1', 'staging')
    expect(res.ok).toBe(true)
    expect(envs.map((e) => e.name)).toEqual(['production'])
  })
})

/**
 * SHO-670. Before this, an exhausted wallet held production at `min 1 / max 1`,
 * so a site with a warm pod kept one on us forever, and nothing recorded that
 * the owner had been cut off (so nothing could pause it or bring it back).
 */
describe('clampEnvironmentsForExhaustedWallet', () => {


  async function published(overrides: Partial<EnvRow> = {}) {
    await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })
    Object.assign(envs[0], overrides)
    return envs[0]
  }

  it('drops the warm pod on the first refusal and remembers what to restore', async () => {
    const env = await published({ minReplicas: 1, maxReplicas: 3 })
    const refusedSince = new Date('2026-11-01T00:00:00.000Z')
    const now = new Date(refusedSince.getTime() + 60 * 60 * 1000)

    const changes = await clampEnvironmentsForExhaustedWallet('p1', { refusedSince, now })

    expect(changes).toHaveLength(1)
    expect(changes[0].paused).toBe(false)
    expect(env.minReplicas).toBe(0)
    expect(env.maxReplicas).toBe(1)
    expect(env.walletRefusedAt).toEqual(refusedSince)
    expect(env.preRefusalMinReplicas).toBe(1)
    expect(env.preRefusalMaxReplicas).toBe(3)
  })

  it('is a no-op on the next tick: the remembered scale is never overwritten with the clamp', async () => {
    const env = await published({ minReplicas: 1, maxReplicas: 3 })
    const refusedSince = new Date('2026-11-01T00:00:00.000Z')
    await clampEnvironmentsForExhaustedWallet('p1', { refusedSince, now: refusedSince })

    const later = new Date(refusedSince.getTime() + 60 * 60 * 1000)
    const changes = await clampEnvironmentsForExhaustedWallet('p1', { refusedSince, now: later })

    expect(changes).toHaveLength(0)
    expect(env.preRefusalMinReplicas).toBe(1)
    expect(env.preRefusalMaxReplicas).toBe(3)
    expect(env.walletRefusedAt).toEqual(refusedSince)
  })

  it('marks the site paused once the unpaid stretch outlives the grace period', async () => {
    const env = await published({ minReplicas: 1, maxReplicas: 1 })
    const refusedSince = new Date('2026-11-01T00:00:00.000Z')
    await clampEnvironmentsForExhaustedWallet('p1', { refusedSince, now: refusedSince })

    const before = new Date(refusedSince.getTime() + PUBLISHED_REFUSED_GRACE_MS - 1000)
    expect(await clampEnvironmentsForExhaustedWallet('p1', { now: before })).toHaveLength(0)

    const after = new Date(refusedSince.getTime() + PUBLISHED_REFUSED_GRACE_MS)
    const changes = await clampEnvironmentsForExhaustedWallet('p1', { now: after })
    expect(changes).toHaveLength(1)
    expect(changes[0].paused).toBe(true)
    expect(env.walletPausedAt).toEqual(after)
    // Still no warm pod while paused.
    expect(env.minReplicas).toBe(0)
  })

  it('an already-paused site is reported every tick so a failed marker write is retried', async () => {
    const env = await published({ minReplicas: 1, maxReplicas: 1 })
    const refusedSince = new Date('2026-11-01T00:00:00.000Z')
    await clampEnvironmentsForExhaustedWallet('p1', { refusedSince, now: refusedSince })
    const pausedAt = new Date(refusedSince.getTime() + PUBLISHED_REFUSED_GRACE_MS)
    const transition = await clampEnvironmentsForExhaustedWallet('p1', { now: pausedAt })
    expect(transition.map((c) => c.paused)).toEqual([true])
    expect(env.walletPausedAt).toEqual(pausedAt)

    // The marker KV write failed on that tick. The next tick must still report
    // "paused" so the caller writes it again — the row alone must not be the
    // only record, or the site serves for free forever (QA D1).
    updateCalls = 0
    const next = await clampEnvironmentsForExhaustedWallet('p1', {
      now: new Date(pausedAt.getTime() + 60 * 60 * 1000),
    })
    expect(next).toHaveLength(1)
    expect(next[0].paused).toBe(true)
    // …and it does not rewrite the row or re-push the scale it already has.
    expect(next[0].scaleDirty).toBe(false)
    expect(updateCalls).toBe(0)
  })

  it('a republish cannot give the refused site its warm pod back', async () => {
    const env = await published({ minReplicas: 1, maxReplicas: 1 })
    await clampEnvironmentsForExhaustedWallet('p1', {
      refusedSince: new Date('2026-11-01T00:00:00.000Z'),
    })

    await ensureProductionEnvironment('p1', 'acme', { alwaysOn: true })

    expect(env.minReplicas).toBe(0)
    expect(env.preRefusalMinReplicas).toBe(1)
  })

  it('an always-on change while refused updates the restore intent, not the live scale', async () => {
    const env = await published({ minReplicas: 1, maxReplicas: 1 })
    await clampEnvironmentsForExhaustedWallet('p1', {
      refusedSince: new Date('2026-11-01T00:00:00.000Z'),
    })

    await setProductionAlwaysOn('p1', false)
    expect(env.minReplicas).toBe(0)
    expect(env.preRefusalMinReplicas).toBe(0)
  })
})

describe('restoreEnvironmentsAfterWalletPaid', () => {
  const DAY = 24 * 60 * 60 * 1000

  async function refused(overrides: Partial<EnvRow> = {}) {
    await ensureProductionEnvironment('p1', 'acme')
    Object.assign(envs[0], {
      minReplicas: 0,
      maxReplicas: 1,
      walletRefusedAt: new Date(Date.now() - 8 * DAY),
      walletPausedAt: new Date(Date.now() - DAY),
      preRefusalMinReplicas: 1,
      preRefusalMaxReplicas: 3,
      ...overrides,
    })
    return envs[0]
  }

  it('puts the site back at its pre-refusal scale and clears the whole state', async () => {
    const env = await refused()

    const restored = await restoreEnvironmentsAfterWalletPaid('p1')

    expect(restored).toHaveLength(1)
    expect(restored[0].wasPaused).toBe(true)
    expect(env.minReplicas).toBe(1)
    expect(env.maxReplicas).toBe(3)
    expect(env.walletRefusedAt).toBeNull()
    expect(env.walletPausedAt).toBeNull()
    expect(env.preRefusalMinReplicas).toBeNull()
    expect(env.preRefusalMaxReplicas).toBeNull()
  })

  it('caps the restored scale at the plan caps, which may have shrunk while unpaid', async () => {
    planId = 'free'
    const env = await refused()

    await restoreEnvironmentsAfterWalletPaid('p1')

    expect(env.maxReplicas).toBe(1)
    expect(env.minReplicas).toBeLessThanOrEqual(1)
  })

  it('is a no-op for a site whose wallet was never refused', async () => {
    await ensureProductionEnvironment('p1', 'acme')
    expect(await restoreEnvironmentsAfterWalletPaid('p1')).toEqual([])
  })
})
