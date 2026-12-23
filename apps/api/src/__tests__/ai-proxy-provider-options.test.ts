// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Regression suite for the OpenAI-compatible → Anthropic conversion path
// (`convertToAnthropicFormat`). The Diablo 4 tactician
// (`workspaces/<projectId>/src/lib/pilot/tactician.ts`) sets
// `providerOptions.anthropic.cacheControl` on its system message via the
// Vercel AI SDK; before this fix the proxy's allow-list rebuild discarded
// the field, so Anthropic reported `cache_creation_input_tokens: 0` and
// `ephemeral_5m_input_tokens: 0` no matter how many times the bot reused the
// same prompt. The assertions below pin down the wire body the proxy sends
// to Anthropic so future refactors can't silently regress prompt caching.

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

// Snapshot env vars we mutate so we can restore them in afterAll. Several
// other test files (ai-proxy-e2e, ai-proxy-image-endpoints) gate real API
// calls on `process.env.ANTHROPIC_API_KEY` being unset; leaking our stub key
// would cause those tests to attempt real fetches and fail.
const ORIGINAL_ENV = {
  AI_PROXY_SECRET: process.env.AI_PROXY_SECRET,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  SHOGO_LOCAL_MODE: process.env.SHOGO_LOCAL_MODE,
  SHOGO_API_KEY: process.env.SHOGO_API_KEY,
  SHOGO_CLOUD_URL: process.env.SHOGO_CLOUD_URL,
  AI_MODE: process.env.AI_MODE,
  AI_PROXY_AUTO_CACHE: process.env.AI_PROXY_AUTO_CACHE,
}

process.env.AI_PROXY_SECRET = 'provider-options-test-secret'
process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
process.env.SHOGO_LOCAL_MODE = 'true'
// Explicitly disable Shogo Cloud forwarding so the proxy runs
// `convertToAnthropicFormat` itself instead of pass-through to the cloud.
delete process.env.SHOGO_API_KEY
delete process.env.SHOGO_CLOUD_URL
delete process.env.AI_MODE

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    project: {
      findFirst: async () => ({ id: 'proj-1', workspaceId: 'ws-1' }),
      findUnique: async () => ({ id: 'proj-1', workspaceId: 'ws-1' }),
    },
    usageWallet: {
      findUnique: async () => null,
      create: async (args: any) => args.data,
      upsert: async (args: any) => args.create,
    },
    usageEvent: { create: async () => ({}) },
  },
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  hasAdvancedModelAccess: async () => true,
  consumeUsage: async () => ({ success: true, remainingIncludedUsd: 100 }),
}))

mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => null,
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => {},
  accumulateImageUsage: () => {},
  setQualitySignals: () => false,
  closeSession: async () => null,
}))

mock.module('../lib/project-user-context', () => ({
  getProjectUser: () => 'user-1',
}))

mock.module('../lib/cloud-key-wipe', () => ({
  wipeCloudKey: async () => {},
  wipeCloudKeyIfRejected: async () => ({ wiped: false }),
}))

const originalFetch = globalThis.fetch
let lastFetchUrl: string | null = null
let lastFetchInit: RequestInit | undefined
let nextFetchResponses: Array<() => Response> = []

