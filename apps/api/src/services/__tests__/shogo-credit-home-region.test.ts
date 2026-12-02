// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shogo credit may only be written in the workspace's home region (SHO-639).
 *
 * `shogo_credit_grants` and `usage_wallets` are running balances, not a ledger
 * replication can merge, so the writers refuse to run anywhere else and the
 * callers forward. Both halves are pinned here: the guard in
 * `grantShogoCredit` / `revokeShogoCredit`, and `runInCreditHomeRegion`'s rule
 * that a forwarded, refused or unreachable home region never becomes a local
 * write.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { withPrismaExports } from '../../__tests__/helpers/prisma-mock-exports'

type GrantRow = {
  id: string
  workspaceId: string
  source: string
  sourceRef: string
  amountUsd: number
  remainingUsd: number
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
}

const state = {
  /** `null` = single-region / local mode: every workspace is ours. */
  home: null as Set<string> | null,
  /** What the mocked peer hop answers. */
  routed: { outcome: 'local' } as {
    outcome: 'local' | 'forwarded' | 'rejected' | 'unavailable'
    data?: unknown
    status?: number
    error?: unknown
  },
  routes: [] as Array<{ workspaceId: string; path: string; body: any }>,
  grants: [] as GrantRow[],
  seq: 1,
}

mock.module('../../lib/region', () => ({
  homeWorkspaceIds: async (ids: string[]) =>
    state.home === null ? null : new Set(ids.filter((id) => state.home!.has(id))),
}))

mock.module('../../lib/home-region-route', () => ({
  routeToHomeRegion: async (workspaceId: string, path: string, body: unknown) => {
    state.routes.push({ workspaceId, path, body })
    return state.routed as any
  },
}))

const prismaStub = {
  shogoCreditGrant: {
    create: async ({ data }: { data: Omit<GrantRow, 'id' | 'remainingUsd' | 'revokedAt' | 'createdAt'> }) => {
      if (state.grants.some((g) => g.source === data.source && g.sourceRef === data.sourceRef)) {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      }
      const row: GrantRow = {
        id: `grant-${state.seq++}`,
        remainingUsd: data.amountUsd,
        revokedAt: null,
        createdAt: new Date(),
        ...data,
      }
      state.grants.push(row)
      return { ...row }
    },
    findFirst: async ({ where }: { where: Record<string, any> }) =>
      state.grants.find(
        (g) =>
          (where.workspaceId === undefined || g.workspaceId === where.workspaceId) &&
          (where.source === undefined || g.source === where.source) &&
          (where.sourceRef === undefined || g.sourceRef === where.sourceRef),
      ) ?? null,
    findMany: async ({ where }: { where: Record<string, any> }) =>
      state.grants
        .filter((g) => g.workspaceId === where.workspaceId && g.revokedAt === null && g.remainingUsd > 0)
        .map((g) => ({ ...g })),
    updateMany: async ({ where, data }: { where: { id: { in: string[] } }; data: Record<string, any> }) => {
      const rows = state.grants.filter((g) => where.id.in.includes(g.id) && g.revokedAt === null)
      for (const row of rows) Object.assign(row, data)
      return { count: rows.length }
    },
    aggregate: async () => ({ _sum: { remainingUsd: 0, amountUsd: 0 } }),
    count: async ({ where }: { where: Record<string, any> }) =>
      state.grants.filter((g) => g.workspaceId === where.workspaceId).length,
  },
}

mock.module('../../lib/prisma', () => withPrismaExports({ prisma: prismaStub as any }))

const credit = await import('../shogo-credit.service')
const {
  runInCreditHomeRegion,
  assertShogoCreditHomeRegion,
  SHOGO_CREDIT_FORWARD_PATH,
  ShogoCreditNotInHomeRegionError,
  ShogoCreditHomeRegionUnavailableError,
  ShogoCreditHomeRegionRejectedError,
} = await import('../shogo-credit-home-region')

/** `homeWorkspaceIds` answers for these workspaces; anything else is foreign. */
function homedIn(...workspaceIds: string[]) {
  state.home = new Set(workspaceIds)
}

beforeEach(() => {
  state.home = null
  state.routed = { outcome: 'local' }
  state.routes = []
  state.grants = []
})

const grantParams = (workspaceId = 'ws-home') => ({
  workspaceId,
  amountUsd: 8,
  source: 'signup' as const,
  sourceRef: `signup:${workspaceId}:stage2`,
  expiresAt: null,
})

const seedGrant = (over: Partial<GrantRow> = {}): GrantRow => {
  const row: GrantRow = {
    id: `grant-seed-${state.seq++}`,
    workspaceId: 'ws-home',
    source: 'signup',
    sourceRef: 'signup:ws-home:stage1',
    amountUsd: 2,
    remainingUsd: 2,
    expiresAt: null,
    revokedAt: null,
    createdAt: new Date(),
    ...over,
  }
  state.grants.push(row)
  return row
}

