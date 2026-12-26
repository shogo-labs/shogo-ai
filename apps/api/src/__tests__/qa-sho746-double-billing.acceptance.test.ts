// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-746, a chat turn billed once when the runtime's proxy
 * calls cannot name the project the turn anchored on.
 *
 * The dev's spec (`sho-746-double-billing.test.ts`) pins the cloud accumulator
 * by calling `recordUsage` directly. This file drives the **real routes**
 * against a **real desktop-mode SQLite database** and a fake upstream, so what
 * is asserted is the `usage_events` rows a desktop turn actually leaves behind
 * — the channel's "desktop and cloud must never diverge" rule applied to this
 * fix, because the local seam in `proxy-billing-session-runtime.ts` got the
 * same workspace hop.
 *
 *   1. AC1 — a call carrying another attached project's token, inside a turn
 *      the anchor project opened, leaves **no** per-call row and the close
 *      records the turn's tokens once (`usageSource: 'local-proxy'`, not the
 *      stream fallback).
 *   2. AC2 — with no turn open the same call is still debited per call.
 *   3. AC2b — a call for a *different* chat session is not folded into the
 *      open turn, and that turn closes with nothing.
 *   4. AC5 — a token from another workspace never folds into this workspace's
 *      turn, even for the same chat session id.
 *
 * No network: `globalThis.fetch` is stubbed.
 *
 *   bun test apps/api/src/__tests__/qa-sho746-double-billing.acceptance.test.ts
 */

import { describe, test, expect, beforeEach, afterEach, afterAll } from 'bun:test'
import { Hono } from 'hono'

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'qa-sho746-secret'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'qa-sho746-better-secret'
process.env.ANTHROPIC_API_KEY = 'sk-ant-qa-sho746'

const { setupChannelsTestDb, seedWorkspace, waitFor } = await import('./helpers/channels-test-db')
// Leaves `SHOGO_LOCAL_MODE=true`, which is the point: this is the desktop half.
const { dir } = setupChannelsTestDb()

const { prisma } = await import('../lib/prisma')
const { generateProxyToken } = await import('../lib/ai-proxy-token')
const { aiProxyRoutes } = await import('../routes/ai-proxy')
// The same seam `workspace-chat` / `project-chat` / the instance tunnel open and
// close their turn sessions through.
const { openSession, closeSession } = await import('../lib/proxy-billing-session-runtime')

const db = prisma as any

const MODEL = 'claude-haiku-4-5'
const seeded = await seedWorkspace(db)
const app = new Hono()
app.route('/api', aiProxyRoutes())

const TE = new TextEncoder()

/** Anthropic SSE that reports the real input + cache tokens, then the output. */
function anthropicFrames(): string[] {
  return [
    'event: message_start\n' +
      'data: {"type":"message_start","message":{"id":"msg_qa746","usage":{"input_tokens":120,"cache_read_input_tokens":30,"cache_creation_input_tokens":20}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"billed once"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]
}

/** Fake upstream; returns the requests it saw so a test can assert the call shape. */
function installUpstream(frames: string[]) {
  const requests: Array<{ url: string; body: any }> = []
  globalThis.fetch = (async (url: any, init: any) => {
    let body: any = undefined
    try { body = init?.body ? JSON.parse(String(init.body)) : undefined } catch { body = init?.body }
    requests.push({ url: String(url), body })
    let i = 0
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i >= frames.length) {
          controller.close()
          return
        }
        controller.enqueue(TE.encode(frames[i]!))
        i++
      },
    })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }) as any
  return requests
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

let anchorProject: string
let otherProject: string
let anchorToken: string
let otherToken: string
let foreignToken: string

beforeEach(async () => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const mk = async (workspaceId: string, name: string) =>
    (await db.project.create({ data: { name: `${name}-${suffix}`, workspaceId } })).id
  anchorProject = await mk(seeded.workspaceId, 'anchor')
  otherProject = await mk(seeded.workspaceId, 'other-attached')
  const foreignProject = await mk(seeded.otherWorkspaceId, 'foreign')
  anchorToken = await generateProxyToken(anchorProject, seeded.workspaceId, seeded.owner)
  otherToken = await generateProxyToken(otherProject, seeded.workspaceId, seeded.owner)
  foreignToken = await generateProxyToken(foreignProject, seeded.otherWorkspaceId, seeded.outsider)
  await db.usageEvent.deleteMany({ where: { workspaceId: { in: [seeded.workspaceId, seeded.otherWorkspaceId] } } })
})

