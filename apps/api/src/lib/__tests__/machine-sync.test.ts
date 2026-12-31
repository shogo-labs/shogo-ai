// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Change capture, the pusher and the cloud ingest, against real behaviour rather
 * than mocks of the code under test (SHO-185):
 *
 *   • the triggers run on a real SQLite database, so `updateMany`, `deleteMany`
 *     and raw SQL are proven to be captured — that was the whole reason for
 *     choosing triggers over a Prisma extension;
 *   • the pusher runs against an in-memory database and a fake `fetch`, so its
 *     batching, coalescing, cursor advance and epoch handling are exercised;
 *   • the ingest runs against an in-memory Prisma-shaped gateway, so ownership,
 *     rewrites and unknown-column handling are exercised without a Postgres.
 */
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import { installSyncTriggers, triggerStatements } from '../machine-sync/triggers.ts'
import { MachineSyncPusher, type SyncBatchRequest } from '../machine-sync/pusher.ts'
import { HostSyncPuller, applyHostFeedPage } from '../machine-sync/puller.ts'
import { applyBatch, dataException, normaliseRow, releaseHostedWorkspaces, stripNul, upsertHostRow } from '../machine-sync/ingest.ts'
import { applyRewrites } from '../machine-sync/models.ts'

// ─── Triggers, on a real SQLite database ────────────────────────────────────

