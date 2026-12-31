// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Forking or importing a long chat must not make every later open re-download it.
 *
 * Both copy messages with `createMany`. They used to pass `createdAt` but not
 * `updatedAt`, so every copied row was stamped with one value: the time of the
 * copy.
 *
 * Chat history on the device is kept current by a delta keyed on `updatedAt`
 * (`GET /api/chat-messages/session/:id/changes?since=…`, SHO-260). The client
 * sends `cursor − 5 s` and merges what comes back. With one shared stamp that
 * matches the whole copy on every open:
 *
 *   - over `CHAT_CHANGES_CAP` rows the route answers `reset: true` and the panel
 *     downloads the first page again;
 *   - between one page (50) and the cap the route returns every row with
 *     `reset: false`, the panel's row-count check does not add up, and it
 *     downloads the first page anyway.
 *
 * So `reset: false` alone proves nothing: each spec also asserts that the delta
 * carries only a few rows.
 *
 * The chats are seeded straight into a real migrated SQLite database, so the
 * routes, `scopeChatMessages` and the Prisma client are the production ones.
 *
 * Run:
 *   bun test e2e/chat-fork-delta.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { strToU8, zipSync } from 'fflate'

// Must run before `lib/prisma` is imported: it replays the desktop migrations
// into a temp SQLite file and points the API's Prisma client at it.
import { setupChannelsTestDb } from '../apps/api/src/__tests__/helpers/channels-test-db'

const { dir: testDir } = setupChannelsTestDb()
// `runImport` writes workspace files (by default under the repo's `workspaces/`)
// and uploads them to S3 when it thinks it is in a cluster.
process.env.WORKSPACES_DIR = join(testDir, 'workspaces')
delete process.env.KUBERNETES_SERVICE_HOST
delete process.env.S3_WORKSPACES_BUCKET
afterAll(() => rmSync(testDir, { recursive: true, force: true }))

const { prisma } = await import('../apps/api/src/lib/prisma')
const { createChatSessionForkRoutes } = await import('../apps/api/src/routes/chat-session-fork')
const { runImport } = await import('../apps/api/src/routes/project-export-import')
const { createChatMessageEditRoutes, CHAT_CHANGES_CAP } = await import(
  '../apps/api/src/routes/chat-message-edits'
)
const {
  createChatMessageRoutes,
  setPrisma: setChatMessagePrisma,
  setChatMessageHooks,
} = await import('../apps/api/src/generated/chat-message.routes')

setChatMessagePrisma(prisma as any)
setChatMessageHooks({})

/** Rows in the seeded chat. Longer than CHAT_CHANGES_CAP, like a real long chat. */
const MESSAGE_COUNT = 260
/** Longer than one page (50) but under the cap: the other way a delta fails. */
const MID_MESSAGE_COUNT = 120
/** Bytes of `parts` per message — a screenshot, the way these chats actually grow. */
const PART_BYTES = 100_000
/** What a healthy delta may carry: the newest row, echoed back inside the 5 s skew window. */
const MAX_HEALTHY_DELTA_ROWS = 5
/** …and what it may weigh. A re-download of the transcript is megabytes. */
const MAX_HEALTHY_DELTA_BYTES = 1_000_000

const app = new Hono()
app.use('*', async (c, next) => {
  c.set('auth' as any, {
    isAuthenticated: true,
    userId: c.req.header('x-test-user-id') ?? 'unauthenticated',
    tunnelAuthenticated: false,
  })
  await next()
})
app.route('/api/chat-sessions', createChatSessionForkRoutes())
app.route('/api/chat-messages', createChatMessageEditRoutes())
app.route('/api/chat-messages', createChatMessageRoutes())

let ownerId = ''
let workspaceId = ''
let sourceSessionId = ''
let forkedSessionId = ''
/** A source chat whose rows already share one `updatedAt`, the way older chats do. */
let sharedStampSourceId = ''
let sharedStampForkId = ''
let midForkId = ''

