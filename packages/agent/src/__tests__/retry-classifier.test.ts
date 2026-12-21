// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Tests for the inference retryability classifier.
 *
 * Run: bun test packages/agent/src/__tests__/retry-classifier.test.ts
 */
import { describe, test, expect } from 'bun:test'
import {
  classifyRetryability,
  classifyTurnFailure,
  buildTurnFailureMessage,
  parseStreamErrorMarker,
  stripStreamErrorMarker,
} from '../retry-classifier'

describe('classifyRetryability — retryable failures', () => {
  const retryable: Array<[string, string]> = [
    ['ECONNRESET', 'read ECONNRESET'],
    ['fetch failed', 'TypeError: fetch failed'],
    ['socket hang up', 'socket hang up'],
    ['ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'],
    ['mid-stream 500', 'Upstream anthropic returned 500 internal server error'],
    ['502', '502 Bad Gateway'],
    ['503', '503 Service Unavailable'],
    ['overloaded', '{"type":"overloaded_error","message":"Overloaded"}'],
    ['429', '429 Too Many Requests'],
    [
      'idle_timeout (with proxy marker)',
      'No data from anthropic for 120000ms; giving up. Please retry. [shogo:retryable=true;code=idle_timeout]',
    ],
    [
      'EOF before message_stop',
      'Upstream anthropic stream ended without message_stop after 5000ms (likely network drop). Please retry.',
    ],
    ['premature close', 'Error: Premature close'],
  ]

  for (const [label, message] of retryable) {
    test(`retryable: ${label}`, () => {
      expect(classifyRetryability({ message }).retryable).toBe(true)
    })
  }
})

describe('classifyRetryability — non-retryable failures', () => {
  const nonRetryable: Array<[string, string]> = [
    ['401 auth', '401 Unauthorized'],
    ['403 auth', '403 {"error":{"message":"permission denied"}}'],
    ['invalid api key', 'Authentication error: invalid api key'],
    ['provider not configured', '503 {"error":{"message":"OpenAI provider is not configured on this server."}}'],
    ['400 invalid_request', '400 {"type":"invalid_request_error","message":"bad params"}'],
    ['content policy', 'Your request was flagged by our content policy'],
    ['content_filter', 'stop_reason: content_filter'],
    ['billing', '402 billing_error: insufficient credits'],
  ]

  for (const [label, message] of nonRetryable) {
    test(`non-retryable: ${label}`, () => {
      expect(classifyRetryability({ message }).retryable).toBe(false)
    })
  }

  test('user abort is never retryable (even with a retryable-looking message)', () => {
    expect(classifyRetryability({ message: 'socket hang up', aborted: true }).retryable).toBe(false)
    expect(classifyRetryability({ message: 'ECONNRESET', stopReason: 'aborted' }).retryable).toBe(false)
    expect(classifyRetryability({ aborted: true }).reason).toBe('aborted')
  })

  test('unknown errors are conservatively non-retryable', () => {
    const c = classifyRetryability({ message: 'something totally unexpected happened' })
    expect(c.retryable).toBe(false)
    expect(c.reason).toBe('unknown')
  })
})

/**
 * SHO-712: the proxy now relays a provider 4xx as that 4xx, and pi-ai hands the
 * classifier `${status} ${body}`. These are the four #ops failures, verbatim.
 * They must also classify as `invalid_request` — not merely "unknown" — so the
 * turn reports a request problem instead of the generic "couldn't finish" line,
 * and so a body that happens to contain a retryable-sounding word cannot flip
 * them back to retryable.
 */
describe('classifyRetryability — relayed provider 4xx config errors', () => {
  const configErrors: Array<[string, string]> = [
    [
      'Anthropic 400 — temperature is deprecated',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model; remove it from the request."}}',
    ],
    [
      'Gemini 400 — request ends with a model turn',
      '400 {"error":{"code":400,"message":"Please ensure that multiturn requests end with a user turn.","status":"INVALID_ARGUMENT"}}',
    ],
    [
      'OpenAI 400 — Unknown parameter',
      "400 {\"error\":{\"message\":\"Unknown parameter: 'thinking'.\",\"type\":\"invalid_request_error\",\"code\":\"unknown_parameter\"}}",
    ],
    [
      'OpenRouter 404 — workspace guardrail',
      '404 {"error":{"message":"No endpoints found matching your data policy (workspace guardrail blocked z-ai/glm-5.3-flash).","code":404}}',
    ],
  ]

  for (const [label, message] of configErrors) {
    test(`non-retryable: ${label}`, () => {
      expect(classifyRetryability({ message })).toEqual({ retryable: false, reason: 'invalid_request' })
    })
  }

  test("a provider message with no status in front still classifies by its own words", () => {
    // pi-ai sometimes surfaces only the body, or the body is re-wrapped: the
    // reason must not depend on the leading status digit.
    expect(classifyRetryability({ message: "Unknown parameter: 'thinking'" })).toEqual({
      retryable: false,
      reason: 'invalid_request',
    })
    expect(classifyRetryability({ message: 'No endpoints found matching your data policy' })).toEqual({
      retryable: false,
      reason: 'invalid_request',
    })
  })

  test('a retryable-sounding word in the same body does not flip a guardrail 404', () => {
    // "terminated" alone is a retryable network pattern; the 404 is definitive.
    const message =
      '404 {"error":{"message":"No endpoints found for z-ai/glm-5.3-flash: request terminated by a workspace guardrail.","code":404}}'
    expect(classifyRetryability({ message })).toEqual({ retryable: false, reason: 'invalid_request' })
  })
})

