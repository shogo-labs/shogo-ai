// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Shogo MCP server end to end (SHO-724), driven by the official MCP SDK's
 * own client against a real HTTP server and a real (SQLite) database:
 * initialize, tools/list, list_projects, a card round-trip, post_message /
 * read_channel, workspace isolation, and ask_agent against a stubbed runtime —
 * no model is called.
 *
 * The API key is minted with the real `generateApiKey`, so the credential path
 * under test is the one a desktop or the cloud mints.
 *
 * Run: bun test apps/api/src/__tests__/mcp-server.integration.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { Hono } from 'hono'
import { seedWorkspace, setupChannelsTestDb, waitFor, type SeededWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()

// Requester tickets are signed with this; without it `requesterTicketHeader`
// returns nothing and the ask_agent assertion below would pass for the wrong reason.
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-mcp-server-integration-requester-ticket'

const { prisma } = await import('../lib/prisma')
const { generateApiKey } = await import('../lib/api-keys-mint')
const { readRequesterTicket } = await import('../lib/requester-ticket')
const { mcpRoutes } = await import('../routes/mcp')
const { MCP_TOOL_NAMES } = await import('../services/mcp-server')
const { createBoard, createWorkItem, getItemRow } = await import('../services/work-boards.service')
const { createChannel } = await import('../services/conversation.service')
const { configureConversationAgentDispatcher } = await import('../services/conversation-agent-dispatcher')
const agentCall = await import('../services/agent-call.service')
const agentCallStore = await import('../lib/agent-call-store')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')

const db = prisma as any
let seed: SeededWorkspace
let keyA: string
let keyB: string
let app: Hono
let server: ReturnType<typeof Bun.serve>
let base: string
let stub: ReturnType<typeof Bun.serve>
/** Every agent run the channel dispatcher started, without a model behind it. */
const wakes: Array<{ projectId: string | null; prompt: string }> = []
/** The requester ticket the forwarded project call arrived with, per call. */
const pipelineTickets: Array<string | null> = []

/** Tool results are JSON text; this is what a client's model reads. */
function payload(result: any): any {
  const text = result?.content?.[0]?.text
  return typeof text === 'string' ? JSON.parse(text) : null
}

async function withClient<T>(key: string, work: (client: any) => Promise<T>): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  })
  const client = new Client({ name: 'shogo-mcp-e2e', version: '1.0.0' })
  await client.connect(transport)
  try {
    return await work(client)
  } finally {
    await client.close().catch(() => {})
  }
}

async function callTool(client: any, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  return { isError: result.isError === true, body: payload(result) }
}

beforeAll(async () => {
  seed = await seedWorkspace(db)
  app = new Hono()
  app.route('/api/mcp', mcpRoutes())
  server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })
  base = `http://127.0.0.1:${server.port}`

  // A stub runtime for ask_agent: it answers the pipeline call the way the real
  // runtime does (`completed` + reply + session) and nothing else runs.
  stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url)
      if (url.pathname === '/agent/pipeline/call') {
        pipelineTickets.push(req.headers.get('x-requester-ticket'))
        const body = await req.json().catch(() => ({}))
        if (body.wait === false) return Response.json({ status: 'started', sessionId: body.sessionId })
        return Response.json({ status: 'completed', reply: 'Stub agent reply', sessionId: 'stub-session', runId: body.runId })
      }
      // The tracked-call follower polls this; "waiting" keeps it from settling
      // the record while the test drives that path itself.
      return Response.json({ status: 'waiting' })
    },
  })
  agentCall.setProjectRuntimeUrlResolver(() => `http://127.0.0.1:${stub.port}`)

  for (const kind of ['a', 'b'] as const) {
    const { fullKey, keyHash, keyPrefix } = await generateApiKey()
    await db.apiKey.create({
      data: {
        name: `mcp ${kind}`,
        keyHash,
        keyPrefix,
        workspaceId: kind === 'a' ? seed.workspaceId : seed.otherWorkspaceId,
        userId: kind === 'a' ? seed.owner : seed.outsider,
        kind: 'user',
      },
    })
    if (kind === 'a') keyA = fullKey
    else keyB = fullKey
  }
})

afterAll(() => {
  agentCall.setProjectRuntimeUrlResolver(null)
  server?.stop(true)
  stub?.stop(true)
  rmSync(dir, { recursive: true, force: true })
})

