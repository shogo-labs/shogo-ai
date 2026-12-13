// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-ai-proxy-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret'

/**
 * Unit coverage for `recordUsage`'s internal / non-billable branch — the
 * mechanism that lets server-initiated title generation be recorded for ADMIN
 * cost-tracking WITHOUT billing the user or surfacing in the user's usage log.
 *
 *   bun test apps/api/src/__tests__/ai-proxy-internal-usage.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

delete process.env.SHOGO_LOCAL_MODE
delete process.env.SHOGO_API_KEY

const createdEvents: any[] = []
const consumeUsageCalls: any[] = []

mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    usageEvent: {
      create: async (args: any) => {
        createdEvents.push(args.data)
        return args.data
      },
    },
  },
}))

mock.module('../services/billing.service', () => ({
  hasBalance: async () => true,
  hasAdvancedModelAccess: async () => true,
  consumeUsage: async (params: any) => {
    consumeUsageCalls.push(params)
    return { success: true, remainingIncludedUsd: 100 }
  },
  getSubscription: async () => null,
  getUsageWallet: async () => null,
  syncFromStripe: async () => ({}),
  allocateMonthlyIncluded: async () => ({}),
}))

// No open billing session — force the immediate-charge path for the billable case.
mock.module('../lib/proxy-billing-session', () => ({
  openSession: () => null,
  hasSession: () => false,
  hasActiveSession: () => false,
  accumulateUsage: () => false,
  accumulateImageUsage: () => {},
  setQualitySignals: () => false,
  closeSession: async () => null,
}))

// The metering seat is the person the request acts for (SHO-417), stamped on
// the token payload — not an in-memory "last person who chatted here" guess.

const { recordUsage, resolveInternalUsage, enforceSystemTokenPolicy, INTERNAL_USAGE_POLICIES } =
  await import('../routes/ai-proxy')
const { getTitleGenerationModelId, MAX_TITLE_INPUT_CHARS, MAX_TITLE_OUTPUT_TOKENS, MAX_TITLE_PROMPT_CHARS } =
  await import('../lib/title-model')
const { LEARN_COACH_MAX_INPUT_CHARS, LEARN_COACH_MODEL_ID } = await import('../lib/learn-coach-model')
const { MAX_DIGEST_INPUT_CHARS } = await import('../lib/analytics-digest-collector')
const { ABUSE_JUDGE_MAX_INPUT_CHARS } = await import('../config/abuse-config')
const { CONTEXT_SUMMARY_MAX_INPUT_CHARS, CONTEXT_SUMMARY_MAX_OUTPUT_TOKENS, CONTEXT_SUMMARY_MAX_PROMPT_CHARS } =
  await import('../services/chat-history-seed.service')
const { resolveAgentModeDefault } = await import('@shogo/model-catalog')

const PROXY_JWT_PAYLOAD = {
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  userId: 'user-1',
  type: 'ai-proxy' as const,
  authKind: 'proxy-jwt' as const,
  iat: 0,
  exp: 0,
}

beforeEach(() => {
  createdEvents.length = 0
  consumeUsageCalls.length = 0
})

describe('recordUsage — internal (non-billable) title generation', () => {
  test('records a $0 admin event under the given actionType and does NOT bill', async () => {
    await recordUsage(PROXY_JWT_PAYLOAD, 'claude-haiku-4-5', 1000, 200, 0, 0, null, {
      actionType: 'title_generation',
    })

    expect(consumeUsageCalls.length).toBe(0)
    expect(createdEvents.length).toBe(1)
    const ev = createdEvents[0]
    expect(ev.actionType).toBe('title_generation')
    expect(ev.billedUsd).toBe(0)
    expect(ev.workspaceId).toBe('ws-1')
    expect(ev.memberId).toBe('user-1')
    // Real cost is captured for admin tracking even though the user is billed $0.
    expect(typeof ev.rawUsd).toBe('number')
    expect((ev.actionMetadata as any).internal).toBe(true)
    expect((ev.actionMetadata as any).billable).toBe(false)
  })

  test('skips recording entirely when there are zero tokens', async () => {
    await recordUsage(PROXY_JWT_PAYLOAD, 'claude-haiku-4-5', 0, 0, 0, 0, null, {
      actionType: 'title_generation',
    })
    expect(createdEvents.length).toBe(0)
    expect(consumeUsageCalls.length).toBe(0)
  })
})

describe('recordUsage — normal (billable) path is unaffected', () => {
  test('bills via consumeUsage when no internal tag is passed', async () => {
    await recordUsage(PROXY_JWT_PAYLOAD, 'claude-haiku-4-5', 1000, 200, 0, 0, null)
    expect(consumeUsageCalls.length).toBe(1)
    expect(consumeUsageCalls[0].actionType).toBe('ai_proxy_completion')
  })
})

describe("resolveInternalUsage — only the API server's own token may skip billing", () => {
  const tagged = (tag = 'title_generation') => ({
    req: { header: (name: string) => (name.toLowerCase() === 'x-shogo-usage-tag' ? tag : undefined) },
  })
  const SYSTEM_PAYLOAD = { ...PROXY_JWT_PAYLOAD, projectId: 'system', workspaceId: 'system', userId: undefined }

  test('the server token (system/system proxy JWT) with an allow-listed tag is internal', () => {
    expect(resolveInternalUsage(tagged(), SYSTEM_PAYLOAD)).toEqual({ actionType: 'title_generation' })
    expect(resolveInternalUsage(tagged('learn_coach'), SYSTEM_PAYLOAD)).toEqual({ actionType: 'learn_coach' })
  })

  test('a pod / minted project proxy JWT carrying the header is billed, not internal', () => {
    expect(resolveInternalUsage(tagged(), PROXY_JWT_PAYLOAD)).toBeNull()
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, userId: undefined })).toBeNull()
  })

  test('a workspace runtime token (workspace sentinel) carrying the header is billed', () => {
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, projectId: 'workspace' })).toBeNull()
  })

  test('only one of the two sentinels is not enough', () => {
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, projectId: 'system' })).toBeNull()
    expect(resolveInternalUsage(tagged(), { ...PROXY_JWT_PAYLOAD, workspaceId: 'system' })).toBeNull()
  })

  test('api-key and runtime auth kinds never qualify, even with system ids', () => {
    expect(resolveInternalUsage(tagged(), { ...SYSTEM_PAYLOAD, authKind: 'api-key' as any })).toBeNull()
    expect(resolveInternalUsage(tagged(), { ...SYSTEM_PAYLOAD, authKind: 'runtime' as any })).toBeNull()
  })

  test('an unknown tag on the server token is ignored', () => {
    expect(resolveInternalUsage(tagged('free_please'), SYSTEM_PAYLOAD)).toBeNull()
  })
})

// ============================================================================
// enforceSystemTokenPolicy — the ceiling on a server-scoped token (SHO-725)
// ============================================================================

/** Minimal Hono-shaped context: one header, and `json()` that builds a Response. */
function policyCtx(tag?: string) {
  return {
    req: {
      header: (name: string) =>
        name.toLowerCase() === 'x-shogo-usage-tag' ? tag : undefined,
    },
    json: (body: unknown, status: number) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  } as any
}