afterAll(async () => {
  await db.usageEvent.deleteMany({ where: { workspaceId: { in: [seeded.workspaceId, seeded.otherWorkspaceId] } } })
})

/** Rows the proxy wrote for a project, oldest first. */
async function rowsFor(projectId: string) {
  return db.usageEvent.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } })
}

function turnRequest(token: string, chatSessionId: string) {
  return new Request('http://localhost/api/ai/anthropic/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': token,
      'anthropic-version': '2023-06-01',
      'x-chat-session-id': chatSessionId,
    },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], max_tokens: 64, stream: true }),
  })
}

/** Streams one turn to completion and lets `recordUsage` settle. */
async function runTurn(token: string, chatSessionId: string) {
  const requests = installUpstream(anthropicFrames())
  const res = await app.fetch(turnRequest(token, chatSessionId))
  expect(res.status).toBe(200)
  await res.text()
  expect(requests).toHaveLength(1)
  // `recordUsage` runs off the stream's exit, not before the body ends.
  await new Promise((r) => setTimeout(r, 250))
  return requests
}

describe('SHO-746 (desktop) — one record per turn, not two', () => {
  test('AC1: a call from another attached project folds into the open turn; the close records the tokens once', async () => {
    const chat = `chat-ac1-${crypto.randomUUID().slice(0, 6)}`
    await openSession(anchorProject, seeded.workspaceId, seeded.owner, chat)

    await runTurn(otherToken, chat)

    // Nothing was debited per call…
    expect(await rowsFor(otherProject)).toHaveLength(0)
    expect(await rowsFor(anchorProject)).toHaveLength(0)

    await closeSession(anchorProject, {
      chatSessionId: chat,
      fallbackUsage: { model: MODEL, inputTokens: 170, outputTokens: 7 },
    })

    // …and the turn's close is the single row, carrying the provider's own
    // tokens (never the stream fallback's totals on top of them).
    const rows = await waitFor(async () => {
      const r = await rowsFor(anchorProject)
      return r.length > 0 ? r : null
    })
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.actionType).toBe('chat_message')
    expect(row.actionMetadata.chatSessionId).toBe(chat)
    expect(row.actionMetadata.inputTokens).toBe(120)
    expect(row.actionMetadata.cachedInputTokens).toBe(30)
    expect(row.actionMetadata.cacheWriteTokens).toBe(20)
    expect(row.actionMetadata.outputTokens).toBe(7)
    expect(row.actionMetadata.usageSource).toBe('local-proxy')
    // The other project wrote nothing at all.
    expect(await rowsFor(otherProject)).toHaveLength(0)
  })

  test('AC2: with no turn open the call is still debited per call', async () => {
    const chat = `chat-ac2-${crypto.randomUUID().slice(0, 6)}`
    await runTurn(otherToken, chat)

    const rows = await waitFor(async () => {
      const r = await rowsFor(otherProject)
      return r.length > 0 ? r : null
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actionType).toBe('ai_proxy_completion')
    expect(rows[0]!.actionMetadata.inputTokens).toBe(120)
    expect(rows[0]!.actionMetadata.outputTokens).toBe(7)
    expect(rows[0]!.actionMetadata.chatSessionId).toBe(chat)
  })

  test('AC2b: a call for a different chat session is not folded into the open turn', async () => {
    const chat = `chat-ac2b-${crypto.randomUUID().slice(0, 6)}`
    await openSession(anchorProject, seeded.workspaceId, seeded.owner, chat)

    await runTurn(otherToken, `${chat}-someone-else`)

    const rows = await waitFor(async () => {
      const r = await rowsFor(otherProject)
      return r.length > 0 ? r : null
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actionType).toBe('ai_proxy_completion')

    // The open turn is untouched and records nothing.
    const closed = await closeSession(anchorProject, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(0)
    expect(await rowsFor(anchorProject)).toHaveLength(0)
  })

  test('AC5: another workspace never folds into this workspace’s turn, same chat session id', async () => {
    const chat = `chat-ac5-${crypto.randomUUID().slice(0, 6)}`
    await openSession(anchorProject, seeded.workspaceId, seeded.owner, chat)

    await runTurn(foreignToken, chat)

    const rows = await waitFor(async () => {
      const r = await db.usageEvent.findMany({ where: { workspaceId: seeded.otherWorkspaceId } })
      return r.length > 0 ? r : null
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actionType).toBe('ai_proxy_completion')

    const closed = await closeSession(anchorProject, { chatSessionId: chat })
    expect(closed.totalTokens).toBe(0)
    expect(await rowsFor(anchorProject)).toHaveLength(0)
  })
})
