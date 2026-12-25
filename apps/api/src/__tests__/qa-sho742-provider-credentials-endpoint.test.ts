// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-742 §A — the endpoint the capacity probe asks.
 *
 * `.github/scripts/probe-staging-capacity.sh` curls
 * `GET /api/internal/e2e/provider-credentials` and parses exactly
 * `{providers: [{provider, configured, checked, ok, status}]}` out of it with
 * `jq`, so this route is the only thing standing between a dead staging key and
 * a run the classifier can attribute. Nothing in the PR exercised the route
 * itself: the unit tests call `probeNativeProviderCredentials` directly and the
 * workflow was verified against a live staging deployment.
 *
 * Pinned here:
 *   1. Both guardrails still gate it (503 when the backdoor is off, 401 without
 *      the shared secret) — a probe seam must not become an open oracle.
 *   2. The 200 body carries the field names the shell parses, per provider.
 *   3. A key the provider rejects is reported as `ok:false, status:401` — the
 *      exact tuple `scripts/lib/e2e-classification.ts` classifies as
 *      `environment`.
 *   4. No key text, and no mask, ever appears in the response.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'

const upsertBillingAccountMock = mock(async () => ({}))
mock.module('../services/billing.service', () => ({
  upsertBillingAccount: upsertBillingAccountMock,
  syncFromStripe: mock(async () => ({ id: 'sub-1' })),
  allocateMonthlyIncluded: mock(async () => ({ monthlyTokens: 1000 })),
  allocateFreeWallet: mock(async () => ({})),
  getSubscription: mock(async () => null),
  getUsageWallet: mock(async () => null),
}))

mock.module('../services/instance.service', () => ({
  syncInstanceFromStripe: mock(async () => {}),
  downgradeToMicro: mock(async () => {}),
}))

// The route imports prisma for its billing handlers; the credential resolver
// reads the admin-entered keys from `platformSetting`. Empty = env fallback,
// which is the path a cloud deployment's injected secret takes.
mock.module('../lib/prisma', () => ({
  prisma: {
    user: { findUnique: mock(async () => null) },
    platformSetting: { findMany: mock(async () => []) },
  },
  SubscriptionStatus: { active: 'active' },
  BillingInterval: { monthly: 'monthly', annual: 'annual' },
}))

const providerCredentials = await import('../services/provider-credentials.service')
const { default: e2eApp } = await import('../routes/internal-e2e')

const ANTHROPIC_KEY = 'sk-ant-qa-sho742-dead-key'
const OPENAI_KEY = 'sk-openai-qa-sho742-live-key'

const ENV_KEYS = [
  'NODE_ENV',
  'SHOGO_E2E_BOOTSTRAP_ENABLED',
  'SHOGO_E2E_BOOTSTRAP_SECRET',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'TRIPO_API_KEY',
  'HIGGSFIELD_API_KEY',
] as const
const SAVED: Record<string, string | undefined> = {}
const origFetch = globalThis.fetch
const fetched: Array<{ url: string; key: string | undefined }> = []

beforeEach(async () => {
  for (const k of ENV_KEYS) {
    SAVED[k] = process.env[k]
    delete process.env[k]
  }
  process.env.NODE_ENV = 'test'
  process.env.SHOGO_E2E_BOOTSTRAP_SECRET = 'top-secret'
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY
  process.env.OPENAI_API_KEY = OPENAI_KEY

  fetched.length = 0
  ;(globalThis as any).fetch = (async (url: any, init?: any) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    fetched.push({ url: String(url), key: headers['x-api-key'] ?? headers.Authorization?.replace('Bearer ', '') })
    // The staging state the card was opened on: Anthropic's key 401s, OpenAI's
    // answers.
    const status = String(url).includes('anthropic') ? 401 : 200
    return { ok: status >= 200 && status < 300, status, text: async () => '' } as any
  }) as any

  await providerCredentials.invalidateProviderCredentials()
})

afterEach(() => {
  ;(globalThis as any).fetch = origFetch
  for (const k of ENV_KEYS) {
    if (SAVED[k] === undefined) delete process.env[k]
    else process.env[k] = SAVED[k]
  }
})

function get(path: string, secret?: string) {
  const app = new Hono()
  app.route('/api/internal/e2e', e2eApp)
  return app.request(path, {
    method: 'GET',
    headers: secret ? { 'x-e2e-bootstrap-secret': secret } : {},
  })
}

describe('GET /api/internal/e2e/provider-credentials', () => {
  test('is closed when the e2e backdoor is off', async () => {
    process.env.NODE_ENV = 'production'
    const res = await get('/api/internal/e2e/provider-credentials', 'top-secret')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, error: 'e2e_bootstrap_disabled' })
    // Nothing was asked of any provider.
    expect(fetched).toHaveLength(0)
  })

  test('refuses a missing or wrong shared secret', async () => {
    expect((await get('/api/internal/e2e/provider-credentials')).status).toBe(401)
    expect((await get('/api/internal/e2e/provider-credentials', 'wrong')).status).toBe(401)
    expect(fetched).toHaveLength(0)
  })

  test('reports the tuple the classifier reads, per configured provider', async () => {
    const res = await get('/api/internal/e2e/provider-credentials', 'top-secret')
    expect(res.status).toBe(200)

    const body = (await res.json()) as { ok: boolean; providers: any[] }
    expect(body.ok).toBe(true)

    const byProvider = Object.fromEntries(body.providers.map((p) => [p.provider, p]))

    // The dead key, exactly as `isProviderCredentialRejection` expects it.
    expect(byProvider.anthropic).toEqual({
      provider: 'anthropic',
      configured: true,
      checked: true,
      ok: false,
      status: 401,
    })
    expect(byProvider.openai).toMatchObject({ configured: true, checked: true, ok: true, status: 200 })

    // An unconfigured provider is not a fault, and must not read as one.
    expect(byProvider.google).toEqual({ provider: 'google', configured: false, checked: false, ok: false })

    // Field names + types the shell's jq filter relies on.
    for (const p of body.providers) {
      expect(typeof p.provider).toBe('string')
      expect(typeof p.configured).toBe('boolean')
      expect(typeof p.checked).toBe('boolean')
      expect(typeof p.ok).toBe('boolean')
    }

    // The probe resolved the key the proxy resolves (getNativeProviderApiKeySync).
    expect(fetched.find((f) => f.url.includes('anthropic'))?.key).toBe(ANTHROPIC_KEY)
  })

  test('never returns a key or a mask', async () => {
    const raw = await (await get('/api/internal/e2e/provider-credentials', 'top-secret')).text()
    expect(raw).not.toContain(ANTHROPIC_KEY)
    expect(raw).not.toContain(OPENAI_KEY)
    expect(raw).not.toContain('…')
    expect(raw).not.toContain('sk-')
  })
})
