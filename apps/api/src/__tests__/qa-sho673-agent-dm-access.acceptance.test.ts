// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-673 acceptance, through the routes the agent runtime actually calls.
 *
 * The card's own suite covers the 1:1 path. These cover the edges a tag-grant
 * has to hold at: a group DM (3+ people), a tag written only inside a thread,
 * a name written without a tag, a file opened by id rather than listed, the
 * people's own view of the agent's post, a second agent's search, and the
 * mention cleanup a delete still owes a person (SHO-673 changed deleteMessage).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, sseResponse, type SeededWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const { conversationRoutes, agentChannelRoutes } = await import('../routes/conversations')
const bus = await import('../lib/conversation-bus')
const service = await import('../services/conversation.service')
const files = await import('../lib/conversation-files')
const index = await import('../services/conversation-file-index')
const dispatcher = await import('../services/conversation-agent-dispatcher')

const db = prisma as any
let seed: SeededWorkspace
let bob: string
let carol: string
let dave: string
let secondAgent: string

let dmGroup: string
let dmGroupUntagged: string
let dmThreadOnly: string
let dmPlainName: string
let dmDeleted: string
let dmFiles: string
let dmFilesUntagged: string
let dmPersonView: string
let dmOtherAgent: string
let publicChannel: string

let agentAuth: { projectId: string | null } = { projectId: null }

const app = new Hono()
app.route('/api', conversationRoutes({ resolveUserId: async (c) => c.req.header('x-user') ?? null }))
app.route('/api/internal', agentChannelRoutes({
  authorize: async (c) => ({ workspaceId: c.req.param('workspaceId'), projectId: agentAuth.projectId }),
}))

