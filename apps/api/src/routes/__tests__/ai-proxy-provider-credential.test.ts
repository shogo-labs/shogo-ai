// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-742 §C — a rejected provider credential is not the caller's session.
 *
 * Staging's Anthropic key was dead for three days. The proxy relayed the
 * provider's own `401 {"type":"error","error":{"type":"authentication_error",
 * "message":"invalid x-api-key"}}`, and by the time it reached a signed-in
 * person it had become "Your session has expired. Sign in again to continue" —
 * a sign-in that could not possibly help, because the key that failed belongs
 * to the deployment.
 *
 * The invariants pinned here:
 *   1. An upstream 401 is relayed as a gateway failure (502), never as the
 *      caller's own 401, and carries `code: provider_credential_rejected` so
 *      the client can tell it from a session refusal.
 *   2. Its message names the provider and says the session is fine; the
 *      provider's own key text is never echoed.
 *   3. A provider 403 is NOT a credential rejection. Providers use 403 for a
 *      moderation block or guardrail on the caller's own input, which the
 *      caller can act on — it keeps its 403, its `permission_denied` type and
 *      its message.
 *   4. Every other provider status keeps the status it had (a 400 is still a
 *      400, a 429 is still a 429, a 408 is still a 408).
 */

import { describe, expect, test } from 'bun:test'
import {
  PROVIDER_CREDENTIAL_ERROR_CODE,
  UpstreamProviderError,
  buildProxyErrorResponse,
  isProviderCredentialRejection,
  providerCredentialRejectionBody,
  providerCredentialRejectionMessage,
  relayStatusForProviderError,
} from '../ai-proxy'

/** Exactly what api.anthropic.com answers a revoked key. */
const ANTHROPIC_401_BODY = JSON.stringify({
  type: 'error',
  error: { type: 'authentication_error', message: 'invalid x-api-key' },
})

describe('relayStatusForProviderError', () => {
  test('turns a rejected credential into a gateway failure', () => {
    expect(relayStatusForProviderError(401)).toBe(502)
  })

  test('leaves every other provider status alone', () => {
    // A 400 is the caller's request, a 403 is a moderation/guardrail block, a
    // 429 is a rate limit, a 5xx is upstream.
    for (const status of [400, 403, 404, 408, 413, 422, 429, 500, 503, 529]) {
      expect(relayStatusForProviderError(status)).toBe(status)
    }
  })

  test('classifies exactly 401 as a credential rejection', () => {
    expect(isProviderCredentialRejection(401)).toBe(true)
    expect(isProviderCredentialRejection(403)).toBe(false)
    expect(isProviderCredentialRejection(400)).toBe(false)
    expect(isProviderCredentialRejection(429)).toBe(false)
    expect(isProviderCredentialRejection(502)).toBe(false)
  })
})

describe('providerCredentialRejectionMessage', () => {
  test('names the provider and says the session is fine', () => {
    const message = providerCredentialRejectionMessage('anthropic', 401)
    expect(message).toContain('Anthropic')
    expect(message).toContain('upstream 401')
    expect(message).toContain('Your session is fine')
    // The exact copy a signed-in person must never see for this failure.
    expect(message).not.toContain('session has expired')
    expect(message).not.toContain('Sign in again')
    // Never the provider's own text about a key the caller never sent.
    expect(message).not.toContain('invalid x-api-key')
  })

  test('still reads as a sentence when the provider is unnamed', () => {
    expect(providerCredentialRejectionMessage(undefined, 401)).toStartWith('The model provider rejected')
  })
})

describe('providerCredentialRejectionBody', () => {
  test('carries a code the client can render, plus a display name', () => {
    const body = providerCredentialRejectionBody('anthropic', 401)
    expect(body.error.code).toBe(PROVIDER_CREDENTIAL_ERROR_CODE)
    // The Anthropic-native passthrough relays this envelope to real Anthropic
    // SDK clients, so `type` stays the value the spec (and the provider) uses
    // for a rejected key. The `code` is what marks it as not the caller's.
    expect(body.error.type).toBe('authentication_error')
    expect(body.error.provider).toBe('anthropic')
    expect(body.error.providerName).toBe('Anthropic')
    expect(body.error.message).toContain('Anthropic')
  })
})

describe('buildProxyErrorResponse — a provider credential rejection', () => {
  test('answers 502 with a provider-naming message instead of the provider key text', () => {
    const failure = buildProxyErrorResponse(new UpstreamProviderError('anthropic', 401, ANTHROPIC_401_BODY))

    expect(failure.status).toBe(502)
    expect(failure.body.error.code).toBe(PROVIDER_CREDENTIAL_ERROR_CODE)
    expect(failure.body.error.type).toBe('authentication_error')
    expect(failure.body.error.provider).toBe('anthropic')
    expect(failure.body.error.message).toContain('Anthropic')
    expect(failure.body.error.message).toContain('Your session is fine')
    expect(failure.body.error.message).not.toContain('invalid x-api-key')
    expect(failure.body.error.message).not.toContain('session has expired')
  })

  test('a provider 403 stays a 403 and keeps the moderation reason', () => {
    // Regression guard: treating a 403 as "our key is dead" hid an actionable
    // moderation block behind "a Shogo admin has to replace that provider key".
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('openrouter', 403, JSON.stringify({ error: { message: 'Input was flagged by moderation' } })),
    )
    expect(failure.status).toBe(403)
    expect(failure.body.error.type).toBe('permission_denied')
    expect(failure.body.error.code).toBe('proxy_error')
    expect(failure.body.error.message).toContain('flagged by moderation')
    expect(failure.body.error.message).not.toContain('Your session is fine')
  })

  test('relays every other provider 4xx exactly as before', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('anthropic', 400, JSON.stringify({ error: { message: 'max_tokens: too large' } })),
    )
    expect(failure.status).toBe(400)
    expect(failure.body.error.code).toBe('proxy_error')
    expect(failure.body.error.message).toContain('max_tokens')
  })

  test('a 408 keeps its own type', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('anthropic', 408, JSON.stringify({ error: { message: 'upstream timed out' } })),
    )
    expect(failure.status).toBe(408)
    expect(failure.body.error.type).toBe('request_timeout')
  })

  test('a 429 stays a 429 so the client can back off', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('anthropic', 429, JSON.stringify({ error: { message: 'rate limited' } })),
    )
    expect(failure.status).toBe(429)
    expect(failure.body.error.type).toBe('rate_limit_exceeded')
  })
})
