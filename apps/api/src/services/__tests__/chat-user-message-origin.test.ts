// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The insert point hands the turn's origin and page to the conversions
 * (SHO-708).
 *
 * `persistUserMessageForTurn` is the one place a person's turn is written, so it
 * is also where `messageOrigin` and `sourceUrl` are read: everything but the one
 * known `'auto'` value is a typed message, which is what keeps an older client
 * (no `messageOrigin` at all) behaving exactly as it does today.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { seedWorkspace, setupChannelsTestDb, type SeededWorkspace } from '../../__tests__/helpers/channels-test-db'

setupChannelsTestDb()

const reportTurnConversions = mock(async () => ({
  activated: false,
  engaged: false,
  returned: false,
}))

mock.module('../../lib/turn-conversions', () => ({ reportTurnConversions }))

const { prisma } = await import('../../lib/prisma')
const { persistUserMessageForTurn } = await import('../chat-user-message')

const db = prisma as any
let seed: SeededWorkspace

beforeAll(async () => {
  seed = await seedWorkspace(db)
})

afterAll(async () => {
  await db.$disconnect?.()
})

beforeEach(() => {
  reportTurnConversions.mockClear()
})

let counter = 0
async function newSession(): Promise<string> {
  const session = await db.chatSession.create({
    data: {
      inferredName: 'Chat',
      contextType: 'project',
      contextId: seed.projectId,
      createdByUserId: seed.owner,
    },
  })
  return session.id
}

const userTurn = (id: string, text: string) => ({
  messageId: id,
  messages: [{ id, role: 'user', parts: [{ type: 'text', text }] }],
})

/** The hook is fire-and-forget (a dynamic import, then the call). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('the origin of a persisted turn (SHO-708)', () => {
  test('an auto message is reported as auto, with the page', async () => {
    const session = await newSession()
    const id = `ui-auto-${++counter}`

    const result = await persistUserMessageForTurn(
      session,
      { ...userTurn(id, 'Build me a booking page'), messageOrigin: 'auto' },
      { userId: seed.owner, sourceUrl: 'https://studio.shogo.ai/agent' },
    )
    await settle()

    expect(result).toEqual({ id, created: true })
    expect(reportTurnConversions).toHaveBeenCalledTimes(1)
    expect(reportTurnConversions.mock.calls[0]![0]).toMatchObject({
      userId: seed.owner,
      messageOrigin: 'auto',
      sourceUrl: 'https://studio.shogo.ai/agent',
    })
  })

  test('a message with no messageOrigin is a typed turn', async () => {
    const session = await newSession()

    await persistUserMessageForTurn(session, userTurn(`ui-typed-${++counter}`, 'hi'), {
      userId: seed.owner,
    })
    await settle()

    expect(reportTurnConversions.mock.calls[0]![0]).toMatchObject({ messageOrigin: 'typed' })
  })

  test('an unknown value is a typed turn, not a silent auto', async () => {
    const session = await newSession()

    await persistUserMessageForTurn(
      session,
      { ...userTurn(`ui-odd-${++counter}`, 'hi'), messageOrigin: 'something-else' },
      { userId: seed.owner },
    )
    await settle()

    expect(reportTurnConversions.mock.calls[0]![0]).toMatchObject({ messageOrigin: 'typed' })
  })

  test('a retried POST writes no second row and reports no second turn', async () => {
    const session = await newSession()
    const body = { ...userTurn(`ui-retry-${++counter}`, 'again'), messageOrigin: 'auto' }

    await persistUserMessageForTurn(session, body, { userId: seed.owner })
    expect(await persistUserMessageForTurn(session, body, { userId: seed.owner })).toEqual({
      id: body.messageId,
      created: false,
    })
    await settle()

    expect(reportTurnConversions).toHaveBeenCalledTimes(1)
  })
})
