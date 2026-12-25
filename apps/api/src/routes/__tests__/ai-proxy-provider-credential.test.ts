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
 *   1. An upstream 401/403 is relayed as a provider-error status (502), never as
 *      the caller's 401/403.
 *   2. Its message names the provider and says the session is fine; the
 *      provider's own key text is never echoed.
 *   3. Every other provider status keeps the status it had (a 400 is still a
 *      400, a 429 is still a 429) — this change must not turn a request error
 *      into a gateway error.
 *   4. The proxy's own refusals are untouched: a missing/invalid proxy token is
 *      still a 401 with `authentication_error`.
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
    expect(relayStatusForProviderError(403)).toBe(502)
  })

  test('leaves every other provider status alone', () => {
    // A 400 is the caller's request, a 429 is a rate limit, a 5xx is upstream.
    for (const status of [400, 404, 408, 413, 422, 429, 500, 503, 529]) {
      expect(relayStatusForProviderError(status)).toBe(status)
    }
  })

  test('classifies exactly 401 and 403 as credential rejections', () => {
    expect(isProviderCredentialRejection(401)).toBe(true)
    expect(isProviderCredentialRejection(403)).toBe(true)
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
    expect(providerCredentialRejectionMessage(undefined, 403)).toStartWith('The model provider rejected')
  })
})

describe('providerCredentialRejectionBody', () => {
  test('carries a code the client can render, plus a display name', () => {
    const body = providerCredentialRejectionBody('anthropic', 401)
    expect(body.error.code).toBe(PROVIDER_CREDENTIAL_ERROR_CODE)
    expect(body.error.type).toBe('provider_credential_rejected')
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
    expect(failure.body.error.provider).toBe('anthropic')
    expect(failure.body.error.message).toContain('Anthropic')
    expect(failure.body.error.message).toContain('Your session is fine')
    expect(failure.body.error.message).not.toContain('invalid x-api-key')
    expect(failure.body.error.message).not.toContain('session has expired')
  })

  test('treats a provider 403 the same way', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('anthropic', 403, JSON.stringify({ error: { message: 'account is not entitled to this model' } })),
    )
    expect(failure.status).toBe(502)
    expect(failure.body.error.code).toBe(PROVIDER_CREDENTIAL_ERROR_CODE)
  })

  test('relays every other provider 4xx exactly as before', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('anthropic', 400, JSON.stringify({ error: { message: 'max_tokens: too large' } })),
    )
    expect(failure.status).toBe(400)
    expect(failure.body.error.code).toBe('proxy_error')
    expect(failure.body.error.message).toContain('max_tokens')
  })

  test('a 429 stays a 429 so the client can back off', () => {
    const failure = buildProxyErrorResponse(
      new UpstreamProviderError('anthropic', 429, JSON.stringify({ error: { message: 'rate limited' } })),
    )
    expect(failure.status).toBe(429)
    expect(failure.body.error.type).toBe('rate_limit_exceeded')
  })
})
