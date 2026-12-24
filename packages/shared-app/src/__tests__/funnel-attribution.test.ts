// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from 'bun:test'
import {
  deserializeFunnelAttribution,
  parseFunnelAttribution,
  serializeFunnelAttribution,
} from '../funnel-attribution'

const runId = 'cmx1234567890abcdefghijkl'

function parse(params: Record<string, string>) {
  return parseFunnelAttribution((name) => params[name] ?? null)
}

describe('funnel attribution', () => {
  test('accepts a matching funnel claim and preserves its opaque PostHog id', () => {
    expect(parse({ funnel: 'b', intent: 'funnel_b', artifact: runId, ph_did: 'ph_abc123' })).toEqual({
      funnel: 'B',
      runId,
      phDid: 'ph_abc123',
    })
  })

  test('rejects mismatched claim tags and malformed run ids', () => {
    expect(parse({ funnel: 'B', intent: 'funnel_a', artifact: runId })).toBeNull()
    expect(parse({ funnel: 'B', intent: 'funnel_b', artifact: 'not-a-run-id' })).toBeNull()
    expect(parse({ funnel: 'C', intent: 'funnel_c', artifact: runId })).toBeNull()
  })

  test('round-trips cookie data and rejects corrupt cookie data', () => {
    const encoded = serializeFunnelAttribution({ funnel: 'H', runId, phDid: 'ph_h', capturedAt: 123 })
    expect(deserializeFunnelAttribution(encoded)).toEqual({ funnel: 'H', runId, phDid: 'ph_h', capturedAt: 123 })
    expect(deserializeFunnelAttribution('{bad json')).toBeNull()
    expect(deserializeFunnelAttribution(JSON.stringify({ funnel: 'H', runId: 'bad' }))).toBeNull()
  })
})
