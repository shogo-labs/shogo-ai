// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-713 — the runtime resolver refuses a banned owner with the shared hold.
 *
 * This is the route every runtime-reaching surface goes through (workspace
 * chat, project chat, files, previews, terminal, agent calls), so it is where
 * the plain `Error` used to become a 500. The trust lookup is the only thing
 * mocked; the resolver, the error class and the body are real.
 *
 *   bun test apps/api/src/lib/__tests__/resolve-workspace-runtime-url-ban.test.ts
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { HTTPException } from 'hono/http-exception'

const real = await import('../signup-trust')
const { SignupTrustHoldError, SIGNUP_TRUST_MESSAGES } = real

let hold: Awaited<ReturnType<typeof real.getBillingWorkspaceTrustHold>> = null
let lookups = 0

mock.module('../signup-trust', () => ({
  ...real,
  getBillingWorkspaceTrustHold: async () => {
    lookups++
    return hold
  },
}))

const { resolveWorkspaceRuntimeUrl } = await import('../resolve-workspace-runtime-url')

const prevLocalMode = process.env.SHOGO_LOCAL_MODE

beforeEach(() => {
  hold = null
  lookups = 0
  delete process.env.SHOGO_LOCAL_MODE
})

afterEach(() => {
  if (prevLocalMode === undefined) delete process.env.SHOGO_LOCAL_MODE
  else process.env.SHOGO_LOCAL_MODE = prevLocalMode
})

describe('resolveWorkspaceRuntimeUrl with a banned workspace owner', () => {
  test('throws SignupTrustHoldError (an HTTPException), never a plain Error', async () => {
    hold = 'account_banned'

    const err = await resolveWorkspaceRuntimeUrl('ws-banned', {
      attachedProjectIds: [],
    }).then(
      () => null,
      (e: unknown) => e,
    )

    expect(err).toBeInstanceOf(SignupTrustHoldError)
    expect(err).toBeInstanceOf(HTTPException)
    expect((err as InstanceType<typeof SignupTrustHoldError>).status).toBe(403)
    expect((err as InstanceType<typeof SignupTrustHoldError>).hold).toBe('account_banned')

    const body = await (err as HTTPException).getResponse().json()
    expect(body).toEqual({
      error: { code: 'account_banned', message: SIGNUP_TRUST_MESSAGES.account_banned },
    })
  })

  test('the refusal happens before any runtime is started', async () => {
    hold = 'account_banned'
    let started = false

    await resolveWorkspaceRuntimeUrl('ws-banned', {
      attachedProjectIds: [],
      _isKubernetes: () => false,
      _isMetalEnabled: () => false,
      _hostStart: async () => {
        started = true
        throw new Error('must not boot a banned workspace')
      },
    }).catch(() => {})

    expect(lookups).toBe(1)
    expect(started).toBe(false)
  })

  test('a workspace with no hold still resolves', async () => {
    hold = null

    const res = await resolveWorkspaceRuntimeUrl('ws-ok', {
      attachedProjectIds: [],
      _isKubernetes: () => false,
      _isMetalEnabled: () => false,
      _hostStart: async () => ({
        projectId: 'ws-ok',
        port: 37000,
        agentPort: 38000,
        status: 'running' as const,
        url: 'http://localhost:37000',
        startedAt: Date.now(),
      }),
    })

    expect(res.mode).toBe('host')
  })
})
