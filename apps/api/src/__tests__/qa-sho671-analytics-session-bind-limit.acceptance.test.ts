// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-671, tool-call reads on a workspace with thousands of
 * chat sessions.
 *
 * The Usage tab failed on Russell's desktop with
 *
 *   Invalid `prisma.toolCallLog.count()` invocation:
 *   The query parameter limit supported by your database is exceeded.
 *
 * because the workspace's session ids travelled to Prisma as one `in` list, and
 * the SQLite adapter the desktop runs declares **999 binds per statement**
 * (`maxBindValues` in `prisma-adapter-bun-sqlite`); Local User Personal holds
 * 3,184 sessions. This pins the fix against a real SQLite database — the
 * desktop track — not a mock:
 *
 *   1. The fixture is past that ceiling, and every reader pages the ids
 *      instead of binding the list: each statement carries at most
 *      `SESSION_ID_CHUNK_SIZE` ids and every id reaches exactly one statement.
 *   2. The Usage dashboard, the usage summary and the member insights load on
 *      that fixture and report the same numbers an independent SQL count does.
 *   3. The engagement collectors read the same rows, prompts and counts.
 *   4. An empty workspace, a project scope and a user scope are unchanged.
 *
 * The cap is asserted as a property of the statements issued, not by re-throwing
 * P2029: a Prisma build may split an oversized list itself, which would hide the
 * failure here while leaving the 999-bind ceiling in place on a build that does
 * not (that is the shape this card removes).
 *
 *   cd apps/api && bun test ./src/__tests__/qa-sho671-analytics-session-bind-limit.acceptance.test.ts
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const analytics = await import('../services/analytics.service')
const engagement = await import('../services/engagement-analytics.service')
const { SESSION_ID_CHUNK_SIZE } = await import('../services/session-id-chunks')
const db = prisma as any

/** Over the 999-bind ceiling, the way Local User Personal (3,184) is. */
const SESSIONS = 1_500
/** Sessions that belong to the workspace through its project, not directly. */
const PROJECT_SESSIONS = 500
/** Tool calls per session. */
const CALLS_PER_SESSION = 2
/** Attributed prompts: one per session, on the first this many sessions. */
const ATTRIBUTED_PROMPTS = 800
/** Prompts with no stamped author and no session owner. */
const UNATTRIBUTED_PROMPTS = 100

/** Lines each session's two calls add: 3 + 1. */
const LINES_PER_SESSION = 4

const IN_WINDOW = new Date(Date.now() - 60 * 60 * 1000)
const OUT_OF_WINDOW = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)

/** Every seeded row sits inside this window, with a minute of slack either way. */
function activityWindow() {
  return { from: new Date(IN_WINDOW.getTime() - 60_000), to: new Date(Date.now() + 60_000) }
}

let workspaceId = ''
let projectId = ''
let memberId = ''
let emptyWorkspaceId = ''

const sessionIds: string[] = []

/** `?` on SQLite, `$1..$n` on Postgres — the suite runs on either track. */
function directSql(build: (bind: (value: unknown) => string) => string): { sql: string; values: unknown[] } {
  const values: unknown[] = []
  const bind = (value: unknown) => {
    values.push(value)
    return process.env.CHANNELS_TEST_PG_URL ? `$${values.length}` : '?'
  }
  return { sql: build(bind), values }
}

/**
 * The expected tool-call count, written as its own query: the workspace's
 * sessions resolve inside SQL, exactly as the service does it, but without
 * touching the service's code.
 */
async function directToolCallCount(since: Date): Promise<number> {
  const { sql, values } = directSql((bind) => (
    'SELECT COUNT(*) AS "count" FROM "tool_call_logs" tc'
      + ` WHERE tc."status" = ${bind('complete')} AND tc."createdAt" >= ${bind(since)}`
      + ' AND tc."chatSessionId" IN ('
      + `SELECT "id" FROM "chat_sessions" WHERE "workspaceId" = ${bind(workspaceId)}`
      + ' UNION ALL SELECT cs."id" FROM "chat_sessions" cs'
      + ` JOIN "projects" p ON p."id" = cs."contextId" WHERE p."workspaceId" = ${bind(workspaceId)})`
  ))
  const [row] = await db.$queryRawUnsafe(sql, ...values)
  return Number(row?.count ?? 0)
}

