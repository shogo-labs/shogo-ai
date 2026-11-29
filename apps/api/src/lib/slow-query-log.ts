// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Opt-in query timing for the desktop's SQLite client (SHO-633).
 *
 * A 4.7 GB `shogo.db` on one desktop was doing tens of thousands of small page
 * reads a second while four agent turns ran. Everything about *why* could be
 * reasoned about offline — `parts` rows in the megabytes, whole-row rewrites
 * every second — but not *which query* was doing the reading on that machine,
 * because the API only logs Prisma `error`/`warn` levels.
 *
 * `SHOGO_SLOW_QUERY_MS=50` makes the local client emit every query that took at
 * least that long, as one line in `api.log`:
 *
 *     [prisma][slow-query] 63ms SELECT "public"."chat_messages"."id", …
 *
 * The client's query event carries the SQL with placeholders (never the bound
 * values), so a log line cannot spill a megabyte of `parts` into the log; the
 * statement is still flattened and capped here, because a query with a long
 * `IN (…)` list is one line only in theory.
 *
 * It is local-only on purpose. The cloud API already has statements in SigNoz
 * and `pg_stat_statements`; a desktop has neither, and the driver is
 * synchronous, so a slow query is also blocking every other request.
 */

/** The threshold from `SHOGO_SLOW_QUERY_MS`, or 0 when timing is off. */
export function slowQueryThresholdMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env.SHOGO_SLOW_QUERY_MS ?? '')
  return Number.isFinite(raw) && raw > 0 ? raw : 0
}

/** One log line's worth of SQL: whitespace flattened, length capped. */
export function summarizeSql(sql: string, maxLength = 400): string {
  const flat = String(sql ?? '').replace(/\s+/g, ' ').trim()
  return flat.length <= maxLength ? flat : `${flat.slice(0, maxLength)}…`
}

/** The `api.log` line for one slow query. */
export function formatSlowQueryLine(durationMs: number, sql: string): string {
  return `[prisma][slow-query] ${Math.round(durationMs)}ms ${summarizeSql(sql)}`
}
