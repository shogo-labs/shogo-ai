// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shared chat message helpers.
 *
 * Platform-independent utilities for parsing and formatting chat messages.
 * Used by both web and mobile chat implementations.
 */

/**
 * Extract text content from a UIMessage.
 * Handles both legacy content-string format and v3 parts-array format.
 */
export function extractTextContent(message: { parts?: Array<{ type: string; text?: string }>; content?: string }): string {
  if (typeof message.content === 'string' && message.content) {
    return message.content
  }

  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text || '')
      .join('')
  }

  return ''
}

/**
 * Friendly error code mapping for chat errors.
 */
export const ERROR_CODE_MESSAGES: Record<string, string> = {
  pod_unavailable: "We're having trouble starting your project environment. Please try again in a moment.",
  rate_limit_exceeded: "You're sending messages too quickly. Please wait a moment and try again.",
  usage_limit_reached: "Usage limit reached. Enable usage-based pricing, upgrade your plan, or check your AI provider settings.",
  // `insufficient_credits` is kept as a legacy alias of `usage_limit_reached`
  // so older clients (mobile builds shipped before the Cursor-style per-seat
  // migration) still render a friendly message when the API surfaces the old
  // error code. New code should emit `usage_limit_reached`.
  insufficient_credits: "Usage limit reached. Enable usage-based pricing, upgrade your plan, or check your AI provider settings.",
  // On-demand usage was turned on, but the paid entitlement backing it
  // (subscription or license grant) has since expired — distinct from
  // `usage_limit_reached` so the user isn't told to "enable" a toggle that's
  // already on (the bug this fixes: see `checkUsageBalance` in billing.service.ts).
  entitlement_expired: "Your on-demand billing entitlement has expired. Reactivate your subscription or license key to continue using on-demand usage.",
  // Overage is active, but the workspace's own spending cap is exhausted.
  overage_cap_reached: "You've reached your on-demand spending cap for this period. Raise your cap in Billing settings to continue.",
  // An on-demand usage block is invoiced but unpaid (declined card, or the
  // bank requires the customer to confirm the charge).
  overage_payment_pending: "Your latest on-demand usage charge hasn't been paid yet. Pay or confirm the open invoice in Billing settings to continue.",
  // The account itself is held: a high-risk signup that has not verified its
  // email, or one that verified and is still clustered. A held account gets no
  // free allowance at all (see `lib/signup-trust.ts` in the API).
  email_verification_required: "Verify your email to start using AI. Check your inbox for the verification link, or resend it from Settings.",
  account_review_required: "Your account is under review. Contact support if you think this is a mistake.",
  // The account is banned (SHO-713). The API answers every path — session, API
  // key, chat, files, preview, terminal — with 403 `{ code: 'account_banned' }`.
  // Nothing the person can do in the app lifts it, so the copy points at
  // support instead of a retry.
  account_banned: 'Your account has been suspended. Contact support@shogo.ai to resolve this.',
  // Overage is on and the plan is paid, but the account cannot be billed for it
  // yet (SHO-694): the subscription is still trialing, it has never paid an
  // invoice, or no payment method is on file. Overage is a paid-account feature.
  overage_requires_paid_plan: "On-demand usage needs an active paid plan with a payment method on file. It starts once your trial ends and your first payment clears — add or verify a payment method in Billing to enable it now.",
  // Legacy pre-SHO-694 code for the same refusal. Kept so an older server (or
  // an older desktop build) still renders friendly copy instead of the raw code.
  overage_requires_payment: "On-demand usage needs an active paid plan with a payment method on file. It starts once your trial ends and your first payment clears — add or verify a payment method in Billing to enable it now.",
  // Windows are spent, overage does not apply, and the workspace still holds
  // Shogo credit — but the refused call was not a Hoshi model, and credit pays
  // for Hoshi only (SHO-572). The way out is a free model switch, not a plan.
  shogo_credit_hoshi_only: "Your Shogo credit pays for Hoshi models only. Switch the model to Hoshi, or upgrade to keep using this one.",
  session_expired: 'Your session has expired. Please refresh the page.',
  // The $99 Solo Founder offer (SHO-428) refuses a purchase for a reason the
  // buyer can act on. These codes come from /api/billing/checkout and are shown
  // on the Billing panel by code, never as a generic failure.
  offer_not_eligible: 'This workspace already has a paid subscription. The Solo Founder offer is for a Free workspace — cancel first, or use another workspace.',
  already_enrolled: 'You already own the Solo Founder course. Open #course to keep going.',
  invalid_promo_code: "That promo code is not valid for this offer. Check the code, or leave it empty to get the standard first-year price.",
  risk_review: 'This purchase needs a review before it can go through. Contact support and we will sort it out.',
  price_not_provisioned: 'The offer is not available for purchase yet. We have been alerted — please try again shortly.',
  // The purchase went through, then the card turned out to be prepaid: the
  // subscription is cancelled and the charge refunded in full.
  prepaid_refused: 'That card cannot be used for this offer. Nothing was charged — the payment was refunded in full and your plan is still Free.',
  // Same refusal as `session_expired`, but raised by the API's auth gate with
  // the code it actually sends. Native has no page to refresh, so the copy
  // asks for a sign-in, and it is the exact string `ChatPanel` renders for a
  // send refused mid-conversation (SHO-431). It promises the message is kept
  // because the panel puts it back in the composer — say so only if that
  // restore actually ran.
  unauthorized:
    'Your session has expired. Sign in again to continue — we kept your message.',
  // The deployment's own provider key was rejected (SHO-742 §C). The person is
  // signed in and their message is fine — signing in again fixes nothing, so the
  // copy must not read like an expiry. `{providerName}` is filled from the error
  // envelope; when the server did not name one, its own message is shown.
  provider_credential_rejected:
    '{providerName} rejected the API key Shogo uses for this model. Your session is fine — a Shogo admin has to replace that provider key.',
  internal_error: 'Something went wrong on our end. Please try again.',
  shutting_down: 'A server update is in progress. Please retry in a few seconds.',
  // The API could not reach this chat's own runtime and refused to answer from a
  // different one (SHO-699). It is retryable and nothing of the person's was
  // lost, so the copy says we are retrying rather than asking them to do
  // anything — and it is deliberately not the "session expired" text, which
  // would send a signed-in person to a sign-in that fixes nothing.
  runtime_misrouted: "Couldn't reach your agent — retrying. Your message is still queued.",
  offline: 'Your machine is offline. Reconnect it, or continue in the cloud.',
  // Workspace RBAC (SHO-417). Every denial names the thing to ask an admin for,
  // because the person cannot fix any of these themselves.
  model_not_allowed: "Your role can't use that model. Ask a workspace admin for access.",
  ability_not_allowed: 'Your role is not allowed to do that. Ask a workspace admin for access.',
  spend_cap_reached: "You've reached the spending limit your workspace admin set for you. Ask them to raise it.",
  // The hourly request cap is set per role/group/member, so the number is part
  // of the message: `{requestsPerHour}` is filled from the error payload. When
  // a rate limit that is NOT the workspace policy's (a per-route throttle)
  // sends no number, the fill fails and the server's own message is shown.
  rate_limited: "You've hit your workspace's limit of {requestsPerHour} requests per hour. Wait a moment and try again, or ask a workspace admin to raise it.",
  // A trialing subscription never holds more than `maxSeats` seats (SHO-422):
  // the card is not charged until the trial ends, so a large trial is a large
  // charge to a card we cannot collect on. `{maxSeats}` is filled from the
  // error payload (`error.maxSeats`), so the client never hardcodes the number.
  trial_seat_limit: 'Free trials include up to {maxSeats} seats. To add more, end your trial and start your paid plan in Billing.',
}