describe('the MCP endpoint', () => {
  test('initialize names the server "shogo" and tools/list exposes exactly the 11 tools', async () => {
    await withClient(keyA, async (client) => {
      expect(client.getServerVersion()?.name).toBe('shogo')

      const { tools } = await client.listTools()
      expect(tools.map((t: any) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort())
      for (const tool of tools) {
        expect(tool.description, `${tool.name} has a description`).toBeTruthy()
        expect(tool.inputSchema, `${tool.name} has a schema`).toBeTruthy()
        expect(typeof tool.annotations?.readOnlyHint, `${tool.name} says whether it reads`).toBe('boolean')
        expect(typeof tool.annotations?.destructiveHint, `${tool.name} says whether it destroys`).toBe('boolean')
        expect(typeof tool.annotations?.idempotentHint, `${tool.name} says whether it is idempotent`).toBe('boolean')
      }
    })
  })

  test('list_projects returns this workspace, never another one', async () => {
    await withClient(keyA, async (client) => {
      const { isError, body } = await callTool(client, 'list_projects')
      expect(isError).toBe(false)
      const ids = body.projects.map((p: any) => p.id)
      expect(ids).toContain(seed.projectId)
      expect(ids).not.toContain(seed.foreignProjectId)
      expect(body.projects[0]).toHaveProperty('tech_stack')
    })
  })

  test('create → update (move + comment) → read round-trips, with the API-key user as the actor', async () => {
    // The board lives in a channel, like a real one: the card's thread is in
    // that channel, so a comment lands as a message and a move posts activity.
    const channel = await createChannel({
      workspaceId: seed.workspaceId,
      userId: seed.owner,
      name: `mcp-cards-${crypto.randomUUID().slice(0, 6)}`,
      kind: 'public',
    })
    const board = await createBoard(
      seed.workspaceId,
      { name: `MCP Board ${crypto.randomUUID().slice(0, 6)}`, conversationId: channel.id },
      { userId: seed.owner },
    )

    await withClient(keyA, async (client) => {
      const created = await callTool(client, 'create_card', {
        board: board.slug,
        title: 'Ship the MCP server',
        description: 'From an editor',
        priority: 'high',
      })
      expect(created.isError).toBe(false)
      const key = created.body.card.key
      expect(key.startsWith(`${board.keyPrefix}-`)).toBe(true)

      const done = board.columns.find((c: any) => c.category === 'done')
      const updated = await callTool(client, 'update_card', {
        card: key,
        column: done.name,
        comment: 'Moved from Claude Code',
        priority: 'urgent',
      })
      expect(updated.isError, JSON.stringify(updated.body)).toBe(false)
      expect(updated.body.commented).toBe(true)

      const read = await callTool(client, 'get_card', { card: key })
      expect(read.isError).toBe(false)
      expect(read.body.title).toBe('Ship the MCP server')
      expect(read.body.priority).toBe('urgent')
      expect(read.body.column_category).toBe('done')
      expect(read.body.recent_messages.some((m: any) => m.text === 'Moved from Claude Code')).toBe(true)

      // The events name the person behind the key, not an agent.
      const row = await getItemRow(seed.workspaceId, key)
      const events = await db.workItemEvent.findMany({
        where: { workItemId: row.id },
        select: { type: true, actorUserId: true },
      })
      expect(events.map((e: any) => e.type)).toContain('created')
      expect(events.every((e: any) => e.actorUserId === null || e.actorUserId === seed.owner)).toBe(true)
    })
  })

  test('post_message lands in the channel and a mention wakes the agent; read_channel reads it back', async () => {
    const channel = await createChannel({
      workspaceId: seed.workspaceId,
      userId: seed.owner,
      name: `mcp-${crypto.randomUUID().slice(0, 6)}`,
      kind: 'public',
    })
    // A single-word agent name, so `@Alpha` resolves without a directory guess.
    await db.project.update({ where: { id: seed.projectId }, data: { name: 'Alpha' } })
    configureConversationAgentDispatcher({
      invoke: async (call: any) => {
        wakes.push({ projectId: call.projectId ?? null, prompt: String(call.prompt ?? '') })
        return Response.json({ ok: true })
      },
    })

    await withClient(keyA, async (client) => {
      const posted = await callTool(client, 'post_message', {
        channel: channel.slug,
        text: '@Alpha please look at the build',
      })
      expect(posted.isError).toBe(false)
      expect(posted.body.channel.id).toBe(channel.id)

      const read = await callTool(client, 'read_channel', { channel: channel.slug })
      expect(read.isError).toBe(false)
      const texts = read.body.messages.map((m: any) => m.text)
      expect(texts.some((t: string) => t.includes('please look at the build'))).toBe(true)
    })

    // The wake is the dispatcher's, exactly as a mention in the app produces it.
    await waitFor(async () => wakes.find((w) => w.projectId === seed.projectId))
    expect(wakes.some((w) => w.prompt.includes('please look at the build'))).toBe(true)

    // Put the project name back so later tests read the seed's own label.
    await db.project.update({ where: { id: seed.projectId }, data: { name: 'Billing Bot' } })
  })

  test('a key for workspace A cannot touch workspace B', async () => {
    const foreignBoard = await createBoard(seed.otherWorkspaceId, { name: 'Foreign Board' }, { userId: seed.outsider })
    const foreignCard = await createWorkItem(foreignBoard, { title: 'Foreign card' }, { userId: seed.outsider })
    const foreignChannel = await createChannel({
      workspaceId: seed.otherWorkspaceId,
      userId: seed.outsider,
      name: `foreign-${crypto.randomUUID().slice(0, 6)}`,
      kind: 'public',
    })

    await withClient(keyA, async (client) => {
      const projects = await callTool(client, 'list_projects')
      expect(projects.body.projects.map((p: any) => p.id)).not.toContain(seed.foreignProjectId)

      const card = await callTool(client, 'get_card', { card: foreignCard.key })
      expect(card.isError).toBe(true)
      expect(card.body.error.code).toBe('not_found')

      const channel = await callTool(client, 'read_channel', { channel: foreignChannel.slug })
      expect(channel.isError).toBe(true)
      expect(channel.body.error.code).toBe('not_found')

      const posted = await callTool(client, 'post_message', { channel: foreignChannel.slug, text: 'hello' })
      expect(posted.isError).toBe(true)

      const cards = await callTool(client, 'list_cards', { q: 'Foreign card' })
      expect(cards.isError).toBe(false)
      expect(cards.body.cards.map((c: any) => c.key)).not.toContain(foreignCard.key)

      const ask = await callTool(client, 'ask_agent', { project: seed.foreignProjectId, message: 'hi' })
      expect(ask.isError).toBe(true)
      expect(ask.body.error.code).toBe('not_found')
    })
  })

  test('ask_agent waits for the reply and records the call as a project chat', async () => {
    await withClient(keyA, async (client) => {
      const asked = await callTool(client, 'ask_agent', { project: 'Billing Bot', message: 'What is the status?' })
      expect(asked.isError).toBe(false)
      expect(asked.body.reply).toBe('Stub agent reply')
      expect(asked.body.chat_session_id).toBeTruthy()

      const chat = await db.chatSession.findUnique({ where: { id: asked.body.chat_session_id } })
      expect(chat?.contextType).toBe('project')
      expect(chat?.contextId).toBe(seed.projectId)

      // The runtime got a ticket for the key's user on this project, so the turn
      // runs with that person's abilities and integrations, not unattended.
      const ticket = readRequesterTicket(pipelineTickets.at(-1))
      expect(ticket?.projectId).toBe(seed.projectId)
      expect(ticket?.userId).toBe(seed.owner)
    })
  })

  test('ask_agent wait:false returns a run_id, and get_agent_reply polls it to the reply', async () => {
    await withClient(keyA, async (client) => {
      const asked = await callTool(client, 'ask_agent', {
        project: 'Billing Bot',
        message: 'Run the tests in the background',
        wait: false,
      })
      expect(asked.isError).toBe(false)
      expect(asked.body.status).toBe('running')
      expect(asked.body.run_id).toBeTruthy()

      const running = await callTool(client, 'get_agent_reply', { run_id: asked.body.run_id, wait_ms: 0 })
      expect(running.isError).toBe(false)
      expect(running.body.status).toBe('running')

      // What the follower writes when the turn finishes (the stub cannot stream).
      const tracked = await db.agentCall.findFirst({ where: { runId: asked.body.run_id } })
      await agentCallStore.putAgentCall(tracked.projectId, {
        status: 'completed',
        runId: asked.body.run_id,
        reply: 'Finished: all green',
        chatSessionId: tracked.chatSessionId,
        startedAt: new Date(tracked.startedAt).getTime(),
        updatedAt: Date.now(),
      })

      const done = await callTool(client, 'get_agent_reply', { run_id: asked.body.run_id, wait_ms: 5_000 })
      expect(done.isError).toBe(false)
      expect(done.body.status).toBe('completed')
      expect(done.body.reply).toBe('Finished: all green')
    })
  })

  test('a second workspace key sees only its own workspace', async () => {
    await withClient(keyB, async (client) => {
      const { body } = await callTool(client, 'list_projects')
      expect(body.projects.map((p: any) => p.id)).toEqual([seed.foreignProjectId])
    })
  })
})
