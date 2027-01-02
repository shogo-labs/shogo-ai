// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import { deleteE2eTestUsers, e2eOnlyWorkspaceIds, e2eTestEmailWhere, isE2eTestEmail } from '../e2e-test-accounts'

const NOOP = { log: () => {}, warn: () => {} }

function fakeDb(seed: {
  users: Array<{ id: string; email: string }>
  members: Array<{ userId: string; workspaceId: string }>
  projects: Array<{ id: string; workspaceId: string }>
  failWorkspace?: string
}) {
  const users = new Map(seed.users.map((u) => [u.id, u]))
  let members = [...seed.members]
  let projects = [...seed.projects]
  const workspaces = new Set(seed.members.map((m) => m.workspaceId))
  const db = {
    user: {
      findMany: async ({ where }: any) => [...users.values()].filter((u) => where.id.in.includes(u.id)),
      delete: async ({ where }: any) => {
        users.delete(where.id)
        members = members.filter((m) => m.userId !== where.id)
      },
    },
    member: {
      findMany: async ({ where, select }: any) => {
        const rows = members.filter((m) =>
          where.userId ? where.userId.in.includes(m.userId) : where.workspaceId.in.includes(m.workspaceId),
        )
        return rows.map((m) =>
          select.user ? { workspaceId: m.workspaceId, user: { email: users.get(m.userId)?.email } } : { workspaceId: m.workspaceId },
        )
      },
    },
    project: {
      findMany: async ({ where }: any) => projects.filter((p) => p.workspaceId === where.workspaceId).map(({ id }) => ({ id })),
    },
    workspace: {
      delete: async ({ where }: any) => {
        if (where.id === seed.failWorkspace) throw new Error('fk violation')
        workspaces.delete(where.id)
        members = members.filter((m) => m.workspaceId !== where.id)
        projects = projects.filter((p) => p.workspaceId !== where.id)
      },
    },
  }
  return { db: db as any, users, workspaces, projects: () => projects }
}

describe('isE2eTestEmail', () => {
  test('matches only the e2e signup shape', () => {
    expect(isE2eTestEmail('e2e-durability-1792@mailnull.com')).toBe(true)
    expect(isE2eTestEmail('E2E-Gating-1@MailNull.com')).toBe(true)
    expect(isE2eTestEmail('someone@mailnull.com')).toBe(false)
    expect(isE2eTestEmail('e2e-x@gmail.com')).toBe(false)
    expect(isE2eTestEmail('notice-e2e-x@mailnull.com')).toBe(false)
    expect(isE2eTestEmail(null)).toBe(false)
  })
})

/**
 * Evaluates a Prisma string filter the way the database would: Postgres LIKE is
 * case-sensitive unless `mode: 'insensitive'`; SQLite LIKE ignores ASCII case.
 */
function filterMatches(
  email: string,
  f: { contains?: string; startsWith?: string; endsWith?: string; mode?: 'insensitive' },
  db: 'postgres' | 'sqlite',
): boolean {
  const fold = db === 'sqlite' || f.mode === 'insensitive'
  const norm = (v: string) => (fold ? v.toLowerCase() : v)
  const e = norm(email)
  if (f.contains !== undefined && !e.includes(norm(f.contains))) return false
  if (f.startsWith !== undefined && !e.startsWith(norm(f.startsWith))) return false
  if (f.endsWith !== undefined && !e.endsWith(norm(f.endsWith))) return false
  return true
}

const SAMPLE_EMAILS = [
  'e2e-analytics-1792@mailnull.com',
  'e2e-durability-1792@mailnull.com',
  'E2E-Gating-1@MailNull.com',
  'someone@mailnull.com',
  'e2e-x@gmail.com',
  'notice-e2e-x@mailnull.com',
  'e2e-x@mailnull.com.example.org',
  'dev@shogo.ai',
]

