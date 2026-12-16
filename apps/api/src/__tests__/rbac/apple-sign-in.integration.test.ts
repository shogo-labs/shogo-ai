// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-735: Sign in with Apple when the identity token carries no `email` claim.
 *
 * Drives the real `auth` instance (`/api/auth/sign-in/social`, idToken branch)
 * against a throwaway Postgres database, as in the `rbac-postgres` CI job —
 * which is why this file lives in `rbac/`: that job sets CHANNELS_TEST_PG_URL
 * and runs every `src/__tests__/rbac/*.test.ts`. Without Postgres the suite
 * skips (local mode has no Apple provider).
 *
 * Apple is never called: the JWKS endpoint is stubbed with a locally generated
 * RS256 key and ID tokens are signed with it.
 *
 *   CHANNELS_TEST_PG_URL=postgresql://shogo:shogo@127.0.0.1:5432/shogo \
 *     bun --no-env-file test src/__tests__/rbac/apple-sign-in.integration.test.ts
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { setupChannelsTestDb } from '../helpers/channels-test-db'

const pgUrl = process.env.CHANNELS_TEST_PG_URL
const AUDIENCE = process.env.APPLE_APP_BUNDLE_ID || 'ai.shogo.app'

const suffix = randomBytes(4).toString('hex')
const createdUserIds: string[] = []
let db: any = null
let signInWithAppleToken: ((opts: {
  token?: string
  sub?: string
  email?: string
  nonce?: string
  name?: { firstName?: string; lastName?: string }
}) => Promise<{ status: number; body: any }>) | null = null

if (pgUrl) {
  // Registered before setupChannelsTestDb so it runs before that helper's
  // afterAll drops the throwaway database: the open pools must be closed
  // first, or the DROP lands as an unhandled "terminating connection" error.
  let teardown: (() => Promise<void>) | null = null
  afterAll(async () => {
    await teardown?.()
  })

  setupChannelsTestDb()
  const { auth } = await import('../../auth')
  const { prisma } = await import('../../lib/prisma')
  db = prisma

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = `test-kid-${suffix}`
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid, alg: 'RS256', use: 'sig' }

  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, _init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input)
    if (url.startsWith('https://appleid.apple.com/auth/keys')) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as any

  const mintIdToken = (payload: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url')
    const body = Buffer.from(
      JSON.stringify({
        iss: 'https://appleid.apple.com',
        aud: AUDIENCE,
        iat: now,
        exp: now + 600,
        ...payload,
      }),
    ).toString('base64url')
    const signature = createSign('RSA-SHA256').update(`${header}.${body}`).sign(privateKey).toString('base64url')
    return `${header}.${body}.${signature}`
  }

  signInWithAppleToken = async ({ token, sub, email, nonce, name }) => {
    const usedNonce = nonce ?? randomBytes(8).toString('hex')
    const idToken = token ?? mintIdToken({
      sub,
      nonce: usedNonce,
      ...(email ? { email, email_verified: 'true' } : {}),
    })
    const res = await auth.handler(
      new Request('http://localhost:3000/api/auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          provider: 'apple',
          idToken: {
            token: idToken,
            nonce: usedNonce,
            ...(name ? { user: { name } } : {}),
          },
        }),
      }),
    )
    const body = await res.json().catch(() => ({}))
    return { status: res.status, body }
  }

  teardown = async () => {
    globalThis.fetch = realFetch
    try {
      if (createdUserIds.length) {
        await db.session.deleteMany({ where: { userId: { in: createdUserIds } } })
        await db.account.deleteMany({ where: { userId: { in: createdUserIds } } })
        await db.member.deleteMany({ where: { userId: { in: createdUserIds } } })
        await db.user.deleteMany({ where: { id: { in: createdUserIds } } })
      }
    } catch {
      // The throwaway database is dropped by setupChannelsTestDb either way.
    }
    const authPool = (auth as any).options?.database
    if (authPool && typeof authPool.end === 'function') await authPool.end()
    await db?.$disconnect?.()
  }
}

const describeWithPg = pgUrl ? describe : describe.skip

const placeholderFor = (sub: string) => `${sub.toLowerCase().replace(/[^a-z0-9.]/g, '')}@apple-id.invalid`

