// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-756 QA acceptance — what a paired desktop may put into the cloud copy.
 *
 * Drives the real `applyBatch` over an in-memory Prisma-shaped gateway (the
 * cloud schema needs Postgres, which this suite does not).
 *
 *   AC1  a synced `User` becomes an ordinary account, whatever the device sent
 *   AC2  an existing cloud `User` is never overwritten (regression)
 *   AC4  another account's Personal is refused; a Personal whose owner is a
 *        device account row (`<id>@machines.shogo.invalid`) — the legacy shape,
 *        even with the device's account an `owner` member — is skipped, never
 *        written (data repair on the card)
 *   AC5  a new `Workspace` cannot claim another account or a parent it does not host
 *   AC6  a row naming two workspaces is refused; a hosted workspace's `Member` still applies
 *   AC7  cloud-owned columns do not move; a trigger belongs to the device account
 *
 * `bun --no-env-file --conditions=development test src/__tests__/qa-sho756-sync-ingest-trust.acceptance.test.ts`
 */
delete process.env.SHOGO_LOCAL_MODE

import { describe, expect, test } from 'bun:test'
import { applyBatch } from '../lib/machine-sync/ingest'

type Row = Record<string, unknown>

const INSTANCE = 'inst-1'
const OWNER = 'cloud-user-1'

function matches(row: Row, where: any): boolean {
  if (!where) return true
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(cond as any[]).some((clause) => matches(row, clause))) return false
      continue
    }
    if (key === 'AND') {
      if (!(cond as any[]).every((clause) => matches(row, clause))) return false
      continue
    }
    const value = row[key] ?? null
    if (cond === null) {
      if (value !== null) return false
      continue
    }
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as any
      if (c.in && !c.in.includes(value)) return false
      if (c.not !== undefined && c.not !== null && value === c.not) return false
      if (c.not === null && value === null) return false
      if (c.gt !== undefined && !((value as any) > c.gt)) return false
      if (c.equals !== undefined && value !== c.equals) return false
      continue
    }
    if (value !== cond) return false
  }
  return true
}

/** The cloud, as much of it as `applyBatch` touches. Rolls back on a throw. */
function fakeCloud(seed: Record<string, Row[]> = {}) {
  const tables = new Map<string, Map<string, Row>>()
  for (const [model, rows] of Object.entries(seed)) {
    tables.set(model, new Map(rows.map((row) => [String(row.id), { ...row }])))
  }
  const created: Array<{ model: string; data: Row }> = []
  const state: Row = {
    instanceId: INSTANCE,
    epoch: 'epoch-1',
    cursor: 0,
    enabled: true,
    lastIngestAt: new Date(),
  }
  const snapshot = () => {
    const copy = new Map<string, Map<string, Row>>()
    for (const [model, table] of tables) copy.set(model, new Map([...table].map(([id, row]) => [id, { ...row }])))
    return copy
  }
  const restore = (copy: Map<string, Map<string, Row>>) => {
    tables.clear()
    for (const [model, table] of copy) tables.set(model, table)
  }

  const table = (model: string) => {
    let found = tables.get(model)
    if (!found) {
      found = new Map()
      tables.set(model, found)
    }
    return found
  }

  const delegate = (model: string) => {
    const rows = table(model)
    return {
      findUnique: async ({ where }: any) => rows.get(where.id) ?? null,
      findFirst: async ({ where }: any) => [...rows.values()].find((row) => matches(row, where)) ?? null,
      findMany: async ({ where, orderBy, take }: any) => {
        let out = [...rows.values()].filter((row) => matches(row, where))
        if (orderBy?.id === 'asc') out = out.sort((a, b) => String(a.id).localeCompare(String(b.id)))
        if (typeof take === 'number') out = out.slice(0, take)
        return out
      },
      create: async ({ data }: any) => {
        created.push({ model, data: { ...data } })
        const row = { ...data }
        if (row.id === undefined) row.id = `${model}-${rows.size + 1}`
        rows.set(String(row.id), row)
        return row
      },
      upsert: async ({ where, create, update }: any) => {
        const existing = rows.get(where.id)
        const next = existing ? { ...existing, ...update } : { ...create }
        rows.set(String(where.id), next)
        return next
      },
      update: async ({ where, data }: any) => {
        const next = { ...(rows.get(where.id) ?? { id: where.id }), ...data }
        rows.set(String(where.id), next)
        return next
      },
      deleteMany: async ({ where }: any) => {
        let count = 0
        for (const [id, row] of [...rows]) {
          if (matches(row, where)) {
            rows.delete(id)
            count++
          }
        }
        return { count }
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0
        for (const [id, row] of [...rows]) {
          if (matches(row, where)) {
            rows.set(id, { ...row, ...data })
            count++
          }
        }
        return { count }
      },
    }
  }

  const db: any = new Proxy(
    {
      $transaction: async (fn: any) => {
        const before = snapshot()
        try {
          return await fn(db)
        } catch (err) {
          restore(before)
          throw err
        }
      },
    },
    {
      get(target, prop: string) {
        if (prop in target) return (target as any)[prop]
        if (prop === 'machineSyncState') {
          return {
            findUnique: async ({ where }: any) => (where.instanceId === state.instanceId ? { ...state } : null),
            upsert: async ({ create, update }: any) => {
              Object.assign(state, state.upserted ? update : { ...create, upserted: true })
              return { ...state }
            },
          }
        }
        return delegate(prop)
      },
    },
  )

  return {
    db,
    created,
    rows: (model: string) => table(model),
    ctx: { prisma: db, instanceId: INSTANCE, ownerUserId: OWNER, homeRegion: 'us-ashburn-1' },
  }
}