describe('e2eTestEmailWhere', () => {
  test('narrows on the e2e prefix and domain, case-insensitively on Postgres', () => {
    expect(e2eTestEmailWhere({ localMode: false })).toEqual({
      startsWith: 'e2e-',
      endsWith: '@mailnull.com',
      mode: 'insensitive',
    })
  })

  test('leaves out `mode` for SQLite, which rejects it', () => {
    expect(e2eTestEmailWhere({ localMode: true })).toEqual({ startsWith: 'e2e-', endsWith: '@mailnull.com' })
  })

  test('selects real e2e signups, which the old `contains` pre-filter never did (#2384)', () => {
    const oldFilter = { contains: 'e2e-%@mailnull.com'.replace(/%/g, '') }
    for (const email of ['e2e-analytics-1792@mailnull.com', 'e2e-durability-1792@mailnull.com']) {
      expect(filterMatches(email, oldFilter, 'postgres')).toBe(false)
      expect(filterMatches(email, e2eTestEmailWhere({ localMode: false }), 'postgres')).toBe(true)
    }
  })

  test('selects exactly what isE2eTestEmail accepts, on both databases', () => {
    for (const email of SAMPLE_EMAILS) {
      expect({ email, hit: filterMatches(email, e2eTestEmailWhere({ localMode: false }), 'postgres') }).toEqual({
        email,
        hit: isE2eTestEmail(email),
      })
      expect({ email, hit: filterMatches(email, e2eTestEmailWhere({ localMode: true }), 'sqlite') }).toEqual({
        email,
        hit: isE2eTestEmail(email),
      })
    }
  })
})

describe('e2eOnlyWorkspaceIds', () => {
  test('a workspace counts only when every member is an e2e account', async () => {
    const { db } = fakeDb({
      users: [
        { id: 'e1', email: 'e2e-a-1@mailnull.com' },
        { id: 'e2', email: 'e2e-b-2@mailnull.com' },
        { id: 'r1', email: 'dev@shogo.ai' },
      ],
      members: [
        { userId: 'e1', workspaceId: 'w-e2e' },
        { userId: 'e2', workspaceId: 'w-e2e' },
        { userId: 'e1', workspaceId: 'w-mixed' },
        { userId: 'r1', workspaceId: 'w-mixed' },
      ],
      projects: [],
    })
    expect([...(await e2eOnlyWorkspaceIds(['w-e2e', 'w-mixed', 'w-empty'], db))]).toEqual(['w-e2e'])
  })
})

describe('deleteE2eTestUsers', () => {
  test('deletes the user and its e2e-only workspaces, tearing down runtimes first', async () => {
    const f = fakeDb({
      users: [
        { id: 'e1', email: 'e2e-a-1@mailnull.com' },
        { id: 'r1', email: 'dev@shogo.ai' },
      ],
      members: [
        { userId: 'e1', workspaceId: 'w-personal' },
        { userId: 'e1', workspaceId: 'w-team' },
        { userId: 'e1', workspaceId: 'w-shared' },
        { userId: 'r1', workspaceId: 'w-shared' },
      ],
      projects: [
        { id: 'p1', workspaceId: 'w-team' },
        { id: 'p2', workspaceId: 'w-team' },
        { id: 'p-real', workspaceId: 'w-shared' },
      ],
    })
    const destroyed: string[] = []
    const out = await deleteE2eTestUsers(['e1'], {
      db: f.db,
      logger: NOOP,
      destroyRuntime: async (id) => {
        destroyed.push(id)
      },
    })
    expect(out).toEqual({ users: 1, workspaces: 2, projects: 2, failed: [] })
    expect(destroyed.sort()).toEqual(['p1', 'p2'])
    expect(f.users.has('e1')).toBe(false)
    expect(f.users.has('r1')).toBe(true)
    expect([...f.workspaces].sort()).toEqual(['w-shared'])
    expect(f.projects().map((p) => p.id)).toEqual(['p-real'])
  })

  test('never deletes a non-e2e user, even when asked by id', async () => {
    const f = fakeDb({
      users: [{ id: 'r1', email: 'dev@shogo.ai' }],
      members: [{ userId: 'r1', workspaceId: 'w1' }],
      projects: [{ id: 'p1', workspaceId: 'w1' }],
    })
    const out = await deleteE2eTestUsers(['r1'], { db: f.db, logger: NOOP, destroyRuntime: async () => {} })
    expect(out).toEqual({ users: 0, workspaces: 0, projects: 0, failed: [] })
    expect(f.users.has('r1')).toBe(true)
    expect(f.workspaces.has('w1')).toBe(true)
  })

  test('a failed runtime teardown or workspace delete is reported, not thrown', async () => {
    const f = fakeDb({
      users: [{ id: 'e1', email: 'e2e-a-1@mailnull.com' }],
      members: [
        { userId: 'e1', workspaceId: 'w-ok' },
        { userId: 'e1', workspaceId: 'w-bad' },
      ],
      projects: [{ id: 'p1', workspaceId: 'w-ok' }],
      failWorkspace: 'w-bad',
    })
    const out = await deleteE2eTestUsers(['e1'], {
      db: f.db,
      logger: NOOP,
      destroyRuntime: async () => {
        throw new Error('host unreachable')
      },
    })
    expect(out.workspaces).toBe(1)
    expect(out.users).toBe(1)
    expect(out.failed).toEqual(['workspace:w-bad'])
  })
})
