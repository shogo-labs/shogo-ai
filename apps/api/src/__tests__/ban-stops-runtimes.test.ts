// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A ban must reach the runtimes: it suspends the VMs the account is running and
 * its runtime tokens stop authenticating. Before this, `banUser` asked the
 * process-local RuntimeManager (which never holds a cloud runtime) and runtime
 * tokens were never checked against the ban at all.
 *
 *   bun test apps/api/src/__tests__/ban-stops-runtimes.test.ts
 */

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

const saved = { ...process.env }
process.env.SHOGO_LOCAL_MODE = 'false'
process.env.PREVIEW_TOKEN_SECRET = 'test-secret-ban-stops-runtimes'
process.env.BETTER_AUTH_SECRET = 'test-secret-ban-stops-runtimes'
delete process.env.STRIPE_SECRET_KEY
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
  Object.assign(process.env, saved)
})

let banned = new Set<string>()
const OWNER: Record<string, string> = { ws_bad: 'u_bad', ws_ok: 'u_ok' }
const PROJECT_WS: Record<string, string> = { p_bad: 'ws_bad', p_ok: 'ws_ok' }

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    user: {
      findUnique: async ({ where }: any) => ({
        emailVerified: true,
        bannedAt: banned.has(where.id) ? new Date() : null,
      }),
      update: async ({ where }: any) => void banned.add(where.id),
    },
    signupRiskAssessment: { findUnique: async () => null },
    session: { deleteMany: async () => ({ count: 1 }) },
    apiKey: { updateMany: async () => ({ count: 1 }) },
    abuseFlag: { updateMany: async () => ({ count: 0 }) },
    member: {
      findFirst: async ({ where }: any) => ({ userId: OWNER[where.workspaceId] }),
      findMany: async ({ where }: any) =>
        Object.entries(OWNER).filter(([, u]) => u === where.userId).map(([workspaceId]) => ({ workspaceId })),
    },
    project: {
      findUnique: async ({ where }: any) =>
        PROJECT_WS[where.id]
          ? {
              workspaceId: PROJECT_WS[where.id],
              members: [],
              workspace: { members: [{ userId: OWNER[PROJECT_WS[where.id]] }] },
            }
          : null,
      findMany: async ({ where }: any) => {
        const ids: string[] = where.OR[1].workspaceId.in
        return Object.entries(PROJECT_WS).filter(([, w]) => ids.includes(w)).map(([id]) => ({ id }))
      },
    },
  },
}))
mock.module('../services/signup-credit.service', () => ({ revokeSignupCredit: async () => {} }))

const { suspendRuntimes } = await import('../lib/substrate/router')
const { MetalWarmPoolController } = (await import(
  '../lib/metal-warm-pool-controller'
)) as any
const { _clearSignupTrustCacheForTests } = await import('../lib/signup-trust')
const { deriveRuntimeToken } = await import('../lib/runtime-token')
const { deriveWorkspaceRuntimeToken } = await import('../lib/workspace-runtime-token')
const { authenticateRuntimeToken } = await import('../routes/internal-runtime-auth')
const { authenticateLiveHeaders } = await import('../lib/live-auth')

beforeEach(() => {
  banned = new Set()
  _clearSignupTrustCacheForTests()
})

async function internal(token: string, projectId?: string) {
  const app = new Hono()
  app.get('/x', async (c) => c.json({ id: await authenticateRuntimeToken(c, projectId) }))
  return ((await (await app.request('/x', { headers: { 'x-runtime-token': token } })).json()) as any).id
}