describe('classifyRetryability — status codes', () => {
  test('5xx retryable', () => {
    expect(classifyRetryability({ status: 500 }).retryable).toBe(true)
    expect(classifyRetryability({ status: 503 }).retryable).toBe(true)
  })
  test('429 retryable', () => {
    expect(classifyRetryability({ status: 429 }).retryable).toBe(true)
  })
  test('401/403/400 non-retryable', () => {
    expect(classifyRetryability({ status: 401 }).retryable).toBe(false)
    expect(classifyRetryability({ status: 403 }).retryable).toBe(false)
    expect(classifyRetryability({ status: 400 }).retryable).toBe(false)
  })
})

describe('classifyRetryability — structured proxy marker propagation', () => {
  test('marker retryable=true classifies retryable regardless of prose', () => {
    const message =
      'Upstream anthropic stream dropped. Please retry. [shogo:retryable=true;code=upstream_truncated]'
    const c = classifyRetryability({ message })
    expect(c.retryable).toBe(true)
    expect(c.reason).toBe('truncated')
  })

  test('marker retryable=false classifies non-retryable even with retryable-looking text', () => {
    // Prose says "stream" / "retry" (retryable-looking) but the structured
    // flag is authoritative: upstream_error is a definitive failure.
    const message =
      'Upstream stream error. Please retry. [shogo:retryable=false;code=upstream_error]'
    const c = classifyRetryability({ message })
    expect(c.retryable).toBe(false)
    expect(c.reason).toBe('upstream_error')
  })

  test('parseStreamErrorMarker extracts the flag + code', () => {
    expect(parseStreamErrorMarker('x [shogo:retryable=true;code=idle_timeout]')).toEqual({
      retryable: true,
      code: 'idle_timeout',
    })
    expect(parseStreamErrorMarker('no marker here')).toBeNull()
  })

  test('stripStreamErrorMarker removes the internal marker', () => {
    expect(
      stripStreamErrorMarker('Connection lost. Please retry. [shogo:retryable=true;code=econnreset]'),
    ).toBe('Connection lost. Please retry.')
  })

  test('explicit retryable override is honored when no marker present', () => {
    expect(classifyRetryability({ message: 'weird', retryable: true }).retryable).toBe(true)
    expect(classifyRetryability({ message: 'weird', retryable: false }).retryable).toBe(false)
  })

  test('proxy network_drop marker classifies as network', () => {
    const message =
      'Upstream anthropic stream dropped after 4000ms (idle 10ms): socket hang up. Please retry. [shogo:retryable=true;code=network_drop]'
    expect(classifyRetryability({ message })).toEqual({ retryable: true, reason: 'network' })
  })

  test('a 413 wrapped as a 500 by the proxy is not retryable', () => {
    const message = '500 custom API error (413): Failed to buffer the request body: length limit exceeded'
    expect(classifyRetryability({ message })).toEqual({ retryable: false, reason: 'invalid_request' })
  })
})

/**
 * SHO-348: a deleted model id reached the proxy as `400 model_not_found` and was
 * reported to the person as "rejected as malformed" — a dead end with no hint
 * that the model (not the message) was the problem.
 */
describe('a model that no longer exists', () => {
  test('is its own class, not invalid_request', () => {
    expect(classifyTurnFailure({ rawError: 'model_not_found: e484818f-1234' })).toBe('model_not_found')
    expect(classifyTurnFailure({ rawError: '400 unknown model: e484818f' })).toBe('model_not_found')
    expect(
      classifyTurnFailure({ rawError: 'The model `e484818f` does not exist' }),
    ).toBe('model_not_found')
  })

  test('the message names the model and never says "malformed"', () => {
    const text = buildTurnFailureMessage('model_not_found', 0, { modelName: 'e484818f-1234' })
    expect(text).toContain('e484818f-1234')
    expect(text).toContain('no longer available')
    expect(text).not.toContain('malformed')
  })

  test('without a known name it still gives the actionable line', () => {
    const text = buildTurnFailureMessage('model_not_found', 2)
    expect(text).toContain('no longer available')
    expect(text).toContain('I completed 2 steps')
  })
})

/**
 * SHO-517: the AI proxy now sends response headers before the provider answers,
 * so a provider that fails *after* those headers can no longer be relayed as a
 * real HTTP status. It rides on an SSE error frame instead — these are the three
 * codes that carry the status' original retryability.
 */
describe('post-header provider errors keep status-based retryability', () => {
  test('a 5xx after headers is retryable and reads as server_5xx', () => {
    const message =
      'The model provider rejected the request after the stream had started (HTTP 503): overloaded. [shogo:retryable=true;code=upstream_5xx]'
    expect(classifyRetryability({ message })).toEqual({ retryable: true, reason: 'server_5xx' })
  })

  test('a 429 after headers is retryable and reads as overloaded', () => {
    const message = 'Rate limited. [shogo:retryable=true;code=upstream_rate_limit]'
    expect(classifyRetryability({ message })).toEqual({ retryable: true, reason: 'overloaded' })
  })

  test('a 4xx after headers (billing/auth) is never retryable', () => {
    const message =
      'Your credit balance is too low. [shogo:retryable=false;code=upstream_rejected]'
    expect(classifyRetryability({ message })).toEqual({ retryable: false, reason: 'invalid_request' })
  })

  test('a turn cut off that way classifies as a network failure, not a refusal', () => {
    const rawError =
      'The model provider connection failed before it answered: The connection was closed. [shogo:retryable=true;code=network_drop]'
    expect(classifyTurnFailure({ rawError, toolCalls: 2 })).toBe('network')
  })
})
