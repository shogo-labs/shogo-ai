// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The per-process secret that proves a tunnel-stamped request really came from
 * this machine's own tunnel handler (SHO-654).
 *
 * The cloud proxy authenticates the user, then forwards `x-tunnel-auth-*` to the
 * desktop, whose tunnel handler (lib/instance-tunnel.ts) replays the request
 * against `http://localhost:<api port>`. The local API cannot tell that hop from
 * any other client writing the same headers — a LAN device, or a page on the
 * machine itself — unless the tunnel adds something only it can know. So the
 * tunnel stamps `x-shogo-tunnel-secret: <SECRET>` on every request it makes to
 * the local API and step 3 of `middleware/auth.ts` requires a timing-safe match;
 * without it those headers are ignored and the request falls through to the
 * session cookie.
 *
 * The pattern is `host-tunnel.ts`'s `SECRET`: one random value per process,
 * held in memory, never in the database and never on disk. Both the tunnel and
 * the middleware run in this process, so they read the same value; the tunnel
 * worker is handed it for its local fetches.
 *
 * It never travels to the cloud: `lib/federated-upstream.ts` refuses it even
 * though the `x-shogo-` prefix would otherwise let it through.
 *
 * `SHOGO_TUNNEL_AUTH_SECRET` is the same test/self-host seam as
 * `SHOGO_HOST_TUNNEL_SECRET`: a process that must be driven from outside itself
 * (the docker local stack, the e2e/local suite) pins the value instead of
 * learning a random one. A desktop never sets it.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'

/** The header the tunnel stamps, and the only one step 3 trusts. */
export const TUNNEL_SECRET_HEADER = 'x-shogo-tunnel-secret'

const SECRET = process.env.SHOGO_TUNNEL_AUTH_SECRET || randomBytes(24).toString('hex')

export function getTunnelAuthSecret(): string {
  return SECRET
}

/**
 * Timing-safe compare of a presented secret. A missing or empty header is a
 * mismatch, not an error — an anonymous request simply is not the tunnel.
 */
export function tunnelAuthSecretMatches(given: string | null | undefined): boolean {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(SECRET)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Headers the tunnel adds to a local API fetch. */
export function tunnelAuthHeaders(): Record<string, string> {
  return { [TUNNEL_SECRET_HEADER]: SECRET }
}
