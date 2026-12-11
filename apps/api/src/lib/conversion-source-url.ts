// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The `event_source_url` every server-side conversion carries (SHO-708).
 *
 * Meta wants the page that produced a website event. The first turn did not
 * carry one, so `Activated` / `Engaged` / `Returned` arrived with no page at all
 * and only clicked ids could be matched.
 *
 * The rules, in order:
 *
 *  1. the body's `pageUrl` — the web client sends `origin + pathname` — when it
 *     is an http(s) URL on the app's own origin;
 *  2. the request's `Referer` under the same rule;
 *  3. `${FRONTEND_URL}/`, so an event always has a page.
 *
 * Query and hash are stripped from whatever wins: a `pageUrl` was never supposed
 * to carry them, and a `Referer` routinely holds tokens and one-time codes.
 * Anything off-origin (or a `javascript:` / `data:` URL) is dropped rather than
 * forwarded — Meta would attach our conversion to a stranger's page.
 */

function appOriginFrom(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  try {
    return new URL(trimmed).origin
  } catch {
    return ''
  }
}

function configuredAppOrigin(): string {
  return appOriginFrom(process.env.FRONTEND_URL || process.env.SHOGO_PUBLIC_API_URL || '')
}

/** `url` as origin + pathname when it is http(s) on `origin`, else null. */
function onOrigin(url: string | null | undefined, origin: string): string | null {
  if (!url || !origin) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.origin !== origin) return null
    return `${parsed.origin}${parsed.pathname || '/'}`
  } catch {
    return null
  }
}

export interface ConversionSourceUrlInput {
  /** The `pageUrl` the web client sent on the chat POST body, unvalidated. */
  pageUrl?: unknown
  /** The chat POST's `Referer` header. */
  referer?: string | null
  /** Test seam: the app origin to trust. Defaults to `FRONTEND_URL`. */
  frontendUrl?: string | null
}

/**
 * The `event_source_url` to send with this turn's conversions, or null when no
 * app origin is configured (nothing to be relative to).
 */
export function resolveConversionSourceUrl(input: ConversionSourceUrlInput = {}): string | null {
  const origin =
    input.frontendUrl !== undefined ? appOriginFrom(input.frontendUrl) : configuredAppOrigin()
  if (!origin) return null

  const fromBody = typeof input.pageUrl === 'string' ? onOrigin(input.pageUrl, origin) : null
  if (fromBody) return fromBody

  const fromReferer = onOrigin(input.referer ?? null, origin)
  if (fromReferer) return fromReferer

  return `${origin}/`
}
