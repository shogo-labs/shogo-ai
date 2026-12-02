// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One `[Task update]` per agent per card (SHO-636), against a real database.
 *
 * A hand-off watch lives for the card's whole life and is re-armed after every
 * delivery, so every chat that ever handed the card off or waited on it woke on
 * every milestone: DEMO-45's move to review completed 7 watches across 5 chats
 * for 2 agents. SHO-604 batches a chat's wakes and SHO-369 keeps one wake per
 * task, so neither could stop this — the fan-out is per chat, not per wake.
 *
 * These rows are created directly (not through `createTask`, which now keeps one
 * watch per chat per card) because that is the state already in the field.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const tasks = await import('../services/background-tasks.service')

const db = prisma as any
let seed: SeededWorkspace
let board: any
let workColumn: any
let reviewColumn: any
let conversation: any

/** The pattern `board-tools.ts` arms a hand-off watch with. */
const HANDOFF_UNTIL = 'moved to [^\\n]*\\((review|waiting|done|dismissed)\\)|(^|\\n)agent (stopped|failed)'

beforeAll(async () => {
  seed = await seedWorkspace(db)
  const suffix = crypto.randomUUID().slice(0, 8)
  board = await db.board.create({
    data: { workspaceId: seed.workspaceId, name: 'Dev', slug: `dev-${suffix}`, keyPrefix: 'DEV' },
  })
  workColumn = await db.boardColumn.create({
    data: { boardId: board.id, name: 'In progress', category: 'active', position: 0, agentRef: `project:${seed.projectId}` },
  })
  reviewColumn = await db.boardColumn.create({
    data: { boardId: board.id, name: 'QA & Review', category: 'review', position: 1 },
  })
  conversation = await db.conversation.create({ data: { workspaceId: seed.workspaceId, name: 'shogo-dev' } })
})

afterEach(async () => {
  tasks._testing.clearTimers()
  await db.chatQueuedMessage.deleteMany({})
  await db.backgroundTask.deleteMany({})
})

