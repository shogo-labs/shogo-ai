// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Which interface the local (desktop / self-host) API binds (SHO-654).
 *
 * Loopback by default. The local API authenticates with a session cookie and the
 * tunnel secret, but it was never meant to be a network service: while it bound
 * every interface (`*:<port>`), any device on the same Wi-Fi could drive it —
 * chats, agents and every file on the machine. The desktop, its renderer and the
 * tunnel handler all call `http://localhost:<port>`, which resolves to 127.0.0.1,
 * so nothing on the machine changes.
 *
 * `SHOGO_API_HOST` is the explicit opt-in for a setup that really is reached from
 * another device (a container publishing the port, a phone pointed at a dev
 * machine). `0.0.0.0` restores the old behaviour for that setup only.
 */
export const LOOPBACK = '127.0.0.1'

export function resolveLocalApiHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.SHOGO_API_HOST?.trim() || LOOPBACK
}
