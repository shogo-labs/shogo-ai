// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, it, expect } from 'vitest'
import {
  extractTextContent,
  formatErrorMessage,
  isTunnelDisconnectError,
  formatToolName,
  getToolCategory,
  ERROR_CODE_MESSAGES,
  fillErrorCodeMessage,
  parseTaskUpdates,
  parseUsageLimitError,
  projectCallOf,
  taskNotificationOf,
} from '../message-helpers'

describe('parseUsageLimitError', () => {
  it('reads the code and reset time from a 402 chat response body', () => {
    const body = JSON.stringify({
      error: {
        code: 'usage_limit_reached',
        message: "You've reached your usage limit.",
        resetsAt: '2099-01-01T00:00:00.000Z',
        window: 'fiveHour',
      },
    })
    expect(parseUsageLimitError(body)).toEqual({
      code: 'usage_limit_reached',
      resetsAt: '2099-01-01T00:00:00.000Z',
    })
  })

  it('recognizes the billing codes and the legacy insufficient_credits alias', () => {
    for (const code of ['entitlement_expired', 'overage_cap_reached', 'overage_payment_pending']) {
      expect(parseUsageLimitError(JSON.stringify({ error: { code } }))).toEqual({ code })
    }
    expect(parseUsageLimitError('{"error":{"code":"insufficient_credits"}}')).toEqual({
      code: 'usage_limit_reached',
    })
  })

  it('reads the 403 a banned account gets on every path (SHO-713)', () => {
    expect(parseUsageLimitError(JSON.stringify({ error: { code: 'account_banned' } }))).toEqual({
      code: 'account_banned',
    })
    // The copy points at support: nothing in the app lifts a ban.
    expect(ERROR_CODE_MESSAGES.account_banned).toContain('suspended')
    expect(ERROR_CODE_MESSAGES.account_banned).toContain('support@shogo.ai')
    expect(fillErrorCodeMessage('account_banned')).toBe(ERROR_CODE_MESSAGES.account_banned)
  })

  it('ignores other errors and non-JSON text', () => {
    expect(parseUsageLimitError('{"error":{"code":"pod_unavailable"}}')).toBeNull()
    expect(parseUsageLimitError('usage_limit_reached')).toBeNull()
    expect(parseUsageLimitError('Failed to fetch')).toBeNull()
  })
})

describe('extractTextContent', () => {
  it('returns content string when present', () => {
    expect(extractTextContent({ content: 'Hello world' })).toBe('Hello world')
  })

  it('extracts text from parts array', () => {
    const message = {
      parts: [
        { type: 'text', text: 'Hello ' },
        { type: 'tool-call' },
        { type: 'text', text: 'world' },
      ],
    }
    expect(extractTextContent(message)).toBe('Hello world')
  })

  it('prefers content string over parts', () => {
    const message = {
      content: 'from content',
      parts: [{ type: 'text', text: 'from parts' }],
    }
    expect(extractTextContent(message)).toBe('from content')
  })

  it('returns empty string when no content or parts', () => {
    expect(extractTextContent({})).toBe('')
  })

  it('returns empty string when content is empty string', () => {
    expect(extractTextContent({ content: '' })).toBe('')
  })

  it('handles parts with missing text', () => {
    const message = { parts: [{ type: 'text' }, { type: 'text', text: 'ok' }] }
    expect(extractTextContent(message)).toBe('ok')
  })
})

describe('ERROR_CODE_MESSAGES', () => {
  it('has messages for all known error codes', () => {
    const codes = ['pod_unavailable', 'rate_limit_exceeded', 'usage_limit_reached',
      'insufficient_credits', 'session_expired', 'internal_error', 'shutting_down', 'offline',
      'entitlement_expired', 'overage_cap_reached']
    for (const code of codes) {
      expect(ERROR_CODE_MESSAGES[code]).toBeDefined()
      expect(typeof ERROR_CODE_MESSAGES[code]).toBe('string')
    }
  })

  // Regression: a user who already turned on-demand usage on must not be
  // told to "enable" it again when their entitlement (subscription/license)
  // expires — that's the "usage limit reached despite on-demand being on"
  // bug this fixes. See `billingService.checkUsageBalance` server-side.
  it('entitlement_expired message does not repeat the generic "enable usage-based pricing" copy', () => {
    expect(ERROR_CODE_MESSAGES.entitlement_expired).not.toMatch(/enable usage-based pricing/i)
    expect(ERROR_CODE_MESSAGES.entitlement_expired).toMatch(/expired/i)
  })

  it('overage_cap_reached message references the spending cap', () => {
    expect(ERROR_CODE_MESSAGES.overage_cap_reached).toMatch(/spending cap/i)
  })

  it('trial_seat_limit names the cap and the way out', () => {
    expect(ERROR_CODE_MESSAGES.trial_seat_limit).toMatch(/end your trial/i)
    expect(fillErrorCodeMessage('trial_seat_limit', { maxSeats: 5 })).toMatch(/5 seats/i)
  })

  // SHO-417: the workspace rate limit is set per role/group/member, so the
  // client copy must carry the number the API sent — a generic "slow down"
  // line would hide the only thing the person needs to judge when to retry.
  it('rate_limited names the hourly limit the API set', () => {
    expect(fillErrorCodeMessage('rate_limited', { requestsPerHour: 20 })).toMatch(/20 requests per hour/i)
  })

  // A per-route throttle (chat send, file share) also answers `rate_limited`
  // but sends no hourly number. The fill fails on the missing value, so the
  // caller shows the server's own message rather than a half-filled template.
  it('rate_limited falls back to the server message when no limit is sent', () => {
    expect(fillErrorCodeMessage('rate_limited', {})).toBeNull()
    expect(fillErrorCodeMessage('rate_limited', undefined)).toBeNull()
  })

  // The two shapes the API actually sends, end to end through the formatter.
  it('a workspace 429 shows its hourly limit; a router throttle shows its own reason', () => {
    const policyBody = JSON.stringify({ error: { code: 'rate_limited', requestsPerHour: 20, message: 'Rate limit reached (20/hour).' } })
    expect(formatErrorMessage(policyBody)).toBe(ERROR_CODE_MESSAGES.rate_limited.replace('{requestsPerHour}', '20'))

    const throttleBody = JSON.stringify({ error: { code: 'rate_limited', message: 'Slow down a moment.' } })
    expect(formatErrorMessage(throttleBody)).toBe('Slow down a moment.')
  })
})

