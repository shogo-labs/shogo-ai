// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The abuse check's "free account" rule (SHO-693 §C, acceptance criterion 7).
 *
 * A trialing subscription, and a `past_due` one that never converted, are free
 * accounts: nothing was ever charged. Skipping them was how the Nov 2026 ring
 * kept nine trial accounts out of the daily check.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'

type Row = Record<string, any>

/** Every subscription in the fake DB, with the workspaces each user is in. */
let subscriptions: Row[] = []
let memberships: Row[] = []

const prismaDouble = {
  subscription: {
    findFirst: async ({ where }: { where: Row }) => {
      const memberIds = new Set(
        memberships
          .filter((m) => where?.workspace?.members?.some?.userId === m.userId)
          .map((m) => m.workspaceId),
      )
      return (
        subscriptions.find(
          (s) =>
            (!where.workspaceId || s.workspaceId === where.workspaceId) &&
            (memberIds.size > 0
              ? memberIds.has(s.workspaceId)
              : where?.workspace?.members?.some?.userId == null) &&
            (!where.status?.in || where.status.in.includes(s.status)) &&
            (where.firstPaidAt?.not !== undefined
              ? where.firstPaidAt.not === null
                ? s.firstPaidAt != null
                : s.firstPaidAt !== where.firstPaidAt.not && s.firstPaidAt != null
              : true),
        ) ?? null
      )
    },
  },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaDouble }))

const { hasPayingSubscription, PAYING_SUBSCRIPTION_SQL } = await import('../abuse/candidates')

beforeEach(() => {
  subscriptions = []
  memberships = []
})

function seed(status: string, firstPaidAt: Date | null) {
  subscriptions.push({ workspaceId: 'ws-1', status, firstPaidAt })
  memberships.push({ workspaceId: 'ws-1', userId: 'u-1' })
}

describe('hasPayingSubscription (AC7)', () => {
  test('a trialing account that has never paid is a free account', async () => {
    seed('trialing', null)
    expect(await hasPayingSubscription(prismaDouble, 'u-1')).toBe(false)
  })

  test('a past_due account whose trial never converted is a free account', async () => {
    seed('past_due', null)
    expect(await hasPayingSubscription(prismaDouble, 'u-1')).toBe(false)
  })

  test('an active subscription the card has paid for is paying', async () => {
    seed('active', new Date())
    expect(await hasPayingSubscription(prismaDouble, 'u-1')).toBe(true)
  })

  test('a past_due account that has paid before is paying (flag-only)', async () => {
    seed('past_due', new Date())
    expect(await hasPayingSubscription(prismaDouble, 'u-1')).toBe(true)
  })

  test('a user with no subscription at all is free', async () => {
    expect(await hasPayingSubscription(prismaDouble, 'nobody')).toBe(false)
  })
})

describe('the candidate SQL uses the same rule (AC7)', () => {
  test('the paying predicate requires firstPaidAt and never matches trialing', () => {
    const text = `${PAYING_SUBSCRIPTION_SQL.sql} ${(PAYING_SUBSCRIPTION_SQL.values as unknown[]).join(' ')}`
    expect(text).toContain('"firstPaidAt" IS NOT NULL')
    expect(text).toContain('status IN')
    expect(text).toContain('active')
    expect(text).toContain('past_due')
    expect(text).not.toContain('trialing')
  })
})
