// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A send refused for want of a session has to be recognisable from the thrown
 * value alone: the AI SDK rethrows the raw response body as an `Error`
 * message, so the 401 status never reaches the panel (SHO-431).
 */

import { describe, it, expect } from 'vitest'
import {
  CHAT_SESSION_EXPIRED_MESSAGE,
  ERROR_CODE_MESSAGES,
  formatErrorMessage,
  isChatUnauthorizedError,
} from '../message-helpers'

/** Exactly what `requireAuth` in apps/api answers a refused chat send. */
const API_401_BODY = JSON.stringify({
  error: { code: 'unauthorized', message: 'Authentication required' },
})

describe('isChatUnauthorizedError', () => {
  it('recognises the API envelope rethrown verbatim by the AI SDK', () => {
    expect(isChatUnauthorizedError(new Error(API_401_BODY))).toBe(true)
  })

  it('recognises the envelope as a bare string', () => {
    expect(isChatUnauthorizedError(API_401_BODY)).toBe(true)
  })

  it('recognises a thrown value that kept its status', () => {
    expect(isChatUnauthorizedError({ status: 401 })).toBe(true)
    expect(isChatUnauthorizedError({ statusCode: 401 })).toBe(true)
    expect(isChatUnauthorizedError({ response: { status: 401 } })).toBe(true)
  })

  it('recognises the code on a structured error', () => {
    expect(isChatUnauthorizedError({ code: 'unauthorized' })).toBe(true)
  })

  it('recognises the bare refusal the SDK client raises', () => {
    expect(
      isChatUnauthorizedError(new Error('ShogoError: Authentication required')),
    ).toBe(true)
  })

  it('leaves a network drop to isClientNetworkFailure', () => {
    expect(isChatUnauthorizedError(new TypeError('Failed to fetch'))).toBe(false)
    expect(isChatUnauthorizedError(new Error('network error'))).toBe(false)
  })

  it('leaves another API refusal alone', () => {
    expect(
      isChatUnauthorizedError(
        JSON.stringify({ error: { code: 'usage_limit_reached' } }),
      ),
    ).toBe(false)
    expect(isChatUnauthorizedError({ status: 403 })).toBe(false)
  })

  it('does not read a long payload that merely mentions authentication', () => {
    // A tool/stream failure whose text happens to contain the phrase must not
    // be mistaken for a refused session and trigger a pointless re-auth.
    const blob = `${'x'.repeat(300)} Authentication required`
    expect(isChatUnauthorizedError(new Error(blob))).toBe(false)
  })

  it('does not read a relayed runtime refusal as an expired session', () => {
    // SHO-699: the runtime that answered was not the one the call was for, so it
    // refused the API's runtime token. The person is signed in perfectly well —
    // "your session has expired" sends them to a sign-in that fixes nothing.
    const authMismatch401 = JSON.stringify({
      error: { code: 'auth_mismatch', tokenScope: 'wrt_v1_8f2c', apiVerdict: 'not_checked' },
    })
    expect(isChatUnauthorizedError(new Error(authMismatch401))).toBe(false)
    // Even when the throw kept the runtime's 401 status.
    expect(
      isChatUnauthorizedError({ status: 401, message: authMismatch401 }),
    ).toBe(false)
    expect(isChatUnauthorizedError({ code: 'auth_mismatch' })).toBe(false)

    const misrouted503 = JSON.stringify({
      error: { code: 'runtime_misrouted', message: "Couldn't reach your agent — retrying", retryable: true },
    })
    expect(isChatUnauthorizedError(new Error(misrouted503))).toBe(false)
    expect(isChatUnauthorizedError({ code: 'runtime_misrouted' })).toBe(false)
  })

  it('still reads the API own refusal when it carries a misroute-shaped body', () => {
    // The escape is narrow: only the runtime's two codes are reclassified. The
    // API's own 401 is still a refused session.
    expect(
      isChatUnauthorizedError(
        JSON.stringify({ error: { code: 'unauthorized', reason: 'runtime_misrouted' } }),
      ),
    ).toBe(true)
  })

  it('is false for an empty value', () => {
    expect(isChatUnauthorizedError(null)).toBe(false)
    expect(isChatUnauthorizedError(undefined)).toBe(false)
    expect(isChatUnauthorizedError('')).toBe(false)
  })
})

