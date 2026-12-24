// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-673: an agent may read and post in a DM between two people once one of
 * them tags it, and that access never ends. Before this card every read, post,
 * search and file call for a people DM answered 404 "not visible to this agent".
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, sseResponse, waitFor, type SeededWorkspace } from './helpers/channels-test-db'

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
let otherAgent: string
let bob: string
let carol: string
let dave: string

/** DMs, one per pair, so a grant in one never leaks into another. */
let dmRead: string
let dmUntagged: string
let dmEdited: string
let dmThread: string
let dmDeletedTag: string
let dmSearchGranted: string
let dmSearchUntagged: string
let dmWorkspaceAgent: string
let agentDm: string
let privateChannel: string

let agentAuth: { projectId: string | null | undefined } = { projectId: null }

interface Invocation { projectId: string | null; prompt: string }
let invocations: Invocation[] = []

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
  return { status: res.status, json: type.includes('json') ? await res.json().catch(() => null) : null }
}

const agent = (path: string) => call(null, 'GET', `/internal/workspaces/${seed.workspaceId}/agent-channels${path}`)
const agentPost = (path: string, body: unknown) => call(null, 'POST', `/internal/workspaces/${seed.workspaceId}/agent-channels${path}`, body)
const tag = (projectId: string | null) => (projectId ? `<@a:p:${projectId}>` : '<@a:ws>')

async function post(user: string, conversationId: string, text: string, threadRootId?: string) {
  const res = await call(user, 'POST', `/conversations/${conversationId}/messages`, { text, ...(threadRootId ? { threadRootId } : {}) })
  expect(res.status).toBe(201)
  return res.json.message.id as string
}

/** Uploads a file as `uploader` and sends it in a message, like the composer does. */
async function share(conversationId: string, uploader: string, name: string, body: string, text = '') {
  const storageKey = files.buildConversationFileKey(seed.workspaceId, conversationId, name)
  const bytes = new TextEncoder().encode(body)
  if (process.env.SHOGO_LOCAL_MODE === 'true') await files.putConversationFile(storageKey, bytes, 'text/plain')
  const row = await db.conversationAttachment.create({
    data: { conversationId, uploaderUserId: uploader, storageKey, name, mimeType: 'text/plain', size: bytes.byteLength, extractedText: body },
  })
  const message = await service.postMessage({ conversationId, authorType: 'user', authorUserId: uploader, text, attachmentIds: [row.id] } as any)
  await index.chunkAttachment(row.id)
  return message.row.id as string
}

async function member(name: string) {
  const user = await db.user.create({ data: { name, email: `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.com` } })
  await db.member.create({ data: { userId: user.id, workspaceId: seed.workspaceId, role: 'member' } })
  return user.id as string
}

beforeAll(async () => {
  await bus._resetConversationBusForTests(null)
  seed = await seedWorkspace(db)
  otherAgent = (await db.project.create({ data: { name: 'Other Agent', workspaceId: seed.workspaceId } })).id
  bob = await member('Bob')
  carol = await member('Carol')
  dave = await member('Dave')

  const dm = (a: string, b: string) => service.openDirectConversation(seed.workspaceId, a, [b]).then((c: any) => c.id as string)
  dmRead = await dm(seed.owner, bob)
  dmUntagged = await dm(seed.owner, carol)
  dmEdited = await dm(seed.member, bob)
  dmThread = await dm(seed.member, carol)
  dmDeletedTag = await dm(bob, carol)
  dmSearchGranted = await dm(seed.owner, dave)
  dmSearchUntagged = await dm(seed.member, dave)
  dmWorkspaceAgent = await dm(carol, dave)

  agentDm = (await service.openAgentConversation(seed.workspaceId, seed.owner, { projectId: seed.projectId })).id
  privateChannel = (await service.createChannel({ workspaceId: seed.workspaceId, userId: seed.owner, name: 'agent-dm-access-private', kind: 'private' })).id
  await db.conversationMember.create({ data: { conversationId: privateChannel, memberType: 'agent', projectId: seed.projectId, agentTrigger: 'mention' } })
})

beforeEach(() => {
  invocations = []
  agentAuth = { projectId: seed.projectId }
  dispatcher._resetDispatcherForTests()
  dispatcher.configureConversationAgentDispatcher({
    invoke: async (args) => {
      invocations.push({ projectId: args.projectId, prompt: args.prompt })
      return sseResponse([
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'ok' },
        { type: 'text-end', id: 't1' },
        { type: 'finish' },
      ])
    },
  })
})