function get(path: string, userId: string): Promise<Response> {
  return app.request(`http://localhost${path}`, {
    method: 'GET',
    headers: { 'x-test-user-id': userId },
  })
}

/** The newest row's `createdAt`, which is what a cold open seeds its cursor from. */
async function newestCreatedAt(sessionId: string): Promise<string> {
  const row = await prisma.chatMessage.findFirst({
    where: { sessionId },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  })
  return new Date(row!.createdAt as unknown as string).toISOString()
}

function minus5s(iso: string): string {
  return new Date(new Date(iso).getTime() - 5_000).toISOString()
}

async function delta(sessionId: string, since: string) {
  const res = await get(
    `/api/chat-messages/session/${sessionId}/changes?agent=technical&since=${encodeURIComponent(since)}`,
    ownerId,
  )
  expect(res.status).toBe(200)
  const text = await res.text()
  return {
    bytes: text.length,
    body: JSON.parse(text) as {
      items: any[]
      total: number
      cursor: string | null
      reset: boolean
    },
  }
}

beforeAll(async () => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const owner = await prisma.user.create({
    data: { name: 'fork-owner', email: `fork-owner-${suffix}@example.com` },
  })
  ownerId = owner.id
  const ws = await prisma.workspace.create({
    data: { name: 'Fork repro', slug: `fork-repro-${suffix}`, kind: 'team' },
  })
  workspaceId = ws.id
  await prisma.member.create({ data: { userId: owner.id, workspaceId: ws.id, role: 'owner' } })

  // A real chat: timestamps spread over hours, one row per turn. `updatedAt`
  // matches `createdAt` the way the streaming write leaves it.
  sourceSessionId = await seedLongChat(ws.id, owner.id, false)
  forkedSessionId = await forkAtNewest(sourceSessionId, owner.id)

  // Older chats can already carry one shared `updatedAt`. A fork must not
  // inherit that.
  sharedStampSourceId = await seedLongChat(ws.id, owner.id, true)
  sharedStampForkId = await forkAtNewest(sharedStampSourceId, owner.id)

  const midSourceId = await seedLongChat(ws.id, owner.id, false, MID_MESSAGE_COUNT)
  midForkId = await forkAtNewest(midSourceId, owner.id, MID_MESSAGE_COUNT)
}, 60_000)