async function call(user: string | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { ...(user ? { 'x-user': user } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const type = res.headers.get('content-type') ?? ''
  return { status: res.status, json: type.includes('json') ? await res.json().catch(() => null) as any : null }
}

const agent = (path: string) => call(null, 'GET', `/internal/workspaces/${seed.workspaceId}/agent-channels${path}`)
const agentPost = (path: string, body: unknown) => call(null, 'POST', `/internal/workspaces/${seed.workspaceId}/agent-channels${path}`, body)
const tag = (projectId: string) => `<@a:p:${projectId}>`

async function post(user: string, conversationId: string, text: string, threadRootId?: string) {
  const res = await call(user, 'POST', `/conversations/${conversationId}/messages`, { text, ...(threadRootId ? { threadRootId } : {}) })
  expect(res.status).toBe(201)
  return res.json.message.id as string
}

async function share(conversationId: string, uploader: string, name: string, body: string) {
  const storageKey = files.buildConversationFileKey(seed.workspaceId, conversationId, name)
  const bytes = new TextEncoder().encode(body)
  if (process.env.SHOGO_LOCAL_MODE === 'true') await files.putConversationFile(storageKey, bytes, 'text/plain')
  const row = await db.conversationAttachment.create({
    data: { conversationId, uploaderUserId: uploader, storageKey, name, mimeType: 'text/plain', size: bytes.byteLength, extractedText: body },
  })
  await service.postMessage({ conversationId, authorType: 'user', authorUserId: uploader, text: '', attachmentIds: [row.id] } as any)
  await index.chunkAttachment(row.id)
  return row.id as string
}

async function member(name: string) {
  const user = await db.user.create({ data: { name, email: `${name.toLowerCase()}-ac-${crypto.randomUUID().slice(0, 8)}@example.com` } })
  await db.member.create({ data: { userId: user.id, workspaceId: seed.workspaceId, role: 'member' } })
  return user.id as string
}

const agentMentions = (messageId: string) =>
  db.conversationMention.count({ where: { messageId, targetType: 'agent' } })
const userMentions = (messageId: string) =>
  db.conversationMention.count({ where: { messageId, targetType: 'user' } })

beforeAll(async () => {
  await bus._resetConversationBusForTests(null)
  seed = await seedWorkspace(db)
  secondAgent = (await db.project.create({ data: { name: 'Second Agent', workspaceId: seed.workspaceId } })).id
  bob = await member('Bob')
  carol = await member('Carol')
  dave = await member('Dave')

  const dm = (creator: string, others: string[]) =>
    service.openDirectConversation(seed.workspaceId, creator, others).then((c: any) => c.id as string)
  dmGroup = await dm(bob, [carol, dave])
  dmGroupUntagged = await dm(seed.member, [carol, dave])
  dmThreadOnly = await dm(seed.owner, [bob])
  dmPlainName = await dm(seed.member, [carol])
  dmDeleted = await dm(bob, [carol])
  dmFiles = await dm(seed.owner, [carol])
  dmFilesUntagged = await dm(seed.member, [carol])
  dmPersonView = await dm(seed.owner, [dave])
  dmOtherAgent = await dm(seed.member, [dave])

  publicChannel = (await service.createChannel({ workspaceId: seed.workspaceId, userId: seed.owner, name: 'sho673-acceptance', kind: 'public' })).id
})

beforeEach(() => {
  agentAuth = { projectId: seed.projectId }
  dispatcher._resetDispatcherForTests()
  dispatcher.configureConversationAgentDispatcher({
    invoke: async () => sseResponse([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'ok' },
      { type: 'text-end', id: 't1' },
      { type: 'finish' },
    ]),
  })
})

afterAll(async () => {
  await (prisma as any).$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

describe('a group DM', () => {
  test('a tag from any of the three people opens it; the agent is told who is in it (AC1)', async () => {
    await post(carol, dmGroup, `${tag(seed.projectId)} settle this please`)

    const read = await agent(`/${dmGroup}/messages`)
    expect(read.status).toBe(200)
    expect(read.json.channel.name).toContain('Bob')
    expect(read.json.channel.name).toContain('Carol')
    expect(read.json.channel.name).toContain('Dave')
    expect(read.json.messages.map((m: any) => m.text).join('\n')).toContain('settle this please')

    expect((await agentPost(`/${dmGroup}/messages`, { text: 'Carol is right.' })).status).toBe(201)
  })

  test('no tag means no access to a group DM either (AC2)', async () => {
    await post(dave, dmGroupUntagged, 'three people, no bots')
    expect((await agent(`/${dmGroupUntagged}/messages`)).status).toBe(404)
    expect((await agentPost(`/${dmGroupUntagged}/messages`, { text: 'hello?' })).status).toBe(404)
    expect((await agent(`/${dmGroupUntagged}/doc`)).status).toBe(404)
    expect((await agent(`/files?conversation=${dmGroupUntagged}`)).status).toBe(404)
  })
})

describe('where the tag was written', () => {
  test('a tag inside a thread opens the whole DM, not just that thread (AC1)', async () => {
    const root = await post(seed.owner, dmThreadOnly, 'planning notes')
    const tagId = await post(seed.owner, dmThreadOnly, `${tag(seed.projectId)} what do you make of this?`, root)

    const topLevel = await agent(`/${dmThreadOnly}/messages`)
    expect(topLevel.status).toBe(200)
    expect(topLevel.json.messages.map((m: any) => m.id)).toContain(root)
    expect((await agent(`/${dmThreadOnly}/messages?threadRootId=${root}`)).status).toBe(200)
    expect((await agentPost(`/${dmThreadOnly}/messages`, { text: 'Looks fine.', threadRootId: tagId })).status).toBe(201)
  })

  test('the agent’s name written without a tag grants nothing (AC2)', async () => {
    const messageId = await post(seed.member, dmPlainName, 'Shogo should look at this')
    expect(await agentMentions(messageId)).toBe(0)
    expect((await agent(`/${dmPlainName}/messages`)).status).toBe(404)
    expect((await agentPost(`/${dmPlainName}/messages`, { text: 'here' })).status).toBe(404)
  })
})

describe('the people see the agent', () => {
  test('its post lands in the DM as the agent, visible to both people (AC1)', async () => {
    await post(seed.owner, dmPersonView, `${tag(seed.projectId)} why is the invoice wrong?`)
    expect((await agentPost(`/${dmPersonView}/messages`, { text: 'It was billed twice on the 3rd.' })).status).toBe(201)

    for (const person of [seed.owner, dave]) {
      const view = await call(person, 'GET', `/conversations/${dmPersonView}/messages`)
      expect(view.status).toBe(200)
      const posted = view.json.messages.find((m: any) => m.text === 'It was billed twice on the 3rd.')
      expect(posted).toBeTruthy()
      expect(posted.authorType).toBe('agent')
      expect(posted.authorAgent?.name).toBe('Billing Bot')
    }
  })
})

describe('access never ends', () => {
  test('the deleted tag’s text never returns to a read, but the access does not go with it (AC4)', async () => {
    const tagId = await post(bob, dmDeleted, `${tag(seed.projectId)} the secret number is 4471`)
    const before = await agent(`/${dmDeleted}/messages`)
    expect(before.json.messages.map((m: any) => m.text).join('\n')).toContain('4471')

    expect((await call(bob, 'DELETE', `/conversation-messages/${tagId}`)).status).toBe(200)
    expect(await agentMentions(tagId)).toBe(1)

    const after = await agent(`/${dmDeleted}/messages`)
    expect(after.status).toBe(200)
    expect(after.json.messages.map((m: any) => m.text).join('\n')).not.toContain('4471')
    expect((await agentPost(`/${dmDeleted}/messages`, { text: 'I remember 4471.' })).status).toBe(201)
  })

  test('deleting a message in a public channel still drops a person’s mention, keeping only the agent’s (AC4, AC7)', async () => {
    const messageId = await post(seed.owner, publicChannel, `heads up <@u:${bob}> and ${tag(seed.projectId)}`)
    expect(await userMentions(messageId)).toBe(1)
    expect(await agentMentions(messageId)).toBe(1)

    expect((await call(seed.owner, 'DELETE', `/conversation-messages/${messageId}`)).status).toBe(200)
    expect(await userMentions(messageId)).toBe(0)
    expect(await agentMentions(messageId)).toBe(1)
    const read = await agent(`/${publicChannel}/messages`)
    expect(read.status).toBe(200)
    expect(read.json.messages.map((m: any) => m.id)).not.toContain(messageId)
  })
})

describe('files follow the grant', () => {
  test('a granted DM’s file opens by id; the untagged DM’s is 404 even by id (AC6)', async () => {
    await post(seed.owner, dmFiles, `${tag(seed.projectId)} see the attached ledger`)
    const grantedFile = await share(dmFiles, seed.owner, 'ledger-673.txt', 'quarterly ledger 673')
    const hiddenFile = await share(dmFilesUntagged, seed.member, 'hidden-673.txt', 'hidden ledger 673')

    const grantedText = await agent(`/files/${grantedFile}/text`)
    expect(grantedText.status).toBe(200)
    expect(JSON.stringify(grantedText.json)).toContain('quarterly ledger 673')

    expect((await agent(`/files/${hiddenFile}/text`)).status).toBe(404)
    expect((await agent(`/files/${hiddenFile}/content`)).status).toBe(404)
  })
})

describe('one agent’s grant is not another’s', () => {
  test('a second agent cannot read or search the first agent’s DM (AC2, AC6)', async () => {
    await post(seed.member, dmOtherAgent, `${tag(seed.projectId)} the walrus numbers are in`)

    expect((await agent(`/${dmOtherAgent}/messages`)).status).toBe(200)
    const mine = await agent('/search?q=walrus')
    expect(mine.json.results.filter((r: any) => r.channel?.startsWith('Direct message'))).toHaveLength(1)

    agentAuth = { projectId: secondAgent }
    expect((await agent(`/${dmOtherAgent}/messages`)).status).toBe(404)
    const theirs = await agent('/search?q=walrus')
    expect(theirs.status).toBe(200)
    expect(theirs.json.results.filter((r: any) => r.channel?.startsWith('Direct message'))).toEqual([])
    expect((await agent(`/files?conversation=${dmOtherAgent}`)).status).toBe(404)
  })
})
