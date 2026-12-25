// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Native-provider credential resolver tests.
 *
 * Covers the Tripo (3D) registration that landed with the admin provider-keys
 * UI (SHO-37) plus the precedence + masking contract every native provider
 * shares:
 *   - `SUPPORTED_NATIVE_PROVIDERS` is derived from the env-key map, so a
 *     provider the admin UI can render must appear here or its PUT no-ops
 *   - DB-stored (decrypted) key wins over the env var, which wins over null
 *   - read APIs only ever expose a mask + source, never the plaintext
 *   - an unknown provider id is rejected rather than silently stored
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { withPrismaExports } from '../../__tests__/helpers/prisma-mock-exports'

let store: Map<string, string>

const prismaStub: any = {
  platformSetting: {
    findMany: async ({ where }: any = {}) => {
      let entries = [...store.entries()]
      if (where?.key?.startsWith) entries = entries.filter(([k]) => k.startsWith(where.key.startsWith))
      return entries.map(([key, value]) => ({ key, value }))
    },
    findUnique: async ({ where }: any) => {
      const value = store.get(where.key)
      return value != null ? { key: where.key, value } : null
    },
    upsert: async ({ where, create, update }: any) => {
      const existed = store.has(where.key)
      store.set(where.key, String((existed ? update : create).value))
      return { key: where.key, value: store.get(where.key) }
    },
    deleteMany: async ({ where }: any) => {
      if (where?.key) store.delete(where.key)
      return {}
    },
  },
}

mock.module('../../lib/prisma', () => withPrismaExports({ prisma: prismaStub }))
// Deterministic, reversible "crypto" so the key round-trips without a real
// SECRETS_ENCRYPTION_KEY, and a mask shape that is easy to assert on.
mock.module('../../lib/secret-crypto', () => ({
  encryptSecret: (p: string) => `enc(${p})`,
  decryptSecret: (c: string) => c.replace(/^enc\(|\)$/g, ''),
  isSecretCryptoConfigured: () => true,
  maskSecret: (s: string) => `${s.slice(0, 4)}…${s.slice(-2)}`,
}))

const svc = await import('../provider-credentials.service')

const TRIPO_PLAINTEXT = 'tsk_live_tripo_secret_value'

beforeEach(async () => {
  store = new Map<string, string>()
  delete process.env.TRIPO_API_KEY
  await svc.invalidateProviderCredentials()
})

afterEach(() => {
  delete process.env.TRIPO_API_KEY
})

describe('SUPPORTED_NATIVE_PROVIDERS', () => {
  test('includes tripo alongside the LLM + image providers', () => {
    expect(svc.SUPPORTED_NATIVE_PROVIDERS).toContain('tripo')
    expect(svc.isNativeProvider('tripo')).toBe(true)
    expect(svc.NATIVE_PROVIDER_ENV_KEY.tripo).toBe('TRIPO_API_KEY')
  })

  test('rejects an unknown provider id', async () => {
    await expect(svc.setNativeProviderKey('nope', 'x', 'admin-1')).rejects.toThrow(
      'unsupported provider: nope',
    )
    expect(store.size).toBe(0)
  })
})

describe('tripo key precedence', () => {
  test('a stored key is returned and beats the env fallback', async () => {
    process.env.TRIPO_API_KEY = 'tsk_from_env'
    await svc.invalidateProviderCredentials()
    expect(svc.getNativeProviderApiKeySync('tripo')).toBe('tsk_from_env')

    await svc.setNativeProviderKey('tripo', TRIPO_PLAINTEXT, 'admin-1')
    expect(svc.getNativeProviderApiKeySync('tripo')).toBe(TRIPO_PLAINTEXT)
    // Stored encrypted, never as plaintext.
    expect(store.get('provider-key.tripo')).toBe(`enc(${TRIPO_PLAINTEXT})`)
  })

  test('clearing falls back to env, then to null', async () => {
    await svc.setNativeProviderKey('tripo', TRIPO_PLAINTEXT, 'admin-1')
    process.env.TRIPO_API_KEY = 'tsk_from_env'

    await svc.setNativeProviderKey('tripo', null, 'admin-1')
    expect(store.has('provider-key.tripo')).toBe(false)
    expect(svc.getNativeProviderApiKeySync('tripo')).toBe('tsk_from_env')

    delete process.env.TRIPO_API_KEY
    expect(svc.getNativeProviderApiKeySync('tripo')).toBeNull()
  })
})

