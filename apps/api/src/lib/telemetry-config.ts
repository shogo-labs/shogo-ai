// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { SpanStatusCode } from '@opentelemetry/api'
import { AggregationTemporality, InstrumentType } from '@opentelemetry/sdk-metrics'
import type { ReadableSpan, SpanProcessor } from '@opentelemetry/sdk-trace-base'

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

/**
 * Histograms are sent as deltas so only series recorded since the last export
 * are billed; a cumulative histogram re-sends ~20 samples per series forever.
 * Counters stay cumulative: RuntimeMisrouted alerts on max - min of the total.
 */
export function metricTemporality(instrumentType: InstrumentType): AggregationTemporality {
  return instrumentType === InstrumentType.HISTOGRAM
    ? AggregationTemporality.DELTA
    : AggregationTemporality.CUMULATIVE
}

const DEFAULT_DB_SPAN_SAMPLE_RATIO = 0.05

/** Spans at least this slow are always exported. Shogo Perf's `tools/checks/db.ts` relies on this value. */
export const ALWAYS_EXPORT_SPAN_MS = 100

/** Resource attribute carrying the ratio, so queries can scale sampled counts back up. */
export const DB_SPAN_SAMPLE_RATIO_ATTR = 'shogo.db_span_sample_ratio'

export function dbSpanSampleRatio(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SHOGO_DB_SPAN_SAMPLE_RATIO?.trim()
  const configured = raw ? Number(raw) : NaN
  return configured > 0 && configured <= 1 ? configured : DEFAULT_DB_SPAN_SAMPLE_RATIO
}

const SAMPLED_AUTH_SPANS = new Set(['GET /get-session', 'handler /get-session', 'db findOne users', 'db findOne sessions'])

function isHighVolumeSpan(span: ReadableSpan): boolean {
  const scope = span.instrumentationScope.name
  return scope === 'prisma' || (scope === 'better-auth' && SAMPLED_AUTH_SPANS.has(span.name))
}

/**
 * Exports database and session-lookup spans for a fixed share of traces, plus
 * every slow or failed one. The choice hangs on the trace id, so a sampled trace
 * keeps all of its queries (N+1 checks need that). Everything else, including
 * every API request span, passes through untouched.
 */
export class DbSpanSampler implements SpanProcessor {
  constructor(
    private readonly next: SpanProcessor,
    private readonly ratio: number,
  ) {}

  onStart(...args: Parameters<SpanProcessor['onStart']>): void {
    this.next.onStart(...args)
  }

  onEnd(span: ReadableSpan): void {
    if (this.shouldExport(span)) this.next.onEnd(span)
  }

  private shouldExport(span: ReadableSpan): boolean {
    if (!isHighVolumeSpan(span)) return true
    if (span.status.code === SpanStatusCode.ERROR) return true
    const [seconds, nanos] = span.duration
    if (seconds * 1000 + nanos / 1e6 >= ALWAYS_EXPORT_SPAN_MS) return true
    return parseInt(span.spanContext().traceId.slice(-8), 16) / 2 ** 32 < this.ratio
  }

  forceFlush(): Promise<void> {
    return this.next.forceFlush()
  }

  shutdown(): Promise<void> {
    return this.next.shutdown()
  }
}
