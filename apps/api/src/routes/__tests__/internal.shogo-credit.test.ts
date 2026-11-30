// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `POST /api/internal/shogo-credit` (SHO-639).
 *
 * The home region's only credit-write surface. It has to be unreachable without
 * the shared secret, reject anything it cannot dispatch, run the *local* writer
 * for a valid op — and never route again, or two regions ping-pong the same
 * write forever.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

const calls: Array<{ fn: string; params: any }> = []
let localThrows: unknown = null
let routed = 0

const signupReal = await import('../../services/signup-credit.service')
mock.module('../../services/signup-credit.service', () => ({
  ...signupReal,
  grantPromoCreditLocal: async (params: any) => {
    calls.push({ fn: 'grantPromoCreditLocal', params })
    if (localThrows) throw localThrows
    return true
  },
  approveSignupGrantLocal: async (params: any) => {
    calls.push({ fn: 'approveSignupGrantLocal', params })
    if (localThrows) throw localThrows
    return { granted: true, grantedUsd: 8 }
  },
  revokeSignupGrantLocal: async (params: any) => {
    calls.push({ fn: 'revokeSignupGrantLocal', params })
    if (localThrows) throw localThrows
    return { revokedUsd: 2 }
  },
}))

const routeReal = await import('../../lib/home-region-route')
mock.module('../../lib/home-region-route', () => ({
  ...routeReal,
  routeToHomeRegion: async () => {
    routed += 1
    return { outcome: 'local' }
  },
}))

const { default: app } = await import('../internal')

const SECRET = 'internal-shogo-credit-secret'
const previous = process.env.SHOGO_INTERNAL_SECRET

const post = (body: unknown, secret: string | null = SECRET) =>
  app.request('/shogo-credit', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret === null ? {} : { 'x-shogo-internal-secret': secret }),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

beforeEach(() => {
  calls.length = 0
  localThrows = null
  routed = 0
  process.env.SHOGO_INTERNAL_SECRET = SECRET
})

afterEach(() => {
  // The stub writers read this at call time; leaving it set would make the
  // module mock throw for every later file in the same test process.
  localThrows = null
  if (previous === undefined) delete process.env.SHOGO_INTERNAL_SECRET
  else process.env.SHOGO_INTERNAL_SECRET = previous
})

describe('POST /internal/shogo-credit', () => {
  test('rejects a caller without the shared secret', async () => {
    expect((await post({ op: 'signup_grant', workspaceId: 'ws-1', amountUsd: 2, toStage: 1 }, null)).status).toBe(401)
    expect((await post({ op: 'signup_grant', workspaceId: 'ws-1', amountUsd: 2, toStage: 1 }, 'wrong')).status).toBe(
      401,
    )
    expect(calls).toHaveLength(0)
  })

  test('rejects everyone when the secret is unset', async () => {
    delete process.env.SHOGO_INTERNAL_SECRET
    expect((await post({ op: 'signup_grant', workspaceId: 'ws-1', amountUsd: 2, toStage: 1 })).status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  test('rejects a body it cannot dispatch', async () => {
    expect((await post('not json')).status).toBe(400)
    expect((await post({ op: 'signup_grant' })).status).toBe(400)
    expect((await post({ workspaceId: 'ws-1' })).status).toBe(400)
    expect((await post({ op: 'nope', workspaceId: 'ws-1' })).status).toBe(400)
    expect((await post({ op: 'signup_grant', workspaceId: 'ws-1', toStage: 1 })).status).toBe(400)
    expect((await post({ op: 'signup_grant', workspaceId: 'ws-1', amountUsd: 2, toStage: 3 })).status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('signup_grant runs the local grant with the forwarded instant', async () => {
    // Derived from the clock the handler reads, never a fixed date: the point is
    // that the forwarder's instant is used as given.
    const forwardedAt = new Date(Date.now() - 5 * 60_000).toISOString()
    const res = await post({
      op: 'signup_grant',
      workspaceId: 'ws-1',
      amountUsd: 8,
      toStage: 2,
      now: forwardedAt,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ granted: true })
    expect(calls).toEqual([
      {
        fn: 'grantPromoCreditLocal',
        params: {
          workspaceId: 'ws-1',
          amountUsd: 8,
          toStage: 2,
          now: new Date(forwardedAt),
        },
      },
    ])
    expect(routed).toBe(0)
  })

  test('signup_approve answers with the home region result', async () => {
    const res = await post({ op: 'signup_approve', workspaceId: 'ws-1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ granted: true, grantedUsd: 8 })
    expect(calls[0].fn).toBe('approveSignupGrantLocal')
    expect(routed).toBe(0)
  })

  test('signup_revoke answers with the revoked amount', async () => {
    const res = await post({ op: 'signup_revoke', workspaceId: 'ws-1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ revokedUsd: 2 })
    expect(calls[0].fn).toBe('revokeSignupGrantLocal')
    expect(routed).toBe(0)
  })

  test('learn_reward validates the reward payload', async () => {
    const reward = {
      userId: 'u-1',
      courseId: 'agents-for-everyone',
      amountUsd: 5,
      workspaceId: 'ws-1',
      linkedinMemberHash: 'hash-1',
      linkedinPostUrn: 'urn:li:share:1',
    }
    expect((await post({ op: 'learn_reward', workspaceId: 'ws-1' })).status).toBe(400)
    expect((await post({ op: 'learn_reward', workspaceId: 'ws-1', reward: { userId: 'u-1' } })).status).toBe(400)
    // The reward must be the wallet we routed for.
    expect(
      (await post({ op: 'learn_reward', workspaceId: 'ws-1', reward: { ...reward, workspaceId: 'ws-2' } })).status,
    ).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('answers 409 when this region is not the workspace home', async () => {
    localThrows = Object.assign(new Error('foreign'), {
      code: 'shogo_credit_not_in_home_region',
      workspaceId: 'ws-1',
    })
    const res = await post({ op: 'signup_approve', workspaceId: 'ws-1' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'shogo_credit_not_in_home_region', workspaceId: 'ws-1' })
  })

  test('answers 500 for a genuine write failure', async () => {
    localThrows = new Error('db down')
    expect((await post({ op: 'signup_revoke', workspaceId: 'ws-1' })).status).toBe(500)
    expect(routed).toBe(0)
  })
})