describeWithPg('Sign in with Apple — ID token without an email claim', () => {
  test('a new Apple ID gets an account and a personal + team workspace (AC1)', async () => {
    const sub = `001.${suffix}.a1`
    const res = await signInWithAppleToken!({ sub })
    expect(res.status).toBe(200)
    expect(typeof res.body.token).toBe('string')
    expect(res.body.user?.email).toBe(placeholderFor(sub))
    expect(res.body.user?.name).toBe('')

    const user = await db.user.findUnique({ where: { id: res.body.user.id } })
    createdUserIds.push(user.id)
    expect(user.email).toBe(placeholderFor(sub))
    expect(user.emailVerified).toBe(false)

    const accounts = await db.account.findMany({ where: { userId: user.id } })
    expect(accounts).toHaveLength(1)
    expect(accounts[0].providerId).toBe('apple')
    expect(accounts[0].accountId).toBe(sub)

    const members = await db.member.findMany({ where: { userId: user.id }, include: { workspace: true } })
    const kinds = members.map((m: any) => m.workspace?.kind).sort()
    expect(kinds).toEqual(['personal', 'team'])
  })

  test('the same Apple ID signs into the same user on a later sign-in (AC2)', async () => {
    const sub = `001.${suffix}.a2`
    const first = await signInWithAppleToken!({ sub })
    expect(first.status).toBe(200)
    createdUserIds.push(first.body.user.id)

    const second = await signInWithAppleToken!({ sub })
    expect(second.status).toBe(200)
    expect(second.body.user.id).toBe(first.body.user.id)

    const users = await db.user.findMany({ where: { email: placeholderFor(sub) } })
    expect(users).toHaveLength(1)
    const accounts = await db.account.findMany({ where: { providerId: 'apple', accountId: sub } })
    expect(accounts).toHaveLength(1)
  })

  test('a returning Apple ID with a real email keeps that email (AC3)', async () => {
    const sub = `001.${suffix}.a3`
    const realEmail = `apple-real-${suffix}@example.com`
    const existing = await db.user.create({
      data: { email: realEmail, name: 'Existing Apple Person', emailVerified: true },
    })
    createdUserIds.push(existing.id)
    await db.account.create({
      data: { userId: existing.id, providerId: 'apple', accountId: sub },
    })

    const res = await signInWithAppleToken!({ sub })
    expect(res.status).toBe(200)
    expect(res.body.user.id).toBe(existing.id)
    const after = await db.user.findUnique({ where: { id: existing.id } })
    expect(after.email).toBe(realEmail)
  })

  test('a token with an email still creates the user with that email (AC4)', async () => {
    const sub = `001.${suffix}.a4`
    const email = `apple-with-email-${suffix}@example.com`
    const res = await signInWithAppleToken!({ sub, email })
    expect(res.status).toBe(200)
    expect(res.body.user.email).toBe(email)
    createdUserIds.push(res.body.user.id)

    const user = await db.user.findUnique({ where: { id: res.body.user.id } })
    expect(user.email).toBe(email)
  })

  test('an Apple email matching an existing verified user links to that user (AC4)', async () => {
    const sub = `001.${suffix}.a5`
    const email = `apple-link-${suffix}@example.com`
    const existing = await db.user.create({
      data: { email, name: 'Link Target', emailVerified: true },
    })
    createdUserIds.push(existing.id)

    const res = await signInWithAppleToken!({ sub, email })
    expect(res.status).toBe(200)
    expect(res.body.user.id).toBe(existing.id)

    const linked = await db.account.findMany({ where: { userId: existing.id, providerId: 'apple' } })
    expect(linked).toHaveLength(1)
    expect(linked[0].accountId).toBe(sub)
  })

  test('the app can send Apple\'s name with the token (AC6)', async () => {
    const sub = `001.${suffix}.a6`
    const res = await signInWithAppleToken!({
      sub,
      name: { firstName: 'Ada', lastName: 'Lovelace' },
    })
    expect(res.status).toBe(200)
    expect(res.body.user.name).toBe('Ada Lovelace')
    createdUserIds.push(res.body.user.id)

    const user = await db.user.findUnique({ where: { id: res.body.user.id } })
    expect(user.name).toBe('Ada Lovelace')
  })
})
