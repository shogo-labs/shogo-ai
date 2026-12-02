// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-670 acceptance: the refused-wallet state machine end to end.
//
// The unit suites pin each layer on its own (`clampEnvironmentsForExhaustedWallet`
// rewrites rows, `applyExhaustedWalletClamp` pushes scale + marker). This file
// drives the two together the way the hourly bill job does — including a tick
// where the edge marker write fails — because the bug being fixed is a
// *composition* bug: a site that is "paused" on its row but still served by the
// edge keeps hosting for free forever.
//
// ACs covered here: 1 (no warm pod + remembered scale), 2 (grace boundary opens
// the paused page), 3 (restore after payment clears the page and puts the scale
// back, capped by the plan), plus the QA round-1 defects D1 (marker write is
// retried) and D2 (the marker is removed when the site comes back).

import { afterAll, beforeAll, beforeEach, describe, expect, test, mock, setSystemTime } from 'bun:test'

// `isKubernetes()` reads this, so the ops layer takes the real Knative path.
process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1'

type EnvRow = {
  id: string
  projectId: string
  name: string
  subdomain: string
  minReplicas: number
  maxReplicas: number
  size: string
  walletRefusedAt?: Date | null
  walletPausedAt?: Date | null
  preRefusalMinReplicas?: number | null
  preRefusalMaxReplicas?: number | null
}

let envs: EnvRow[] = []
let planId = 'pro'
/** The SERVER_BACKED namespace, as the Worker sees it. */
let paused = new Map<string, string>()
let putAttempts: string[] = []
let deleteCalls: string[] = []
/** Fail this many marker PUTs before one lands (a transient Cloudflare error). */
let failNextPuts = 0
/** Every scale the ops layer pushed to Knative. */
let scales: Array<{ name: string; minReplicas: number; maxReplicas: number; size: string }> = []

const prismaApi = {
  project: {
    findUnique: async ({ where }: any) => ({ id: where.id, workspaceId: 'ws-1' }),
  },
  publishedEnvironment: {
    findMany: async ({ where }: any) =>
      envs.filter((e) => e.projectId === where.projectId).map((e) => ({ ...e })),
    findUnique: async ({ where }: any) => {
      if (where.projectId_name) {
        const { projectId, name } = where.projectId_name
        return envs.find((e) => e.projectId === projectId && e.name === name) ?? null
      }
      return envs.find((e) => e.id === where.id) ?? null
    },
    update: async ({ where, data }: any) => {
      const row = envs.find((e) => e.id === where.id)!
      Object.assign(row, data)
      return { ...row }
    },
    create: async ({ data }: any) => {
      const row: EnvRow = { id: `env_${envs.length + 1}`, ...data }
      envs.push(row)
      return { ...row }
    },
    delete: async ({ where }: any) => {
      const idx = envs.findIndex((e) => e.id === where.id)
      return envs.splice(idx, 1)[0]
    },
  },
}

mock.module('../lib/prisma', () => ({ prisma: prismaApi }))
mock.module('../services/billing.service', () => ({
  getEffectivePlanId: async () => planId,
}))
mock.module('../services/published-database.service', () => ({
  dropEnvironmentDatabase: async () => ({ dropped: true }),
}))
mock.module('../lib/cloudflare-server-backed-kv', () => ({
  setPublishedPaused: async (subdomain: string) => {
    putAttempts.push(subdomain)
    if (failNextPuts > 0) {
      failNextPuts--
      return false
    }
    paused.set(`paused:${subdomain}`, 'billing')
    return true
  },
  clearPublishedPaused: async (subdomain: string) => {
    deleteCalls.push(subdomain)
    paused.delete(`paused:${subdomain}`)
    return true
  },
  clearServerBackedFlag: async () => true,
}))
mock.module('../lib/knative-project-manager', () => ({
  getKnativeProjectManager: () => ({
    setPublishedScale: async (
      _projectId: string,
      settings: { minReplicas: number; maxReplicas: number; size: string },
      name: string,
    ) => {
      scales.push({ name, ...settings })
    },
    deletePublishedService: async () => {},
    deletePublishedDomainMapping: async () => {},
  }),
}))

const { applyExhaustedWalletClamp, applyWalletRestore, deleteEnvironment } = await import(
  '../services/published-ops.service'
)

const DAY = 24 * 60 * 60 * 1000
const GRACE = 7 * DAY
const REFUSED_SINCE = new Date('2026-11-05T00:00:00.000Z')

// Every tick's `now` is passed in explicitly, but the file still seeds fixed
// dates: pin the clock so it can never start disagreeing with the wall clock as
// the grace period is reasoned about in days (SHO-505, check-test-clock).
beforeAll(() => setSystemTime(REFUSED_SINCE))
afterAll(() => setSystemTime())

function production(overrides: Partial<EnvRow> = {}): EnvRow {
  const row: EnvRow = {
    id: 'env_prod',
    projectId: 'p1',
    name: 'production',
    subdomain: 'acme',
    minReplicas: 1,
    maxReplicas: 1,
    size: 's',
    ...overrides,
  }
  envs.push(row)
  return row
}

beforeEach(() => {
  envs = []
  planId = 'pro'
  paused = new Map()
  putAttempts = []
  deleteCalls = []
  failNextPuts = 0
  scales = []
})