beforeAll(async () => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const member = await db.user.create({
    data: { name: 'Sho671 Member', email: `sho671-${suffix}@example.com` },
  })
  memberId = member.id
  const workspace = await db.workspace.create({
    data: { name: 'SHO-671', slug: `sho671-${suffix}`, kind: 'team' },
  })
  workspaceId = workspace.id
  projectId = (await db.project.create({ data: { name: 'SHO-671 project', workspaceId } })).id
  emptyWorkspaceId = (await db.workspace.create({
    data: { name: 'SHO-671 empty', slug: `sho671-empty-${suffix}`, kind: 'team' },
  })).id

  const sessions: any[] = []
  for (let i = 0; i < SESSIONS; i += 1) {
    const id = crypto.randomUUID()
    sessionIds.push(id)
    const inProject = i >= SESSIONS - PROJECT_SESSIONS
    sessions.push({
      id,
      name: `session ${i}`,
      inferredName: `session ${i}`,
      contextType: inProject ? 'project' : 'workspace',
      contextId: inProject ? projectId : null,
      workspaceId: inProject ? null : workspaceId,
      createdAt: IN_WINDOW,
      lastActiveAt: IN_WINDOW,
    })
  }
  await db.chatSession.createMany({ data: sessions })

  const calls: any[] = []
  for (const sessionId of sessionIds) {
    calls.push(
      {
        chatSessionId: sessionId,
        messageId: crypto.randomUUID(),
        toolName: 'write_file',
        status: 'complete',
        userId: memberId,
        linesAdded: 3,
        linesRemoved: 0,
        createdAt: IN_WINDOW,
      },
      {
        chatSessionId: sessionId,
        messageId: crypto.randomUUID(),
        toolName: 'edit_file',
        status: 'complete',
        userId: memberId,
        linesAdded: 1,
        linesRemoved: 1,
        createdAt: IN_WINDOW,
      },
    )
  }
  expect(calls.length).toBe(SESSIONS * CALLS_PER_SESSION)
  await db.toolCallLog.createMany({ data: calls })

  // A full window of an out-of-window row: the period must keep excluding it.
  await db.toolCallLog.create({
    data: {
      chatSessionId: sessionIds[0],
      messageId: crypto.randomUUID(),
      toolName: 'write_file',
      status: 'complete',
      userId: memberId,
      createdAt: OUT_OF_WINDOW,
    },
  })

  const prompts: any[] = []
  for (let i = 0; i < ATTRIBUTED_PROMPTS; i += 1) {
    prompts.push({
      sessionId: sessionIds[i],
      role: 'user',
      agent: 'technical',
      authorUserId: memberId,
      content: `prompt ${i}`,
      createdAt: IN_WINDOW,
    })
  }
  for (let i = 0; i < UNATTRIBUTED_PROMPTS; i += 1) {
    prompts.push({
      sessionId: sessionIds[ATTRIBUTED_PROMPTS + i],
      role: 'user',
      agent: 'technical',
      authorUserId: null,
      content: `unattributed ${i}`,
      createdAt: IN_WINDOW,
    })
  }
  await db.chatMessage.createMany({ data: prompts })
})

/** Every session-id list a Prisma reader binds while `run` executes. */
async function captureSessionIdLists(run: () => Promise<unknown>): Promise<number[]> {
  const lists: number[] = []
  const sizes = (args: any) => {
    const value = args?.where?.chatSessionId?.in
      ?? args?.where?.AND?.[0]?.sessionId?.in
      ?? args?.where?.session?.AND?.[0]?.id?.in
    lists.push(Array.isArray(value) ? value.length : 0)
  }
  const original = {
    toolCalls: db.toolCallLog.findMany.bind(db.toolCallLog),
    prompts: db.chatMessage.findMany.bind(db.chatMessage),
    promptCount: db.chatMessage.count.bind(db.chatMessage),
  }
  db.toolCallLog.findMany = async (args: any) => (sizes(args), original.toolCalls(args))
  db.chatMessage.findMany = async (args: any) => (sizes(args), original.prompts(args))
  db.chatMessage.count = async (args: any) => (sizes(args), original.promptCount(args))
  try {
    await run()
  } finally {
    db.toolCallLog.findMany = original.toolCalls
    db.chatMessage.findMany = original.prompts
    db.chatMessage.count = original.promptCount
  }
  return lists
}

