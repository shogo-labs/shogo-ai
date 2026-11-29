// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, it } from 'bun:test'
import { formatSlowQueryLine, slowQueryThresholdMs, summarizeSql } from '../slow-query-log'

describe('slow-query logging (SHO-633)', () => {
  it('is off unless SHOGO_SLOW_QUERY_MS is a positive number', () => {
    expect(slowQueryThresholdMs({})).toBe(0)
    expect(slowQueryThresholdMs({ SHOGO_SLOW_QUERY_MS: '0' })).toBe(0)
    expect(slowQueryThresholdMs({ SHOGO_SLOW_QUERY_MS: '-5' })).toBe(0)
    expect(slowQueryThresholdMs({ SHOGO_SLOW_QUERY_MS: 'abc' })).toBe(0)
    expect(slowQueryThresholdMs({ SHOGO_SLOW_QUERY_MS: '50' })).toBe(50)
  })

  it('flattens a multi-line statement onto one log line', () => {
    expect(summarizeSql('SELECT "id"\n  FROM "chat_messages"\n  WHERE "x" = ?')).toBe(
      'SELECT "id" FROM "chat_messages" WHERE "x" = ?',
    )
  })

  it('caps the statement, so a long IN list cannot flood the log', () => {
    const line = summarizeSql(`SELECT * FROM "chat_messages" WHERE "id" IN (${'?, '.repeat(5_000)}?)`)
    expect(line.length).toBe(401)
    expect(line.endsWith('…')).toBe(true)
  })

  it('names the duration and the statement, and never the bound values', () => {
    const line = formatSlowQueryLine(63.4, 'SELECT "parts" FROM "chat_messages" WHERE "id" = ?')
    expect(line).toBe('[prisma][slow-query] 63ms SELECT "parts" FROM "chat_messages" WHERE "id" = ?')
  })
})
