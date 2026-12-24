// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-713 — a banned account gets a 403, never a 500/502/503.
 *
 * #ops saw banned accounts answered with 500: `resolveWorkspaceRuntimeUrl`
 * threw a plain `Error`, which `app.onError` (and the pre-Hono WebSocket
 * bridges) can only classify as an outage. The ban is a known state, so it has
 * one error (`SignupTrustHoldError`), one body (`{ code: 'account_banned' }`)
 * and one message (`SIGNUP_TRUST_MESSAGES.account_banned`).
 *
 * `server.ts` cannot be imported in a unit test (it opens the database, Redis
 * and WebSockets), so the catch sites are pinned from source — the same
 * approach as `runtime-route-home-region-sweep.test.ts`. The behaviour of the
 * error itself, and the mapping `app.onError` performs, are exercised for real.
 *
 *   bun test apps/api/src/__tests__/qa-sho713-banned-403.acceptance.test.ts
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { HTTPException } from 'hono/http-exception'
import { Hono } from 'hono'
import {
  isSignupTrustHold,
  SIGNUP_TRUST_MESSAGES,
  SignupTrustHoldError,
  signupTrustHoldOf,
  signupTrustHoldOfResult,
  signupTrustHoldPayload,
  signupTrustHoldResponse,
} from '../lib/signup-trust'
import { usageLimitErrorPayload, type UsageBlockReason } from '../services/usage-limits'

const SRC = join(import.meta.dir, '..')
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8')

describe('the error: one 403, one body (AC1)', () => {
  test('SignupTrustHoldError is an HTTPException answering 403 account_banned', async () => {
    const err = new SignupTrustHoldError('account_banned')
    expect(err).toBeInstanceOf(HTTPException)
    expect(err.status).toBe(403)
    const res = err.getResponse()
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: {
        code: 'account_banned',
        message: SIGNUP_TRUST_MESSAGES.account_banned,
      },
    })
  })

  test('app.onError maps it to 403, not 500 (the real server handler shape)', async () => {
    // Verbatim the pass-through branch of `app.onError` in server.ts:800.
    const app = new Hono()
    app.get('/banned', () => {
      throw new SignupTrustHoldError('account_banned')
    })
    app.onError((err, c) => {
      if (err instanceof HTTPException) return err.getResponse()
      return c.json({ error: { code: 'internal_error', message: err.message } }, 500)
    })

    const res = await app.request('/banned')
    expect(res.status).toBe(403)
    expect((await res.json()) as any).toEqual({ error: signupTrustHoldPayload('account_banned').error })
  })

  test('isSignupTrustHold recognises the error, another module copy, and a 403 body', () => {
    expect(isSignupTrustHold(new SignupTrustHoldError('account_banned'))).toBe(true)
    // A second copy of the module (lazily imported in a catch block) makes
    // `instanceof` false — the `hold` field still identifies it.
    expect(isSignupTrustHold({ hold: 'account_banned' })).toBe(true)
    expect(isSignupTrustHold({ status: 403, code: 'account_review_required' })).toBe(true)
    expect(signupTrustHoldOf({ hold: 'account_banned' })).toBe('account_banned')
    expect(signupTrustHoldOf({ status: 403, code: 'email_verification_required' })).toBe(
      'email_verification_required',
    )

    // Anything else stays an ordinary error for the caller to handle.
    expect(isSignupTrustHold(new Error('boom'))).toBe(false)
    expect(isSignupTrustHold({ status: 500, code: 'account_banned' })).toBe(false)
    expect(isSignupTrustHold(null)).toBe(false)
    expect(signupTrustHoldOf(new Error('boom'))).toBeNull()
  })

  test('signupTrustHoldResponse answers 403 JSON for a hold and null otherwise', async () => {
    expect(signupTrustHoldResponse(new Error('boom'))).toBeNull()

    const res = signupTrustHoldResponse({ hold: 'account_banned' })!
    expect(res).not.toBeNull()
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual(signupTrustHoldPayload('account_banned'))
  })
})

describe('the usage gate (AC1: 402 -> 403 for a banned member)', () => {
  test('account_banned is 403 with the one shared message', () => {
    const payload = usageLimitErrorPayload('account_banned')
    expect(payload.status).toBe(403)
    expect(payload.code).toBe('account_banned')
    expect(payload.message).toBe(SIGNUP_TRUST_MESSAGES.account_banned)
  })

  test('every other refusal stays a 402', () => {
    const reasons: UsageBlockReason[] = [
      'usage_limit_reached',
      'entitlement_expired',
      'overage_cap_reached',
      'overage_payment_pending',
      'email_verification_required',
      'account_review_required',
      'overage_requires_paid_plan',
      'overage_requires_payment',
      'shogo_credit_hoshi_only',
      'trial_seat_pending',
    ]
    for (const reason of reasons) {
      expect(usageLimitErrorPayload(reason).status).toBe(402)
    }
  })
})