afterAll(async () => {
  await (prisma as any).$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

describe('a person tag opens the DM', () => {
  test('the tagged agent reads and posts in it, top level and in its thread (AC1)', async () => {
    const tagId = await post(seed.owner, dmRead, `${tag(seed.projectId)} can you look at the numbers?`)

    const read = await agent(`/${dmRead}/messages`)
    expect(read.status).toBe(200)
    expect(read.json.channel.name).toBe('Direct message with owner and Bob')
    expect(read.json.messages.map((m: any) => m.text).join('\n')).toContain('can you look at the numbers?')

    const top = await agentPost(`/${dmRead}/messages`, { text: 'Numbers look fine.' })
    expect(top.status).toBe(201)

    const threaded = await agentPost(`/${dmRead}/messages`, { threadRootId: tagId, text: 'Details in the thread.' })
    expect(threaded.status).toBe(201)

    const thread = await agent(`/${dmRead}/messages?threadRootId=${tagId}`)
    expect(thread.status).toBe(200)
    expect(thread.json.messages.map((m: any) => m.text)).toContain('Details in the thread.')
  })

  test('the workspace agent is let in the same way', async () => {
    await post(carol, dmWorkspaceAgent, `${tag(null)} what is on today?`)
    agentAuth = { projectId: null }
    expect((await agent(`/${dmWorkspaceAgent}/messages`)).status).toBe(200)
    expect((await agentPost(`/${dmWorkspaceAgent}/messages`, { text: 'Two cards.' })).status).toBe(201)
  })
})

describe('no tag, no access', () => {
  test('a DM nobody tagged the agent in answers 404 everywhere (AC2)', async () => {
    await post(seed.owner, dmUntagged, 'just us, no bots')
    expect((await agent(`/${dmUntagged}/messages`)).status).toBe(404)
    expect((await agentPost(`/${dmUntagged}/messages`, { text: 'hello?' })).status).toBe(404)
    expect((await agent(`/${dmUntagged}/doc`)).status).toBe(404)
    expect((await agent(`/files?conversation=${dmUntagged}`)).status).toBe(404)

    const search = await agent('/search?q=us')
    expect(search.status).toBe(200)
    expect(search.json.results.map((r: any) => r.channel).filter((c: string) => c?.startsWith('Direct message'))).toEqual([])
    expect((await agent('/files')).json.conversations.map((c: any) => c.id)).not.toContain(dmUntagged)
  })

  test('a grant in one DM does not reach another, nor the workspace agent', async () => {
    expect((await agent(`/${dmRead}/messages`)).status).toBe(200)
    expect((await agent(`/${dmUntagged}/messages`)).status).toBe(404)
    expect((await agent(`/${dmWorkspaceAgent}/messages`)).status).toBe(404)

    agentAuth = { projectId: null }
    expect((await agent(`/${dmRead}/messages`)).status).toBe(404)
  })
})

describe('an agent cannot pull another agent in', () => {
  test('an agent-written tag is filtered unless the tagged agent was already let in (AC3)', async () => {
    const conversation = await db.conversation.findUnique({ where: { id: dmRead } })
    // The workspace agent writes in a DM it was itself let into, tagging another agent.
    const uninvited = await service.postMessage({
      conversationId: dmRead,
      authorType: 'agent',
      authorAgentRef: { projectId: null, name: 'Shogo' },
      text: `${tag(otherAgent)} take a look at this`,
    } as any)
    const filtered = await dispatcher.selectAgentTargets(
      { row: uninvited.row, conversation: await db.conversation.findUnique({ where: { id: dmRead } }) } as any,
      { fromAgent: true },
    )
    expect(filtered).toEqual([])

    // The same tag naming an agent that already holds the grant still passes.
    const invited = await service.postMessage({
      conversationId: dmRead,
      authorType: 'agent',
      authorAgentRef: { projectId: null, name: 'Shogo' },
      text: `${tag(seed.projectId)} your turn`,
    } as any)
    const passed = await dispatcher.selectAgentTargets(
      { row: invited.row, conversation } as any,
      { fromAgent: true },
    )
    expect(passed.map((t) => t.projectId)).toEqual([seed.projectId])
  })
})

describe('access never ends', () => {
  test('deleting the tag message does not take the access with it (AC4)', async () => {
    const tagId = await post(bob, dmDeletedTag, `${tag(seed.projectId)} are you there?`)
    const deleted = await call(bob, 'DELETE', `/conversation-messages/${tagId}`)
    expect(deleted.status).toBe(200)

    expect((await agent(`/${dmDeletedTag}/messages`)).status).toBe(200)
    expect((await agentPost(`/${dmDeletedTag}/messages`, { text: 'Still here.' })).status).toBe(201)
  })

  test('editing the tag away after the agent replied keeps it in (AC4)', async () => {
    const tagId = await post(seed.member, dmEdited, `${tag(seed.projectId)} summarize the plan`)
    expect((await agentPost(`/${dmEdited}/messages`, { threadRootId: tagId, text: 'The plan is on track.' })).status).toBe(201)
    const edited = await call(seed.member, 'PATCH', `/conversation-messages/${tagId}`, { text: 'summarize the plan' })
    expect(edited.status).toBe(200)

    expect((await agent(`/${dmEdited}/messages`)).status).toBe(200)
    expect((await agentPost(`/${dmEdited}/messages`, { text: 'Anything else?' })).status).toBe(201)
  })
})

describe('follow-up wakes', () => {
  test('a reply in the agent thread wakes it again; an untagged top-level message wakes nobody (AC5)', async () => {
    const tagId = await post(seed.member, dmThread, `${tag(seed.projectId)} draft a reply to Carol`)
    await waitFor(async () => invocations.length >= 1)

    await post(seed.member, dmThread, 'add the timeline please', tagId)
    await waitFor(async () => invocations.length >= 2)

    await post(seed.member, dmThread, 'unrelated note for Carol')
    await new Promise((r) => setTimeout(r, 250))
    expect(invocations).toHaveLength(2)
    expect(invocations[0].prompt).toContain('a direct message between teammates')
    expect(invocations[0].prompt).toContain(`channel id ${dmThread}`)
  })
})

describe('search and files follow the grant', () => {
  test('search returns granted DMs only, labelled with its people (AC6)', async () => {
    await post(seed.owner, dmSearchGranted, `${tag(seed.projectId)} the zebra report landed`)
    await post(seed.member, dmSearchUntagged, 'the zebra report landed too')
    await share(dmSearchGranted, seed.owner, 'zebra-notes.txt', 'zebra numbers')
    await share(dmSearchUntagged, seed.member, 'zebra-other.txt', 'zebra numbers')

    const search = await agent('/search?q=zebra')
    expect(search.status).toBe(200)
    const dmHits = search.json.results.filter((r: any) => r.channel?.startsWith('Direct message'))
    expect(dmHits).toHaveLength(1)
    expect(dmHits[0].channel).toBe('Direct message (owner, Dave)')

    const grantedFiles = await agent(`/files?conversation=${dmSearchGranted}`)
    expect(grantedFiles.status).toBe(200)
    expect(grantedFiles.json.files.map((f: any) => f.name)).toContain('zebra-notes.txt')
    expect((await agent(`/files?conversation=${dmSearchUntagged}`)).status).toBe(404)

    const listed = (await agent('/files')).json.conversations.map((c: any) => c.id)
    expect(listed).toContain(dmSearchGranted)
    expect(listed).not.toContain(dmSearchUntagged)
  })
})

describe('unchanged surfaces', () => {
  test('agent DMs and private channels behave as before (AC7)', async () => {
    expect((await agent(`/${agentDm}/messages`)).status).toBe(200)
    agentAuth = { projectId: otherAgent }
    expect((await agent(`/${agentDm}/messages`)).status).toBe(404)

    agentAuth = { projectId: seed.projectId }
    expect((await agent(`/${privateChannel}/messages`)).status).toBe(200)
    agentAuth = { projectId: otherAgent }
    expect((await agent(`/${privateChannel}/messages`)).status).toBe(404)
  })

  test('the DM composer can still name agents (AC8)', async () => {
    const res = await call(seed.owner, 'GET', `/workspaces/${seed.workspaceId}/mentionables`)
    expect(res.status).toBe(200)
    const agentIds = res.json.agents.map((a: any) => a.projectId)
    expect(agentIds).toContain(null)
    expect(agentIds).toContain(seed.projectId)
  })
})
