// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterAll, describe, expect, test } from 'bun:test'
import { context, SpanStatusCode, trace } from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import { PrismaInstrumentation } from '@prisma/instrumentation'
import {
  DbSpanSampler,
  IGNORED_PRISMA_SPANS,
  dbSpanSampleRatio,
  metricExportIntervalMs,
  metricTemporality,
} from '../lib/telemetry-config'

describe('metricExportIntervalMs', () => {
  test('defaults to 60s', () => {
    expect(metricExportIntervalMs({})).toBe(60_000)
  })
  test('honours OTEL_METRIC_EXPORT_INTERVAL', () => {
    expect(metricExportIntervalMs({ OTEL_METRIC_EXPORT_INTERVAL: '20000' })).toBe(20_000)
  })
  test('ignores unusable values', () => {
    for (const bad of ['', '0', '-5', 'abc']) {
      expect(metricExportIntervalMs({ OTEL_METRIC_EXPORT_INTERVAL: bad })).toBe(60_000)
    }
  })
})

describe('IGNORED_PRISMA_SPANS', () => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  const instrumentation = new PrismaInstrumentation({ ignoreSpanTypes: IGNORED_PRISMA_SPANS })
  instrumentation.setTracerProvider(provider)
  instrumentation.enable()

  afterAll(async () => {
    instrumentation.disable()
    trace.disable()
    context.disable()
    await provider.shutdown()
  })

  test('drops the wrappers and keeps the query span attached to the request', () => {
    const globals = globalThis as Record<string, any>
    const key = Object.keys(globals).find((k) => /^V\d+_PRISMA_INSTRUMENTATION$/.test(k))
    const helper = (key ? globals[key] : globals.PRISMA_INSTRUMENTATION).helper

    provider.getTracer('test').startActiveSpan('GET /x', (request) => {
      helper.runInChildSpan('operation', () => {
        helper.runInChildSpan('serialize', () => {})
        helper.runInChildSpan('db_query', () => {})
      })
      request.end()
    })

    const spans = exporter.getFinishedSpans()
    expect(spans.map((s) => s.name).sort()).toEqual(['GET /x', 'prisma:client:db_query'])
    const request = spans.find((s) => s.name === 'GET /x')!
    const query = spans.find((s) => s.name === 'prisma:client:db_query')!
    expect(query.parentSpanContext?.spanId).toBe(request.spanContext().spanId)
  })
})

describe('metricTemporality', () => {
  test('idle histograms are not re-sent, counters are', async () => {
    const exporter = new InMemoryMetricExporter(metricTemporality(0 as never))
    exporter.selectAggregationTemporality = metricTemporality
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })
    const provider = new MeterProvider({ readers: [reader] })
    const meter = provider.getMeter('test')
    meter.createHistogram('h').record(5)
    meter.createCounter('c').add(1)

    const exported = async () => {
      exporter.reset()
      await provider.forceFlush()
      return exporter
        .getMetrics()
        .flatMap((r) => r.scopeMetrics.flatMap((m) => m.metrics))
        .filter((m) => m.dataPoints.length > 0)
        .map((m) => m.descriptor.name)
        .sort()
    }
    expect(await exported()).toEqual(['c', 'h'])
    expect(await exported()).toEqual(['c'])
    await provider.shutdown()
  })

  test('the OTLP exporter hands the override to the reader', () => {
    const exporter = new OTLPMetricExporter({ url: 'http://localhost:1/v1/metrics' })
    exporter.selectAggregationTemporality = metricTemporality
    const reader = new PeriodicExportingMetricReader({ exporter })
    expect(reader.selectAggregationTemporality('HISTOGRAM' as never)).toBe(metricTemporality('HISTOGRAM' as never))
    expect(reader.selectAggregationTemporality('COUNTER' as never)).toBe(metricTemporality('COUNTER' as never))
    expect(metricTemporality('HISTOGRAM' as never)).not.toBe(metricTemporality('COUNTER' as never))
  })
})

describe('dbSpanSampleRatio', () => {
  test('defaults to 5%, honours a configured ratio, ignores unusable values', () => {
    expect(dbSpanSampleRatio({})).toBe(0.05)
    expect(dbSpanSampleRatio({ SHOGO_DB_SPAN_SAMPLE_RATIO: '0.5' })).toBe(0.5)
    for (const bad of ['', '0', '-1', '2', 'abc']) {
      expect(dbSpanSampleRatio({ SHOGO_DB_SPAN_SAMPLE_RATIO: bad })).toBe(0.05)
    }
  })
})

describe('DbSpanSampler', () => {
  function run(ratio: number, traces: number, opts: { ms?: number; error?: boolean } = {}) {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({
      spanProcessors: [new DbSpanSampler(new SimpleSpanProcessor(exporter), ratio)],
    })
    const start = 1_700_000_000_000
    for (let i = 0; i < traces; i++) {
      const request = provider.getTracer('shogo-api').startSpan('GET /x', { root: true })
      const parent = trace.setSpan(context.active(), request)
      for (let q = 0; q < 3; q++) {
        const query = provider.getTracer('prisma').startSpan('prisma:client:db_query', { startTime: start }, parent)
        if (opts.error) query.setStatus({ code: SpanStatusCode.ERROR })
        query.end(start + (opts.ms ?? 1))
      }
      request.end()
    }
    return exporter.getFinishedSpans()
  }
  const queries = (spans: ReturnType<typeof run>) => spans.filter((s) => s.name === 'prisma:client:db_query')

  test('keeps every request and about the configured share of queries, whole traces at a time', () => {
    const spans = run(0.05, 4000)
    expect(spans.filter((s) => s.name === 'GET /x')).toHaveLength(4000)
    const perTrace = new Map<string, number>()
    for (const s of queries(spans)) {
      const id = s.spanContext().traceId
      perTrace.set(id, (perTrace.get(id) ?? 0) + 1)
    }
    expect(new Set(perTrace.values())).toEqual(new Set([3]))
    expect(perTrace.size).toBeGreaterThan(100)
    expect(perTrace.size).toBeLessThan(320)
  })

  test('always keeps slow and failed queries', () => {
    expect(queries(run(1e-9, 50, { ms: 100 }))).toHaveLength(150)
    expect(queries(run(1e-9, 50, { error: true }))).toHaveLength(150)
    expect(queries(run(1e-9, 50, { ms: 99 }))).toHaveLength(0)
  })
})