/**
 * The message for `code`, with `{placeholder}`s filled from `params`. Returns
 * null when a placeholder has no value, so the caller can fall back to the
 * server's own message instead of showing a raw `{maxSeats}`.
 */
export function fillErrorCodeMessage(
  code: string,
  params?: Record<string, unknown> | null,
): string | null {
  const template = ERROR_CODE_MESSAGES[code]
  if (!template) return null
  let missing = false
  const filled = template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = params?.[key]
    if (value === undefined || value === null || value === '') {
      missing = true
      return ''
    }
    return String(value)
  })
  return missing ? null : filled
}

/**
 * The user-facing message for an error thrown by the SDK's `HttpClient`
 * (`ShogoError`): the friendly text for a known `error.code`, else the
 * server's own message, else the error's message. Use this instead of
 * `err.message` so a coded refusal reads the same on every surface.
 */
export function formatApiError(err: unknown): string {
  const e = err as { message?: string; details?: any } | null | undefined
  const apiError = e?.details?.error
  if (apiError && typeof apiError === 'object') {
    if (typeof apiError.code === 'string') {
      const filled = fillErrorCodeMessage(apiError.code, apiError)
      if (filled) return filled
    }
    if (typeof apiError.message === 'string' && apiError.message) {
      return stripInternalErrorMarkers(apiError.message)
    }
  }
  return e?.message || 'Something went wrong. Please try again.'
}