const SYSTEM_PAYLOAD = {
  ...PROXY_JWT_PAYLOAD,
  projectId: 'system',
  workspaceId: 'system',
  userId: undefined,
}

async function denial(res: Response | null) {
  if (!res) throw new Error('expected a denial, got a pass-through')
  return { status: res.status, body: (await res.json()) as any }
}

describe('enforceSystemTokenPolicy — what a server token may do', () => {
  test('refuses a streamed internal call (400 internal_usage_no_stream)', async () => {
    const body = { model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }
    const d = await denial(
      await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'chat.completions', body),
    )
    expect(d.status).toBe(400)
    expect(d.body.error.code).toBe('internal_usage_no_stream')
  })

  test('forces the configured title model and clamps output, whatever the caller asked for', async () => {
    const body: any = {
      model: 'claude-opus-5-5',
      max_tokens: 8_000,
      system: 'system text',
      messages: [{ role: 'user', content: 'name this chat' }],
    }
    const res = await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'chat.completions', body)
    expect(res).toBeNull()
    expect(body.model).toBe(getTitleGenerationModelId())
    expect(body.max_tokens).toBe(MAX_TITLE_OUTPUT_TOKENS)
  })

  test('sets the endpoint\'s own limit field when the caller sent none', async () => {
    const chatBody: any = { model: 'x', messages: [] }
    expect(await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'chat.completions', chatBody)).toBeNull()
    expect(chatBody.max_tokens).toBe(MAX_TITLE_OUTPUT_TOKENS)

    const responsesBody: any = { model: 'x', input: 'hi' }
    expect(await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'responses', responsesBody)).toBeNull()
    expect(responsesBody.max_output_tokens).toBe(MAX_TITLE_OUTPUT_TOKENS)
  })

  test('refuses input above the tag\'s cap (413 internal_usage_input_too_large)', async () => {
    const body = {
      model: 'x',
      messages: [{ role: 'user', content: 'x'.repeat(MAX_TITLE_INPUT_CHARS + 1) }],
    }
    const d = await denial(
      await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'chat.completions', body),
    )
    expect(d.status).toBe(413)
    expect(d.body.error.code).toBe('internal_usage_input_too_large')
  })

  test('counts tool schemas as input: a 200k-char tool description is refused, not passed to the model', async () => {
    // QA repro: one tiny message plus a huge `tools[0].function.description`
    // went straight through to model resolution, because the cap only walked
    // messages/system/prompt. Tool schemas are prompt text the provider pays
    // for, so the whole body counts now.
    const body = {
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup',
            description: 'd'.repeat(200_000),
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
    }
    const d = await denial(
      await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'chat.completions', body),
    )
    expect(d.status).toBe(413)
    expect(d.body.error.code).toBe('internal_usage_input_too_large')
    expect(d.body.error.message).toContain(`at most ${MAX_TITLE_INPUT_CHARS} characters`)
  })

  test('refuses a server token with no tag, or with a tag that is not in the table', async () => {
    const body = { model: 'x', messages: [] }
    const untagged = await denial(await enforceSystemTokenPolicy(policyCtx(), SYSTEM_PAYLOAD, 'chat.completions', body))
    expect(untagged.status).toBe(403)
    expect(untagged.body.error.code).toBe('system_token_untagged')

    const unknown = await denial(
      await enforceSystemTokenPolicy(policyCtx('free_please'), SYSTEM_PAYLOAD, 'chat.completions', body),
    )
    expect(unknown.status).toBe(403)
    expect(unknown.body.error.code).toBe('system_token_untagged')
  })

  test('a token naming the system sentinel in only one field is still a server token', async () => {
    const body = { model: 'x', messages: [] }
    for (const payload of [
      { ...PROXY_JWT_PAYLOAD, projectId: 'system' },
      { ...PROXY_JWT_PAYLOAD, workspaceId: 'system' },
    ]) {
      const d = await denial(await enforceSystemTokenPolicy(policyCtx(), payload as any, 'chat.completions', body))
      expect(d.status).toBe(403)
    }
  })

  test('refuses media / 3D / audio endpoints outright', async () => {
    for (const endpoint of [
      'images.generations',
      'images.edits',
      'videos.generations',
      'music.generations',
      '3d.generations',
      '3d.files',
      'media.uploads',
      'audio.transcriptions',
    ]) {
      const d = await denial(await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, endpoint))
      expect(d.status).toBe(403)
      expect(d.body.error.code).toBe('system_token_endpoint_forbidden')
    }
  })

  test('a project token passes straight through, tag or no tag', async () => {
    const body: any = { model: 'claude-opus-5-5', max_tokens: 32_000, messages: [{ role: 'user', content: 'hi' }] }
    expect(await enforceSystemTokenPolicy(policyCtx('title_generation'), PROXY_JWT_PAYLOAD, 'chat.completions', body)).toBeNull()
    expect(await enforceSystemTokenPolicy(policyCtx(), PROXY_JWT_PAYLOAD, 'images.generations')).toBeNull()
    // Nothing about a billed call is rewritten.
    expect(body.model).toBe('claude-opus-5-5')
    expect(body.max_tokens).toBe(32_000)
  })
})