describe('isTunnelDisconnectError', () => {
  it('detects tunnel disconnect patterns', () => {
    expect(isTunnelDisconnectError('tunnel disconnected')).toBe(true)
    expect(isTunnelDisconnectError('instance is offline')).toBe(true)
    expect(isTunnelDisconnectError('stream error occurred')).toBe(true)
    expect(isTunnelDisconnectError('stream timed out')).toBe(true)
  })

  it('detects connection error patterns', () => {
    expect(isTunnelDisconnectError('network error')).toBe(true)
    expect(isTunnelDisconnectError('fetch failed')).toBe(true)
    expect(isTunnelDisconnectError('ECONNRESET')).toBe(true)
    expect(isTunnelDisconnectError('socket hang up')).toBe(true)
  })

  it('detects JSON-wrapped offline error', () => {
    const json = JSON.stringify({ error: { code: 'offline' } })
    expect(isTunnelDisconnectError(json)).toBe(true)
  })

  it('detects JSON-wrapped tunnel message', () => {
    const json = JSON.stringify({ error: { message: 'tunnel disconnected' } })
    expect(isTunnelDisconnectError(json)).toBe(true)
  })

  it('returns false for normal errors', () => {
    expect(isTunnelDisconnectError('something else went wrong')).toBe(false)
    expect(isTunnelDisconnectError('invalid input')).toBe(false)
  })
})

describe('formatErrorMessage', () => {
  it('never renders an error envelope with nothing readable in it verbatim', () => {
    expect(formatErrorMessage('{"error":{}}')).toBe('The request failed. Please tap Retry to try again.')
    expect(formatErrorMessage('{"error":null}')).toBe('The request failed. Please tap Retry to try again.')
  })

  it('surfaces an unmapped error code and a plain-string error', () => {
    expect(formatErrorMessage('{"error":{"code":"bad_gateway"}}')).toBe(
      'The request failed. Please tap Retry to try again. (bad_gateway)',
    )
    expect(formatErrorMessage('{"error":"usage_limit"}')).toBe('usage_limit')
  })

  it('returns friendly message for known error codes in JSON', () => {
    const json = JSON.stringify({ error: { code: 'rate_limit_exceeded' } })
    expect(formatErrorMessage(json)).toBe(ERROR_CODE_MESSAGES.rate_limit_exceeded)
  })

  it('returns error.message from JSON', () => {
    const json = JSON.stringify({ error: { message: 'Custom error text' } })
    expect(formatErrorMessage(json)).toBe('Custom error text')
  })

  it('returns top-level message from JSON', () => {
    const json = JSON.stringify({ message: 'Top level' })
    expect(formatErrorMessage(json)).toBe('Top level')
  })

  it('returns connection interrupted for network errors', () => {
    expect(formatErrorMessage('fetch failed')).toBe('Connection interrupted. Please tap Retry to continue.')
    expect(formatErrorMessage('ECONNREFUSED')).toBe('Connection interrupted. Please tap Retry to continue.')
  })

  it('returns raw message when not JSON and no pattern match', () => {
    expect(formatErrorMessage('Some random error')).toBe('Some random error')
  })

  // The AI SDK throws `new Error('')` when a failed chat request carried no
  // body, so the banner rendered as nothing at all — Android users reported a
  // send that failed "with no message" (SHOGO-ANDROID-5).
  it('never renders an empty message as an empty banner', () => {
    expect(formatErrorMessage('')).toBe('The request failed. Please tap Retry to try again.')
    expect(formatErrorMessage('   ')).toBe('The request failed. Please tap Retry to try again.')
  })
})