describe('catch sites pass the hold through (AC3 c/d, AC2)', () => {
  test('the three WebSocket bridges answer the 403 before their bare 503', () => {
    const server = read('server.ts')
    const refusals = [
      '[TerminalProxy] WS runtime-resolve failed',
      '[PortTunnel] WS runtime-resolve failed',
      '[preview/port-ws] runtime-resolve failed',
    ]
    for (const refusal of refusals) {
      const at = server.indexOf(refusal)
      expect(at).toBeGreaterThan(-1)
      // The bridge's catch block, from its hold check back to the refusal.
      const block = server.slice(Math.max(0, at - 900), at)
      expect(block).toContain('signupTrustHoldResponse(err)')
      expect(block).not.toContain("'Runtime unavailable'")
    }
  })

  test('the workspace-chat re-resolve rethrows a hold instead of keeping the stale pod', () => {
    const chat = read('routes/workspace-chat.ts')
    const block = chat.slice(chat.indexOf('const refreshRuntimeTarget'), chat.indexOf('const FETCH_TIMEOUT_MS'))
    expect(block).toContain('if (isSignupTrustHold(err)) throw err')
    // ... and the route's outer catch answers it as 403 rather than 500.
    const holdAt = chat.indexOf('const holdResponse = signupTrustHoldResponse(error)')
    const proxyAt = chat.indexOf('[WorkspaceChat] Proxy error')
    expect(holdAt).toBeGreaterThan(-1)
    expect(proxyAt).toBeGreaterThan(holdAt)
  })

  test('shared files answers 403 before its retried 503', () => {
    const files = read('routes/shared-files.ts')
    const at = files.indexOf('lastFailure = error?.message || String(error)')
    expect(at).toBeGreaterThan(-1)
    expect(files.slice(Math.max(0, at - 500), at)).toContain('signupTrustHoldResponse(error)')
  })

  // QA round 1: the project-scope path never throws, so the catch above it never
  // ran — the returned 403 was dropped by `continue` and the link answered
  // 503 runtime_unavailable.
  test('shared files passes a returned refusal on before it retries a shape', () => {
    const files = read('routes/shared-files.ts')
    const at = files.indexOf('lastFailure = `resolve ${resolution.status}')
    expect(at).toBeGreaterThan(-1)
    const block = files.slice(Math.max(0, at - 400), at)
    expect(block).toContain('signupTrustHoldOfResult(resolution)')
    expect(block).toContain('signupTrustHoldPayload(hold), 403')
  })

  // QA round 1: a ban landing mid-retry surfaced as 502 proxy_error/retryable.
  test('agent-proxy stops its retry loop on a hold and answers the 403', () => {
    const server = read('server.ts')
    const resolveAt = server.indexOf('const fresh = await resolveAgentProxyPodUrl(projectId)')
    expect(resolveAt).toBeGreaterThan(-1)
    const block = server.slice(resolveAt, resolveAt + 800)
    expect(block).toContain('signupTrustHoldOfResult(fresh)')
    expect(block).toContain('throw new SignupTrustHoldError(hold)')

    // ... and the exhaustion tail answers it before the retryable 502.
    const tailAt = server.indexOf('const heldResponse = signupTrustHoldResponse(lastError)')
    const proxyErrorAt = server.indexOf("code: 'proxy_error', message: lastError?.message || 'Agent runtime unavailable after retries'")
    expect(tailAt).toBeGreaterThan(-1)
    expect(proxyErrorAt).toBeGreaterThan(tailAt)
  })

  test('signupTrustHoldOfResult reads only a 403 refusal result', () => {
    expect(signupTrustHoldOfResult({ ok: false, status: 403, body: signupTrustHoldPayload('account_banned') })).toBe(
      'account_banned',
    )
    expect(signupTrustHoldOfResult({ ok: false, status: 503, body: { error: { code: 'agent_start_failed' } } })).toBeNull()
    expect(signupTrustHoldOfResult({ ok: false, status: 403, body: { error: { code: 'forbidden' } } })).toBeNull()
    expect(signupTrustHoldOfResult({ ok: true, kind: 'pod', url: 'http://runtime' })).toBeNull()
    expect(signupTrustHoldOfResult(null)).toBeNull()
  })

  test('the resolver throws the shared error, not a plain Error (AC2)', () => {
    const resolver = read('lib/resolve-workspace-runtime-url.ts')
    expect(resolver).toContain('throw new SignupTrustHoldError(hold)')
    expect(resolver).not.toContain('is owned by a banned account`)')
  })

  test('no source file but signup-trust.ts contains the ban message literal (AC2)', () => {
    const message = SIGNUP_TRUST_MESSAGES.account_banned
    expect(read('lib/signup-trust.ts')).toContain(message)

    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (entry === '__tests__' || entry.endsWith('.test.ts')) continue
        if (statSync(full).isDirectory()) {
          walk(full)
          continue
        }
        if (!full.endsWith('.ts') && !full.endsWith('.tsx')) continue
        if (full.endsWith(join('lib', 'signup-trust.ts'))) continue
        const body = readFileSync(full, 'utf8')
        if (body.includes(message)) offenders.push(full.slice(SRC.length + 1))
      }
    }
    walk(SRC)
    expect(offenders).toEqual([])
  })

  test('the Better Auth session hook uses the shared code (AC3 f)', () => {
    const auth = read('auth.ts')
    expect(auth).toContain("code: 'account_banned'")
    expect(auth).toContain('SIGNUP_TRUST_MESSAGES.account_banned')
    expect(auth).not.toContain('ACCOUNT_SUSPENDED')
  })
})