/**
 * Parse potentially JSON error messages into user-friendly text.
 */
const CONNECTION_ERROR_PATTERNS = [
  /network/i, /fetch failed/i, /econnreset/i, /econnrefused/i,
  /terminated/i, /aborted/i, /socket hang up/i,
]

const TUNNEL_DISCONNECT_PATTERNS = [
  /tunnel disconnected/i, /instance is offline/i, /stream error/i,
  /stream timed out/i, /cross-pod.*relay.*timed out/i,
]

export function isTunnelDisconnectError(message: string): boolean {
  const raw = message
  try {
    const parsed = JSON.parse(raw)
    // Structured `{ error: { code: 'offline' } }` from /api/instances/:id/p/* proxy
    if (parsed?.error?.code === 'offline') return true
    const inner = parsed?.error?.message || parsed?.message || ''
    if (TUNNEL_DISCONNECT_PATTERNS.some((p) => p.test(inner))) return true
  } catch {}
  return TUNNEL_DISCONNECT_PATTERNS.some((p) => p.test(raw)) ||
    CONNECTION_ERROR_PATTERNS.some((p) => p.test(raw))
}

/**
 * Fetch-level "the request never reached a server" patterns — distinct from
 * `CONNECTION_ERROR_PATTERNS` above, which also matches mid-stream drops
 * reported *by* a server (tunnel relay timeouts, ECONNRESET forwarded from a
 * proxy, etc). This is specifically for the client's OWN `fetch()` throwing
 * before any response, which is what the offline send queue in `ChatPanel`
 * needs to distinguish "no internet, safe to queue and retry" from "the
 * server responded with a real error" (auth, usage limit, 500, ...).
 */
const CLIENT_NETWORK_FAILURE_PATTERNS = [
  /failed to fetch/i, // Chrome/V8
  /load failed/i, // Safari
  /network request failed/i, // React Native
  /networkerror/i, // Firefox
  /the internet connection appears to be offline/i, // WebKit/native
  /err_internet_disconnected/i,
  /err_network_changed/i,
  /err_connection_(refused|reset|closed|timed_out)/i,
]

/**
 * True when `err` is the client's `fetch()` itself failing to reach any
 * server (DNS failure, no route, connection refused/reset) — as opposed to
 * the server responding with an HTTP error status or a mid-stream failure.
 * Used to decide whether a failed send is safe to silently queue for
 * automatic retry (network-class) or should surface as a normal error
 * (everything else — the server DID respond, just unfavorably).
 */
export function isClientNetworkFailure(err: unknown): boolean {
  if (!err) return false
  const message = err instanceof Error ? err.message : String(err)
  if (CLIENT_NETWORK_FAILURE_PATTERNS.some((p) => p.test(message))) return true
  // A bare `TypeError` with no other classification is the DOM/RN fetch
  // spec's generic "network error" signature (no HTTP response was ever
  // received) — Chrome/Safari/RN all throw plain TypeErrors for this rather
  // than a more specific subclass.
  if (err instanceof TypeError && !/json|undefined|null|is not a function/i.test(message)) {
    return true
  }
  return false
}