beforeAll(() => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    lastFetchUrl = typeof input === 'string' ? input : input.url
    lastFetchInit = init
    const next = nextFetchResponses.shift()
    return (next ? next() : new Response(JSON.stringify({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as any
  }) as any
})

beforeEach(() => {
  lastFetchUrl = null
  lastFetchInit = undefined
  nextFetchResponses = []
  delete process.env.SHOGO_API_KEY
  delete process.env.SHOGO_CLOUD_URL
  delete process.env.AI_MODE
  // These suites pin the raw conversion shape; the automatic cache
  // breakpoint backstop has its own suite below with this flag cleared.
  process.env.AI_PROXY_AUTO_CACHE = '0'
})

const { Hono } = await import('hono')
const { aiProxyRoutes } = await import('../routes/ai-proxy')
const { generateProxyToken } = await import('../lib/ai-proxy-token')

let TOKEN = ''
beforeAll(async () => {
  TOKEN = await generateProxyToken('proj-1', 'ws-1', 'user-1')
})

function buildApp() {
  const app = new Hono()
  app.route('/api', aiProxyRoutes())
  return app
}

/** Posts a chat-completion body and returns the JSON the proxy forwarded to Anthropic. */
async function postAndCapture(body: unknown, reasoningEffort?: string): Promise<any> {
  const app = buildApp()
  const res = await app.fetch(new Request('http://x/api/ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
      ...(reasoningEffort ? { 'x-shogo-reasoning-effort': reasoningEffort } : {}),
    },
    body: JSON.stringify(body),
  }))
  // Non-stream path goes through proxyAnthropicNonStream which makes one fetch.
  expect(res.status).toBeLessThan(500)
  return JSON.parse(String(lastFetchInit?.body))
}

async function postAnthropicAndCapture(body: unknown, reasoningEffort?: string): Promise<any> {
  const app = buildApp()
  const res = await app.fetch(new Request('http://x/api/ai/anthropic/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': TOKEN,
      ...(reasoningEffort ? { 'x-shogo-reasoning-effort': reasoningEffort } : {}),
    },
    body: JSON.stringify(body),
  }))
  expect(res.status).toBeLessThan(500)
  return JSON.parse(String(lastFetchInit?.body))
}

describe('AI proxy: providerOptions.anthropic.cacheControl on OpenAI-compatible path', () => {
  test('system message with providerOptions.anthropic.cacheControl → system becomes a block array with cache_control', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        {
          role: 'system',
          content: 'You are the tactician.',
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
        },
        { role: 'user', content: 'pick a primitive' },
      ],
    })

    expect(lastFetchUrl).toBe('https://api.anthropic.com/v1/messages')
    expect(Array.isArray(forwarded.system)).toBe(true)
    expect(forwarded.system).toEqual([
      { type: 'text', text: 'You are the tactician.', cache_control: { type: 'ephemeral' } },
    ])
    // No leftover providerOptions on the outbound body.
    expect(forwarded.providerOptions).toBeUndefined()
    expect(forwarded.messages[0].providerOptions).toBeUndefined()
  })

  test('top-level providerOptions.anthropic.cacheControl → applied to last system block AND last user content block', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'System.' },
        { role: 'user', content: 'User.' },
      ],
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } },
    })

    expect(forwarded.system).toEqual([
      { type: 'text', text: 'System.', cache_control: { type: 'ephemeral', ttl: '5m' } },
    ])
    // User string content is promoted to a single text block so the cache
    // anchor has somewhere to live.
    expect(forwarded.messages).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'User.', cache_control: { type: 'ephemeral', ttl: '5m' } }],
      },
    ])
  })

  test('per-content-block providerOptions → cache_control only on that block, siblings untouched', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Sys.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'first' },
            {
              type: 'text',
              text: 'cached middle',
              providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
            },
            { type: 'text', text: 'last' },
          ],
        },
      ],
    })

    const userBlocks = forwarded.messages[0].content
    expect(userBlocks).toHaveLength(3)
    expect(userBlocks[0]).toEqual({ type: 'text', text: 'first' })
    expect(userBlocks[1]).toEqual({
      type: 'text',
      text: 'cached middle',
      cache_control: { type: 'ephemeral' },
    })
    expect(userBlocks[2]).toEqual({ type: 'text', text: 'last' })
    // providerOptions never leaks onto the wire.
    expect(userBlocks.some((b: any) => 'providerOptions' in b)).toBe(false)
  })

  test('pre-translated cache_control on content blocks is preserved verbatim', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Sys.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'cached', cache_control: { type: 'ephemeral', ttl: '1h' } },
            { type: 'text', text: 'tail' },
          ],
        },
      ],
    })

    const userBlocks = forwarded.messages[0].content
    expect(userBlocks[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(userBlocks[1].cache_control).toBeUndefined()
  })

  test('per-message providerOptions on a user message → cache_control on the last block of that message', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Sys.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
        },
      ],
    })

    const blocks = forwarded.messages[0].content
    expect(blocks[0].cache_control).toBeUndefined()
    expect(blocks[1].cache_control).toEqual({ type: 'ephemeral' })
  })

  test('no cache metadata anywhere → fast-path: system stays a plain string, messages pass through unchanged', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Sys.' },
        { role: 'user', content: 'hi' },
      ],
    })

    expect(typeof forwarded.system).toBe('string')
    expect(forwarded.system).toBe('Sys.')
    expect(forwarded.messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  test('tools, temperature, max_tokens still flow through when cache metadata is present', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      temperature: 0.1,
      max_tokens: 1024,
      tools: [{
        type: 'function',
        function: {
          name: 'noop',
          description: 'does nothing',
          parameters: { type: 'object', properties: {} },
        },
      }],
      tool_choice: 'auto',
      messages: [
        {
          role: 'system',
          content: 'Sys.',
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
        },
        { role: 'user', content: 'hi' },
      ],
    })

    expect(forwarded.temperature).toBe(0.1)
    expect(forwarded.max_tokens).toBe(1024)
    expect(forwarded.tools).toEqual([{
      name: 'noop',
      description: 'does nothing',
      input_schema: { type: 'object', properties: {} },
    }])
    expect(forwarded.tool_choice).toEqual({ type: 'auto' })
    expect(forwarded.system[0].cache_control).toEqual({ type: 'ephemeral' })
  })

  test('does not overwrite pre-existing cache_control with a different per-message directive', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Sys.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'pre', cache_control: { type: 'ephemeral', ttl: '1h' } },
          ],
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
        },
      ],
    })

    // Pre-existing wire cache_control (with ttl=1h) must win over the
    // per-message providerOptions (which has no ttl).
    expect(forwarded.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
  })
})

