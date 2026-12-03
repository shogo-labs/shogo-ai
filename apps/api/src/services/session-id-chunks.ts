// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Chat session ids, in pages a Prisma statement can bind.
 *
 * `ToolCallLog` and `ChatMessage` carry no workspace column: a workspace read
 * reaches them through its chat sessions (SHO-598). Prisma cannot express
 * `IN (<subquery>)`, so the ids travel as an `in` list — and every id in that
 * list is a bound parameter. Prisma 7 caps binds per statement at **999 on
 * SQLite** and 32,766 on Postgres (its query compiler, not the driver), so a
 * workspace holding a few thousand chats threw P2029 before the query ran and
 * the whole Usage tab failed (SHO-671, Local User Personal at 3,184 sessions).
 *
 * A count takes the subquery and stays one statement (`countToolCalls`). A
 * reader that needs rows pages the ids through here. Paging is lossless because
 * the chunks are disjoint: rows concatenate, counts add.
 */

/**
 * Ids per statement. A statement also binds its scope and window, so this sits
 * well under SQLite's hard 999 rather than at it.
 */
export const SESSION_ID_CHUNK_SIZE = 500

/** The ids in pages of at most {@link SESSION_ID_CHUNK_SIZE}. Empty in, nothing out. */
export function sessionIdChunks(sessionIds: string[]): string[][] {
  const chunks: string[][] = []
  for (let i = 0; i < sessionIds.length; i += SESSION_ID_CHUNK_SIZE) {
    chunks.push(sessionIds.slice(i, i + SESSION_ID_CHUNK_SIZE))
  }
  return chunks
}

/**
 * Run an `in`-filtered read once per chunk and concatenate the rows.
 *
 * For a reader without a whole-result `orderBy`/`take`: each chunk is ordered
 * on its own, so a caller that needs an order sorts the merged rows.
 */
export async function findManyInSessionIdChunks<T>(
  sessionIds: string[],
  read: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = []
  for (const chunk of sessionIdChunks(sessionIds)) {
    rows.push(...(await read(chunk)))
  }
  return rows
}

/** The same, for a count: the per-chunk totals add up. */
export async function countInSessionIdChunks(
  sessionIds: string[],
  count: (chunk: string[]) => Promise<number>,
): Promise<number> {
  let total = 0
  for (const chunk of sessionIdChunks(sessionIds)) {
    total += await count(chunk)
  }
  return total
}