describe('runtime tokens of a banned owner', () => {
  test('project token: works before the ban, refused after', async () => {
    const token = deriveRuntimeToken('p_bad')
    expect(await internal(token, 'p_bad')).toEqual({ kind: 'project', projectId: 'p_bad' })
    banned.add('u_bad')
    _clearSignupTrustCacheForTests()
    expect(await internal(token, 'p_bad')).toBeNull()
    expect(await internal(token)).toBeNull()
  })

  test('workspace token: refused with and without a project', async () => {
    const token = deriveWorkspaceRuntimeToken('ws_bad')
    expect(await internal(token)).toEqual({ kind: 'workspace', workspaceId: 'ws_bad' })
    banned.add('u_bad')
    _clearSignupTrustCacheForTests()
    expect(await internal(token)).toBeNull()
    expect(await internal(token, 'p_bad')).toBeNull()
  })

  test('live sessions refuse the token', async () => {
    const headers = new Headers({ authorization: `Bearer ${deriveRuntimeToken('p_bad')}` })
    expect((await authenticateLiveHeaders(headers))?.userId).toBe('u_bad')
    banned.add('u_bad')
    _clearSignupTrustCacheForTests()
    expect(await authenticateLiveHeaders(headers)).toBeNull()
  })

  test('somebody else is unaffected', async () => {
    banned.add('u_bad')
    expect(await internal(deriveRuntimeToken('p_ok'), 'p_ok')).toEqual({ kind: 'project', projectId: 'p_ok' })
    expect(await internal(deriveWorkspaceRuntimeToken('ws_ok'))).toEqual({ kind: 'workspace', workspaceId: 'ws_ok' })
  })
})

describe('suspendRuntimes', () => {
  const target = { workspaceIds: ['ws_bad'], projectIds: ['p_bad'] }
  const base = { _isKubernetes: () => true, _isMetalEnabled: () => true }

  test('stops the project runtime and the workspace session by their metal keys', async () => {
    const seen: string[] = []
    const left = await suspendRuntimes(target, { ...base, _stopMetalRuntime: async (k) => (seen.push(k), true) })
    expect(seen).toEqual(['ws:proj:p_bad', 'ws:ws_bad'])
    expect(left).toEqual([])
  })

  test('reports a refusal and a failure instead of counting them as stopped', async () => {
    const left = await suspendRuntimes(target, {
      ...base,
      _stopMetalRuntime: async (k) => {
        if (k === 'ws:ws_bad') throw new Error('host down')
        return false
      },
    })
    expect(left).toEqual(['ws:proj:p_bad', 'ws:ws_bad'])
  })

  test('is a no-op off Kubernetes', async () => {
    expect(await suspendRuntimes(target, { ...base, _isKubernetes: () => false, _stopMetalRuntime: async () => false })).toEqual([])
  })
})

describe('stopRuntimeConfirmed', () => {
  const confirm = (over: Record<string, unknown>) =>
    MetalWarmPoolController.prototype.stopRuntimeConfirmed.call(over, 'ws:proj:p_bad')

  test('no placement counts as stopped only while the fleet is visible', async () => {
    const none = { hostForProject: async () => undefined }
    expect(await confirm({ ...none, liveHostsShared: async () => [{ hostId: 'h1' }] })).toBe(true)
    expect(await confirm({ ...none, liveHostsShared: async () => [] })).toBe(false)
  })

  test('a busy host is not stopped', async () => {
    const placed = { hostForProject: async () => ({ hostId: 'h1' }) }
    expect(await confirm({ ...placed, stopProject: async () => ({ suspended: false, busy: true }) })).toBe(false)
    expect(await confirm({ ...placed, stopProject: async () => ({ suspended: true, busy: false }) })).toBe(true)
  })
})

describe('banUser', () => {
  test('suspends every runtime of the workspaces the user owns, and nobody else’s', async () => {
    const stopped: any[] = []
    const real = await import('../lib/substrate/router')
    mock.module('../lib/substrate/router', () => ({
      ...real,
      suspendRuntimes: async (t: any) => (stopped.push(t), ['ws:proj:p_bad']),
    }))
    const { banUser } = await import('../services/abuse/ban')
    const result = await banUser({ userId: 'u_bad', reason: 'test', bannedByUserId: null })
    expect(stopped).toEqual([{ workspaceIds: ['ws_bad'], projectIds: ['p_bad'] }])
    expect(result.runtimesStillRunning).toEqual(['ws:proj:p_bad'])
    expect(await internal(deriveRuntimeToken('p_bad'), 'p_bad')).toBeNull()
  })
})