/** The API's code for "no valid session on this request". */
export const UNAUTHORIZED_ERROR_CODE = 'unauthorized'

/**
 * What a person sees when their session was refused mid-conversation, on every
 * platform. Native has no page to refresh, so the copy asks for a sign-in.
 * Reused from `ERROR_CODE_MESSAGES` so the panel's own banner and the fallback
 * that goes through `formatErrorMessage` can never drift apart.
 */
export const CHAT_SESSION_EXPIRED_MESSAGE = ERROR_CODE_MESSAGES.unauthorized

/**
 * Longest text still treated as a bare refusal. The API's own message is 24
 * characters; a longer blob is a stream/tool payload that merely mentions
 * authentication, not a refused session.
 */
const MAX_BARE_REFUSAL_LENGTH = 200

/** HTTP status a thrown error still carries, when the SDK kept one. */
function thrownStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined
  const e = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }
  for (const value of [e.status, e.statusCode, e.response?.status]) {
    if (typeof value === 'number') return value
  }
  return undefined
}

function thrownText(err: unknown): string {
  if (typeof err === 'string') return err
  if (err && typeof err === 'object') {
    const message = (err as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return ''
}

/** The API's error envelope, when `text` is one. */
function errorEnvelope(text: string): { code?: string; message?: string } | null {
  try {
    const parsed = JSON.parse(text)
    const error = (parsed as { error?: unknown })?.error
    if (!error || typeof error !== 'object') return null
    const { code, message } = error as { code?: unknown; message?: unknown }
    return {
      code: typeof code === 'string' ? code : undefined,
      message: typeof message === 'string' ? message : undefined,
    }
  } catch {
    return null
  }
}

/**
 * Codes a **runtime's** refusal carries when the API relays it. They are not
 * about the caller's sign-in: the runtime refused a call because it was
 * addressed to a different runtime (`runtime_misrouted`), or because the token
 * the API minted for the runtime it meant to reach did not belong to the one
 * that answered (`auth_mismatch`). Showing "your session has expired" for
 * either sends a signed-in person to a sign-in that fixes nothing (SHO-699).
 */
const RUNTIME_REFUSAL_CODES = new Set(['runtime_misrouted', 'auth_mismatch'])

/**
 * Codes that are about a credential — just not the caller's. The deployment's
 * own provider key was rejected (SHO-742 §C), which the API answers as a 502
 * `provider_credential_rejected`. Should any hop keep the provider's 401 status
 * alongside that code, the code has to win: "your session has expired" sends a
 * signed-in person to a sign-in that fixes nothing.
 */
const NOT_A_SESSION_CODES = new Set(['provider_credential_rejected'])

function isNotASessionCode(code: unknown): boolean {
  return (
    typeof code === 'string' &&
    (RUNTIME_REFUSAL_CODES.has(code) || NOT_A_SESSION_CODES.has(code))
  )
}

/**
 * True when a chat request was refused because the caller has no valid
 * session — the API's `401 {"error":{"code":"unauthorized",…}}`.
 *
 * The AI SDK's `makeRequest` throws `new Error(await response.text())`, so the
 * status code is gone by the time the panel sees the failure: the envelope has
 * to be parsed back out of the message text (SHO-431). A session refusal is
 * the one chat failure a retry can repair on its own once a fresh session is
 * established, so it must be distinguishable from a network drop
 * (`isClientNetworkFailure`) and from a real server error.
 */
export function isChatUnauthorizedError(err: unknown): boolean {
  if (!err) return false
  // A relayed runtime refusal, or a provider credential rejection, outranks the
  // status: a 401 an older runtime answers a foreign workspace token with is a
  // routing fault, and a provider 401 is our key, not the caller's session.
  const relayed = errorEnvelope(thrownText(err).trim())?.code
  if (isNotASessionCode(relayed)) return false
  const thrownCode = (err as { code?: unknown })?.code
  if (isNotASessionCode(thrownCode)) return false
  if (thrownStatus(err) === 401) return true
  const code = (err as { code?: unknown })?.code
  if (code === UNAUTHORIZED_ERROR_CODE) return true
  const text = thrownText(err).trim()
  if (!text) return false
  const envelope = errorEnvelope(text)
  if (envelope?.code === UNAUTHORIZED_ERROR_CODE) return true
  // No envelope: the API's own refusal reaches the client bare in a few
  // paths, and the SDK's client wraps it as `ShogoError: Authentication
  // required`. Only a short message counts — see MAX_BARE_REFUSAL_LENGTH.
  return text.length <= MAX_BARE_REFUSAL_LENGTH && /authentication required/i.test(text)
}

/**
 * Internal retryability marker the AI proxy embeds in stream-error messages
 * (see `apps/api/src/routes/ai-proxy.ts` / `packages/agent/src/retry-classifier.ts`).
 * It is meant for the server-side retry classifier, never for users, so we
 * strip it before rendering any error text.
 */
const STREAM_ERROR_MARKER_PATTERN = /\s*\[shogo:retryable=[^\]]*\]/gi

export function stripInternalErrorMarkers(message: string): string {
  return message.replace(STREAM_ERROR_MARKER_PATTERN, '').trim()
}

/**
 * A channel run's user message carries this part so the session can show who
 * asked and where, instead of the wrapper prompt the model was given.
 */
export interface ChannelDispatch {
  conversationId: string
  conversationName: string | null
  threadRootId: string | null
  agentName: string
  trigger: { authorName: string; text: string }
  handedOffBy?: string
  contextMode: string
}

function messageParts(message: { parts?: unknown }): unknown[] | null {
  const parts = message?.parts
  if (Array.isArray(parts)) return parts
  if (typeof parts !== 'string' || !parts) return null
  try {
    const parsed = JSON.parse(parts)
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** The channel-dispatch card on a message, or null when it is an ordinary user message. */
export function channelDispatchOf(message: { parts?: unknown } | null | undefined): ChannelDispatch | null {
  const parts = message ? messageParts(message) : null
  if (!parts) return null
  const part = parts.find((entry) => !!entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'data-channel-dispatch') as
    | { data?: unknown }
    | undefined
  const data = part?.data
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const trigger = record.trigger
  if (typeof record.conversationId !== 'string' || typeof record.agentName !== 'string') return null
  if (!trigger || typeof trigger !== 'object') return null
  const asked = trigger as Record<string, unknown>
  if (typeof asked.authorName !== 'string' || typeof asked.text !== 'string') return null
  return {
    conversationId: record.conversationId,
    conversationName: typeof record.conversationName === 'string' && record.conversationName.trim() ? record.conversationName : null,
    threadRootId: typeof record.threadRootId === 'string' && record.threadRootId ? record.threadRootId : null,
    agentName: record.agentName,
    trigger: { authorName: asked.authorName, text: asked.text },
    ...(typeof record.handedOffBy === 'string' && record.handedOffBy ? { handedOffBy: record.handedOffBy } : {}),
    contextMode: typeof record.contextMode === 'string' && record.contextMode ? record.contextMode : 'shared',
  }
}

/**
 * A `project_call` request recorded into the callee's chat carries this part;
 * the callee's reply is produced by the call, not by this chat.
 */
export interface ProjectCallPrompt {
  runId: string
  callerName: string | null
}

/** The project-call marker on a message, or null when it has none. */
export function projectCallOf(message: { parts?: unknown } | null | undefined): ProjectCallPrompt | null {
  const parts = message ? messageParts(message) : null
  if (!parts) return null
  const part = parts.find((entry) => !!entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'data-project-call') as
    | { data?: unknown }
    | undefined
  const data = part?.data
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  if (typeof record.runId !== 'string' || !record.runId) return null
  return {
    runId: record.runId,
    callerName: typeof record.callerName === 'string' && record.callerName.trim() ? record.callerName : null,
  }
}

/** One finished background task in a wake message. */
export interface TaskUpdateLine {
  taskId: string
  title: string
  /** e.g. "completed", "failed (exit code 1)", "was cancelled" */
  outcome: string
  /** Everything after the headline: output file and last output. */
  detail: string
}

export interface TaskNotification {
  taskIds: string[]
  updates: TaskUpdateLine[]
}

const TASK_UPDATE_RE = /^\[Task update\] (.*) \(([^()\s]+)\) (.+?)\.$/

/** Parse `[Task update] <title> (<id>) <outcome>.` blocks out of a wake message's text. */
export function parseTaskUpdates(text: string): TaskUpdateLine[] {
  const updates: TaskUpdateLine[] = []
  let current: TaskUpdateLine | null = null
  const detail: string[] = []
  const flush = () => {
    if (current) updates.push({ ...current, detail: detail.join('\n').trim() })
    detail.length = 0
  }
  for (const line of text.split('\n')) {
    const match = TASK_UPDATE_RE.exec(line)
    if (match) {
      flush()
      current = { title: match[1], taskId: match[2], outcome: match[3], detail: '' }
    } else if (current) {
      detail.push(line)
    }
  }
  flush()
  return updates
}

/** The wake message the system sends when background tasks finish, or null for any other message. */
export function taskNotificationOf(message: { parts?: unknown } | null | undefined): TaskNotification | null {
  const parts = message ? messageParts(message) : null
  if (!parts) return null
  const part = parts.find((entry) => !!entry && typeof entry === 'object' && (entry as { type?: unknown }).type === 'data-task-notification') as
    | { data?: { taskIds?: unknown } }
    | undefined
  if (!part) return null
  const taskIds = Array.isArray(part.data?.taskIds) ? part.data!.taskIds.filter((id): id is string => typeof id === 'string') : []
  const text = parts
    .filter((entry): entry is { type: 'text'; text: string } => !!entry && typeof entry === 'object' && (entry as any).type === 'text' && typeof (entry as any).text === 'string')
    .map((entry) => entry.text)
    .join('\n')
  return { taskIds, updates: parseTaskUpdates(text) }
}

export type UsageLimitCode =
  | 'usage_limit_reached'
  | 'entitlement_expired'
  | 'overage_cap_reached'
  | 'overage_payment_pending'
  | 'email_verification_required'
  | 'account_review_required'
  | 'account_banned'
  | 'overage_requires_paid_plan'
  /** @deprecated Pre-SHO-694 code for the same refusal. */
  | 'overage_requires_payment'
  | 'shogo_credit_hoshi_only'

const USAGE_LIMIT_CODES: Record<string, UsageLimitCode> = {
  usage_limit_reached: 'usage_limit_reached',
  insufficient_credits: 'usage_limit_reached',
  entitlement_expired: 'entitlement_expired',
  overage_cap_reached: 'overage_cap_reached',
  overage_payment_pending: 'overage_payment_pending',
  email_verification_required: 'email_verification_required',
  account_review_required: 'account_review_required',
  account_banned: 'account_banned',
  overage_requires_paid_plan: 'overage_requires_paid_plan',
  overage_requires_payment: 'overage_requires_paid_plan',
  shogo_credit_hoshi_only: 'shogo_credit_hoshi_only',
}

/**
 * The usage-limit detail of a chat request the API refused with a 402
 * (`{ error: { code, message, resetsAt? } }`), or null for any other error.
 */
export function parseUsageLimitError(
  rawMessage: string,
): { code: UsageLimitCode; resetsAt?: string } | null {
  let parsed: any
  try {
    parsed = JSON.parse(stripInternalErrorMarkers(rawMessage))
  } catch {
    return null
  }
  const code = typeof parsed?.error?.code === 'string' ? USAGE_LIMIT_CODES[parsed.error.code] : undefined
  if (!code) return null
  const resetsAt = parsed.error.resetsAt
  return typeof resetsAt === 'string' && resetsAt ? { code, resetsAt } : { code }
}

const GENERIC_REQUEST_FAILED = 'The request failed. Please tap Retry to try again.'

/**
 * An HTML error page returned where the chat expected JSON or a stream — the
 * CDN's own 502/503/504/52x page when the origin is unreachable. The AI SDK
 * turns the response body into the error message, so the banner showed the
 * page's raw `<!DOCTYPE html>…` markup (Sentry JAVASCRIPT-REACT-45).
 */
export function summarizeHtmlErrorPage(
  rawMessage: string,
): { status: number | null; title: string | null } | null {
  const text = rawMessage.trimStart()
  if (!/^(?:<!doctype html|<html[\s>]|<head[\s>])/i.test(text)) return null
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)
  const title = titleMatch
    ? titleMatch[1].replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim() || null
    : null
  const statusMatch = /\b([45]\d\d)\b/.exec(title ?? '') ?? /\bError code ([45]\d\d)\b/i.exec(text)
  return { status: statusMatch ? Number(statusMatch[1]) : null, title }
}

function htmlErrorPageMessage(page: { status: number | null; title: string | null }): string {
  const label = page.title?.replace(/^[^|]*\|\s*/, '') || (page.status ? `error ${page.status}` : null)
  const detail = label ? ` (${label})` : ''
  return `Shogo's servers didn't respond${detail}. Please tap Retry in a moment.`
}

export function formatErrorMessage(rawMessage: string): string {
  const cleaned = stripInternalErrorMarkers(rawMessage)
  // An empty message (an error with no text at all — see
  // `ensureReadableErrorBody` in auto-resuming-fetch) used to render as an
  // empty banner: on Android a failed send showed no reason whatsoever
  // (SHOGO-ANDROID-5). Say something the person can act on.
  if (!cleaned.trim()) return GENERIC_REQUEST_FAILED
  const htmlPage = summarizeHtmlErrorPage(cleaned)
  if (htmlPage) return htmlErrorPageMessage(htmlPage)
  try {
    const parsed = JSON.parse(cleaned)
    if (parsed?.error?.code && ERROR_CODE_MESSAGES[parsed.error.code]) {
      // A template with an unfilled placeholder falls back to the server's own
      // message, which always carries the value.
      const filled = fillErrorCodeMessage(parsed.error.code, parsed.error)
      if (filled) return filled
      if (typeof parsed.error.message === 'string' && parsed.error.message) {
        return stripInternalErrorMarkers(parsed.error.message)
      }
      return ERROR_CODE_MESSAGES[parsed.error.code]
    }
    if (parsed?.error?.message) {
      return stripInternalErrorMarkers(parsed.error.message)
    }
    if (parsed?.message) {
      return stripInternalErrorMarkers(parsed.message)
    }
    // An error envelope with nothing human-readable in it (e.g.
    // `{"error":{}}`) must not be rendered verbatim.
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return stripInternalErrorMarkers(parsed.error)
      }
      if (typeof parsed.error?.code === 'string' && parsed.error.code) {
        return `${GENERIC_REQUEST_FAILED} (${parsed.error.code})`
      }
      return GENERIC_REQUEST_FAILED
    }
  } catch {
    // Not JSON
  }
  if (CONNECTION_ERROR_PATTERNS.some((p) => p.test(cleaned))) {
    return 'Connection interrupted. Please tap Retry to continue.'
  }
  return cleaned
}

/**
 * Format MCP tool names for display.
 * e.g., mcp__shogo__store_query -> shogo.store_query
 */
export function formatToolName(name: string): string {
  if (name.startsWith('mcp__')) {
    const parts = name.replace('mcp__', '').split('__')
    return parts.join('.')
  }
  return name
}

/**
 * Categorize a tool name for styling purposes.
 */
export function getToolCategory(name: string): 'mcp' | 'file' | 'skill' | 'other' {
  if (name.startsWith('mcp__')) return 'mcp'
  if (['Read', 'Write', 'Edit', 'Glob', 'Grep'].includes(name)) return 'file'
  if (['Skill', 'Task'].includes(name)) return 'skill'
  return 'other'
}
