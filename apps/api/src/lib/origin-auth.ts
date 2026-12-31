// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Cloudflare-only origin auth (SHO-757).
 *
 * The load balancers accept web traffic only from Cloudflare's ranges, but
 * those ranges are shared: anyone can put their own Cloudflare zone in front of
 * our origin IP with our `Host` header and reach the origin with our WAF, bot
 * rules and rate limits out of the picture. Our zone therefore stamps a secret
 * header on every request it forwards, and the Studio/API origin requires it.
 *
 * The header and secret are deliberately separate from `x-shogo-edge-auth` /
 * `SHOGO_EDGE_PROXY_SECRET`: that one is proof a request came through the
 * preview/published-app Worker and unlocks the user-app proxy paths on a Studio
 * host, so stamping it on all Studio/API traffic would let a user's app run
 * first-party on the Studio origin with the visitor's session.
 */
import { timingSafeEqual } from 'node:crypto'

export const ORIGIN_AUTH_HEADER = 'x-shogo-origin-auth'

export type OriginAuthMode = 'off' | 'report' | 'enforce'

/**
 * Effective mode. `off` also when the secret is unset or the value is
 * unrecognised, so nothing is enforced before the zone (Terraform) and the
 * origin (this secret) are both wired.
 */
export function originAuthMode(): OriginAuthMode {
  const mode = (process.env.SHOGO_ORIGIN_AUTH_MODE || '').trim().toLowerCase()
  if (mode !== 'report' && mode !== 'enforce') return 'off'
  if (!process.env.SHOGO_ORIGIN_AUTH_SECRET) return 'off'
  return mode
}

/** True when the request carries the configured origin-auth secret. */
export function isOriginAuthAuthenticated(headers: Headers): boolean {
  const expected = process.env.SHOGO_ORIGIN_AUTH_SECRET
  if (!expected) return false
  const provided = headers.get(ORIGIN_AUTH_HEADER)
  if (!provided) return false
  const left = Buffer.from(provided)
  const right = Buffer.from(expected)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}
