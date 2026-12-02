// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Headers a request needs to authenticate as a tunnel-stamped user (SHO-654).
 *
 * The cloud proxy authenticates the person, then the desktop's tunnel handler
 * replays the request against the local API with `x-tunnel-auth-*` **and** the
 * per-process tunnel secret. A test that acts as the tunnel has to send both:
 * the bare header is exactly what the fix stops believing.
 *
 * The secret is read from the same in-process module the middleware checks, so
 * a suite never needs to know its value.
 */
import { getTunnelAuthSecret, TUNNEL_SECRET_HEADER } from '../../lib/tunnel-auth-secret'

export function tunnelHeaders(
  userId: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'x-tunnel-auth-user-id': userId,
    [TUNNEL_SECRET_HEADER]: getTunnelAuthSecret(),
    ...extra,
  }
}

/** The secret on its own, for a request that carries its own `x-tunnel-auth-*`. */
export function tunnelSecretHeaders(): Record<string, string> {
  return { [TUNNEL_SECRET_HEADER]: getTunnelAuthSecret() }
}