describe('AI proxy: model-specific Anthropic effort forwarding', () => {
  test('preserves an explicitly selected supported effort for an adaptive model', async () => {
    const forwarded = await postAnthropicAndCapture({
      model: 'claude-opus-4-6',
      max_tokens: 128,
      thinking: { type: 'enabled', budget_tokens: 8192 },
      messages: [{ role: 'user', content: 'Think through this briefly.' }],
    }, 'max')

    expect(forwarded.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(forwarded.output_config.effort).toBe('max')
  })

  test('ignores an effort that the selected model does not document', async () => {
    const forwarded = await postAnthropicAndCapture({
      model: 'claude-opus-4-6',
      max_tokens: 128,
      thinking: { type: 'enabled', budget_tokens: 8192 },
      messages: [{ role: 'user', content: 'Think through this briefly.' }],
    }, 'xhigh')

    expect(forwarded.output_config.effort).toBe('medium')
  })
})

// Regression: OpenAI reasoning models (and pi-ai's openai-completions provider)
// carry the system prompt under the `developer` role. When the proxy resolves a
// model to Anthropic it must fold `developer` into the `system` parameter
// instead of forwarding it verbatim — Anthropic rejects unknown roles with
// `400 messages: Unexpected role "developer"`.
describe('AI proxy: developer role (OpenAI reasoning) → Anthropic system', () => {
  test('developer message becomes the system prompt; no developer role on the wire', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'developer', content: 'You are a careful assistant.' },
        { role: 'user', content: 'hi' },
      ],
    })

    expect(lastFetchUrl).toBe('https://api.anthropic.com/v1/messages')
    // Fast path (no cache metadata): system stays a plain string.
    expect(forwarded.system).toBe('You are a careful assistant.')
    expect(forwarded.messages).toEqual([{ role: 'user', content: 'hi' }])
    // The forbidden role must not appear anywhere in the outbound messages.
    expect(forwarded.messages.some((m: any) => m.role === 'developer')).toBe(false)
  })

  test('developer message merges with a system message into one system param', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Base policy.' },
        { role: 'developer', content: 'Extra developer instructions.' },
        { role: 'user', content: 'go' },
      ],
    })

    expect(forwarded.system).toBe('Base policy.\nExtra developer instructions.')
    expect(forwarded.messages).toEqual([{ role: 'user', content: 'go' }])
  })

  test('developer message honors providerOptions cacheControl (hoisted into a system block)', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        {
          role: 'developer',
          content: 'Cacheable developer prompt.',
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
        },
        { role: 'user', content: 'hi' },
      ],
    })

    expect(forwarded.system).toEqual([
      { type: 'text', text: 'Cacheable developer prompt.', cache_control: { type: 'ephemeral' } },
    ])
    expect(forwarded.messages.some((m: any) => m.role === 'developer')).toBe(false)
  })

  test('a tool role is coerced to user (defensive: only user/assistant reach Anthropic)', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Sys.' },
        { role: 'assistant', content: 'calling a tool' },
        { role: 'tool', content: 'tool output', tool_call_id: 'call_1' },
      ],
    })

    const roles = forwarded.messages.map((m: any) => m.role)
    expect(roles).toEqual(['assistant', 'user'])
    expect(roles.every((r: string) => r === 'user' || r === 'assistant')).toBe(true)
  })
})

