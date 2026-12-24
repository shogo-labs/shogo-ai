// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-735: a Sign in with Apple identity whose ID token has no `email` claim.
 *
 * better-auth rejects the sign-in before checking whether the account exists,
 * so the `apple` provider maps a missing email to a per-`sub` placeholder on
 * `@apple-id.invalid`. These tests pin the provider mapping and the rule that
 * a placeholder signup is never caught by the signup-trust hold (it could
 * never verify an email).
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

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
    super(body.message ?? status)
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

const wsState = { createCalls: [] as string[], teamCreateCalls: [] as string[] }

mock.module('../services/workspace.service', () => ({
  createPersonalWorkspace: async (userId: string) => {
    wsState.createCalls.push(userId)
    return { id: 'ws-1' }
  },
  createDefaultTeamWorkspace: async (userId: string) => {
    wsState.teamCreateCalls.push(userId)
    return { id: 'ws-team-1' }
  },
}))

const emailState = { welcomeCalls: 0 }

mock.module('../services/email.service', () => ({
  sendWelcomeEmail: async () => {
    emailState.welcomeCalls++
    return { success: true }
  },
  sendPasswordResetEmail: async () => ({ success: true }),
  sendEmailVerificationEmail: async () => ({ success: true }),
  sendVerificationCodeEmail: async () => ({ success: true }),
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

mock.module('../services/signup-risk.service', () => ({
  DEVICE_ID_COOKIE: 'shogo.device_id',
  readDeviceId: () => null,
  readClientIp: () => null,
  readSignupRequestInfo: () => ({}),
  assessNewSignup: async () => ({ band: 'high', decision: 'no_credit', score: 80 }),
}))

mock.module('../lib/prisma', () => ({
  prisma: {
    user: {
      count: async () => 0,
      update: async () => ({ id: 'u' }),
    },
  },
}))

await import('../auth')
if (!capturedConfig) throw new Error('betterAuth() was not captured')

const origLog = console.log
const origWarn = console.warn
const origError = console.error
let logs: string[] = []

beforeEach(() => {
  logs = []
  wsState.createCalls.length = 0
  wsState.teamCreateCalls.length = 0
  emailState.welcomeCalls = 0
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }
  console.warn = () => {}
  console.error = () => {}
})

afterEach(() => {
  console.log = origLog
  console.warn = origWarn
  console.error = origError
})

describe('apple provider mapProfileToUser', () => {
  const mapper = capturedConfig.socialProviders.apple.mapProfileToUser

  test('is configured on the apple provider', () => {
    expect(typeof mapper).toBe('function')
  })

  test('supplies a per-sub placeholder when Apple sends no email', () => {
    expect(mapper({ sub: '001234.AbCdEf', name: '' })).toEqual({
      email: '001234.abcdef@apple-id.invalid',
    })
  })

  test('leaves the profile untouched when Apple supplies an email', () => {
    expect(mapper({ sub: '001234.abcdef', email: 'x@privaterelay.appleid.com' })).toEqual({})
  })
})

describe('heldSignup for a placeholder Apple account', () => {
  test('a high-risk placeholder signup is not held behind email verification', async () => {
    await capturedConfig.databaseHooks.user.create.after(
      { id: 'u-apple', email: '001234.abcdef@apple-id.invalid', name: 'Apple Person', emailVerified: false },
      { path: '/sign-in/social' },
    )
    await new Promise((r) => setTimeout(r, 10))
    expect(emailState.welcomeCalls).toBe(1)
    expect(logs.some((l) => l.includes('deferred onboarding'))).toBe(false)
  })

  test('a high-risk real-email signup is still held', async () => {
    await capturedConfig.databaseHooks.user.create.after(
      { id: 'u-real', email: 'real@example.com', name: 'Real Person', emailVerified: false },
      { path: '/sign-up/email' },
    )
    await new Promise((r) => setTimeout(r, 10))
    expect(emailState.welcomeCalls).toBe(0)
    expect(logs.some((l) => l.includes('deferred onboarding'))).toBe(true)
  })
})
