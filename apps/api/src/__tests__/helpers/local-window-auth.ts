// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A local-window credential for the desktop composer in tests (SHO-755).
 *
 * The desktop's own window authenticates as the person sitting at that machine
 * — a local session, or a local API key (`via: 'apiKey'`). `tunnelHeaders` is
 * the *cloud's* stamp, and the desktop now refuses a tunnel-stamped request for
 * every path off the remote allow-list, so a test that just wants to act as
 * the desktop's user should mint a key here instead.
 */
import { randomUUID } from 'node:crypto'

export interface LocalWindowKey {
  key: string
  headers: Record<string, string>
}

/**
 * Create an API key row for `userId` in `workspaceId` and return the headers
 * that authenticate as it. `db` is the caller's prisma client (these suites
 * import it after setting up the test database).
 */
export async function createLocalWindowKey(
  db: any,
  opts: { workspaceId: string; userId: string; key?: string },
): Promise<LocalWindowKey> {
  // Loaded on use: a static import opens the prisma client before the suite has
  // pointed DATABASE_URL at its test database.
  const { hashApiKey } = await import('../../lib/api-keys-mint')
  const key = opts.key ?? `shogo_sk_localwindow${randomUUID().replace(/-/g, '')}`
  await db.apiKey.create({
    data: {
      name: 'local window',
      keyHash: await hashApiKey(key),
      keyPrefix: key.slice(0, 16),
      workspaceId: opts.workspaceId,
      userId: opts.userId,
      kind: 'user',
    },
  })
  return { key, headers: { authorization: `Bearer ${key}` } }
}