describe('INTERNAL_USAGE_POLICIES — each internal caller fits its own cap', () => {
  test('the table carries exactly the five internal surfaces the server calls', () => {
    expect(Object.keys(INTERNAL_USAGE_POLICIES).sort()).toEqual([
      'abuse_check',
      'analytics_digest',
      'context_summary',
      'learn_coach',
      'title_generation',
    ])
  })

  test('title_generation: the largest title request (10k prompt + a long system) is allowed', async () => {
    const body: any = {
      model: 'claude-opus-5-5',
      // The question designer is the biggest title caller: 900 output tokens,
      // a ~2.2k system prompt and a prompt capped at MAX_TITLE_PROMPT_CHARS.
      max_tokens: 900,
      system: 's'.repeat(2_200),
      messages: [{ role: 'user', content: 'p'.repeat(MAX_TITLE_PROMPT_CHARS) }],
    }
    expect(body.system.length + body.messages[0].content.length).toBeLessThanOrEqual(MAX_TITLE_INPUT_CHARS)
    expect(await enforceSystemTokenPolicy(policyCtx('title_generation'), SYSTEM_PAYLOAD, 'chat.completions', body)).toBeNull()
    expect(body.max_tokens).toBeLessThanOrEqual(MAX_TITLE_OUTPUT_TOKENS)
  })

  test('learn_coach: 20 messages at the per-message cap plus the lesson context is allowed', async () => {
    const body: any = {
      model: 'claude-opus-5-5',
      max_tokens: 400,
      system: 'c'.repeat(18_000),
      messages: Array.from({ length: 20 }, () => ({ role: 'user', content: 'm'.repeat(4_000) })),
    }
    expect(body.system.length + 20 * 4_000).toBeLessThanOrEqual(LEARN_COACH_MAX_INPUT_CHARS)
    expect(await enforceSystemTokenPolicy(policyCtx('learn_coach'), SYSTEM_PAYLOAD, 'chat.completions', body)).toBeNull()
    expect(body.model).toBe(LEARN_COACH_MODEL_ID)
  })

  test('analytics_digest: a full 100k-token chunk plus metrics is allowed', async () => {
    const body: any = {
      model: 'claude-opus-5-5',
      prompt: 'd'.repeat(MAX_DIGEST_INPUT_CHARS - 10_000),
    }
    const res = await enforceSystemTokenPolicy(policyCtx('analytics_digest'), SYSTEM_PAYLOAD, 'chat.completions', body)
    expect(res).toBeNull()
    expect(body.model).toBe(resolveAgentModeDefault('basic'))
  })

  test('abuse_check: 60 turns at their column caps plus the rubric is allowed', async () => {
    const body: any = {
      model: 'claude-opus-5-5',
      max_tokens: 1_024,
      system: 'r'.repeat(2_000),
      prompt: 't'.repeat(60 * (2_000 + 1_500)),
    }
    expect(body.system.length + body.prompt.length).toBeLessThanOrEqual(ABUSE_JUDGE_MAX_INPUT_CHARS)
    expect(await enforceSystemTokenPolicy(policyCtx('abuse_check'), SYSTEM_PAYLOAD, 'chat.completions', body)).toBeNull()
    expect(body.model).toBe(resolveAgentModeDefault('basic'))
  })

  test('context_summary: a full-size fold (prompt + system + envelope) is allowed, one char more is not', async () => {
    // The caller caps `prompt` to CONTEXT_SUMMARY_MAX_PROMPT_CHARS and sends a
    // ~625-char `system` beside it; the proxy counts both plus the handful of
    // short strings the body adds (model id, message role). Capping the prompt
    // at the ceiling itself made every full fold a 413, so this test sends the
    // caller's real shape: the whole budget is spent, and it still fits.
    const atBudget = {
      model: 'hoshi-2-0',
      messages: [{ role: 'user', content: '' }],
      // Everything the budget reserved (system prompt + envelope), less the
      // ~13 chars the model id and role add to the counted body.
      system: 's'.repeat(CONTEXT_SUMMARY_MAX_INPUT_CHARS - CONTEXT_SUMMARY_MAX_PROMPT_CHARS - 24),
      prompt: 'f'.repeat(CONTEXT_SUMMARY_MAX_PROMPT_CHARS),
      max_tokens: CONTEXT_SUMMARY_MAX_OUTPUT_TOKENS,
    }
    expect(await enforceSystemTokenPolicy(policyCtx('context_summary'), SYSTEM_PAYLOAD, 'chat.completions', atBudget)).toBeNull()

    const overCap = { ...atBudget, prompt: 'f'.repeat(CONTEXT_SUMMARY_MAX_INPUT_CHARS + 1) }
    const d = await denial(
      await enforceSystemTokenPolicy(policyCtx('context_summary'), SYSTEM_PAYLOAD, 'chat.completions', overCap),
    )
    expect(d.status).toBe(413)
  })
})