describe('probeNativeProviderCredentials (SHO-742 §A)', () => {
  const origFetch = globalThis.fetch
  let calls: Array<{ url: string; headers: Record<string, string> }> = []
  let answers: Array<{ status: number } | Error> = []

  beforeEach(() => {
    calls = []
    answers = []
    ;(globalThis as any).fetch = (async (url: any, init?: any) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> })
      const next = answers.shift()
      if (next instanceof Error) throw next
      const status = next?.status ?? 200
      return { ok: status >= 200 && status < 300, status, text: async () => '' } as any
    }) as any
  })

  afterEach(() => {
    ;(globalThis as any).fetch = origFetch
  })

  test('reports a rejected key with the upstream status and never the key itself', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-dead'
    await svc.invalidateProviderCredentials()
    answers = [{ status: 401 }]

    const [result] = await svc.probeNativeProviderCredentials({ providers: ['anthropic'] })

    expect(result).toMatchObject({ provider: 'anthropic', configured: true, checked: true, ok: false, status: 401 })
    expect(JSON.stringify(result)).not.toContain('sk-ant-dead')
    // Resolved through the same accessor the proxy uses, so the probe can never
    // test a different key from the one real traffic sends.
    expect(calls[0]!.headers['x-api-key']).toBe('sk-ant-dead')
    expect(calls[0]!.url).toBe('https://api.anthropic.com/v1/models')
    delete process.env.ANTHROPIC_API_KEY
  })

  test('reports an accepted key as ok', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-good'
    await svc.invalidateProviderCredentials()
    answers = [{ status: 200 }]

    const [result] = await svc.probeNativeProviderCredentials({ providers: ['openai'] })

    expect(result).toMatchObject({ provider: 'openai', configured: true, checked: true, ok: true, status: 200 })
    delete process.env.OPENAI_API_KEY
  })

  test('an unconfigured provider is not a fault, and one with no cheap check is not checked', async () => {
    delete process.env.GOOGLE_API_KEY
    process.env.TRIPO_API_KEY = 'tsk_live'
    await svc.invalidateProviderCredentials()

    const results = await svc.probeNativeProviderCredentials({ providers: ['google', 'tripo'] })

    expect(results[0]).toMatchObject({ provider: 'google', configured: false, checked: false, ok: false })
    // Tripo has no read-only auth endpoint: "cannot tell" must not read as "dead".
    expect(results[1]).toMatchObject({ provider: 'tripo', configured: true, checked: false, ok: true })
    expect(calls).toHaveLength(0)
    delete process.env.TRIPO_API_KEY
  })

  test('a network failure is recorded as unchecked-liveness, not as a rejected key', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-good'
    await svc.invalidateProviderCredentials()
    answers = [new Error('fetch failed')]

    const [result] = await svc.probeNativeProviderCredentials({ providers: ['anthropic'] })

    expect(result).toMatchObject({ provider: 'anthropic', checked: true, ok: false, reason: 'unreachable' })
    expect(result.status).toBeUndefined()
    delete process.env.ANTHROPIC_API_KEY
  })
})

describe('tripo key info', () => {
  test('reports source db with a mask that does not leak the plaintext', async () => {
    await svc.setNativeProviderKey('tripo', TRIPO_PLAINTEXT, 'admin-1')
    const info = svc.getNativeProviderKeyInfoSync('tripo')

    expect(info.configured).toBe(true)
    expect(info.source).toBe('db')
    expect(info.mask).toBe('tsk_…ue')
    expect(info.mask).not.toContain('live_tripo_secret')
  })

  test('reports source env when only the env var is set', async () => {
    process.env.TRIPO_API_KEY = 'tsk_from_env'
    const info = svc.getNativeProviderKeyInfoSync('tripo')

    expect(info).toEqual({ configured: true, mask: 'tsk_…nv', source: 'env' })
  })

  test('reports unconfigured when neither source is present', () => {
    expect(svc.getNativeProviderKeyInfoSync('tripo')).toEqual({
      configured: false,
      mask: '',
      source: null,
    })
  })
})
