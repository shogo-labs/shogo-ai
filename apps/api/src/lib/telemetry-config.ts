// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Prisma spans that are not exported. SigNoz bills per ingested GB, and Prisma
 * wraps every query in an `operation` and a `serialize` span: together with the
 * transaction begin/commit pair they were 60% of all spans while repeating what
 * `prisma:client:db_query` (SQL text, duration) and `prisma:client:transaction`
 * already carry. Children of an ignored span attach to its parent.
 */
export const IGNORED_PRISMA_SPANS: string[] = [
  'prisma:client:operation',
  'prisma:client:serialize',
  'prisma:client:start_transaction',
  'prisma:client:commit_transaction',
]

const DEFAULT_METRIC_EXPORT_INTERVAL_MS = 60_000

/**
 * Every series is re-sent on every export whether or not it changed, and SigNoz
 * bills per sample, so cost is inversely proportional to this interval. 60s
 * matches the smallest `stepInterval` used by our alerts and dashboards.
 */
export function metricExportIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const configured = Number(env.OTEL_METRIC_EXPORT_INTERVAL)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_METRIC_EXPORT_INTERVAL_MS
}