describe('assertShogoCreditHomeRegion', () => {
  it('passes for the home region and throws for a workspace homed elsewhere', async () => {
    homedIn('ws-home')
    await expect(assertShogoCreditHomeRegion('ws-home')).resolves.toBeUndefined()
    await expect(assertShogoCreditHomeRegion('ws-peer')).rejects.toBeInstanceOf(ShogoCreditNotInHomeRegionError)
  })

  it('carries the workspace and a stable code the internal route can answer with', async () => {
    homedIn()
    const err = (await assertShogoCreditHomeRegion('ws-peer').catch((e) => e)) as ShogoCreditNotInHomeRegionError
    expect(err.code).toBe('shogo_credit_not_in_home_region')
    expect(err.workspaceId).toBe('ws-peer')
  })

  it('skips the lookup entirely in single-region mode', async () => {
    state.home = null
    await expect(assertShogoCreditHomeRegion('anything')).resolves.toBeUndefined()
  })
})

describe('grantShogoCredit / revokeShogoCredit in the home region', () => {
  it('writes a grant and stays idempotent on (source, sourceRef)', async () => {
    homedIn('ws-home')
    const first = await credit.grantShogoCredit(grantParams())
    const second = await credit.grantShogoCredit(grantParams())
    expect(second.id).toBe(first.id)
    expect(state.grants).toHaveLength(1)
  })

  it('writes without any home-region lookup in single-region mode', async () => {
    state.home = null
    await credit.grantShogoCredit(grantParams())
    expect(state.grants).toHaveLength(1)
    expect(state.routes).toHaveLength(0)
  })

  it('zeroes the balance on revoke', async () => {
    homedIn('ws-home')
    seedGrant()
    expect(await credit.revokeShogoCredit({ workspaceId: 'ws-home', source: 'signup' })).toBe(2)
    expect(state.grants[0].remainingUsd).toBe(0)
    expect(state.grants[0].revokedAt).toBeInstanceOf(Date)
  })
})

describe('grantShogoCredit / revokeShogoCredit outside the home region', () => {
  it('refuses to grant and writes nothing', async () => {
    homedIn('ws-home')
    await expect(credit.grantShogoCredit(grantParams('ws-peer'))).rejects.toBeInstanceOf(
      ShogoCreditNotInHomeRegionError,
    )
    expect(state.grants).toHaveLength(0)
  })

  it('refuses to revoke and leaves the balance untouched', async () => {
    homedIn('ws-home')
    const row = seedGrant({ workspaceId: 'ws-peer' })
    await expect(credit.revokeShogoCredit({ workspaceId: 'ws-peer', source: 'signup' })).rejects.toBeInstanceOf(
      ShogoCreditNotInHomeRegionError,
    )
    expect(row.remainingUsd).toBe(2)
    expect(row.revokedAt).toBeNull()
  })
})

describe('runInCreditHomeRegion', () => {
  it('runs the write here when this region is the home region', async () => {
    const local = mock(async () => ({ granted: true }))
    expect(await runInCreditHomeRegion('ws-home', 'signup_grant', { amountUsd: 8 }, local)).toEqual({ granted: true })
    expect(local).toHaveBeenCalledTimes(1)
  })

  it('forwards the op, the workspace and the body, and returns the home region reply', async () => {
    state.routed = { outcome: 'forwarded', data: { granted: true } }
    const local = mock(async () => ({ granted: false }))
    const reply = await runInCreditHomeRegion('ws-peer', 'signup_grant', { amountUsd: 8, toStage: 2 }, local)
    expect(reply).toEqual({ granted: true })
    expect(local).not.toHaveBeenCalled()
    expect(state.routes).toEqual([
      {
        workspaceId: 'ws-peer',
        path: SHOGO_CREDIT_FORWARD_PATH,
        body: { op: 'signup_grant', workspaceId: 'ws-peer', amountUsd: 8, toStage: 2 },
      },
    ])
  })

  it('treats an empty forwarded reply as unavailable rather than success', async () => {
    state.routed = { outcome: 'forwarded', data: null }
    const local = mock(async () => ({ granted: true }))
    await expect(runInCreditHomeRegion('ws-peer', 'signup_grant', {}, local)).rejects.toBeInstanceOf(
      ShogoCreditHomeRegionUnavailableError,
    )
    expect(local).not.toHaveBeenCalled()
  })

  it('surfaces a refusal with the home region status instead of retrying locally', async () => {
    state.routed = { outcome: 'rejected', status: 409, error: { error: 'shogo_credit_not_in_home_region' } }
    const local = mock(async () => ({ granted: true }))
    const err = (await runInCreditHomeRegion('ws-peer', 'signup_approve', {}, local).catch(
      (e) => e,
    )) as ShogoCreditHomeRegionRejectedError
    expect(err).toBeInstanceOf(ShogoCreditHomeRegionRejectedError)
    expect(err.status).toBe(409)
    expect(err.detail).toEqual({ error: 'shogo_credit_not_in_home_region' })
    expect(local).not.toHaveBeenCalled()
  })

  it('never falls back to a local write when the home region is unreachable', async () => {
    state.routed = { outcome: 'unavailable' }
    const local = mock(async () => ({ granted: true }))
    await expect(runInCreditHomeRegion('ws-peer', 'signup_revoke', {}, local)).rejects.toBeInstanceOf(
      ShogoCreditHomeRegionUnavailableError,
    )
    expect(local).not.toHaveBeenCalled()
  })
})
