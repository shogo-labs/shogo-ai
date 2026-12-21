// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-693 QA — the session hook is the only way the ring's later logins get
 * recorded, and nothing the dev wrote touches it.
 *
 * `recordAccountNetworkSighting` is unit-tested (AC10). What is not is that
 * `auth.ts` actually calls it on every sign-in: the Belarus ring signed each
 * account up from its own VPS and only *then* logged all of them in from
 * 37.215.33.97 / 172.236.195.172. If `databaseHooks.session.create.after` is
 * never wired — or throws — the linked-identity check sees nothing after
 * signup and AC1 silently degrades to the old signup-only rule.
 *
 * Same harness as `auth-hooks.test.ts`: `better-auth` is mocked so the config
 * object is captured, prisma is an in-memory double, and the hook is invoked
 * exactly as better-auth would invoke it.
 *
 * Run: bun test ./src/__tests__/qa-sho693-session-sighting.acceptance.test.ts
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'

let capturedConfig: any = null

mock.module('better-auth', () => ({
  betterAuth: (cfg: any) => {
    capturedConfig = cfg
    return { _config: cfg, api: {} }
  },
}))

class FakeAPIError extends Error {
  status: string
  body: unknown
  constructor(status: string, body: { message?: string }) {
    super(body?.message ?? status)
    this.name = 'APIError'
    this.status = status
    this.body = body
  }
}

mock.module('better-auth/api', () => ({
  APIError: FakeAPIError,
  createAuthMiddleware: (handler: (ctx: any) => unknown) => handler,
}))

mock.module('better-auth/plugins', () => ({
  emailOTP: () => ({ id: 'email-otp' }),
}))

mock.module('@better-auth/expo', () => ({
  expo: () => ({ id: 'expo-plugin' }),
}))

mock.module('../services/workspace.service', () => ({
  createPersonalWorkspace: async () => ({ id: 'ws-1' }),
  createDefaultTeamWorkspace: async () => ({ id: 'ws-team-1' }),
}))

mock.module('../services/email.service', () => ({
  sendWelcomeEmail: async () => ({ success: true }),
  sendPasswordResetEmail: async () => ({ success: true }),
  sendEmailVerificationEmail: async () => ({ success: true }),
}))

mock.module('../services/affiliate.service', () => ({
  resolveAttributionForUser: async () => {},
}))

mock.module('../services/project-auth-config.service', () => ({
  evaluateAllowlist: async () => ({ allowed: true }),
  recordSignIn: async () => {},
}))

mock.module('../services/signup-credit.service', () => ({
  applyInitialSignupCredit: async () => {},
}))

// ---------------------------------------------------------------------------
// In-memory prisma double: only what the session hook touches.
// ---------------------------------------------------------------------------

type Row = Record<string, any>
const sightings: Row[] = []
/** Every row the hook tried to write, whether or not it was allowed to land. */
const attempts: Row[] = []
let failNextWrite = false

mock.module('../lib/prisma', () => ({
  prisma: {
    accountNetworkSighting: {
      findFirst: async ({ where }: any) =>
        sightings.find(
          (row) =>
            row.userId === where.userId &&
            (row.ipPrefix ?? null) === (where.ipPrefix ?? null) &&
            (row.deviceId ?? null) === (where.deviceId ?? null),
        ) ?? null,
      create: async ({ data }: any) => {
        attempts.push({ op: 'create', data })
        if (failNextWrite) throw new Error('db blip')
        const row = { id: `sight_${sightings.length + 1}`, ...data }
        sightings.push(row)
        return row
      },
      update: async ({ where, data }: any) => {
        attempts.push({ op: 'update', where, data })
        if (failNextWrite) throw new Error('db blip')
        const row = sightings.find((r) => r.id === where.id)
        if (row) Object.assign(row, data)
        return row
      },
    },
    user: {
      count: async () => 0,
      update: async () => ({ id: 'u', role: 'user' }),
      findMany: async () => [],
      findUnique: async () => null,
    },
    signupRiskAssessment: {
      count: async () => 0,
      findMany: async () => [],
      findFirst: async () => null,
      upsert: async (args: any) => args.create,
    },
    $transaction: async (ops: any[]) => Promise.all(ops),
  },
}))

const { auth } = await import('../auth')
if (!capturedConfig) throw new Error('betterAuth() was not captured')

const sessionAfter = capturedConfig.databaseHooks?.session?.create?.after
if (typeof sessionAfter !== 'function') {
  throw new Error('auth.ts has no databaseHooks.session.create.after — the sighting write is gone')
}

/** Headers as better-auth hands them over: a Fetch `Headers` on `ctx.headers`. */
function ctxWith(headers: Record<string, string>) {
  return { headers: new Headers(headers) }
}

beforeEach(() => {
  sightings.length = 0
  attempts.length = 0
  failNextWrite = false
})

describe('SHO-693: a sign-in records the network it came from (AC1, AC10)', () => {
  test('session.create.after stores the address prefix and the device id', async () => {
    await sessionAfter(
      { userId: 'u-ring-2' },
      ctxWith({ 'x-forwarded-for': '37.215.33.97', 'x-shogo-device-id': 'iphone_shared_0099' }),
    )

    expect(sightings).toHaveLength(1)
    expect(sightings[0]).toMatchObject({
      userId: 'u-ring-2',
      ip: '37.215.33.97',
      ipPrefix: '37.215.33.97',
      deviceId: 'iphone_shared_0099',
      source: 'session',
      hosting: false,
    })
  })

  test('`ctx.request.headers` works too (better-auth passes either shape)', async () => {
    await sessionAfter(
      { userId: 'u-ring-3' },
      { request: { headers: new Headers({ 'cf-connecting-ip': '172.236.195.172' }) } },
    )

    expect(sightings).toHaveLength(1)
    expect(sightings[0]).toMatchObject({
      userId: 'u-ring-3',
      ipPrefix: '172.236.195.172',
      source: 'session',
    })
  })

  test('a repeat sign-in from the same network moves lastSeenAt, not a second row', async () => {
    const ctx = ctxWith({ 'x-forwarded-for': '37.215.33.97', 'x-shogo-device-id': 'iphone_shared_0099' })
    await sessionAfter({ userId: 'u-ring-2' }, ctx)
    await sessionAfter({ userId: 'u-ring-2' }, ctx)

    expect(sightings).toHaveLength(1)
    expect(attempts.map((a) => a.op)).toEqual(['create', 'update'])
  })

  test('a failed write never breaks sign-in (AC10)', async () => {
    failNextWrite = true
    await expect(
      sessionAfter({ userId: 'u-ring-2' }, ctxWith({ 'x-forwarded-for': '37.215.33.97' })),
    ).resolves.toBeUndefined()
    expect(attempts).toHaveLength(1)
    expect(sightings).toHaveLength(0)
  })

  test('a session with no network headers writes nothing', async () => {
    await sessionAfter({ userId: 'u-ring-2' }, ctxWith({}))
    expect(attempts).toHaveLength(0)
  })

  test('a session without a userId writes nothing', async () => {
    await sessionAfter(null, ctxWith({ 'x-forwarded-for': '37.215.33.97' }))
    expect(attempts).toHaveLength(0)
  })
})
