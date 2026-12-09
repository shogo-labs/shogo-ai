// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

// Set the signing secret BEFORE import so getProxySecret() captures it.
process.env.AI_PROXY_SECRET = 'wave2a-test-secret'
delete process.env.BETTER_AUTH_SECRET
delete process.env.PREVIEW_TOKEN_SECRET

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

const {
  generateProxyToken,
  verifyProxyToken,
  extractProjectIdFromProxyToken,
  MAX_SYSTEM_TOKEN_LIFETIME_SEC,
} = await import('../ai-proxy-token')
const { createHmac } = await import('node:crypto')

const savedNodeEnv = process.env.NODE_ENV
const savedAiSecret = process.env.AI_PROXY_SECRET

afterEach(() => {
  process.env.AI_PROXY_SECRET = savedAiSecret
  process.env.NODE_ENV = savedNodeEnv
})

describe('generateProxyToken / verifyProxyToken — happy path', () => {
  it('round-trips a token and recovers the payload', async () => {
    const token = await generateProxyToken('p1', 'w1', 'u1')
    expect(typeof token).toBe('string')
    expect(token.split('.')).toHaveLength(3)
    const payload = await verifyProxyToken(token)
    expect(payload).not.toBeNull()
    expect(payload!.projectId).toBe('p1')
    expect(payload!.workspaceId).toBe('w1')
    expect(payload!.userId).toBe('u1')
    expect(payload!.type).toBe('ai-proxy')
    expect(payload!.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
    expect(payload!.exp).toBeGreaterThan(payload!.iat)
  })

  it('omits userId when not provided', async () => {
    const token = await generateProxyToken('p2', 'w2')
    const payload = await verifyProxyToken(token)
    expect(payload!.userId).toBeUndefined()
  })

  it('honours a custom expiryMs', async () => {
    const oneHour = 60 * 60 * 1000
    const token = await generateProxyToken('p3', 'w3', undefined, oneHour)
    const payload = await verifyProxyToken(token)
    expect(payload!.exp - payload!.iat).toBeGreaterThanOrEqual(60 * 60 - 1)
    expect(payload!.exp - payload!.iat).toBeLessThanOrEqual(60 * 60 + 1)
  })
})

describe('verifyProxyToken — error paths', () => {
  it('returns null when token has fewer than 3 parts', async () => {
    expect(await verifyProxyToken('aa.bb')).toBeNull()
    expect(await verifyProxyToken('only-one-part')).toBeNull()
  })

  it('returns null when signature is wrong', async () => {
    const token = await generateProxyToken('p', 'w')
    const [h, p] = token.split('.')
    const bad = `${h}.${p}.AAAA`
    expect(await verifyProxyToken(bad)).toBeNull()
  })

  it('returns null when payload type mismatches', async () => {
    // Generate a token, then tamper with payload to be a non ai-proxy type.
    const token = await generateProxyToken('p', 'w')
    const [h, p, s] = token.split('.')
    const decoded = JSON.parse(
      Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(),
    )
    decoded.type = 'something-else'
    const reencoded = Buffer.from(JSON.stringify(decoded)).toString('base64url')
    const tampered = `${h}.${reencoded}.${s}`
    expect(await verifyProxyToken(tampered)).toBeNull()
  })

  it('returns null when token is expired', async () => {
    const past = -1000
    const token = await generateProxyToken('p', 'w', undefined, past)
    expect(await verifyProxyToken(token)).toBeNull()
  })

  it('accepts the 7-day runtime pod lifetime', async () => {
    const token = await generateProxyToken('p', 'w', 'u', 7 * 24 * 60 * 60 * 1000)
    expect(await verifyProxyToken(token)).not.toBeNull()
  })

  it('rejects a token whose lifetime is longer than a week (SEC-40)', async () => {
    const token = await generateProxyToken('p', 'w', 'u', 30 * 24 * 60 * 60 * 1000)
    expect(await verifyProxyToken(token)).toBeNull()
  })

  it('rejects a correctly signed token with no issue time (SEC-40)', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const realHeader = (await generateProxyToken('p', 'w')).split('.')[0]
    expect(realHeader).toBe(header)
    const payload = Buffer.from(
      JSON.stringify({ projectId: 'p', workspaceId: 'w', type: 'ai-proxy', exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')
    const sig = createHmac('sha256', 'wave2a-test-secret').update(`${header}.${payload}`).digest('base64url')
    expect(await verifyProxyToken(`${header}.${payload}.${sig}`)).toBeNull()
  })

  it('returns null when the whole token is malformed', async () => {
    expect(await verifyProxyToken('not-a-jwt.not-base64.gibberish')).toBeNull()
  })
})

describe('extractProjectIdFromProxyToken', () => {
  it('extracts projectId without verifying the signature', async () => {
    const token = await generateProxyToken('hello-pid', 'wsid')
    expect(extractProjectIdFromProxyToken(token)).toBe('hello-pid')
  })

  it('returns null for a non-jwt string', () => {
    expect(extractProjectIdFromProxyToken('xyz')).toBeNull()
    expect(extractProjectIdFromProxyToken('one.two')).toBeNull()
  })

  it('returns null when payload JSON is corrupt', () => {
    expect(extractProjectIdFromProxyToken('a.NOTBASE64@@.c')).toBeNull()
  })

  it('returns null when projectId is missing from payload', () => {
    const fakePayload = Buffer.from(JSON.stringify({ workspaceId: 'w' })).toString('base64url')
    expect(extractProjectIdFromProxyToken(`a.${fakePayload}.c`)).toBeNull()
  })
})

describe('getProxySecret fallback behaviour', () => {
  it('falls back to a dev secret when no env var is set (non-production)', async () => {
    const original = process.env.AI_PROXY_SECRET
    delete process.env.AI_PROXY_SECRET
    delete process.env.BETTER_AUTH_SECRET
    delete process.env.PREVIEW_TOKEN_SECRET
    process.env.NODE_ENV = 'development'
    // Generation succeeds because dev fallback is allowed.
    const token = await generateProxyToken('p', 'w')
    // Restore secret so the verify below uses the same key — otherwise it
    // would return null due to fallback secret being constant.
    expect(typeof token).toBe('string')
    process.env.AI_PROXY_SECRET = original
  })

  it('throws in production when no secret is configured', async () => {
    const aps = process.env.AI_PROXY_SECRET
    const bas = process.env.BETTER_AUTH_SECRET
    const pts = process.env.PREVIEW_TOKEN_SECRET
    delete process.env.AI_PROXY_SECRET
    delete process.env.BETTER_AUTH_SECRET
    delete process.env.PREVIEW_TOKEN_SECRET
    process.env.NODE_ENV = 'production'
    try {
      await expect(generateProxyToken('p', 'w')).rejects.toThrow(/FATAL/)
    } finally {
      process.env.AI_PROXY_SECRET = aps
      process.env.BETTER_AUTH_SECRET = bas
      process.env.PREVIEW_TOKEN_SECRET = pts
    }
  })
})

/** A JWT signed the way every proxy token was signed before server tokens got their own key. */
function signWithProxySecret(payload: Record<string, unknown>, header = { alg: 'HS256', typ: 'JWT' }): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const input = `${enc(header)}.${enc(payload)}`
  const sig = createHmac('sha256', process.env.AI_PROXY_SECRET!).update(input).digest('base64url')
  return `${input}.${sig}`
}

function claims(projectId: string, workspaceId: string, lifetimeSec = 3600): Record<string, unknown> {
  const iat = Math.floor(Date.now() / 1000)
  return { projectId, workspaceId, type: 'ai-proxy', iat, exp: iat + lifetimeSec }
}

describe('server (system) tokens', () => {
  afterEach(() => {
    delete process.env.AI_PROXY_SYSTEM_SECRET
  })

  it('round-trips a server token minted by generateProxyToken', async () => {
    const token = await generateProxyToken('system', 'system', undefined, 60 * 60 * 1000)
    const payload = await verifyProxyToken(token)
    expect(payload?.projectId).toBe('system')
    expect(payload?.workspaceId).toBe('system')
  })

  it('refuses a server token signed with the plain proxy secret (every token minted before this change)', async () => {
    expect(await verifyProxyToken(signWithProxySecret(claims('system', 'system')))).toBeNull()
  })

  it('refuses a token that names the system sentinel in only one field', async () => {
    expect(await verifyProxyToken(signWithProxySecret(claims('system', 'w1')))).toBeNull()
    expect(await verifyProxyToken(signWithProxySecret(claims('p1', 'system')))).toBeNull()
  })

  it('still accepts project tokens signed with the proxy secret, so pod tokens keep working', async () => {
    const payload = await verifyProxyToken(signWithProxySecret(claims('p1', 'w1', 7 * 24 * 3600)))
    expect(payload?.projectId).toBe('p1')
  })

  it('refuses a server token that lives longer than the limit, even when correctly signed', async () => {
    const token = await generateProxyToken('system', 'system', undefined, 7 * 24 * 60 * 60 * 1000)
    expect(await verifyProxyToken(token)).toBeNull()
    const atLimit = await generateProxyToken('system', 'system', undefined, MAX_SYSTEM_TOKEN_LIFETIME_SEC * 1000)
    expect(await verifyProxyToken(atLimit)).not.toBeNull()
  })

  it('rotating AI_PROXY_SYSTEM_SECRET revokes server tokens and leaves project tokens alone', async () => {
    process.env.AI_PROXY_SYSTEM_SECRET = 'system-key-a'
    const server = await generateProxyToken('system', 'system', undefined, 60 * 60 * 1000)
    const project = await generateProxyToken('p1', 'w1')
    expect(await verifyProxyToken(server)).not.toBeNull()
    process.env.AI_PROXY_SYSTEM_SECRET = 'system-key-b'
    expect(await verifyProxyToken(server)).toBeNull()
    expect(await verifyProxyToken(project)).not.toBeNull()
  })
})

describe('verifyProxyToken — header', () => {
  it('refuses a correctly signed token whose header is not the proxy header', async () => {
    expect(await verifyProxyToken(signWithProxySecret(claims('p1', 'w1'), { alg: 'none', typ: 'JWT' } as any))).toBeNull()
    const kindPrefixed = signWithProxySecret(claims('p1', 'w1')).split('.')
    const input = `requester-ticket.${kindPrefixed[1]}`
    const sig = createHmac('sha256', process.env.AI_PROXY_SECRET!).update(input).digest('base64url')
    expect(await verifyProxyToken(`${input}.${sig}`)).toBeNull()
  })
})