afterAll(async () => {
  tasks._testing.clearTimers()
  await db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

let cardNumber = 0

/** A card in the active column, held by the project agent. */
async function newCard(opts: { threadRootId?: string } = {}): Promise<any> {
  cardNumber++
  return db.workItem.create({
    data: {
      workspaceId: seed.workspaceId,
      boardId: board.id,
      columnId: workColumn.id,
      key: `DEV-${cardNumber}`,
      number: cardNumber,
      title: `Card ${cardNumber}`,
      assigneeAgentRef: `project:${seed.projectId}`,
      ...(opts.threadRootId ? { threadRootMessageId: opts.threadRootId } : {}),
    },
  })
}

/** A chat the workspace agent answers in (no project context). */
async function workspaceSession(name: string): Promise<string> {
  const session = await db.chatSession.create({
    data: { inferredName: name, contextType: 'workspace', workspaceId: seed.workspaceId, createdByUserId: seed.owner },
  })
  return session.id
}

/** A chat scoped to the project agent. */
async function projectSession(name: string): Promise<string> {
  const session = await db.chatSession.create({
    data: { inferredName: name, contextType: 'project', contextId: seed.projectId, createdByUserId: seed.owner },
  })
  return session.id
}

let watchNumber = 0

/** A live hand-off watch, as the runtime minted it before the fix. */
async function legacyWatch(chatSessionId: string, itemId: string, createdAt: Date): Promise<any> {
  watchNumber++
  return db.backgroundTask.create({
    data: {
      id: `t_w${String(watchNumber).padStart(7, '0')}`,
      chatSessionId,
      source: 'work_item',
      targetRef: itemId,
      title: 'a card',
      until: HANDOFF_UNTIL,
      expiresAt: new Date(Date.now() + tasks.CARD_TASK_TTL_MS),
      createdAt,
    },
  })
}

/** DEMO-45's shape: 3 workspace-agent chats and 2 project-agent chats hold 7 watches on one card. */
async function sevenWatches(card: any): Promise<{ sessions: string[]; watches: any[]; keepers: any[] }> {
  const ws1 = await workspaceSession('sweep')
  const ws2 = await workspaceSession('status')
  const ws3 = await workspaceSession('card thread')
  const p1 = await projectSession('dev 2: a')
  const p2 = await projectSession('dev 2: b')
  const start = Date.now() - 60_000
  const at = (i: number) => new Date(start + i * 1_000)
  const watches = [
    await legacyWatch(ws1, card.id, at(0)),
    await legacyWatch(ws1, card.id, at(1)),
    await legacyWatch(ws2, card.id, at(2)),
    await legacyWatch(ws2, card.id, at(3)),
    await legacyWatch(ws3, card.id, at(4)),
    await legacyWatch(p1, card.id, at(5)),
    await legacyWatch(p2, card.id, at(6)),
  ]
  // The newest watch of each agent is the one that keeps the update.
  return { sessions: [ws1, ws2, ws3, p1, p2], watches, keepers: [watches[4]!, watches[6]!] }
}

function moveEvent(column: string, category: string) {
  return {
    kind: 'moved',
    line: `moved to ${column} (${category})`,
    card: {
      to: { columnId: reviewColumn.id, column, category },
      assigneeAgentRef: `project:${seed.projectId}`,
    },
  }
}

async function settleAll(card: any): Promise<void> {
  const applied = await tasks.emitTaskEvent('work_item', card.id, moveEvent('QA & Review', 'review'))
  expect(applied).toBe(7)
  // The settle scheduled a coalesced wake per chat; the test drives the queue.
  tasks._testing.clearTimers()
}

async function enqueueAll(sessions: string[]): Promise<any[]> {
  for (const session of sessions) await tasks.enqueueTaskWake(session, { dispatch: false })
  return db.chatQueuedMessage.findMany({ where: { kind: 'task_notification', status: 'pending' }, orderBy: { createdAt: 'asc' } })
}

const wakeIds = (rows: any[]) => rows.flatMap((row) => tasks.taskWakeIdsFromBody(row.body))

describe('one update per agent per card', () => {
  test('DEMO-45: 7 watches in 5 chats for 2 agents deliver exactly 2 updates', async () => {
    const card = await newCard()
    const { sessions, watches, keepers } = await sevenWatches(card)
    await settleAll(card)

    const queued = await enqueueAll(sessions)
    expect(queued).toHaveLength(2)
    expect(new Set(wakeIds(queued))).toEqual(new Set(keepers.map((w) => w.id)))
    expect(new Set(queued.map((row) => row.sessionId))).toEqual(new Set(keepers.map((w) => w.chatSessionId)))

    const rows = await db.backgroundTask.findMany({ where: { targetRef: card.id }, orderBy: { id: 'asc' } })
    const collapsed = rows.filter((row) => row.consumed)
    expect(collapsed.map((row) => row.id)).toEqual(
      watches.filter((w) => !keepers.includes(w)).map((w) => w.id).sort(),
    )
    for (const row of collapsed) expect(row.summary).toBe('sent to another chat of the same agent')
  })

  test('re-arming the two keepers does not fan the next move out again', async () => {
    const card = await newCard()
    const { sessions, keepers } = await sevenWatches(card)
    await settleAll(card)
    expect(await enqueueAll(sessions)).toHaveLength(2)

    await tasks.deliveredTaskWake(keepers.map((w) => w.id))
    const running = await db.backgroundTask.findMany({ where: { targetRef: card.id, status: 'running' } })
    expect(running.map((row) => row.id).sort()).toEqual(keepers.map((w) => w.id).sort())

    // The dispatcher consumed the delivered wakes; a second milestone starts over.
    await db.chatQueuedMessage.deleteMany({})
    const applied = await tasks.emitTaskEvent('work_item', card.id, moveEvent('Done', 'done'))
    expect(applied).toBe(2)
    tasks._testing.clearTimers()

    const queued = await enqueueAll(sessions)
    expect(queued).toHaveLength(2)
    expect(new Set(wakeIds(queued))).toEqual(new Set(keepers.map((w) => w.id)))
  })

  test('a held watch released with releaseTasks still gives one update per agent', async () => {
    const root = `msg-${crypto.randomUUID().slice(0, 8)}`
    await db.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        workspaceId: seed.workspaceId,
        seq: 1,
        text: 'Working the card',
        authorType: 'agent',
        agentStatus: 'running',
        threadRootId: root,
      },
    })
    const card = await newCard({ threadRootId: root })
    const { sessions, keepers } = await sevenWatches(card)

    await settleAll(card)
    const held = await tasks.heldCardTasks(card.id)
    expect(held).toHaveLength(7)
    for (const row of held) expect(row.heldUntil).not.toBeNull()

    await tasks.releaseTasks(held, 'pushed the fix')
    tasks._testing.clearTimers()
    const queued = await enqueueAll(sessions)
    expect(queued).toHaveLength(2)
    expect(new Set(wakeIds(queued))).toEqual(new Set(keepers.map((w) => w.id)))
  })

  test('a hold that expires through enqueueTaskWake still gives one update per agent', async () => {
    const root = `msg-${crypto.randomUUID().slice(0, 8)}`
    await db.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        workspaceId: seed.workspaceId,
        seq: 2,
        text: 'Still working the card',
        authorType: 'agent',
        agentStatus: 'running',
        threadRootId: root,
      },
    })
    const card = await newCard({ threadRootId: root })
    const { sessions, keepers } = await sevenWatches(card)
    await settleAll(card)

    await db.backgroundTask.updateMany({
      where: { targetRef: card.id },
      data: { heldUntil: new Date(Date.now() - 1_000) },
    })
    const queued = await enqueueAll(sessions)
    expect(queued).toHaveLength(2)
    expect(new Set(wakeIds(queued))).toEqual(new Set(keepers.map((w) => w.id)))
  })

  test('concurrent enqueues for all 5 chats still deliver exactly 2', async () => {
    const card = await newCard()
    const { sessions, keepers } = await sevenWatches(card)
    await settleAll(card)

    await Promise.all(sessions.map((session) => tasks.enqueueTaskWake(session, { dispatch: false })))
    const queued = await db.chatQueuedMessage.findMany({ where: { kind: 'task_notification', status: 'pending' } })
    expect(queued).toHaveLength(2)
    expect(new Set(wakeIds(queued))).toEqual(new Set(keepers.map((w) => w.id)))
  })
})

