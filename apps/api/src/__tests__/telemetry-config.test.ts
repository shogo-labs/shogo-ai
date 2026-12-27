// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterAll, describe, expect, test } from 'bun:test'
import { context, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import { PrismaInstrumentation } from '@prisma/instrumentation'
import { IGNORED_PRISMA_SPANS, metricExportIntervalMs } from '../lib/telemetry-config'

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