describe('AI proxy: OpenAI tool calls on the OpenAI-compatible → Anthropic path', () => {
  const tools = [{
    type: 'function',
    function: { name: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  }]

  test('assistant tool_calls with null content become tool_use blocks, tool messages become tool_result', async () => {
    // Before the fix, `content: null` was forwarded verbatim and Anthropic
    // rejected it: "messages.1.content: Input should be a valid array".
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      tools,
      messages: [
        { role: 'user', content: 'Run pwd.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run', arguments: '{"command":"pwd"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '/workspace' },
      ],
    })

    expect(forwarded.messages).toEqual([
      { role: 'user', content: 'Run pwd.' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'run', input: { command: 'pwd' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '/workspace' }] },
    ])
  })

  test('parallel tool results merge into one user turn and assistant text is kept', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      tools,
      messages: [
        { role: 'user', content: 'Two things.' },
        {
          role: 'assistant',
          content: 'On it.',
          tool_calls: [
            { id: 'a', type: 'function', function: { name: 'run', arguments: '{"command":"ls"}' } },
            { id: 'b', type: 'function', function: { name: 'run', arguments: 'not json' } },
          ],
        },
        { role: 'tool', tool_call_id: 'a', content: 'x.txt' },
        { role: 'tool', tool_call_id: 'b', content: '' },
        { role: 'user', content: 'thanks' },
      ],
    })

    expect(forwarded.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'On it.' },
        { type: 'tool_use', id: 'a', name: 'run', input: { command: 'ls' } },
        { type: 'tool_use', id: 'b', name: 'run', input: {} },
      ],
    })
    expect(forwarded.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: 'x.txt' },
        { type: 'tool_result', tool_use_id: 'b' },
      ],
    })
    expect(forwarded.messages[3]).toEqual({ role: 'user', content: 'thanks' })
  })

  test('image_url parts become Anthropic image blocks; empty assistant turns are dropped', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is this?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            { type: 'image_url', image_url: { url: 'https://example.com/a.jpg' } },
          ],
        },
        { role: 'assistant', content: null },
        { role: 'user', content: 'hello?' },
      ],
    })

    expect(forwarded.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
          { type: 'image', source: { type: 'url', url: 'https://example.com/a.jpg' } },
        ],
      },
      { role: 'user', content: 'hello?' },
    ])
  })
})