async function seedLongChat(
  workspace: string,
  owner: string,
  sharedUpdatedAt: boolean,
  count = MESSAGE_COUNT,
) {
  const session = await prisma.chatSession.create({
    data: {
      name: 'Long chat',
      inferredName: 'Long chat',
      contextType: 'workspace',
      workspaceId: workspace,
      createdByUserId: owner,
    },
  })
  const base = Date.now() - count * 60_000
  const filler = 'QUJD'.repeat(Math.ceil(PART_BYTES / 4))
  await prisma.chatMessage.createMany({
    data: Array.from({ length: count }, (_, i) => {
      const at = new Date(base + i * 60_000)
      return {
        sessionId: session.id,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `message ${i + 1}`,
        parts: JSON.stringify([
          { type: 'text', text: `message ${i + 1}` },
          { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${filler}` },
        ]),
        agent: 'technical',
        createdAt: at,
        updatedAt: sharedUpdatedAt ? new Date(base + count * 60_000) : at,
      }
    }),
  })
  return session.id
}

async function forkAtNewest(
  sessionId: string,
  owner: string,
  count = MESSAGE_COUNT,
): Promise<string> {
  const target = await prisma.chatMessage.findFirst({
    where: { sessionId },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  })
  const res = await app.request(`http://localhost/api/chat-sessions/${sessionId}/fork`, {
    method: 'POST',
    headers: { 'x-test-user-id': owner, 'content-type': 'application/json' },
    body: JSON.stringify({ messageId: target!.id }),
  })
  expect(res.status).toBe(201)
  const body = (await res.json()) as { sessionId: string; messageCount: number }
  expect(body.messageCount).toBe(count)
  return body.sessionId
}

describe('a forked chat keeps the source chat\'s change history', () => {
  it('clones every message with its own `updatedAt`, not one stamp for the batch', async () => {
    const forked = await prisma.chatMessage.findMany({
      where: { sessionId: forkedSessionId },
      select: { updatedAt: true },
    })
    const distinct = new Set(
      forked.map((row) => new Date(row.updatedAt as unknown as string).getTime()),
    )
    // One value means the delta protocol can never tell a forked row from any
    // other forked row: `since` can only include or exclude the whole clone.
    expect(forked).toHaveLength(MESSAGE_COUNT)
    expect(distinct.size).toBe(MESSAGE_COUNT)
  })
})

describe('opening a forked chat does not re-download it', () => {
  it('a delta seeded from the newest message carries nothing but the skew-window row', async () => {
    const since = minus5s(await newestCreatedAt(forkedSessionId))
    const { bytes, body } = await delta(forkedSessionId, since)

    expect(body.reset).toBe(false)
    expect(body.items.length).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
    expect(bytes).toBeLessThan(MAX_HEALTHY_DELTA_BYTES)
  })

  it('the cursor it hands back converges: asking again does not re-send the transcript', async () => {
    const first = await delta(forkedSessionId, minus5s(await newestCreatedAt(forkedSessionId)))
    expect(first.body.cursor).not.toBeNull()

    let since = minus5s(first.body.cursor!)
    const seen: Array<{ rows: number; bytes: number }> = []
    for (let i = 0; i < 3; i += 1) {
      const next = await delta(forkedSessionId, since)
      expect(next.body.reset).toBe(false)
      seen.push({ rows: next.body.items.length, bytes: next.bytes })
      since = minus5s(next.body.cursor ?? first.body.cursor!)
    }

    // Every reopen after the first must be as small as a quiet chat's.
    for (const step of seen) {
      expect(step.rows).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
      expect(step.bytes).toBeLessThan(MAX_HEALTHY_DELTA_BYTES)
    }
  })

  it('a fork of a chat whose rows already share one `updatedAt` is still healthy', async () => {
    const shared = await prisma.chatMessage.findMany({
      where: { sessionId: sharedStampSourceId },
      select: { updatedAt: true },
    })
    expect(new Set(shared.map((r) => new Date(r.updatedAt as any).getTime())).size).toBe(1)

    const forked = await prisma.chatMessage.findMany({
      where: { sessionId: sharedStampForkId },
      select: { updatedAt: true },
    })
    expect(new Set(forked.map((r) => new Date(r.updatedAt as any).getTime())).size).toBe(
      MESSAGE_COUNT,
    )

    const { bytes, body } = await delta(sharedStampForkId, minus5s(await newestCreatedAt(sharedStampForkId)))
    expect(body.reset).toBe(false)
    expect(body.items.length).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
    expect(bytes).toBeLessThan(MAX_HEALTHY_DELTA_BYTES)
  })

  it('a fork longer than one page but under the cap does not re-send every row', async () => {
    const { bytes, body } = await delta(midForkId, minus5s(await newestCreatedAt(midForkId)))
    expect(body.reset).toBe(false)
    expect(body.total).toBe(MID_MESSAGE_COUNT)
    expect(body.items.length).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
    expect(bytes).toBeLessThan(MAX_HEALTHY_DELTA_BYTES)
  })

  it('a message sent in the fork after forking rides in on the delta', async () => {
    const first = await delta(forkedSessionId, minus5s(await newestCreatedAt(forkedSessionId)))
    expect(first.body.cursor).not.toBeNull()

    const at = new Date(Date.now() + 1_000)
    await prisma.chatMessage.create({
      data: {
        sessionId: forkedSessionId,
        role: 'user',
        content: 'a follow-up in the fork',
        agent: 'technical',
        createdAt: at,
        updatedAt: at,
      },
    })

    const next = await delta(forkedSessionId, minus5s(first.body.cursor!))
    expect(next.body.reset).toBe(false)
    // The new row plus whatever sits inside the 5 s skew window.
    expect(next.body.items.map((row: any) => row.content)).toContain('a follow-up in the fork')
    expect(next.body.items.length).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
    expect(next.body.total).toBe(MESSAGE_COUNT + 1)
    expect(next.body.cursor).toBe(at.toISOString())
  })

  it('the source chat is unaffected — the same probe is already small', async () => {
    const since = minus5s(await newestCreatedAt(sourceSessionId))
    const { bytes, body } = await delta(sourceSessionId, since)
    expect(body.reset).toBe(false)
    expect(body.items.length).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
    expect(bytes).toBeLessThan(MAX_HEALTHY_DELTA_BYTES)
    // And the cap really is the boundary the forked chat is tripping over.
    expect(MESSAGE_COUNT).toBeGreaterThan(CHAT_CHANGES_CAP)
    expect(workspaceId).toBeTruthy()
  })
})

describe('an imported chat keeps its own change history', () => {
  let importedSessionId = ''

  beforeAll(async () => {
    // Recent times on purpose: `/changes` resets anything older than 30 days.
    const base = Date.now() - MESSAGE_COUNT * 60_000
    const iso = (i: number) => new Date(base + i * 60_000).toISOString()
    const newest = iso(MESSAGE_COUNT - 1)
    const zip = zipSync({
      'project.json': strToU8(
        JSON.stringify({ version: '1.1', project: { name: 'Imported long chat', schemas: [] } }),
      ),
      'chat-history/s-1.json': strToU8(
        JSON.stringify({
          session: {
            inferredName: 'Long chat',
            contextType: 'project',
            createdAt: iso(0),
            updatedAt: newest,
            lastActiveAt: newest,
          },
          // Text only: a `data:` file part would be uploaded to S3.
          messages: Array.from({ length: MESSAGE_COUNT }, (_, i) => ({
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: `message ${i + 1}`,
            parts: JSON.stringify([{ type: 'text', text: `message ${i + 1}` }]),
            createdAt: iso(i),
          })),
        }),
      ),
    })

    const result = await runImport(
      zip,
      workspaceId,
      ownerId,
      { includeChats: true, runBootstrap: false },
      () => {},
    )
    if (!result.ok) throw new Error(result.error)
    // `ok` is true even when a chat fails to import.
    expect(result.stats).toMatchObject({ chatsImported: 1, chatsSkipped: 0 })
    const session = await prisma.chatSession.findFirstOrThrow({
      where: { contextType: 'project', contextId: result.project.id },
      select: { id: true },
    })
    importedSessionId = session.id
  }, 60_000)

  it('stamps every imported message with its own `createdAt`', async () => {
    const rows = await prisma.chatMessage.findMany({
      where: { sessionId: importedSessionId },
      select: { createdAt: true, updatedAt: true },
    })
    expect(rows).toHaveLength(MESSAGE_COUNT)
    const drifted = rows.filter(
      (row) =>
        new Date(row.updatedAt as any).getTime() !== new Date(row.createdAt as any).getTime(),
    )
    expect(drifted).toHaveLength(0)
  })

  it('a delta seeded from the newest message carries only the skew-window row', async () => {
    const since = minus5s(await newestCreatedAt(importedSessionId))
    const { bytes, body } = await delta(importedSessionId, since)
    expect(body.reset).toBe(false)
    expect(body.total).toBe(MESSAGE_COUNT)
    expect(body.items.length).toBeLessThanOrEqual(MAX_HEALTHY_DELTA_ROWS)
    expect(bytes).toBeLessThan(MAX_HEALTHY_DELTA_BYTES)
  })
})