function tinyDatabase(): { db: Database; execute: (sql: string) => Promise<unknown> } {
  const db = new Database(':memory:')
  db.run(`CREATE TABLE "machine_sync_changes" (
    "seq" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "model" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "op" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
  // The two tables the tests drive; the rest of the mirror set has no table in
  // this fixture, which is exactly the "older database" case the installer skips.
  db.run(`CREATE TABLE "chat_messages" ("id" TEXT PRIMARY KEY, "sessionId" TEXT, "content" TEXT, "role" TEXT)`)
  db.run(`CREATE TABLE "projects" ("id" TEXT PRIMARY KEY, "name" TEXT)`)
  return {
    db,
    execute: async (sql: string) => {
      db.run(sql)
      return null
    },
  }
}

describe('change capture triggers', () => {
  test('install skips models whose table is missing instead of failing boot', async () => {
    const { db, execute } = tinyDatabase()
    const result = await installSyncTriggers({ $executeRawUnsafe: execute })
    expect(result.installed).toBe(6) // three triggers each for two tables
    expect(result.skipped.length).toBeGreaterThan(50)
    db.close()
  })

  test('insert, update, deleteMany and raw SQL all land in the change log', async () => {
    const { db, execute } = tinyDatabase()
    await installSyncTriggers({ $executeRawUnsafe: execute })

    db.run(`INSERT INTO "chat_messages" ("id","sessionId","content","role") VALUES ('m1','s1','hi','user')`)
    db.run(`UPDATE "chat_messages" SET "content"='hello' WHERE "id"='m1'`)
    // `updateMany` shape: one statement touching several rows.
    db.run(`INSERT INTO "chat_messages" ("id","sessionId","content","role") VALUES ('m2','s1','x','user')`)
    db.run(`UPDATE "chat_messages" SET "role"='assistant' WHERE "sessionId"='s1'`)
    // `deleteMany` shape.
    db.run(`DELETE FROM "chat_messages" WHERE "sessionId"='s1'`)
    // Raw SQL is captured too — the reason triggers were chosen.
    db.run(`INSERT INTO "projects" ("id","name") VALUES ('p1','Project')`)

    const rows = db.query(`SELECT "model","recordId","op" FROM "machine_sync_changes" ORDER BY "seq"`).all() as Array<{
      model: string
      recordId: string
      op: string
    }>
    expect(rows).toEqual([
      { model: 'ChatMessage', recordId: 'm1', op: 'upsert' },
      { model: 'ChatMessage', recordId: 'm1', op: 'upsert' },
      { model: 'ChatMessage', recordId: 'm2', op: 'upsert' },
      { model: 'ChatMessage', recordId: 'm1', op: 'upsert' },
      { model: 'ChatMessage', recordId: 'm2', op: 'upsert' },
      { model: 'ChatMessage', recordId: 'm1', op: 'delete' },
      { model: 'ChatMessage', recordId: 'm2', op: 'delete' },
      { model: 'Project', recordId: 'p1', op: 'upsert' },
    ])
    db.close()
  })

  test('installing twice is a no-op', async () => {
    const { db, execute } = tinyDatabase()
    await installSyncTriggers({ $executeRawUnsafe: execute })
    const second = await installSyncTriggers({ $executeRawUnsafe: execute })
    expect(second.installed).toBe(6)
    db.close()
  })

  test('a trigger only ever writes the model name and id', () => {
    const statements = triggerStatements('ChatMessage')
    expect(statements[0]).toContain(`AFTER INSERT ON "chat_messages"`)
    expect(statements[2]).toContain(`AFTER DELETE ON "chat_messages"`)
    expect(statements[2]).toContain(`OLD."id"`)
  })
})

// ─── The pusher ────────────────────────────────────────────────────────────

type FakeRow = Record<string, unknown>

/**
 * A desktop's SQLite, in the shape the pusher reads it.
 *
 * `seedState` is the local `machine_sync_states` row: a desktop that has synced
 * before has one with `lastIngestAt` set (a snapshot was accepted). Pass
 * `orphanedState: true` for the shape that broke in production — an epoch was
 * minted, but no snapshot was ever accepted (SHO-241).
 */
function fakeDesktopDb(
  options: {
    rows?: Record<string, FakeRow[]>
    changes?: FakeRow[]
    seedState?: boolean
    orphanedState?: boolean
  } = {},
) {
  const changes: FakeRow[] = options.changes ?? []
  const tables = new Map<string, Map<string, FakeRow>>()
  for (const [model, rows] of Object.entries(options.rows ?? {})) {
    tables.set(model, new Map(rows.map((row) => [String(row.id), row])))
  }
  const state: FakeRow & { instanceId: string } = {
    instanceId: 'inst-1',
    epoch: 'epoch-1',
    cursor: 0,
    enabled: true,
    // Set = a snapshot of this database has been accepted by the cloud, which is
    // what makes a delta meaningful.
    lastIngestAt: options.orphanedState ? null : new Date('2026-10-20T00:00:00.000Z'),
  }
  let seededState = options.orphanedState
    ? true
    : options.seedState ?? (Boolean(options.rows) || Boolean(options.changes))

  const delegate = (name: string) => {
    if (name === 'machineSyncChange') {
      return {
        findFirst: async () => [...changes].sort((a, b) => Number(b.seq) - Number(a.seq))[0] ?? null,
        findMany: async (args: any) => {
          const after = args?.where?.seq?.gt ?? 0
          return changes
            .filter((change) => Number(change.seq) > Number(after))
            .sort((a, b) => Number(a.seq) - Number(b.seq))
            .slice(0, args?.take ?? changeCount)
        },
        deleteMany: async (args: any) => {
          const upto = args?.where?.seq?.lte ?? 0
          for (let i = changes.length - 1; i >= 0; i--) {
            if (Number(changes[i].seq) <= Number(upto)) changes.splice(i, 1)
          }
          return { count: 0 }
        },
      }
    }
    if (name === 'machineSyncState') {
      return {
        findUnique: async () => (seededState ? { ...state } : null),
        create: async ({ data }: any) => {
          Object.assign(state, data)
          seededState = true
          return { ...state }
        },
        update: async ({ data }: any) => {
          Object.assign(state, data)
          return { ...state }
        },
      }
    }
    const table = tables.get(name) ?? new Map<string, FakeRow>()
    tables.set(name, table)
    return {
      findMany: async (args: any) => {
        const ids: string[] = args?.where?.id?.in ?? [...table.keys()]
        const rows = ids.map((id) => table.get(id)).filter(Boolean) as FakeRow[]
        return args?.orderBy?.id === 'asc' ? rows.sort((a, b) => String(a.id).localeCompare(String(b.id))) : rows
      },
    }
  }

  const changeCount = 5_000
  const db: any = new Proxy(
    {
      $transaction: async (fn: any) => fn(db),
    },
    {
      get(target, prop: string) {
        if (prop in target) return (target as any)[prop]
        return delegate(prop)
      },
    },
  )

  return { db, changes, state, tables }
}

function rowSeq(changes: FakeRow[], model: string, recordId: string, op = 'upsert') {
  const seq = changes.length ? Math.max(...changes.map((change) => Number(change.seq))) + 1 : 1
  changes.push({ seq, model, recordId, op })
  return seq
}

describe('the pusher', () => {
  let posted: SyncBatchRequest[] = []
  let responses: Array<{ status: number; body: unknown }> = []

  beforeEach(() => {
    posted = []
    responses = []
  })

  function fakeFetch(): typeof fetch {
    return (async (_url: string, init: any) => {
      posted.push(JSON.parse(init.body))
      const next = responses.shift() ?? { status: 200, body: { ok: true, cursor: 0 } }
      return new Response(JSON.stringify(next.body), { status: next.status })
    }) as unknown as typeof fetch
  }

  test('pushes the current row state, not the ops, and advances the cursor', async () => {
    const { db, changes, state } = fakeDesktopDb({
      rows: { chatMessage: [{ id: 'm1', sessionId: 's1', content: 'hello' }] },
    })
    rowSeq(changes, 'ChatMessage', 'm1')
    rowSeq(changes, 'ChatMessage', 'm1')
    responses = [{ status: 200, body: { ok: true, cursor: 2 } }]

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    expect(posted).toHaveLength(1)
    expect(posted[0].mode).toBe('changes')
    expect(posted[0].epoch).toBe('epoch-1')
    expect(posted[0].cursor).toBe(2)
    // Coalesced: two changes to one row are one row in the batch.
    expect(posted[0].models).toEqual([
      { model: 'ChatMessage', rows: [{ id: 'm1', sessionId: 's1', content: 'hello' }] },
    ])
    // Acked changes are pruned so the log does not grow.
    expect(changes).toHaveLength(0)
    expect(state.cursor).toBe(2)
  })

  test('start() starts the pusher and schedules a tick', async () => {
    const { db } = fakeDesktopDb()
    const lines: string[] = []
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
      log: (line) => lines.push(line),
    })

    await pusher.start()

    expect(pusher.status.running).toBe(true)
    expect(lines).toContain('[MachineSync] Pusher started')
    pusher.stop()
  })

  test('a desktop that has never pushed sends a full snapshot', async () => {
    // A fresh install: the rows exist, but the triggers were installed after
    // they were written, so the change log is empty and only a snapshot can
    // bring them across.
    const { db } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      seedState: false,
    })

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    expect(posted.length).toBeGreaterThan(0)
    expect(posted.every((request) => request.mode === 'snapshot')).toBe(true)
    expect(posted.some((request) =>
      request.models.some((model) => model.model === 'Workspace' && model.rows[0]?.id === 'w1'),
    )).toBe(true)
    // The last request claims the epoch, so the delta stream starts from here.
    expect(posted[posted.length - 1].snapshot).toEqual({ complete: true, models: expect.any(Array) })
  })

  test('a delete for a row that no longer exists becomes a delete, not an upsert', async () => {
    const { db, changes } = fakeDesktopDb({ rows: { chatMessage: [] } })
    rowSeq(changes, 'ChatMessage', 'gone')
    responses = [{ status: 200, body: { ok: true, cursor: 1 } }]

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    expect(posted[0].models).toEqual([])
    expect(posted[0].deletes).toEqual([{ model: 'ChatMessage', recordId: 'gone' }])
  })

  test('an epoch mismatch starts a full snapshot', async () => {
    const { db, changes } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Personal', slug: 'personal' }] },
    })
    rowSeq(changes, 'Workspace', 'w1')
    responses = [
      { status: 409, body: { error: { code: 'epoch_mismatch' } } },
      // the snapshot pages, then the completion request
      { status: 200, body: { ok: true } },
      { status: 200, body: { ok: true } },
    ]

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()
    await pusher.tick()

    const snapshot = posted.filter((batch) => batch.mode === 'snapshot')
    expect(snapshot.length).toBeGreaterThan(0)
    expect(snapshot[0].models[0].model).toBe('Workspace')
    const last = posted[posted.length - 1]
    expect(last.snapshot?.complete).toBe(true)
  })

  /**
   * A cloud stub that enforces the same rule as `applyBatch`: a delta under an
   * epoch the cloud does not hold is refused, and the desktop has to snapshot
   * again. Any refusal is recorded, because one after the first snapshot is the
   * bug this suite exists for (SHO-188).
   */
  function epochRuleFetch(cloud: { epoch: string | null; cursor: number }, rejections: SyncBatchRequest[]) {
    return (async (_url: string, init: any) => {
      const body = JSON.parse(init.body) as SyncBatchRequest
      posted.push(body)
      if (body.mode === 'changes') {
        if (cloud.epoch && body.epoch && cloud.epoch !== body.epoch) {
          rejections.push(body)
          return new Response(JSON.stringify({ error: { code: 'epoch_mismatch' } }), { status: 409 })
        }
        cloud.cursor = body.cursor
        return new Response(JSON.stringify({ ok: true, cursor: body.cursor }), { status: 200 })
      }
      cloud.epoch = body.epoch
      if (body.snapshot?.complete) cloud.cursor = body.cursor
      return new Response(JSON.stringify({ ok: true, cursor: body.cursor }), { status: 200 })
    }) as unknown as typeof fetch
  }

  test('a snapshot adopts its epoch locally, so later deltas are not refused', async () => {
    const { db, changes, state } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      seedState: false,
    })
    const cloud = { epoch: null as string | null, cursor: 0 }
    const rejections: SyncBatchRequest[] = []
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: epochRuleFetch(cloud, rejections),
    })

    // The first push is a snapshot under a brand new epoch.
    await pusher.tick()
    expect(posted.every((batch) => batch.mode === 'snapshot')).toBe(true)
    const snapshots = posted.filter((batch) => batch.mode === 'snapshot').length
    // The desktop keeps the epoch the cloud just claimed. Without this the next
    // delta goes out under the pre-snapshot epoch and every change costs a
    // full snapshot, forever.
    expect(state.epoch).toBe(cloud.epoch as string)

    // A local write after the snapshot is a plain delta: pushed, accepted, and
    // no second snapshot.
    rowSeq(changes, 'Workspace', 'w1')
    await pusher.tick()

    expect(rejections).toHaveLength(0)
    expect(posted.filter((batch) => batch.mode === 'snapshot')).toHaveLength(snapshots)
    const delta = posted[posted.length - 1]
    expect(delta.mode).toBe('changes')
    expect(delta.epoch).toBe(cloud.epoch as string)
    expect(delta.models).toEqual([{ model: 'Workspace', rows: [expect.objectContaining({ id: 'w1' })] }])
  })

  test('a row written while the snapshot pages are read is replayed, not pruned', async () => {
    const { db, changes, state, tables } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      seedState: false,
    })
    const cloud = { epoch: null as string | null, cursor: 0 }
    const rejections: SyncBatchRequest[] = []
    const inner = epochRuleFetch(cloud, rejections)
    // A desktop write that lands between the snapshot's first page and its
    // completion request: the page it belongs to has already been read.
    let wrote = false
    const fetchImpl = (async (url: string, init: any) => {
      if (!wrote) {
        wrote = true
        tables.get('workspace')!.set('w2', { id: 'w2', name: 'Later', slug: 'later' })
        rowSeq(changes, 'Workspace', 'w2')
      }
      return inner(url, init)
    }) as unknown as typeof fetch

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl,
    })
    await pusher.tick()

    // The snapshot claims only what existed before its pages, so the racing
    // change is still in the log rather than deleted unsent.
    expect(state.cursor).toBe(0)
    expect(changes.map((change) => change.recordId)).toEqual(['w2'])

    await pusher.tick()
    const delta = posted[posted.length - 1]
    expect(delta.mode).toBe('changes')
    expect(delta.models).toEqual([{ model: 'Workspace', rows: [expect.objectContaining({ id: 'w2' })] }])
    expect(rejections).toHaveLength(0)
  })

  test('a delete made while the snapshot pages are read is replayed, not pruned', async () => {
    const { db, changes, state, tables } = fakeDesktopDb({
      rows: {
        workspace: [
          { id: 'w1', name: 'Samsara', slug: 'samsara' },
          { id: 'w2', name: 'Scratch', slug: 'scratch' },
        ],
      },
      seedState: false,
    })
    const cloud = { epoch: null as string | null, cursor: 0 }
    const rejections: SyncBatchRequest[] = []
    const inner = epochRuleFetch(cloud, rejections)
    // The Workspace page has already been read (and sent) when this delete
    // lands, so the cloud holds w2 from the snapshot itself: only a replayed
    // delta can take it away again.
    let removed = false
    const fetchImpl = (async (url: string, init: any) => {
      if (!removed) {
        removed = true
        tables.get('workspace')!.delete('w2')
        rowSeq(changes, 'Workspace', 'w2', 'delete')
      }
      return inner(url, init)
    }) as unknown as typeof fetch

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl,
    })
    await pusher.tick()

    // The delete was not part of the snapshot's pages' honest content, so it
    // must stay in the log rather than be pruned unsent.
    expect(state.cursor).toBe(0)
    expect(changes.map((change) => `${change.recordId}:${change.op}`)).toEqual(['w2:delete'])
    expect(posted.some((batch) =>
      batch.models.some((model) => model.rows.some((row) => row.id === 'w2')),
    )).toBe(true)

    await pusher.tick()
    const delta = posted[posted.length - 1]
    expect(delta.mode).toBe('changes')
    expect(delta.deletes).toEqual([{ model: 'Workspace', recordId: 'w2' }])
    expect(rejections).toHaveLength(0)
  })

  test('the device key goes in Authorization: Bearer, the header the auth middleware reads', async () => {
    const { db, changes } = fakeDesktopDb({ rows: { chatMessage: [{ id: 'm1', sessionId: 's1', content: 'hi' }] } })
    rowSeq(changes, 'ChatMessage', 'm1')
    const headers: Record<string, string>[] = []
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'shogo_sk_device',
      getInstanceId: () => 'inst-1',
      fetchImpl: (async (_url: string, init: any) => {
        headers.push(init.headers)
        return new Response(JSON.stringify({ ok: true, cursor: 1 }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    await pusher.tick()
    expect(headers).toHaveLength(1)
    expect(headers[0].authorization).toBe('Bearer shogo_sk_device')
    expect(headers[0]['x-api-key']).toBeUndefined()
  })

  test('one refused device key (401) retries in seconds — a refusal the cloud takes back must not park sync', async () => {
    // SHO-301: right after pairing or a restart the cloud can answer 401 while
    // the desktop is still adopting its identity. Arming the ten-minute park on
    // that first answer left a healthy machine with no sync at all.
    const { db, changes } = fakeDesktopDb({ rows: { chatMessage: [{ id: 'm1', sessionId: 's1', content: 'hi' }] } })
    rowSeq(changes, 'ChatMessage', 'm1')
    responses = [
      { status: 401, body: { error: { code: 'unauthorized' } } },
      { status: 200, body: { ok: true, cursor: 1 } },
    ]
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'shogo_sk_device',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()
    expect(posted).toHaveLength(1)
    expect(pusher.status.lastError).toBe('unauthorized')
    expect(pusher.status.authRefusals).toBe(1)
    expect(pusher.status.authBlockedUntil).toBe(0)
    expect((pusher as any).nextDelay()).toBeLessThanOrEqual(2_000)

    // The next tick gets through, and the refusal is forgotten.
    await pusher.tick()
    expect(posted).toHaveLength(2)
    expect(pusher.status.authRefusals).toBe(0)
    expect(pusher.status.lastError).toBeNull()
  })

  test('a device key the cloud keeps refusing pauses pushing for minutes, not seconds', async () => {
    const { db, changes } = fakeDesktopDb({ rows: { chatMessage: [{ id: 'm1', sessionId: 's1', content: 'hi' }] } })
    rowSeq(changes, 'ChatMessage', 'm1')
    responses = [
      { status: 401, body: { error: { code: 'unauthorized' } } },
      { status: 401, body: { error: { code: 'unauthorized' } } },
      { status: 401, body: { error: { code: 'unauthorized' } } },
    ]
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'shogo_sk_device',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    for (const _ of [1, 2, 3]) await pusher.tick()
    expect(posted).toHaveLength(3)
    expect(pusher.status.authRefusals).toBe(3)
    expect(pusher.status.authBlockedUntil).toBeGreaterThan(Date.now() + 9 * 60_000)
    expect((pusher as any).nextDelay()).toBeGreaterThanOrEqual(9 * 60_000)
    // A mutation's syncNow() does not hammer the cloud during the pause either.
    await pusher.syncNow()
    expect(posted).toHaveLength(3)
  })

  test('a state row whose snapshot never landed still sends a snapshot, not deltas', async () => {
    // The production shape (SHO-241): sign-in minted an epoch, the first
    // snapshot failed (a refused key, a crash mid-snapshot), so `lastIngestAt` is
    // null. Treating this as "already initialised" meant every later push was a
    // delta the cloud had no copy to apply — forever, and silently.
    const { db, changes } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      orphanedState: true,
    })
    rowSeq(changes, 'Workspace', 'w1')

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    expect(posted.length).toBeGreaterThan(0)
    expect(posted.every((request) => request.mode === 'snapshot')).toBe(true)
    expect(posted[posted.length - 1].snapshot?.complete).toBe(true)
  })

  test('the copy only counts as ready once a snapshot is accepted', async () => {
    const { db, changes } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      orphanedState: true,
    })

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    expect(pusher.status.copyReady).toBe(false)

    await pusher.tick()
    expect(pusher.status.copyReady).toBe(true)

    // Pending work is reported, so Settings can say "1 change waiting" instead
    // of showing a healthy machine that has actually stopped syncing.
    rowSeq(changes, 'Workspace', 'w1')
    responses = [{ status: 500, body: { error: { code: 'internal' } } }]
    await pusher.tick()
    expect(pusher.status.pendingChanges).toBe(1)
    // Still in the log: the cursor only moves once the cloud has the batch.
    expect(changes).toHaveLength(1)
  })

  test('a cloud with no copy of the workspace is answered with a snapshot, not the same delta', async () => {
    const { db, changes } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
    })
    rowSeq(changes, 'Workspace', 'w1')
    responses = [
      { status: 409, body: { error: { code: 'workspace_ownership' } } },
      ...Array.from({ length: 40 }, () => ({ status: 200, body: { ok: true } })),
    ]

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()
    await pusher.tick()

    expect(posted[0].mode).toBe('changes')
    const snapshots = posted.filter((request) => request.mode === 'snapshot')
    expect(snapshots.length).toBeGreaterThan(0)
    expect(posted[posted.length - 1].snapshot?.complete).toBe(true)
  })

  test('a snapshot page refused for workspace ownership parks the whole queue, it does not skip the row', async () => {
    // Why the ingest skips a legacy Personal instead of refusing it (SHO-756):
    // a 409 on a snapshot page parks the pusher for ten minutes and retries the
    // same page under the same epoch, so one refused row holds up every
    // workspace on the machine until somebody repairs the data.
    const { db } = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      orphanedState: true,
    })
    responses = [
      { status: 409, body: { error: { code: 'workspace_ownership', message: 'belongs to another account' } } },
      ...Array.from({ length: 10 }, () => ({ status: 200, body: { ok: true } })),
    ]

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    expect(pusher.status.stalledUntil).toBeGreaterThan(Date.now() + 9 * 60_000)
    expect(pusher.status.copyReady).toBe(false)
    const sent = posted.length
    await pusher.syncNow()
    expect(posted).toHaveLength(sent)
  })

  test('a refusal a retry cannot fix stalls with an error instead of hammering', async () => {
    const { db, changes } = fakeDesktopDb({
      rows: { chatMessage: [{ id: 'm1', sessionId: 's1', content: 'hi' }] },
    })
    rowSeq(changes, 'ChatMessage', 'm1')
    responses = [
      { status: 409, body: { error: { code: 'mirror_ownership', message: 'row belongs to inst-OTHER' } } },
    ]

    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    expect(posted).toHaveLength(1)
    expect(pusher.status.lastError).toContain('mirror_ownership')
    // Ten minutes, not thirty seconds: the error stays visible in `status`
    // without 2,880 identical log lines a day.
    expect((pusher as any).nextDelay()).toBeGreaterThanOrEqual(9 * 60_000)
    await pusher.syncNow()
    expect(posted).toHaveLength(1)
  })

  test('snapshot pages go parents first, whatever the schema file says (PERF-14)', async () => {
    // A packaged desktop has no schema.prisma; the order must come from the
    // declaration alone. StarredProject before Project failed the cloud's FK.
    const { db } = fakeDesktopDb({
      rows: {
        workspace: [{ id: 'w1', name: 'W', slug: 'w' }],
        project: [{ id: 'p1', workspaceId: 'w1' }],
        starredProject: [{ id: 's1', projectId: 'p1', workspaceId: 'w1', userId: 'u1' }],
        member: [{ id: 'mem1', workspaceId: 'w1', projectId: 'p1', userId: 'u1' }],
        goal: [{ id: 'g1', workspaceId: 'w1' }],
        agentTask: [{ id: 't1', goalId: 'g1' }],
      },
      seedState: false,
    })
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await pusher.tick()

    const sent = posted.flatMap((request) => request.models.map((model) => model.model))
    const at = (model: string) => sent.indexOf(model)
    expect(at('Project')).toBeLessThan(at('StarredProject'))
    expect(at('Project')).toBeLessThan(at('Member'))
    expect(at('Goal')).toBeLessThan(at('AgentTask'))
    expect(posted[posted.length - 1].snapshot?.complete).toBe(true)
  })

  test('a snapshot that keeps failing backs off and then stalls, instead of restarting every second', async () => {
    const { db } = fakeDesktopDb({
      rows: {
        workspace: [{ id: 'w1', name: 'W', slug: 'w' }],
        meeting: [{ id: 'mt1', workspaceId: 'w1', transcript: [{ text: 'hi' }] }],
      },
      seedState: false,
    })
    // Every Meeting page is refused; every other page is accepted.
    const fetchImpl = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body) as SyncBatchRequest
      posted.push(body)
      const refused = body.models.some((model) => model.model === 'Meeting')
      return new Response(JSON.stringify(refused ? { error: 'boom' } : { ok: true, cursor: 0 }), {
        status: refused ? 500 : 200,
      })
    }) as unknown as typeof fetch
    const pusher = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl,
    })

    await pusher.tick()
    // The Workspace page was accepted after the failure count was set, but the
    // failed snapshot still counts: no restart within a second.
    expect((pusher as any).nextDelay()).toBeGreaterThanOrEqual(1_000)
    await pusher.tick()
    expect((pusher as any).nextDelay()).toBeGreaterThanOrEqual(2_000)
    await pusher.tick()
    // Three failed snapshots in a row: wait ten minutes.
    expect((pusher as any).nextDelay()).toBeGreaterThanOrEqual(9 * 60_000)
    const sentBefore = posted.length
    await pusher.syncNow()
    expect(posted).toHaveLength(sentBefore)
  })

  test('nothing is pushed without a device key or an instance id', async () => {
    const { db, changes } = fakeDesktopDb({ rows: { chatMessage: [] } })
    rowSeq(changes, 'ChatMessage', 'm1')

    const noKey = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => null,
      getInstanceId: () => 'inst-1',
      fetchImpl: fakeFetch(),
    })
    await noKey.tick()
    expect(posted).toHaveLength(0)

    const noInstance = new MachineSyncPusher({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => null,
      fetchImpl: fakeFetch(),
    })
    await noInstance.tick()
    expect(posted).toHaveLength(0)
  })
})

// ─── The cloud ingest ──────────────────────────────────────────────────────

/**
 * The cloud's side, in the shape `applyBatch` reads it.
 *
 * `noSnapshot` is the SHO-241 shape: the machine signed in and an epoch was
 * minted, but no snapshot was ever accepted — so the cloud holds no copy and a
 * delta cannot be applied to it.
 */
/**
 * The slice of Prisma's `where` the ingest actually sends: equality, `in`,
 * `gt`, `not`, a bare `null`, and `OR` of those.
 */
function matchesWhere(row: FakeRow, where: any): boolean {
  if (!where) return true
  if (Array.isArray(where.OR)) {
    if (!where.OR.some((clause: any) => matchesWhere(row, clause))) return false
  }
  for (const [key, condition] of Object.entries(where)) {
    if (key === 'OR') continue
    const value = (row as any)[key]
    if (condition === null) {
      if (value != null) return false
      continue
    }
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const cond = condition as any
      if (cond.in && !cond.in.includes(value)) return false
      if (cond.not !== undefined && cond.not !== null && value === cond.not) return false
      if (cond.gt !== undefined && !(value > cond.gt)) return false
      if (cond.equals !== undefined && value !== cond.equals) return false
      continue
    }
    if (value !== condition) return false
  }
  return true
}

function fakeCloudDb(
  options: {
    owned?: Record<string, string>
    cloudRows?: Record<string, string[]>
    noSnapshot?: boolean
  } = {},
) {
  const tables = new Map<string, Map<string, FakeRow>>()
  const mirror = new Map<string, { model: string; recordId: string; instanceId: string; epoch: string }>()
  for (const [key, instanceId] of Object.entries(options.owned ?? {})) {
    const [model, recordId] = key.split('|')
    mirror.set(key, { model, recordId, instanceId, epoch: 'old' })
  }
  for (const [model, ids] of Object.entries(options.cloudRows ?? {})) {
    const table = new Map<string, FakeRow>()
    for (const id of ids) table.set(id, { id })
    tables.set(model, table)
  }
  const state: FakeRow = {
    instanceId: 'inst-1',
    epoch: 'epoch-1',
    cursor: 0,
    enabled: true,
    // Set = a snapshot was accepted, which is what makes a delta applicable.
    lastIngestAt: options.noSnapshot ? null : new Date('2026-10-20T00:00:00.000Z'),
  }
  const members: FakeRow[] = []

  const table = (name: string) => {
    let found = tables.get(name)
    if (!found) {
      found = new Map()
      tables.set(name, found)
    }
    return found
  }

  const db: any = new Proxy(
    { $transaction: async (fn: any) => fn(db) },
    {
      get(target, prop: string) {
        if (prop in target) return (target as any)[prop]
        if (prop === 'machineSyncState') {
          return {
            findUnique: async () => ({ ...state }),
            upsert: async ({ create, update }: any) => {
              Object.assign(state, state.created ? update : { ...create, created: true })
              state.created = true
              return { ...state }
            },
          }
        }
        if (prop === 'machineMirrorRow') {
          return {
            findMany: async ({ where }: any) => {
              let rows = [...mirror.values()]
              if (where?.instanceId) rows = rows.filter((row) => row.instanceId === where.instanceId)
              if (where?.epoch?.not) rows = rows.filter((row) => row.epoch !== where.epoch.not)
              if (where?.recordId?.in) rows = rows.filter((row) => where.recordId.in.includes(row.recordId))
              return rows
            },
            upsert: async ({ where, create, update }: any) => {
              const key = `${where.model_recordId.model}|${where.model_recordId.recordId}`
              const next = mirror.has(key) ? { ...mirror.get(key)!, ...update } : { ...create }
              mirror.set(key, next)
              return next
            },
            deleteMany: async ({ where }: any) => {
              for (const [key, row] of [...mirror]) {
                if (where?.instanceId && row.instanceId !== where.instanceId) continue
                if (where?.epoch?.not && row.epoch === where.epoch.not) continue
                if (where?.model && row.model !== where.model) continue
                if (where?.recordId && row.recordId !== where.recordId) continue
                mirror.delete(key)
              }
              return { count: 0 }
            },
          }
        }
        if (prop === 'member') {
          return {
            findFirst: async ({ where }: any) =>
              members.find(
                (row) =>
                  row.workspaceId === where.workspaceId &&
                  row.userId === where.userId &&
                  (row.projectId ?? null) === (where.projectId ?? null),
              ) ?? null,
            findMany: async ({ where }: any) => members.filter((row) => matchesWhere(row, where)),
            create: async ({ data }: any) => {
              members.push(data)
              return data
            },
            upsert: async ({ where, create, update }: any) => {
              const at = members.findIndex((row) => row.id === where.id)
              const next = at >= 0 ? { ...members[at], ...update } : { ...create }
              if (at >= 0) members[at] = next
              else members.push(next)
              return next
            },
            deleteMany: async ({ where }: any) => {
              let count = 0
              for (let i = members.length - 1; i >= 0; i--) {
                if (matchesWhere(members[i], where)) {
                  members.splice(i, 1)
                  count++
                }
              }
              return { count }
            },
          }
        }
        // Any other model: a plain table keyed by id.
        const rows = table(prop)
        return {
          findUnique: async ({ where }: any) => rows.get(where.id) ?? null,
          findMany: async ({ where, orderBy, take }: any) => {
            let out = [...rows.values()].filter((row) => matchesWhere(row, where))
            if (orderBy?.id === 'asc') out = out.sort((a, b) => (a.id < b.id ? -1 : 1))
            if (typeof orderBy?.id === 'string' && orderBy.id !== 'asc') {
              out = out.sort((a, b) => (a.id > b.id ? -1 : 1))
            }
            if (typeof take === 'number') out = out.slice(0, take)
            return out
          },
          create: async ({ data }: any) => {
            rows.set(data.id, { ...data })
            return data
          },
          upsert: async ({ where, create, update }: any) => {
            const existing = rows.get(where.id)
            const next = existing ? { ...existing, ...update } : { ...create }
            rows.set(where.id, next)
            return next
          },
          deleteMany: async ({ where }: any) => {
            let count = 0
            for (const [id, row] of [...rows]) {
              if (matchesWhere(row, where)) {
                rows.delete(id)
                count++
              }
            }
            return { count }
          },
          update: async ({ where, data }: any) => {
            const next = { ...(rows.get(where.id) ?? { id: where.id }), ...data }
            rows.set(where.id, next)
            return next
          },
        }
      },
    },
  )

  return { db, mirror, syncState: state, members, tables }
}

const ingestCtx = (db: any) => ({
  prisma: db,
  instanceId: 'inst-1',
  ownerUserId: 'cloud-user-1',
  homeRegion: 'us-ashburn-1',
})

describe('the puller', () => {
  function fakePullerDb() {
    const state = new Map<string, any>()
    return {
      machineSyncState: {
        findUnique: async ({ where }: any) => state.get(where.instanceId) ?? null,
        upsert: async ({ where, create }: any) => {
          state.set(where.instanceId, create)
          return create
        },
      },
    }
  }

  function pullerWith(db: any, status: number | number[], body: unknown = {}) {
    const codes = Array.isArray(status) ? [...status] : null
    let calls = 0
    const puller = new HostSyncPuller({
      prisma: db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'shogo_sk_device',
      getInstanceId: () => 'inst-1',
      fetchImpl: (async () => {
        calls++
        const code = codes ? (codes.shift() ?? 200) : (status as number)
        return new Response(JSON.stringify(body), { status: code })
      }) as unknown as typeof fetch,
    })
    return { puller, calls: () => calls }
  }

  test('one refused device key (401) retries in seconds; a repeated one backs off for minutes', async () => {
    // SHO-301 (AC5): after a restart the cloud can refuse the feed once while
    // the desktop adopts its identity. Parking ten minutes there left the
    // desktop with no cloud → desktop sync at all.
    const { puller, calls } = pullerWith(fakePullerDb(), 401)

    expect(await puller.tick()).toBeLessThanOrEqual(2_000)
    expect(puller.status.blockedUntil).toBe(0)
    expect(puller.status.authRefusals).toBe(1)

    expect(await puller.tick()).toBeLessThanOrEqual(2_000)
    const parked = await puller.tick()
    expect(calls()).toBe(3)
    expect(parked).toBeGreaterThanOrEqual(9 * 60_000)
    expect(puller.status.blockedUntil).toBeGreaterThan(Date.now() + 9 * 60_000)
  })

  test('a page that lands clears the refusal count', async () => {
    const { puller } = pullerWith(fakePullerDb(), [401, 200], {
      cursor: 1,
      more: false,
      userId: 'u1',
      models: [],
      deletes: [],
    })
    await puller.tick()
    expect(puller.status.authRefusals).toBe(1)
    await puller.tick()
    expect(puller.status.authRefusals).toBe(0)
    expect(puller.status.lastError).toBeNull()
    expect(puller.status.blockedUntil).toBe(0)
  })

  test("a cloud User row never overwrites this desktop's own user (SHO-756)", async () => {
    const rows = new Map<string, FakeRow>([
      ['u1', { id: 'u1', name: 'Local', role: 'user', adminScopes: [] }],
    ])
    const prisma: any = {
      machineSyncChange: { findFirst: async () => null },
      $executeRawUnsafe: async () => 0,
      user: {
        findMany: async ({ where }: any) => [...rows.values()].filter((row) => where.id.in.includes(row.id)),
        upsert: async ({ where, create, update }: any) => {
          const next = rows.has(where.id) ? { ...rows.get(where.id), ...update } : { ...create }
          rows.set(where.id, next)
          return next
        },
      },
    }

    const result = await applyHostFeedPage(prisma, {
      models: [
        {
          model: 'User',
          rows: [
            {
              id: 'u1',
              name: 'Cloud',
              role: 'super_admin',
              adminScopes: ['analytics:read'],
              emailVerified: true,
            },
          ],
        },
      ],
      deletes: [],
    })

    expect(result.applied).toBe(0)
    expect(rows.get('u1')).toEqual({ id: 'u1', name: 'Local', role: 'user', adminScopes: [] })
  })
})

describe('the ingest', () => {
  test('drops columns the cloud does not have and fills what an older desktop omitted', () => {
    const meta = {
      model: {
        name: 'Workspace',
        table: 'workspaces',
        fields: [],
        compoundUniques: [],
        compoundId: [],
        indexes: [],
      },
      columns: new Set(['id', 'name', 'slug']),
      required: [{ name: 'name', type: 'String' as const }],
      hasWorkspaceId: false,
      order: 0,
    }
    const row = normaliseRow('Workspace', { id: 'w1', slug: 'personal', fromTheFuture: true }, meta as any)
    expect(row).toEqual({ id: 'w1', slug: 'personal', name: '' })
  })

  test('a row with no id is refused', () => {
    const meta = { columns: new Set(['id']), required: [], model: { fields: [] } } as any
    expect(normaliseRow('Workspace', { name: 'x' }, meta)).toBeNull()
  })

  // A NUL byte is what a desktop's SQLite happily stores and Postgres refuses
  // in `text` (22021) and in a `jsonb` escape (22P05). Left in, one row failed
  // the whole page forever, because a failed page is resent unchanged (SHO-562).
  function metaFor(fields: Array<{ name: string; typeName: string; isList?: boolean }>): any {
    return {
      model: {
        name: 'ChatMessage',
        table: 'chat_messages',
        fields: fields.map((field) => ({
          name: field.name,
          typeName: field.typeName,
          isScalar: true,
          isRelation: false,
          isEnum: false,
          isList: Boolean(field.isList),
          isOptional: true,
          hasDefault: false,
          isUpdatedAt: false,
          isId: field.name === 'id',
          isUnique: false,
          relationFields: [],
          relationReferences: [],
        })),
        compoundUniques: [],
        compoundId: [],
        indexes: [],
      },
      columns: new Set(fields.map((field) => field.name)),
      required: [],
      hasWorkspaceId: false,
      order: 0,
    }
  }

  test('a NUL byte is stripped from a String, a nested Json value and key, and a String[] element', () => {
    const meta = metaFor([
      { name: 'id', typeName: 'String' },
      { name: 'content', typeName: 'String' },
      { name: 'fields', typeName: 'Json' },
      { name: 'schemas', typeName: 'String', isList: true },
    ])
    const row = normaliseRow(
      'ChatMessage',
      {
        id: 'm1',
        content: 'before\u0000after',
        fields: { step: 'a\u0000b', 'k\u0000ey': ['c\u0000d', 1, null] },
        schemas: ['s\u0000chema', 'plain'],
      },
      meta,
    )

    expect(row).toEqual({
      id: 'm1',
      content: 'beforeafter',
      fields: { step: 'ab', key: ['cd', 1, null] },
      schemas: ['schema', 'plain'],
    })
  })

  test('a String[] that arrived as a JSON string is stripped after it is decoded', () => {
    const meta = metaFor([
      { name: 'id', typeName: 'String' },
      { name: 'schemas', typeName: 'String', isList: true },
    ])
    const row = normaliseRow('Project', { id: 'p1', schemas: '["s\\u0000chema"]' }, meta)
    expect(row).toEqual({ id: 'p1', schemas: ['schema'] })
  })

  test('a Bytes column keeps its NUL byte', () => {
    const meta = metaFor([
      { name: 'id', typeName: 'String' },
      { name: 'blob', typeName: 'Bytes' },
    ])
    const blob = new Uint8Array([0x00, 0x41, 0x00])
    const row = normaliseRow('ChatMessage', { id: 'm1', blob }, meta)
    expect(row?.blob).toBe(blob)
    expect([...(row?.blob as Uint8Array)]).toEqual([0x00, 0x41, 0x00])
  })

  test('a row without a NUL comes out exactly as it did before', () => {
    const meta = metaFor([
      { name: 'id', typeName: 'String' },
      { name: 'content', typeName: 'String' },
      { name: 'fields', typeName: 'Json' },
      { name: 'schemas', typeName: 'String', isList: true },
      { name: 'createdAt', typeName: 'DateTime' },
    ])
    const createdAt = new Date()
    const row = normaliseRow(
      'ChatMessage',
      { id: 'm1', content: 'plain', fields: { a: ['b', 2] }, schemas: ['x'], createdAt },
      meta,
    )
    expect(row).toEqual({ id: 'm1', content: 'plain', fields: { a: ['b', 2] }, schemas: ['x'], createdAt })
    expect(row?.createdAt).toBe(createdAt)
  })

  test('stripNul leaves dates, numbers and bytes alone and copies only what it cleans', () => {
    const untouched = { plain: 'text' }
    expect(stripNul(untouched)).toBe(untouched)
    const when = new Date(0)
    expect(stripNul(when)).toBe(when)
    expect(stripNul(new Uint8Array([0x00]))).toEqual(new Uint8Array([0x00]))
    expect(stripNul('\u0000')).toBe('')
    expect(stripNul(['a\u0000', 5, null])).toEqual(['a', 5, null])
  })

  // SQLite stores what Postgres refuses. One bad row skipped keeps the page —
  // and the machine's cursor — moving (SHO-562).
  function fakeTx(failure: unknown) {
    const sql: string[] = []
    return {
      sql,
      tx: {
        $executeRawUnsafe: async (statement: string) => {
          sql.push(statement)
        },
        chatMessage: {
          upsert: async () => {
            throw failure
          },
        },
      },
    }
  }

  const meta = metaFor([{ name: 'id', typeName: 'String' }])

  test('a row Postgres rejects with a data exception is skipped, not rethrown', async () => {
    // Exactly what the pg adapter throws inside the ingest transaction: the
    // SQLSTATE is on the error's `cause`.
    const refused = Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
      name: 'DriverAdapterError',
      cause: {
        originalCode: '22021',
        originalMessage: 'invalid byte sequence for encoding "UTF8": 0x00',
        kind: 'postgres',
        code: '22021',
        severity: 'ERROR',
        message: 'invalid byte sequence for encoding "UTF8": 0x00',
      },
    })
    const { tx, sql } = fakeTx(refused)

    expect(await upsertHostRow(tx, 'ChatMessage', meta, 'm1', { id: 'm1' }, async () => true)).toBe('invalid_row')
    expect(sql).toEqual(['SAVEPOINT host_row', 'ROLLBACK TO SAVEPOINT host_row'])
  })

  test('every other error still fails the page', async () => {
    const outage = Object.assign(new Error('connect ECONNREFUSED'), {
      name: 'DriverAdapterError',
      cause: { kind: 'DatabaseNotReachable', host: 'db', port: 5432 },
    })
    const { tx } = fakeTx(outage)

    await expect(upsertHostRow(tx, 'ChatMessage', meta, 'm1', { id: 'm1' }, async () => true)).rejects.toThrow(
      'ECONNREFUSED',
    )
  })

  test('the SQLSTATE is read from either shape the client hands it over in', () => {
    expect(dataException(Object.assign(new Error('x'), { cause: { code: '22P05' } }))).toBe('22P05')
    expect(
      dataException({
        code: 'P2010',
        meta: { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' },
      }),
    ).toBe('22021')
    expect(
      dataException({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '22001' } } } }),
    ).toBe('22001')
    // Prisma's own codes and a plain outage are not data exceptions.
    expect(dataException(Object.assign(new Error('x'), { code: 'P2002' }))).toBeNull()
    expect(dataException(new Error('connect ECONNREFUSED'))).toBeNull()
  })

  test('rewrites the two globals and makes the desktop the workspace host', () => {
    const workspace = applyRewrites(
      'Workspace',
      { id: 'w1', slug: 'personal', homeRegion: null, machineInstanceId: 'stale' },
      { instanceId: 'inst-abcdef123456', homeRegion: 'eu-frankfurt-1' },
    )
    expect(workspace.slug).toBe('personal-m-inst-abc')
    expect(workspace.hostInstanceId).toBe('inst-abcdef123456')
    expect(workspace.machineInstanceId).toBeNull()
    expect(workspace.homeRegion).toBe('eu-frankfurt-1')

    // Rows round-trip (SHO-285): a slug that came down suffixed is not suffixed twice.
    const again = applyRewrites('Workspace', { id: 'w1', slug: workspace.slug }, {
      instanceId: 'inst-abcdef123456',
      homeRegion: 'eu-frankfurt-1',
    })
    expect(again.slug).toBe('personal-m-inst-abc')

    const user = applyRewrites('User', { id: 'u1', email: 'local@shogo.local' }, {
      instanceId: 'inst-1',
      homeRegion: 'us',
    })
    expect(user.email).toBe('u1@machines.shogo.invalid')
  })

  test('stores a workspace with the desktop id and adds the owner as a member', async () => {
    const { db, members, tables } = fakeCloudDb()
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [{ id: 'w1', name: 'Personal', slug: 'personal', homeRegion: null }],
        },
      ],
    })

    expect('ok' in result && result.ok).toBe(true)
    expect(tables.get('workspace')?.get('w1')).toMatchObject({
      id: 'w1',
      hostInstanceId: 'inst-1',
      homeRegion: 'us-ashburn-1',
    })
    expect(members).toEqual([
      { workspaceId: 'w1', userId: 'cloud-user-1', role: 'owner', isBillingAdmin: false },
    ])
  })

  test('a desktop per-turn cost metric for a hosted workspace reaches the cloud (SHO-590 §B)', async () => {
    // Analytics, not money: the Cost Optimizer and the Heartbeats cost column
    // read these rows, and nothing bills from them. AgentCostMetric used to be
    // `never` (never sync), so a hosted workspace's cost panels were empty on
    // both surfaces while its chats and projects were right there.
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w1', { id: 'w1', name: 'Personal', hostInstanceId: 'inst-1' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'AgentCostMetric',
          rows: [
            {
              id: 'acm1',
              workspaceId: 'w1',
              projectId: null,
              agentRunId: 'a-dev-1a2b3c',
              agentType: 'developer',
              model: 'claude-haiku-4-5',
              inputTokens: 1000,
              outputTokens: 100,
              creditCost: 0.5,
            },
          ],
        },
      ],
    })

    expect('ok' in result && result.ok).toBe(true)
    expect(tables.get('agentCostMetric')?.get('acm1')).toMatchObject({
      workspaceId: 'w1',
      agentRunId: 'a-dev-1a2b3c',
      creditCost: 0.5,
    })
  })

  test('a workspace hosted by another machine rejects the whole batch', async () => {
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w1', { id: 'w1', name: 'Theirs', hostInstanceId: 'inst-OTHER' }]]))
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      models: [{ model: 'Workspace', rows: [{ id: 'w1', name: 'Stolen', slug: 'stolen' }] }],
    })
    expect('code' in result && result.code).toBe('workspace_ownership')
    expect(tables.get('workspace')?.get('w1')).toMatchObject({ name: 'Theirs' })
  })

  test('a cloud workspace that no desktop hosts cannot be taken over by a push', async () => {
    const { db } = fakeCloudDb({ cloudRows: { workspace: ['w1'] } })
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      models: [{ model: 'Workspace', rows: [{ id: 'w1', name: 'Mine now', slug: 'mine' }] }],
    })
    expect('code' in result && result.code).toBe('workspace_ownership')
  })

  test('a delta under a stale epoch asks for a snapshot', async () => {
    const { db } = fakeCloudDb()
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'from-a-deleted-database',
      mode: 'changes',
      models: [],
    })
    expect('code' in result && result.code).toBe('epoch_mismatch')
  })

  test('a delta is refused until a snapshot has been accepted', async () => {
    // The cloud has an epoch for this machine but no copy: the first snapshot
    // never landed. Applying the delta would tag a workspace that is not there
    // and fail as `workspace_ownership`, which no shipped pusher retries with a
    // snapshot — so it answered `epoch_mismatch` instead, the code every pusher
    // already recovers from (SHO-241).
    const { db, tables } = fakeCloudDb({ noSnapshot: true })
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 3,
      models: [{ model: 'Workspace', rows: [{ id: 'w1', name: 'Personal', slug: 'personal' }] }],
    })

    expect('code' in result && result.code).toBe('epoch_mismatch')
    expect('message' in result && result.message).toContain('snapshot')
    expect(tables.get('workspace')?.get('w1')).toBeUndefined()
  })

  test('the snapshot a refused delta asks for is accepted, and unblocks deltas', async () => {
    const { db, syncState, tables } = fakeCloudDb({ noSnapshot: true })

    const snapshot = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-2',
      mode: 'snapshot',
      cursor: 0,
      models: [{ model: 'Workspace', rows: [{ id: 'w1', name: 'Personal', slug: 'personal' }] }],
    })
    expect('ok' in snapshot && snapshot.ok).toBe(true)
    // A snapshot page on its own is not a copy: only `complete` marks it ready.
    expect(syncState.lastIngestAt).toBeNull()

    const done = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-2',
      mode: 'snapshot',
      cursor: 0,
      models: [],
      snapshot: { complete: true },
    })
    expect('ok' in done && done.ok).toBe(true)
    expect(syncState.lastIngestAt).toBeInstanceOf(Date)
    expect(tables.get('workspace')?.get('w1')).toMatchObject({ hostInstanceId: 'inst-1' })

    const delta = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-2',
      mode: 'changes',
      cursor: 1,
      models: [{ model: 'Workspace', rows: [{ id: 'w1', name: 'Renamed', slug: 'personal' }] }],
    })
    expect('ok' in delta && delta.ok).toBe(true)
    expect(tables.get('workspace')?.get('w1')).toMatchObject({ name: 'Renamed' })
  })

  test('a desktop with a stranded epoch and a cloud with no copy recover on their own', async () => {
    // Both ends in the broken state SHO-241 shipped in: the desktop minted an
    // epoch whose snapshot never landed, and the cloud has no copy of it. The two
    // ends are wired together through the real `applyBatch`, so this asserts they
    // agree on the recovery — not just that each half behaves in isolation.
    const desktop = fakeDesktopDb({
      rows: { workspace: [{ id: 'w1', name: 'Samsara', slug: 'samsara' }] },
      orphanedState: true,
    })
    const cloud = fakeCloudDb({ noSnapshot: true })
    const modes: string[] = []

    const pusher = new MachineSyncPusher({
      prisma: desktop.db,
      getCloudUrl: () => 'https://studio.example',
      getApiKey: () => 'key-1',
      getInstanceId: () => 'inst-1',
      fetchImpl: (async (_url: string, init: any) => {
        const body = JSON.parse(init.body) as SyncBatchRequest
        modes.push(body.mode)
        const result = await applyBatch(ingestCtx(cloud.db), body as any)
        if ('code' in result) {
          return new Response(JSON.stringify({ error: { code: result.code, message: result.message } }), {
            status: 409,
          })
        }
        return new Response(JSON.stringify(result), { status: 200 })
      }) as unknown as typeof fetch,
    })

    await pusher.tick()

    expect(modes.every((mode) => mode === 'snapshot')).toBe(true)
    expect(pusher.status.copyReady).toBe(true)
    expect(pusher.status.lastError).toBeNull()
    // Both ends agree there is a copy: the cloud stored the workspace and
    // recorded when it accepted it, the desktop kept the epoch the cloud holds.
    expect(cloud.tables.get('workspace')?.get('w1')).toMatchObject({
      id: 'w1',
      hostInstanceId: 'inst-1',
    })
    expect(cloud.syncState.lastIngestAt).toBeInstanceOf(Date)
    expect(desktop.state.epoch).toBe(cloud.syncState.epoch)
    expect(desktop.state.lastIngestAt).toBeInstanceOf(Date)
  })

  test('a child row pointing at a workspace this machine does not own is refused', async () => {
    const { db } = fakeCloudDb()
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      models: [{ model: 'Project', rows: [{ id: 'p1', name: 'P', workspaceId: 'someone-else' }] }],
    })
    expect('code' in result && result.code).toBe('workspace_ownership')
  })

  test('a delete only removes a row of a workspace this machine hosts', async () => {
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([
      ['w1', { id: 'w1', hostInstanceId: 'inst-1' }],
      ['w2', { id: 'w2', hostInstanceId: null }],
    ]))
    tables.set('chatSession', new Map<string, FakeRow>([
      ['s-mine', { id: 's-mine', workspaceId: 'w1' }],
      ['s-theirs', { id: 's-theirs', workspaceId: 'w2' }],
    ]))
    const workspaceTable = new Map<string, FakeRow>([
      ['mine', { id: 'mine', sessionId: 's-mine' }],
      ['theirs', { id: 'theirs', sessionId: 's-theirs' }],
    ])
    tables.set('chatMessage', workspaceTable)

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      deletes: [
        { model: 'ChatMessage', recordId: 'mine' },
        { model: 'ChatMessage', recordId: 'theirs' },
      ],
    })

    expect('ok' in result && result.deleted).toBe(1)
    expect(workspaceTable.has('mine')).toBe(false)
    expect(workspaceTable.has('theirs')).toBe(true)
  })

  test('an object in a String column is stored as text, not refused (PERF-12)', () => {
    // The desktop's SQLite client JSON-parses `transcript` by name, but
    // Meeting.transcript is a String in the cloud.
    const meta = {
      model: {
        name: 'Meeting',
        fields: [
          { name: 'id', typeName: 'String', isList: false, isRelation: false },
          { name: 'transcript', typeName: 'String', isList: false, isRelation: false },
          { name: 'startedAt', typeName: 'DateTime', isList: false, isRelation: false },
          { name: 'data', typeName: 'Json', isList: false, isRelation: false },
        ],
      },
      columns: new Set(['id', 'transcript', 'startedAt', 'data']),
      required: [],
    } as any
    const startedAt = new Date('2026-10-28T00:00:00.000Z')
    const row = normaliseRow('Meeting', {
      id: 'mt1',
      transcript: [{ speaker: 'A', text: 'hi' }],
      startedAt,
      data: { keep: 'object' },
    }, meta)
    expect(row).toEqual({
      id: 'mt1',
      transcript: '[{"speaker":"A","text":"hi"}]',
      startedAt,
      data: { keep: 'object' },
    })
  })

  test('a snapshot row whose parent is not in the copy yet is skipped, not a 500 (PERF-14)', async () => {
    // Desktops up to 2.4.5 send StarredProject before Project, one model per
    // request: the parent cannot be there yet.
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w1', { id: 'w1', hostInstanceId: 'inst-1' }]]))
    tables.set('user', new Map([['u1', { id: 'u1' }]]))
    tables.set('project', new Map([['p-here', { id: 'p-here' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-2',
      mode: 'snapshot',
      cursor: 0,
      models: [{
        model: 'StarredProject',
        rows: [
          { id: 's-orphan', userId: 'u1', projectId: 'p-later', workspaceId: 'w1' },
          { id: 's-ok', userId: 'u1', projectId: 'p-here', workspaceId: 'w1' },
        ],
      }],
    })

    expect(result).toMatchObject({ ok: true, applied: 1, skipped: 1 })
    expect(tables.get('starredProject')?.has('s-ok')).toBe(true)
    expect(tables.get('starredProject')?.has('s-orphan')).toBe(false)
  })



  test('a completed snapshot never deletes what the cloud wrote into a hosted workspace (SHO-285)', async () => {
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w1', { id: 'w1', hostInstanceId: 'inst-1' }]]))
    tables.set('workItem', new Map<string, FakeRow>([['card-from-cloud', { id: 'card-from-cloud', workspaceId: 'w1' }]]))
    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-2',
      mode: 'snapshot',
      cursor: 0,
      models: [],
      snapshot: { complete: true },
    })
    expect('ok' in result && result.deleted).toBe(0)
    expect(tables.get('workItem')?.has('card-from-cloud')).toBe(true)
  })

  test('the same row edited on both sides: the later edit wins (SHO-285 AC4)', async () => {
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w1', { id: 'w1', hostInstanceId: 'inst-1' }]]))
    const cards = new Map<string, FakeRow>([
      ['card-1', { id: 'card-1', workspaceId: 'w1', title: 'cloud edit', updatedAt: new Date('2026-11-02T10:00:05Z') }],
    ])
    tables.set('workItem', cards)

    const older = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 2,
      models: [{ model: 'WorkItem', rows: [{ id: 'card-1', workspaceId: 'w1', title: 'desktop edit', updatedAt: '2026-11-02T10:00:01Z' }] }],
    })
    expect(older).toMatchObject({ ok: true, applied: 0 })
    expect(cards.get('card-1')?.title).toBe('cloud edit')

    const newer = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 3,
      models: [{ model: 'WorkItem', rows: [{ id: 'card-1', workspaceId: 'w1', title: 'later desktop edit', updatedAt: '2026-11-02T10:00:09Z' }] }],
    })
    expect(newer).toMatchObject({ ok: true, applied: 1 })
    expect(cards.get('card-1')?.title).toBe('later desktop edit')
  })

  test('unpairing hands a hosted workspace back to cloud compute and deletes nothing (SHO-285)', async () => {
    const updates: any[] = []
    const db: any = {
      workspace: {
        updateMany: async (args: any) => (updates.push(args), { count: 2 }),
      },
    }
    const released = await releaseHostedWorkspaces(db, 'inst-1')
    expect(released).toEqual({ workspaces: 2 })
    expect(updates).toEqual([{ where: { hostInstanceId: 'inst-1' }, data: { hostInstanceId: null } }])
  })

  test('a synced user becomes an ordinary account whatever the device sent (SHO-756)', async () => {
    const { db, tables } = fakeCloudDb()
    const result = await applyBatch(ingestCtx(db), {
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
              image: 'https://example.test/a.png',
              email: 'me@example.com',
              role: 'super_admin',
              adminScopes: ['analytics:read', 'creators:read'],
              emailVerified: true,
              bannedAt: new Date('2026-01-01T00:00:00Z'),
              banReason: 'spam',
              bannedByUserId: 'someone',
              homeRegion: 'eu-frankfurt-1',
              emailCanonical: 'me@example.com',
              nameCanonical: 'mac user',
              lifecycleEmailOptOutAt: new Date('2026-02-01T00:00:00Z'),
              firstCapHitAt: new Date('2026-03-01T00:00:00Z'),
              firstPreviewSeenAt: new Date('2026-04-01T00:00:00Z'),
              onboardingCompleted: true,
              onboardingIntent: 'build',
              signupIntent: '{}',
              buddyLook: '{}',
              lastSeenAnnouncementVersion: 'v9',
              isAdmin: true,
            },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 1 })
    const created = tables.get('user')?.get('u1')!
    expect(created).toMatchObject({
      id: 'u1',
      name: 'Mac User',
      image: 'https://example.test/a.png',
      email: 'u1@machines.shogo.invalid',
      role: 'user',
      adminScopes: [],
      emailVerified: false,
      bannedAt: null,
      banReason: null,
      bannedByUserId: null,
    })
    for (const field of [
      'homeRegion',
      'emailCanonical',
      'nameCanonical',
      'lifecycleEmailOptOutAt',
      'firstCapHitAt',
      'firstPreviewSeenAt',
      'onboardingCompleted',
      'onboardingIntent',
      'signupIntent',
      'buddyLook',
      'lastSeenAnnouncementVersion',
      'isAdmin',
    ]) {
      expect(created[field] ?? null).toBeNull()
    }
  })

  test('an existing cloud user is never overwritten from a device (SHO-756)', async () => {
    const { db, tables } = fakeCloudDb()
    tables.set('user', new Map([['u1', { id: 'u1', name: 'Cloud Name', role: 'user', adminScopes: [] }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        { model: 'User', rows: [{ id: 'u1', name: 'Device Name', role: 'super_admin', adminScopes: ['x'] }] },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 0 })
    expect(tables.get('user')?.get('u1')).toMatchObject({ name: 'Cloud Name', role: 'user', adminScopes: [] })
  })

  test("another account's Personal workspace is refused (SHO-756)", async () => {
    const { db, members, tables } = fakeCloudDb()
    tables.set(
      'workspace',
      new Map([
        [
          'personal-other',
          { id: 'personal-other', kind: 'personal', personalOwnerId: 'someone-else', slug: 'their-personal' },
        ],
      ]),
    )
    // A real account's Personal is refused outright, not skipped: only a device
    // account row (`@machines.shogo.invalid`) takes the legacy path.
    tables.set('user', new Map([['someone-else', { id: 'someone-else', email: 'someone@example.com' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            {
              id: 'personal-other',
              name: 'Mine now',
              slug: 'mine',
              kind: 'personal',
              personalOwnerId: 'someone-else',
            },
          ],
        },
        { model: 'Project', rows: [{ id: 'p1', name: 'P', workspaceId: 'personal-other' }] },
      ],
    })

    expect('code' in result && result.code).toBe('workspace_ownership')
    expect(members).toEqual([])
    expect(tables.get('project')?.get('p1')).toBeUndefined()
    expect(tables.get('workspace')?.get('personal-other')).toEqual({
      id: 'personal-other',
      kind: 'personal',
      personalOwnerId: 'someone-else',
      slug: 'their-personal',
    })
  })

  test('a Personal held by a device account row is skipped, not refused (SHO-756)', async () => {
    const { db, members, tables } = fakeCloudDb()
    const legacyRow = {
      id: 'personal-machine',
      kind: 'personal',
      personalOwnerId: 'u-machine',
      slug: 'local-personal',
    }
    tables.set('workspace', new Map([['personal-machine', { ...legacyRow }]]))
    tables.set('user', new Map([['u-machine', { id: 'u-machine', email: 'u-machine@machines.shogo.invalid' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            {
              id: 'personal-machine',
              name: 'Mine now',
              slug: 'mine',
              kind: 'personal',
              personalOwnerId: 'u-machine',
            },
          ],
        },
        { model: 'Project', rows: [{ id: 'p1', name: 'P', workspaceId: 'personal-machine' }] },
        {
          model: 'Member',
          rows: [{ id: 'm1', userId: 'cloud-user-1', workspaceId: 'personal-machine', projectId: null, role: 'owner' }],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 0, skipped: 3 })
    expect(tables.get('workspace')?.get('personal-machine')).toEqual(legacyRow)
    expect(tables.get('project')?.get('p1')).toBeUndefined()
    expect(members).toEqual([])
  })

  test('a legacy Personal this machine hosts keeps its identity and gains no owner row (SHO-756)', async () => {
    const { db, members, tables } = fakeCloudDb()
    const legacyRow = {
      id: 'personal-machine',
      kind: 'personal',
      personalOwnerId: 'u-machine',
      slug: 'local-personal',
      hostInstanceId: 'inst-1',
    }
    tables.set('workspace', new Map([['personal-machine', { ...legacyRow }]]))
    tables.set('user', new Map([['u-machine', { id: 'u-machine', email: 'u-machine@machines.shogo.invalid' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            {
              id: 'personal-machine',
              name: 'Mine now',
              slug: 'mine',
              kind: 'personal',
              personalOwnerId: 'cloud-user-1',
            },
          ],
        },
        { model: 'Project', rows: [{ id: 'p1', name: 'P', workspaceId: 'personal-machine' }] },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 1, skipped: 1 })
    expect(tables.get('workspace')?.get('personal-machine')).toEqual(legacyRow)
    expect(tables.get('project')?.get('p1')).toMatchObject({ name: 'P' })
    expect(members).toEqual([])
  })

  test('a new workspace cannot claim another account as owner or a parent it does not host (SHO-756)', async () => {
    const { db, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w-hosted', { id: 'w-hosted', hostInstanceId: 'inst-1' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Workspace',
          rows: [
            { id: 'w-child', name: 'Child', slug: 'child', personalOwnerId: 'someone-else', parentWorkspaceId: 'w-hosted' },
            { id: 'w-stray', name: 'Stray', slug: 'stray', parentWorkspaceId: 'w-foreign' },
            { id: 'w-batch-child', name: 'Batch child', slug: 'batch-child', parentWorkspaceId: 'w-batch-parent' },
            { id: 'w-batch-parent', name: 'Batch parent', slug: 'batch-parent' },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 4 })
    expect(tables.get('workspace')?.get('w-child')).toMatchObject({
      personalOwnerId: null,
      parentWorkspaceId: 'w-hosted',
      hostInstanceId: 'inst-1',
    })
    expect(tables.get('workspace')?.get('w-stray')).toMatchObject({ parentWorkspaceId: null })
    expect(tables.get('workspace')?.get('w-batch-child')).toMatchObject({ parentWorkspaceId: 'w-batch-parent' })
  })

  test('a row that names two workspaces is refused (SHO-756)', async () => {
    const { db, members, tables } = fakeCloudDb()
    tables.set(
      'workspace',
      new Map([
        ['w1', { id: 'w1', hostInstanceId: 'inst-1' }],
        ['w2', { id: 'w2', hostInstanceId: 'inst-OTHER' }],
      ]),
    )
    tables.set(
      'project',
      new Map([
        ['p1', { id: 'p1', workspaceId: 'w1' }],
        ['p2', { id: 'p2', workspaceId: 'w2' }],
      ]),
    )

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Member',
          rows: [{ id: 'm-cross', userId: 'u1', workspaceId: 'w1', projectId: 'p2', role: 'admin' }],
        },
      ],
    })

    expect('code' in result && result.code).toBe('workspace_ownership')
    expect(members).toEqual([])
  })

  test('a Member row inside a hosted workspace still applies its role, project-scoped included (SHO-756)', async () => {
    const { db, members, tables } = fakeCloudDb()
    tables.set('workspace', new Map([['w1', { id: 'w1', hostInstanceId: 'inst-1' }]]))
    tables.set('project', new Map([['p1', { id: 'p1', workspaceId: 'w1' }]]))

    const result = await applyBatch(ingestCtx(db), {
      epoch: 'epoch-1',
      mode: 'changes',
      cursor: 1,
      models: [
        {
          model: 'Member',
          rows: [
            { id: 'm-ws', userId: 'u1', workspaceId: 'w1', projectId: null, role: 'admin', isBillingAdmin: true },
            { id: 'm-proj', userId: 'u2', workspaceId: null, projectId: 'p1', role: 'member' },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true, applied: 2 })
    expect(members.find((row) => row.id === 'm-ws')).toMatchObject({ role: 'admin', isBillingAdmin: true })
    expect(members.find((row) => row.id === 'm-proj')).toMatchObject({ projectId: 'p1', role: 'member' })
  })

  test('cloud-owned columns do not move and a trigger belongs to the device account (SHO-756)', async () => {
    const { db, tables } = fakeCloudDb()
    const billedThrough = new Date('2026-12-31T00:00:00Z')
    tables.set(
      'workspace',
      new Map([
        [
          'w1',
          {
            id: 'w1',
            hostInstanceId: 'inst-1',
            instanceSize: 'large',
            runtimeDiskGiB: 200,
            diskAddonBilledThrough: billedThrough,
          },
        ],
      ]),
    )
    tables.set(
      'project',
      new Map([
        [
          'p1',
          { id: 'p1', workspaceId: 'w1', publishedAlwaysOn: true, workspaceDiskGiB: 50, publishStatus: 'live' },
        ],
      ]),
    )

    const result = await applyBatch(ingestCtx(db), {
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
              instanceSize: 'micro',
              runtimeDiskGiB: 1,
              diskAddonBilledThrough: new Date('2099-01-01T00:00:00Z'),
            },
          ],
        },
        {
          model: 'Project',
          rows: [
            {
              id: 'p1',
              name: 'P',
              workspaceId: 'w1',
              publishedAlwaysOn: false,
              workspaceDiskGiB: 1,
              publishStatus: 'failed',
            },
            {
              id: 'p-new',
              name: 'New',
              workspaceId: 'w1',
              publishedAlwaysOn: true,
              workspaceDiskGiB: 80,
              publishStatus: 'live',
              knativeServiceName: 'ksvc-x',
            },
          ],
        },
        {
          model: 'EventSubscription',
          rows: [
            {
              id: 'es1',
              workspaceId: 'w1',
              name: 'Trigger',
              eventType: 'member.joined',
              ownerUserId: 'someone-else',
              ownerKind: 'app',
            },
          ],
        },
      ],
    })

    expect(result).toMatchObject({ ok: true })
    expect(tables.get('workspace')?.get('w1')).toMatchObject({ instanceSize: 'large', runtimeDiskGiB: 200 })
    expect(tables.get('workspace')?.get('w1')?.diskAddonBilledThrough).toEqual(billedThrough)
    expect(tables.get('project')?.get('p1')).toMatchObject({
      publishedAlwaysOn: true,
      workspaceDiskGiB: 50,
      publishStatus: 'live',
    })
    const created = tables.get('project')?.get('p-new')!
    expect(created.publishedAlwaysOn).toBeUndefined()
    expect(created.workspaceDiskGiB).toBeUndefined()
    expect(created.publishStatus).toBeUndefined()
    expect(created.knativeServiceName).toBeUndefined()
    expect(tables.get('eventSubscription')?.get('es1')).toMatchObject({
      ownerUserId: 'cloud-user-1',
      ownerKind: 'user',
    })
  })

})