describe('SHO-670 AC1: the first refusal drops the warm pod and remembers the scale', () => {
  test('production goes to 0/1, the intent is stored, and no paused page is put up yet', async () => {
    const env = production({ minReplicas: 1, maxReplicas: 2 })

    const changes = await applyExhaustedWalletClamp('p1', { refusedSince: REFUSED_SINCE, now: REFUSED_SINCE })

    expect(env.minReplicas).toBe(0)
    expect(env.maxReplicas).toBe(1)
    expect(env.preRefusalMinReplicas).toBe(1)
    expect(env.preRefusalMaxReplicas).toBe(2)
    expect(env.walletRefusedAt).toEqual(REFUSED_SINCE)
    expect(env.walletPausedAt ?? null).toBeNull()
    // The scale actually reached Knative — a row-only clamp keeps the pod warm.
    expect(scales).toEqual([{ name: 'production', minReplicas: 0, maxReplicas: 1, size: 's' }])
    expect(paused.size).toBe(0)
    expect(changes).toHaveLength(1)
  })
})

describe('SHO-670 AC2: the paused page opens exactly at the grace boundary', () => {
  test('one millisecond before the grace period the site still serves; at it, the marker is written', async () => {
    const env = production({ minReplicas: 1, maxReplicas: 1 })
    await applyExhaustedWalletClamp('p1', { refusedSince: REFUSED_SINCE, now: REFUSED_SINCE })

    await applyExhaustedWalletClamp('p1', { now: new Date(REFUSED_SINCE.getTime() + GRACE - 1) })
    expect(paused.size).toBe(0)
    expect(env.walletPausedAt ?? null).toBeNull()

    const at = new Date(REFUSED_SINCE.getTime() + GRACE)
    await applyExhaustedWalletClamp('p1', { now: at })

    expect(env.walletPausedAt).toEqual(at)
    expect(paused.get('paused:acme')).toBe('billing')
  })
})

describe('SHO-670 QA D1: a marker write that fails is retried on the next tick', () => {
  test('the row is paused after a failed PUT, and the next tick re-asserts the marker without re-pushing the scale', async () => {
    const env = production({ minReplicas: 1, maxReplicas: 1 })
    await applyExhaustedWalletClamp('p1', { refusedSince: REFUSED_SINCE, now: REFUSED_SINCE })
    scales = []

    // The 7-day transition, with Cloudflare refusing the write.
    failNextPuts = 1
    const due = new Date(REFUSED_SINCE.getTime() + GRACE)
    await applyExhaustedWalletClamp('p1', { now: due })

    expect(putAttempts).toEqual(['acme'])
    expect(paused.size).toBe(0) // on paper only — the bug this test exists for
    expect(env.walletPausedAt).toEqual(due)

    // One hour later the site is still refused and still paused, so the next
    // tick must try again even though the row needs no rewrite.
    scales = []
    const next = await applyExhaustedWalletClamp('p1', { now: new Date(due.getTime() + 60 * 60 * 1000) })

    expect(putAttempts).toEqual(['acme', 'acme'])
    expect(paused.get('paused:acme')).toBe('billing')
    // Nothing new to push: Knative already has 0/1.
    expect(scales).toEqual([])
    expect(next.map((c) => c.scaleDirty)).toEqual([false])
  })
})

describe('SHO-670 AC3 / D2: paying puts the site back and takes the page down', () => {
  test('restore returns the pre-refusal scale, clears the marker and the whole refusal state', async () => {
    const env = production({ minReplicas: 1, maxReplicas: 2 })
    await applyExhaustedWalletClamp('p1', { refusedSince: REFUSED_SINCE, now: REFUSED_SINCE })
    await applyExhaustedWalletClamp('p1', { now: new Date(REFUSED_SINCE.getTime() + GRACE) })
    expect(paused.size).toBe(1)
    scales = []
    deleteCalls = []

    const restored = await applyWalletRestore('p1')

    expect(restored.filter((r) => r.applied)).toHaveLength(1)
    expect(scales).toEqual([{ name: 'production', minReplicas: 1, maxReplicas: 2, size: 's' }])
    expect(deleteCalls).toEqual(['acme'])
    expect(paused.size).toBe(0)
    expect(env.minReplicas).toBe(1)
    expect(env.maxReplicas).toBe(2)
    expect(env.walletRefusedAt ?? null).toBeNull()
    expect(env.walletPausedAt ?? null).toBeNull()
    expect(env.preRefusalMinReplicas ?? null).toBeNull()
    expect(env.preRefusalMaxReplicas ?? null).toBeNull()
  })

  test('a plan that shrank while the site was unpaid caps the restored scale', async () => {
    const env = production({ minReplicas: 1, maxReplicas: 2 })
    await applyExhaustedWalletClamp('p1', { refusedSince: REFUSED_SINCE, now: REFUSED_SINCE })
    scales = []

    planId = 'free'
    await applyWalletRestore('p1')

    // Free caps max at one replica: the remembered 2 is not put back.
    expect(env.maxReplicas).toBe(1)
    expect(env.minReplicas).toBeLessThanOrEqual(1)
    expect(scales).toEqual([{ name: 'production', minReplicas: env.minReplicas, maxReplicas: 1, size: 's' }])
  })

  test('deleting a paused environment clears its marker, so staging the subdomain again is not 503', async () => {
    const staging = production({ id: 'env_stg', name: 'staging', subdomain: 'acme--staging' })
    await applyExhaustedWalletClamp('p1', { refusedSince: REFUSED_SINCE, now: REFUSED_SINCE })
    await applyExhaustedWalletClamp('p1', { now: new Date(REFUSED_SINCE.getTime() + GRACE) })
    expect(paused.has('paused:acme--staging')).toBe(true)

    deleteCalls = []
    const res = await deleteEnvironment('p1', 'staging')

    expect(res.ok).toBe(true)
    // The row is gone, so no restore can ever run: the marker has to go now.
    expect(deleteCalls).toEqual(['acme--staging'])
    expect(paused.has('paused:acme--staging')).toBe(false)
    expect(envs.find((e) => e.id === staging.id)).toBeUndefined()
  })
})