describe('SHO-756 — what a desktop push may write into the cloud copy', () => {
  test('AC1 · a synced User becomes an ordinary account, whatever the device sent', async () => {
    const cloud = fakeCloud()
    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'User',
          rows: [
            {
              id: 'u1',
              name: 'Mac User',
              image: 'https://example.test/me.png',
              role: 'super_admin',
              adminScopes: ['analytics:read', 'billing:write'],
              emailVerified: true,
              bannedAt: null,
              banReason: 'spam',
              bannedByUserId: 'someone',
              homeRegion: 'eu-frankfurt-1',
              lifecycleEmailOptOutAt: new Date(),
              onboardingCompleted: true,
            },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 1 })
    const user = cloud.rows('user').get('u1')!
    expect(user).toMatchObject({
      id: 'u1',
      name: 'Mac User',
      image: 'https://example.test/me.png',
      email: 'u1@machines.shogo.invalid',
      role: 'user',
      adminScopes: [],
      emailVerified: false,
      bannedAt: null,
      banReason: null,
      bannedByUserId: null,
    })
    for (const field of ['homeRegion', 'lifecycleEmailOptOutAt', 'onboardingCompleted']) {
      expect(user[field] ?? null).toBeNull()
    }
    // Nothing beyond the allow-list and the constant rewrites reaches `create`,
    // so a privileged column the schema grows later is dropped by default.
    const data = cloud.created.find((entry) => entry.model === 'user')!.data
    expect(Object.keys(data).sort()).toEqual(
      [
        'adminScopes',
        'banReason',
        'bannedAt',
        'bannedByUserId',
        'email',
        'emailVerified',
        'id',
        'image',
        'name',
        'role',
      ].sort(),
    )
  })

  test('AC2 · an existing cloud User is never overwritten from a device', async () => {
    const cloud = fakeCloud({
      user: [{ id: 'u1', name: 'Cloud Name', role: 'user', adminScopes: [] }],
    })
    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [{ model: 'User', rows: [{ id: 'u1', name: 'Device Name', role: 'super_admin', adminScopes: ['x'] }] }],
    })

    expect(result).toMatchObject({ ok: true, applied: 0 })
    expect(cloud.rows('user').get('u1')).toMatchObject({ name: 'Cloud Name', role: 'user', adminScopes: [] })
  })

  test("AC4 · another account's Personal is refused and writes nothing", async () => {
    const cloud = fakeCloud({
      user: [{ id: 'someone-else', email: 'someone@example.com', role: 'user' }],
      workspace: [
        { id: 'personal-other', kind: 'personal', personalOwnerId: 'someone-else', slug: 'their-personal' },
      ],
    })
    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [{ id: 'personal-other', name: 'Mine now', slug: 'mine', kind: 'personal', personalOwnerId: 'someone-else' }],
        },
        { model: 'Project', rows: [{ id: 'p1', name: 'P', workspaceId: 'personal-other' }] },
      ],
    })

    expect('code' in result && result.code).toBe('workspace_ownership')
    expect([...cloud.rows('member').values()]).toEqual([])
    expect(cloud.rows('project').get('p1')).toBeUndefined()
    expect(cloud.rows('workspace').get('personal-other')).toEqual({
      id: 'personal-other',
      kind: 'personal',
      personalOwnerId: 'someone-else',
      slug: 'their-personal',
    })
  })

  test('AC4 · a Personal held by a device account row is skipped, not refused, and writes nothing', async () => {
    // The legacy shape (9 rows in production): `personalOwnerId` is a
    // `<id>@machines.shogo.invalid` account and the real person is an `owner`
    // member. Neither the machine address nor the owner Member row proves the
    // Personal is this account's — the defect that created them also created
    // that Member row — so the row is never written. It is skipped rather than
    // refused: a 409 would park the machine's whole queue (see the card), and a
    // one-off data repair hands the Personal to the real account.
    const cloud = fakeCloud({
      user: [{ id: 'machine-u1', email: 'machine-u1@machines.shogo.invalid', role: 'user' }],
      workspace: [
        { id: 'ws-legacy', kind: 'personal', personalOwnerId: 'machine-u1', slug: 'personal' },
      ],
      member: [
        { id: 'm-legacy', workspaceId: 'ws-legacy', userId: OWNER, projectId: null, role: 'owner', isBillingAdmin: false },
      ],
    })
    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            { id: 'ws-legacy', name: 'Personal', slug: 'personal', kind: 'personal', personalOwnerId: 'machine-u1' },
          ],
        },
        { model: 'Project', rows: [{ id: 'p-legacy', name: 'P', workspaceId: 'ws-legacy' }] },
        {
          model: 'Member',
          rows: [{ id: 'm-push', workspaceId: 'ws-legacy', userId: OWNER, projectId: null, role: 'owner' }],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 0, skipped: 3 })
    expect(cloud.rows('workspace').get('ws-legacy')).toEqual({
      id: 'ws-legacy',
      kind: 'personal',
      personalOwnerId: 'machine-u1',
      slug: 'personal',
    })
    expect(cloud.rows('project').get('p-legacy')).toBeUndefined()
    expect([...cloud.rows('member').values()]).toHaveLength(1)
  })

  test('AC4 · a legacy Personal the machine hosts keeps its identity and gains no owner row', async () => {
    const cloud = fakeCloud({
      user: [{ id: 'machine-u1', email: 'machine-u1@machines.shogo.invalid', role: 'user' }],
      workspace: [
        { id: 'ws-legacy', kind: 'personal', personalOwnerId: 'machine-u1', slug: 'personal', hostInstanceId: INSTANCE },
      ],
    })
    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            { id: 'ws-legacy', name: 'Mine now', slug: 'mine', kind: 'personal', personalOwnerId: 'machine-u1' },
          ],
        },
        { model: 'Project', rows: [{ id: 'p-legacy', name: 'P', workspaceId: 'ws-legacy' }] },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 1, skipped: 1 })
    expect(cloud.rows('workspace').get('ws-legacy')).toEqual({
      id: 'ws-legacy',
      kind: 'personal',
      personalOwnerId: 'machine-u1',
      slug: 'personal',
      hostInstanceId: INSTANCE,
    })
    expect(cloud.rows('project').get('p-legacy')).toMatchObject({ name: 'P' })
    expect([...cloud.rows('member').values()]).toEqual([])
  })

  test('AC5 · a new Workspace cannot claim another account or a parent it does not host', async () => {
    const cloud = fakeCloud({
      workspace: [{ id: 'w-hosted', hostInstanceId: INSTANCE }],
    })
    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            { id: 'w-child', name: 'Child', slug: 'child', personalOwnerId: 'someone-else', parentWorkspaceId: 'w-hosted' },
            { id: 'w-stray', name: 'Stray', slug: 'stray', parentWorkspaceId: 'w-foreign' },
            { id: 'w-mine', name: 'Mine', slug: 'mine', personalOwnerId: OWNER },
            { id: 'w-batch-child', name: 'Batch child', slug: 'batch-child', parentWorkspaceId: 'w-batch-parent' },
            { id: 'w-batch-parent', name: 'Batch parent', slug: 'batch-parent' },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 5 })
    expect(cloud.rows('workspace').get('w-child')).toMatchObject({
      personalOwnerId: null,
      parentWorkspaceId: 'w-hosted',
    })
    expect(cloud.rows('workspace').get('w-stray')).toMatchObject({ parentWorkspaceId: null })
    expect(cloud.rows('workspace').get('w-mine')).toMatchObject({ personalOwnerId: OWNER })
    expect(cloud.rows('workspace').get('w-batch-child')).toMatchObject({ parentWorkspaceId: 'w-batch-parent' })
  })

  test('AC6 · a row naming two workspaces is refused, and a hosted workspace Member still applies', async () => {
    const cloud = fakeCloud({
      workspace: [
        { id: 'w1', hostInstanceId: INSTANCE },
        { id: 'w2', hostInstanceId: 'inst-OTHER' },
      ],
      project: [
        { id: 'p1', workspaceId: 'w1' },
        { id: 'p2', workspaceId: 'w2' },
      ],
    })

    const cross = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Member',
          rows: [{ id: 'm-cross', workspaceId: 'w1', projectId: 'p2', userId: 'u2', role: 'admin' }],
        },
      ],
    })
    expect('code' in cross && cross.code).toBe('workspace_ownership')
    expect(cloud.rows('member').get('m-cross')).toBeUndefined()

    const hosted = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 2,
      models: [
        {
          model: 'Member',
          rows: [
            { id: 'm-hosted', workspaceId: 'w1', userId: 'u2', role: 'admin', isBillingAdmin: true },
            { id: 'm-project', workspaceId: 'w1', projectId: 'p1', userId: 'u3', role: 'member' },
          ],
        },
      ],
    })
    expect(hosted).toMatchObject({ ok: true, applied: 2 })
    expect(cloud.rows('member').get('m-hosted')).toMatchObject({ role: 'admin', isBillingAdmin: true })
    expect(cloud.rows('member').get('m-project')).toMatchObject({ projectId: 'p1', role: 'member' })
  })

  test('AC7 · cloud-owned columns do not move, and a trigger belongs to the device account', async () => {
    const cloud = fakeCloud({
      workspace: [
        {
          id: 'w1',
          hostInstanceId: INSTANCE,
          diskAddonBilledThrough: new Date(1893456000000),
          instanceSize: 'medium',
          runtimeDiskGiB: 40,
        },
      ],
      project: [{ id: 'p1', workspaceId: 'w1', publishedAlwaysOn: false, workspaceDiskGiB: 10 }],
    })

    const result = await applyBatch(cloud.ctx, {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            {
              id: 'w1',
              name: 'W',
              slug: 'w',
              diskAddonBilledThrough: new Date(4070908800000),
              instanceSize: 'large',
              runtimeDiskGiB: 4000,
            },
            { id: 'w-new', name: 'New', slug: 'new', instanceSize: 'large', runtimeDiskGiB: 4000 },
          ],
        },
        {
          model: 'Project',
          rows: [
            { id: 'p1', name: 'P', workspaceId: 'w1', publishedAlwaysOn: true, workspaceDiskGiB: 4000 },
            { id: 'p-new', name: 'New', workspaceId: 'w1', publishedAlwaysOn: true, workspaceDiskGiB: 4000 },
          ],
        },
        {
          model: 'EventSubscription',
          rows: [
            { id: 'sub1', workspaceId: 'w1', name: 'S', eventType: 'chat.*', ownerUserId: 'someone-else', ownerKind: 'app' },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true })
    expect(cloud.rows('workspace').get('w1')).toMatchObject({
      instanceSize: 'medium',
      runtimeDiskGiB: 40,
    })
    expect(cloud.rows('workspace').get('w1')?.diskAddonBilledThrough).toEqual(new Date(1893456000000))
    expect(cloud.rows('workspace').get('w-new')?.instanceSize).toBeUndefined()
    expect(cloud.rows('workspace').get('w-new')?.runtimeDiskGiB).toBeUndefined()
    expect(cloud.rows('project').get('p1')).toMatchObject({ publishedAlwaysOn: false, workspaceDiskGiB: 10 })
    expect(cloud.rows('project').get('p-new')?.publishedAlwaysOn).toBeUndefined()
    expect(cloud.rows('project').get('p-new')?.workspaceDiskGiB).toBeUndefined()
    expect(cloud.rows('eventSubscription').get('sub1')).toMatchObject({ ownerUserId: OWNER, ownerKind: 'user' })
  })
})
