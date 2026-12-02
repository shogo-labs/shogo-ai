// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Admin approve/revoke when the workspace's home region is down (SHO-639).
 *
 * The credit write is routed to the region that owns the workspace — normally
 * not the one serving the admin request, which is pinned to the primary. When
 * that hop fails nothing was written, so the answer has to say so (503) instead
 * of a generic 500 the operator would read as "the account is broken".
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'

const state = {
  error: null as unknown,
  calls: [] as Array<{ fn: string; params: any }>,
}

const real = await import('../../services/signup-credit.service')
mock.module('../../services/signup-credit.service', () => ({
  ...real,
  approveSignupCredit: async (params: any) => {
    state.calls.push({ fn: 'approveSignupCredit', params })
    if (state.error) throw state.error
    return { granted: true, grantedUsd: 8 }
  },
  revokeSignupCredit: async (params: any) => {
    state.calls.push({ fn: 'revokeSignupCredit', params })
    if (state.error) throw state.error
    return { revokedUsd: 2 }
  },
}))

const { adminSignupRiskRoutes } = await import('../admin-signup-risk')
const { ShogoCreditHomeRegionUnavailableError, ShogoCreditHomeRegionRejectedError } = await import(
  '../../services/shogo-credit-home-region'
)

const app = new Hono()
app.use('*', async (c, next) => {
  c.set('auth', { userId: 'admin-1' })
  await next()
})
app.route('/signup-risk', adminSignupRiskRoutes())

const post = (path: string) => app.request(path, { method: 'POST' })

beforeEach(() => {
  state.error = null
  state.calls = []
})

afterEach(() => {
  state.error = null
})

describe('admin credit routes with a peer-homed workspace', () => {
  test('approve answers 200 with the home region result', async () => {
    const res = await post('/signup-risk/u-1/approve')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, granted: true, grantedUsd: 8 })
  })

  test('approve answers 503 home_region_unavailable when the region is down', async () => {
    state.error = new ShogoCreditHomeRegionUnavailableError('ws-peer')
    const res = await post('/signup-risk/u-1/approve')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, error: 'home_region_unavailable' })
  })

  test('revoke answers 200 with the revoked amount', async () => {
    const res = await post('/signup-risk/u-1/revoke')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, revokedUsd: 2 })
    expect(state.calls[0]).toMatchObject({ fn: 'revokeSignupCredit', params: { reviewDecision: 'revoked' } })
  })

  test('revoke answers 503 home_region_unavailable when the region is down', async () => {
    state.error = new ShogoCreditHomeRegionUnavailableError('ws-peer')
    const res = await post('/signup-risk/u-1/revoke')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, error: 'home_region_unavailable' })
  })

  test('a definitive refusal is surfaced with its own status, not as retryable', async () => {
    state.error = new ShogoCreditHomeRegionRejectedError('ws-peer', 409, { error: 'shogo_credit_not_in_home_region' })
    const res = await post('/signup-risk/u-1/revoke')
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      ok: false,
      error: 'home_region_rejected',
      status: 409,
      detail: { error: 'shogo_credit_not_in_home_region' },
    })
  })
})