describe('createTask keeps one live watch per chat per card', () => {
  test('a second create for the same chat and card reuses the row, upgrading `until`', async () => {
    const card = await newCard()
    const chat = await workspaceSession('a chat')
    const first = await tasks.createTask({
      id: 't_first001', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card',
    })
    expect(first.until).toBeNull()
    // Any hand-off after a restart mints a new id; the row is the watch.
    await db.backgroundTask.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() + 1_000) } })

    const second = await tasks.createTask({
      id: 't_second01', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card', until: HANDOFF_UNTIL,
    })
    expect(second.id).toBe(first.id)
    expect(second.until).toBe(HANDOFF_UNTIL)
    expect(second.expiresAt.getTime()).toBeGreaterThan(Date.now() + tasks.CARD_TASK_TTL_MS - 60_000)

    // A create without `until` never clears the hand-off pattern.
    const third = await tasks.createTask({
      id: 't_third001', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card',
    })
    expect(third.id).toBe(first.id)
    expect(third.until).toBe(HANDOFF_UNTIL)
  })

  test('a watch that ran past its time limit is dead, not adopted', async () => {
    const card = await newCard()
    const chat = await workspaceSession('a chat')
    const first = await tasks.createTask({
      id: 't_stale0001', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card', until: HANDOFF_UNTIL,
    })
    // Past its 7-day limit: the next create's `expireStale` gives up on it
    // (`failed`, `notify: false`). Adopting that row would leave the chat deaf
    // to the card for good, since nothing settles or re-arms it again.
    await db.backgroundTask.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 60_000) } })

    const fresh = await tasks.createTask({
      id: 't_stale0002', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card', until: HANDOFF_UNTIL,
    })
    expect(fresh.id).toBe('t_stale0002')
    expect(fresh.status).toBe('running')
    expect(fresh.notify).toBe(true)

    const dead = await db.backgroundTask.findUnique({ where: { id: first.id } })
    expect(dead.status).toBe('failed')
    expect(dead.notify).toBe(false)
  })

  test('a watch whose wake is already claimed does not stand in for the next one', async () => {
    const card = await newCard()
    const chat = await workspaceSession('a chat')
    const first = await tasks.createTask({
      id: 't_claim0001', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card', until: HANDOFF_UNTIL,
    })
    // Settled by the engineer's finish, then claimed by `enqueueTaskWake` and not
    // delivered: its wake is queued for this milestone and the row only returns
    // to `running` when that wake runs.
    expect(await tasks.emitTaskEvent('work_item', card.id, moveEvent('QA & Review', 'review'))).toBe(1)
    tasks._testing.clearTimers()
    expect(await tasks.enqueueTaskWake(chat, { dispatch: false })).toBe(true)
    const claimed = await db.backgroundTask.findUnique({ where: { id: first.id } })
    expect(claimed.notifiedAt).not.toBeNull()
    expect(claimed.consumed).toBe(false)

    // The card moves again before that wake lands (samsara replay P1-7): the
    // next create has to mint a watch, or the card goes unwatched until the
    // older wake is delivered, and a tag in the card thread runs no one.
    const fresh = await tasks.createTask({
      id: 't_claim0002', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card', until: HANDOFF_UNTIL,
    })
    expect(fresh.id).toBe('t_claim0002')
    expect(fresh.status).toBe('running')
    expect(fresh.notifiedAt).toBeNull()
  })

  test('a watch that is consumed or cancelled does get a new row', async () => {
    const card = await newCard()
    const chat = await workspaceSession('a chat')
    const first = await tasks.createTask({
      id: 't_old00001', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card',
    })
    await db.backgroundTask.update({ where: { id: first.id }, data: { status: 'cancelled', consumed: true } })
    const fresh = await tasks.createTask({
      id: 't_new00001', chatSessionId: chat, source: 'work_item', targetRef: card.id, title: 'DEV card',
    })
    expect(fresh.id).toBe('t_new00001')
  })

  test('project calls and agent replies are not deduped by targetRef', async () => {
    const chat = await workspaceSession('a chat')
    const call = await tasks.createTask({
      id: 't_call0001', chatSessionId: chat, source: 'project_call', targetRef: 'proj:run-1', title: 'call',
    })
    const again = await tasks.createTask({
      id: 't_call0002', chatSessionId: chat, source: 'project_call', targetRef: 'proj:run-1', title: 'call',
    })
    expect(again.id).toBe('t_call0002')
    expect(again.id).not.toBe(call.id)

    const [reply] = await tasks.createReplyTasks(chat, 'msg-1', [{ projectId: seed.projectId, name: 'Billing Bot' }])
    const [replyAgain] = await tasks.createReplyTasks(chat, 'msg-1', [{ projectId: seed.projectId, name: 'Billing Bot' }])
    expect(replyAgain!.task_id).not.toBe(reply!.task_id)
  })
})