describe('formatToolName', () => {
  it('formats MCP tool names with dots', () => {
    expect(formatToolName('mcp__shogo__store_query')).toBe('shogo.store_query')
  })

  it('handles MCP tools with single part', () => {
    expect(formatToolName('mcp__toolname')).toBe('toolname')
  })

  it('returns non-MCP names unchanged', () => {
    expect(formatToolName('Read')).toBe('Read')
    expect(formatToolName('Write')).toBe('Write')
    expect(formatToolName('custom_tool')).toBe('custom_tool')
  })
})

describe('getToolCategory', () => {
  it('categorizes MCP tools', () => {
    expect(getToolCategory('mcp__shogo__query')).toBe('mcp')
    expect(getToolCategory('mcp__github__pr')).toBe('mcp')
  })

  it('categorizes file tools', () => {
    expect(getToolCategory('Read')).toBe('file')
    expect(getToolCategory('Write')).toBe('file')
    expect(getToolCategory('Edit')).toBe('file')
    expect(getToolCategory('Glob')).toBe('file')
    expect(getToolCategory('Grep')).toBe('file')
  })

  it('categorizes skill tools', () => {
    expect(getToolCategory('Skill')).toBe('skill')
    expect(getToolCategory('Task')).toBe('skill')
  })

  it('returns other for unknown tools', () => {
    expect(getToolCategory('CustomTool')).toBe('other')
    expect(getToolCategory('something')).toBe('other')
  })
})

describe('parseTaskUpdates', () => {
  it('splits a wake message into one entry per task with its detail', () => {
    const text = [
      '[Task update] bun test (watch) (t_1a2b3c4d) failed (exit code 1).',
      'Output: .shogo/tasks/s/t_1a2b3c4d.log',
      'Last output:',
      '1 fail',
      '',
      '[Task update] @Ops reply (t_99) was cancelled.',
    ].join('\n')
    expect(parseTaskUpdates(text)).toEqual([
      {
        taskId: 't_1a2b3c4d',
        title: 'bun test (watch)',
        outcome: 'failed (exit code 1)',
        detail: 'Output: .shogo/tasks/s/t_1a2b3c4d.log\nLast output:\n1 fail',
      },
      { taskId: 't_99', title: '@Ops reply', outcome: 'was cancelled', detail: '' },
    ])
  })

  it('splits a batched wake into three entries, one per task (SHO-604)', () => {
    const text = [
      '[Task update] bun test (a) (t_aaa) completed.',
      'Last output:',
      'ok',
      '',
      '[Task update] @Ops reply (t_bbb) completed.',
      '',
      '[Task update] SHO-604 moved to QA & Review (t_ccc) completed.',
    ].join('\n')
    const updates = parseTaskUpdates(text)
    expect(updates).toHaveLength(3)
    expect(updates.map((u) => u.taskId)).toEqual(['t_aaa', 't_bbb', 't_ccc'])
    expect(updates[0]!.detail).toBe('Last output:\nok')

    // The same message still resolves to every task it carries, so the UI can
    // render one chip per task.
    const notification = taskNotificationOf({
      parts: [
        { type: 'text', text },
        { type: 'data-task-notification', data: { taskIds: ['t_aaa', 't_bbb', 't_ccc'] } },
      ],
    })
    expect(notification?.taskIds).toHaveLength(3)
    expect(notification?.updates).toHaveLength(3)
  })

  it('ignores text without task updates', () => {
    expect(parseTaskUpdates('just a message')).toEqual([])
  })
})

describe('taskNotificationOf', () => {
  it('reads the task ids and updates of a wake message', () => {
    const message = {
      parts: [
        { type: 'text', text: '[Task update] explore (t_abc) completed.' },
        { type: 'data-task-notification', data: { taskIds: ['t_abc', 42] } },
      ],
    }
    const n = taskNotificationOf(message)
    expect(n?.taskIds).toEqual(['t_abc'])
    expect(n?.updates.map((u) => u.taskId)).toEqual(['t_abc'])
  })

  it('accepts parts stored as a JSON string', () => {
    const parts = JSON.stringify([{ type: 'data-task-notification', data: { taskIds: ['t_x'] } }])
    expect(taskNotificationOf({ parts })?.taskIds).toEqual(['t_x'])
  })

  it('is null for ordinary messages', () => {
    expect(taskNotificationOf({ parts: [{ type: 'text', text: 'hi' }] })).toBeNull()
    expect(taskNotificationOf(null)).toBeNull()
  })
})

describe('projectCallOf', () => {
  it('reads the run and caller of a project-call request', () => {
    const parts = JSON.stringify([
      { type: 'text', text: 'do it' },
      { type: 'data-project-call', data: { runId: 'run_1', callerName: 'Planner' } },
    ])
    expect(projectCallOf({ parts })).toEqual({ runId: 'run_1', callerName: 'Planner' })
  })

  it('is null without a run id or marker', () => {
    expect(projectCallOf({ parts: [{ type: 'data-project-call', data: { callerName: 'Planner' } }] })).toBeNull()
    expect(projectCallOf({ parts: [{ type: 'text', text: 'hi' }] })).toBeNull()
    expect(projectCallOf(null)).toBeNull()
  })
})
