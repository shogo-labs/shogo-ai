// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from 'bun:test'
import { userHooks } from '../generated/user.hooks'

function ctx(userId: string | undefined, role: string, body: Record<string, unknown> = {}) {
  return {
    body,
    params: {},
    query: {},
    userId,
    prisma: { user: { findUnique: async () => ({ role }) } },
  }
}

describe('PATCH /api/users/:id cannot grant privileges', () => {
  test('a user cannot make themselves super_admin', async () => {
    const result = await userHooks.beforeUpdate!('u1', { role: 'super_admin' }, ctx('u1', 'user'))
    expect(result?.ok).toBe(false)
    expect(result?.error?.code).toBe('forbidden')
  })

  test.each([
    ['adminScopes', ['ai:read']],
    ['bannedAt', null],
    ['email', 'x@example.com'],
    ['emailVerified', true],
    ['homeRegion', 'eu'],
  ])('a user cannot set %s on themselves', async (field, value) => {
    const result = await userHooks.beforeUpdate!('u1', { name: 'ok', [field]: value }, ctx('u1', 'user'))
    expect(result?.ok).toBe(false)
  })

  test('a user can still rename themselves', async () => {
    const result = await userHooks.beforeUpdate!('u1', { name: 'New name', onboardingCompleted: true }, ctx('u1', 'user'))
    expect(result?.ok).toBe(true)
  })

  test('a user cannot update someone else', async () => {
    const result = await userHooks.beforeUpdate!('u2', { name: 'x' }, ctx('u1', 'user'))
    expect(result?.ok).toBe(false)
  })

  test('a super admin can still set roles', async () => {
    const result = await userHooks.beforeUpdate!('u2', { role: 'super_admin' }, ctx('admin', 'super_admin'))
    expect(result?.ok).toBe(true)
  })
})

describe('POST /api/users is super-admin only', () => {
  test('a signed-in user cannot create users', async () => {
    const result = await userHooks.beforeCreate!({ email: 'a@b.c', role: 'super_admin' }, ctx('u1', 'user'))
    expect(result?.ok).toBe(false)
  })

  test('anonymous callers cannot create users', async () => {
    const result = await userHooks.beforeCreate!({ email: 'a@b.c' }, ctx(undefined, 'user'))
    expect(result?.ok).toBe(false)
  })

  test('a super admin can', async () => {
    const result = await userHooks.beforeCreate!({ email: 'a@b.c' }, ctx('admin', 'super_admin'))
    expect(result?.ok).toBe(true)
  })
})