/**
 * SHO-742 §C. A provider 401 is the deployment's key being rejected, not the
 * caller's session. The API answers it as a 502 carrying
 * `code: provider_credential_rejected`; nothing on this side may turn that into
 * "your session has expired". `type` stays `authentication_error` — the value a
 * rejected key has always had, and what real Anthropic SDK clients expect — so
 * the `code` is the only thing distinguishing it from the caller's own refusal.
 */
describe('provider credential rejection', () => {
  const providerEnvelope = JSON.stringify({
    type: 'error',
    error: {
      type: 'authentication_error',
      code: 'provider_credential_rejected',
      provider: 'anthropic',
      providerName: 'Anthropic',
      message:
        'Anthropic rejected the API key this deployment uses (upstream 401). ' +
        "Your session is fine — a Shogo admin has to replace that provider's credentials.",
    },
  })

  it('is not read as an expired session, even if a hop kept the 401 status', () => {
    expect(isChatUnauthorizedError(new Error(providerEnvelope))).toBe(false)
    expect(isChatUnauthorizedError(providerEnvelope)).toBe(false)
    expect(isChatUnauthorizedError({ status: 502, message: providerEnvelope })).toBe(false)
    // The code outranks the status: signing in again cannot replace our key.
    expect(isChatUnauthorizedError({ status: 401, message: providerEnvelope })).toBe(false)
    expect(isChatUnauthorizedError({ code: 'provider_credential_rejected' })).toBe(false)
  })

  it('renders a message that names the provider and says the session is fine', () => {
    const rendered = formatErrorMessage(providerEnvelope)
    expect(rendered).toBe(
      'Anthropic rejected the API key Shogo uses for this model. ' +
        'Your session is fine — a Shogo admin has to replace that provider key.',
    )
    expect(rendered).not.toBe(CHAT_SESSION_EXPIRED_MESSAGE)
    expect(rendered).not.toContain('session has expired')
  })

  it('falls back to the server message when the envelope names no provider', () => {
    const unnamed = JSON.stringify({
      type: 'error',
      error: { code: 'provider_credential_rejected', message: 'The model provider rejected the API key this deployment uses (upstream 401).' },
    })
    expect(formatErrorMessage(unnamed)).toBe(
      'The model provider rejected the API key this deployment uses (upstream 401).',
    )
  })

  it('still reads the API own refusal as a refused session', () => {
    expect(isChatUnauthorizedError(new Error(API_401_BODY))).toBe(true)
    expect(formatErrorMessage(API_401_BODY)).toBe(CHAT_SESSION_EXPIRED_MESSAGE)
  })
})

describe('session-refused copy', () => {
  it('maps the API code to the message the panel shows', () => {
    expect(ERROR_CODE_MESSAGES.unauthorized).toBe(CHAT_SESSION_EXPIRED_MESSAGE)
  })

  it('is what formatErrorMessage renders for the raw envelope', () => {
    expect(formatErrorMessage(API_401_BODY)).toBe(CHAT_SESSION_EXPIRED_MESSAGE)
  })

  it('never renders the envelope itself', () => {
    const rendered = formatErrorMessage(API_401_BODY)
    expect(rendered).not.toContain('{')
    expect(rendered).not.toContain('unauthorized')
  })

  it('promises only what the panel can actually keep — the message', () => {
    // QA round 1 on SHO-431: the copy claimed the message "is saved" while the
    // restore it depends on never ran. It now says the message was kept, which
    // is what putting it back in the composer means.
    expect(CHAT_SESSION_EXPIRED_MESSAGE).toContain('kept your message')
    expect(CHAT_SESSION_EXPIRED_MESSAGE).not.toContain('saved')
  })
})
