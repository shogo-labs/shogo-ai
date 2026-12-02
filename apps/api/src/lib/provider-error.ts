// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What a model provider said when it refused a request.
 *
 * OpenAI's errors carry `{ error: { message, type, code } }`, and the code is
 * what separates a transient rate limit from a dead key: `billing_not_active`
 * and `insufficient_quota` never clear on retry. Throwing away the body (the
 * old `Embedding request failed (429)`) hid a 24-day outage behind a number
 * that looks like throttling, so every non-chat call parses the body and keeps
 * the provider's own words (SHO-664).
 */

/** Codes that mean "this key will not work again until an admin replaces it". */
const DEAD_KEY_CODES = new Set(['billing_not_active', 'insufficient_quota'])

/** Enough of the provider's message to identify the failure, not a whole page. */
const MAX_MESSAGE_CHARS = 300

export interface ProviderErrorInfo {
  /** `error.type` from the body, e.g. `insufficient_quota`. */
  type: string | null
  /** `error.code` from the body, e.g. `billing_not_active`. */
  code: string | null
  /** `error.message`, whitespace-collapsed and capped; '' when there was none. */
  message: string
}

/** Read `type`/`code`/`message` out of a provider error body. Never throws. */
export function parseProviderErrorBody(bodyText: string): ProviderErrorInfo {
  let json: any = null
  try {
    json = JSON.parse(bodyText)
  } catch {
    // Not JSON (an HTML gateway page, or plain text): no fields to read.
  }
  const error = json?.error
  const raw =
    typeof error?.message === 'string'
      ? error.message
      : typeof json?.message === 'string'
        ? json.message
        : ''
  return {
    type: typeof error?.type === 'string' ? error.type : null,
    code: typeof error?.code === 'string' ? error.code : null,
    message: raw.replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS),
  }
}

/** `429 billing_not_active` — the status plus whichever code/type the provider gave. */
export function describeProviderError(status: number, info: ProviderErrorInfo): string {
  const label = info.code ?? info.type
  return label ? `${status} ${label}` : String(status)
}

/**
 * False for 401/403 and for a 429 that means the account cannot pay: retrying
 * those only burns time and hides the cause. Plain 429 rate limits, 5xx and
 * timeouts stay retryable and keep today's behaviour.
 */
export function isRetryableProviderError(status: number, info: ProviderErrorInfo): boolean {
  if (status === 401 || status === 403) return false
  if (status === 429) {
    return !DEAD_KEY_CODES.has(info.code ?? '') && !DEAD_KEY_CODES.has(info.type ?? '')
  }
  return true
}