describe('SHO-671: a workspace over the bind limit', () => {
  test('the workspace holds more sessions than one statement may bind', async () => {
    const ids = await analytics.workspaceSessionIds([workspaceId])
    expect(ids.length).toBe(SESSIONS)
    // The ceiling the desktop adapter declares; one `in` list of these ids is
    // the query that failed.
    expect(ids.length).toBeGreaterThan(999)
  })

  test('the readers page the ids, never binding the whole list', async () => {
    // getMemberInsights: one tool-call read per page.
    const memberLists = await captureSessionIdLists(() => analytics.getMemberInsights(workspaceId, '30d'))
    const pages = Math.ceil(SESSIONS / SESSION_ID_CHUNK_SIZE)
    expect(memberLists).toHaveLength(pages)
    expect(memberLists.reduce((sum, size) => sum + size, 0)).toBe(SESSIONS)
    for (const size of memberLists) {
      expect(size).toBeGreaterThan(0)
      expect(size).toBeLessThanOrEqual(SESSION_ID_CHUNK_SIZE)
    }

    // collectActivity: tool calls, prompts and the unattributed count.
    const engagementLists = await captureSessionIdLists(() =>
      engagement.collectActivity({ workspaceId }, activityWindow()))
    expect(engagementLists).toHaveLength(pages * 3)
    for (const size of engagementLists) {
      expect(size).toBeGreaterThan(0)
      expect(size).toBeLessThanOrEqual(SESSION_ID_CHUNK_SIZE)
    }
  })

  test('the Usage dashboard loads and its tool-call tile is the SQL count', async () => {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    const expected = await directToolCallCount(since)
    expect(expected).toBe(SESSIONS * CALLS_PER_SESSION)

    const dashboard = await analytics.getUsageDashboard({ workspaceId }, { period: '30d' })
    expect(dashboard.summary.totals.totalToolCalls).toBe(expected)
  })

  test('the usage summary loads and counts the same calls', async () => {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    const expected = await directToolCallCount(since)

    const summary = await analytics.getUsageSummary({ workspaceId }, '30d')
    expect(summary.totals.totalToolCalls).toBe(expected)
  })

  test('the member insights read every tool call, chunked by session', async () => {
    const insights = await analytics.getMemberInsights(workspaceId, '30d')
    expect(insights.total).toBe(1)
    const row = insights.rows[0]
    expect(row.userId).toBe(memberId)
    expect(row.filesEdited).toBe(SESSIONS * CALLS_PER_SESSION)
    expect(row.linesAdded).toBe(SESSIONS * LINES_PER_SESSION)
    expect(row.linesRemoved).toBe(SESSIONS)
  })

  test('engagement collects the same tool calls and prompts', async () => {
    const window = activityWindow()
    const activity = await engagement.collectActivity({ workspaceId }, window)
    expect(activity.tools.length).toBe(SESSIONS * CALLS_PER_SESSION)
    expect(activity.tools.every((t) => t.userId === memberId)).toBe(true)
    expect(activity.chatPrompts.length).toBe(ATTRIBUTED_PROMPTS)
    expect(activity.unattributedChatPrompts).toBe(UNATTRIBUTED_PROMPTS)

    const stats = await engagement.getEngagementStats({ workspaceId }, '30d', 'UTC', window)
    expect(stats).toBeTruthy()
  })
})

describe('SHO-671: scopes that were already correct stay correct', () => {
  test('a workspace with no sessions is zero tool calls and empty lists', async () => {
    const dashboard = await analytics.getUsageDashboard({ workspaceId: emptyWorkspaceId }, { period: '30d' })
    expect(dashboard.summary.totals.totalToolCalls).toBe(0)

    const summary = await analytics.getUsageSummary({ workspaceId: emptyWorkspaceId }, '30d')
    expect(summary.totals.totalToolCalls).toBe(0)

    const insights = await analytics.getMemberInsights(emptyWorkspaceId, '30d')
    expect(insights.rows).toEqual([])

    const activity = await engagement.collectActivity({ workspaceId: emptyWorkspaceId }, activityWindow())
    expect(activity.tools).toEqual([])
    expect(activity.chatPrompts).toEqual([])
    expect(activity.unattributedChatPrompts).toBe(0)
  })

  test('a project scope counts only its own sessions', async () => {
    const direct = directSql((bind) => (
      'SELECT COUNT(*) AS "count" FROM "tool_call_logs" tc'
        + ' JOIN "chat_sessions" cs ON cs."id" = tc."chatSessionId"'
        + ` WHERE tc."status" = ${bind('complete')} AND cs."contextId" = ${bind(projectId)}`
    ))
    const [row] = await db.$queryRawUnsafe(direct.sql, ...direct.values)
    expect(Number(row.count)).toBe(PROJECT_SESSIONS * CALLS_PER_SESSION)

    const dashboard = await analytics.getUsageDashboard(
      { workspaceId, projectId },
      { period: '30d' },
    )
    expect(dashboard.summary.totals.totalToolCalls).toBe(PROJECT_SESSIONS * CALLS_PER_SESSION)
  })

  test('a user scope counts that user and nobody else', async () => {
    const expected = SESSIONS * CALLS_PER_SESSION
    const dashboard = await analytics.getUsageDashboard(
      { workspaceId, userId: memberId },
      { period: '30d' },
    )
    expect(dashboard.summary.totals.totalToolCalls).toBe(expected)

    const other = await db.user.create({
      data: { name: 'Sho671 Other', email: `sho671-other-${crypto.randomUUID().slice(0, 8)}@example.com` },
    })
    const theirs = await analytics.getUsageDashboard(
      { workspaceId, userId: other.id },
      { period: '30d' },
    )
    expect(theirs.summary.totals.totalToolCalls).toBe(0)
  })
})