describe('AI proxy: automatic cache breakpoints on the OpenAI-compatible → Anthropic path', () => {
  const tools = [
    { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'run', parameters: { type: 'object', properties: {} } } },
  ]
  const toolLoop = [
    { role: 'user', content: 'Fix the build.' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'error: missing import' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'file contents' },
  ]

  function countBreakpoints(body: any): number {
    let n = 0
    const walk = (blocks: unknown) => {
      if (!Array.isArray(blocks)) return
      for (const b of blocks as any[]) {
        if (b?.cache_control) n++
        if (b?.type === 'tool_result') walk(b.content)
      }
    }
    walk(body.system)
    walk(body.tools)
    for (const m of body.messages) walk(m.content)
    return n
  }

  beforeEach(() => {
    delete process.env.AI_PROXY_AUTO_CACHE
  })

  test('a request with no cache metadata gets system, tool and rolling message breakpoints', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      tools,
      messages: [{ role: 'system', content: 'You are a coding agent.' }, ...toolLoop],
    })

    expect(forwarded.system).toEqual([{ type: 'text', text: 'You are a coding agent.', cache_control: { type: 'ephemeral' } }])
    expect(forwarded.tools[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(forwarded.tools[0].cache_control).toBeUndefined()
    const last = forwarded.messages[forwarded.messages.length - 1]
    expect(last.content).toEqual([{ type: 'tool_result', tool_use_id: 'c2', content: 'file contents', cache_control: { type: 'ephemeral' } }])
    const secondToLast = forwarded.messages[forwarded.messages.length - 2]
    expect(secondToLast.content[secondToLast.content.length - 1].cache_control).toEqual({ type: 'ephemeral' })
    expect(countBreakpoints(forwarded)).toBe(4)
  })

  test('a pi-ai style request gains a rolling breakpoint on the final tool result without exceeding four', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      tools: [tools[0], { ...tools[1], cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'You are a coding agent.', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: [{ type: 'text', text: 'Fix the build.', cache_control: { type: 'ephemeral' } }] },
        ...toolLoop.slice(1),
      ],
    })

    expect(forwarded.tools[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(forwarded.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' })
    const last = forwarded.messages[forwarded.messages.length - 1]
    expect(last.content[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(countBreakpoints(forwarded)).toBe(4)
  })

  test('never adds breakpoints when the client already used all four', async () => {
    const cc = { type: 'ephemeral' }
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'a', cache_control: cc }] },
        { role: 'system', content: [{ type: 'text', text: 'b', cache_control: cc }] },
        { role: 'user', content: [{ type: 'text', text: 'c', cache_control: cc }, { type: 'text', text: 'd', cache_control: cc }] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'next' },
      ],
    })

    expect(countBreakpoints(forwarded)).toBe(4)
    expect(forwarded.messages[forwarded.messages.length - 1].content).toBe('next')
  })

  test('splits the runtime CACHE_BOUNDARY marker and caches only the stable prefix', async () => {
    const forwarded = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [
        { role: 'system', content: 'Stable rules.\n\n<|CACHE_BOUNDARY|>\n\nToday is Tuesday.' },
        { role: 'user', content: 'hi' },
      ],
    })

    expect(forwarded.system).toEqual([
      { type: 'text', text: 'Stable rules.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Today is Tuesday.' },
    ])
    expect(JSON.stringify(forwarded)).not.toContain('CACHE_BOUNDARY')
  })

  test('AI_PROXY_AUTO_CACHE=0 leaves the body uncached but still strips the boundary marker', async () => {
    process.env.AI_PROXY_AUTO_CACHE = '0'
    const plain = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'system', content: 'Rules.' }, { role: 'user', content: 'hi' }],
    })
    expect(plain.system).toBe('Rules.')
    expect(countBreakpoints(plain)).toBe(0)

    const split = await postAndCapture({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'system', content: 'Stable.\n\n<|CACHE_BOUNDARY|>\n\nDynamic.' }, { role: 'user', content: 'hi' }],
    })
    expect(split.system).toEqual([{ type: 'text', text: 'Stable.' }, { type: 'text', text: 'Dynamic.' }])
  })
})

afterAll(() => {
  globalThis.fetch = originalFetch
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})
