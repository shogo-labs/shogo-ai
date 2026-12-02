// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The channel search indexer stops when the provider says the key is dead
 * (SHO-664).
 *
 * Prod ran 24 days with an OpenAI account in `billing_not_active`: every
 * tick paid for a 429, logged `Embedding request failed (429)`, and nothing
 * stopped it or said why. These tests pin the contract:
 *
 *   - a non-retryable rejection (401/403, 429 `billing_not_active` /
 *     `insufficient_quota`) pauses the indexer, and later ticks make no
 *     provider call and take no `channels-indexer-full` claim;
 *   - the pause doubles from 5 min and caps at 60;
 *   - a rotated key (a new fingerprint) resumes it on the next tick;
 *   - a plain 429 `rate_limit_exceeded` and a 500 stay retryable;
 *   - attachment chunking, which needs no provider, keeps running while
 *     paused, and the one pause line per tick is what the
 *     ChannelsIndexerStalled alert matches.
 */

import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test'

/** Real time at load, so the fake clock has a non-literal origin. */
const CLOCK_START = Date.now()

const state = {
  minuteClaim: true,
  fullClaim: true,
  hasProvider: true,
  fingerprint: 'fingerprint-old' as string | null,
  claims: [] as string[],
  indexCalls: 0,
  chunkingCalls: 0,
  chunkEmbedCalls: 0,
  indexError: null as Error | null,
  chunkError: null as Error | null,
}

mock.module('../lib/global-job-lock', () => ({
  withGlobalJobLock: async (_name: string, fn: () => Promise<unknown>) => await fn(),
}))

mock.module('../lib/region-period-claim', () => ({
  claimRegionPeriod: async (name: string) => {
    state.claims.push(name)
    return name === 'channels-indexer-full' ? state.fullClaim : state.minuteClaim
  },
}))

mock.module('../services/chat-digest', () => ({ runDigestPass: async () => 0 }))
mock.module('../services/chat-items', () => ({
  fireDueReminders: async () => {},
  sendDueScheduledMessages: async () => {},
}))

mock.module('../services/conversation-file-index', () => ({
  chunkPendingAttachments: async () => {
    state.chunkingCalls++
    return 0
  },
  embedPendingChunks: async () => {
    state.chunkEmbedCalls++
    if (state.chunkError) throw state.chunkError
    return 0
  },
}))

// Keep the real error class (so `instanceof` in the worker is the same class
// this test throws) and replace only the work the worker calls.
const realSemantic = await import('../services/conversation-semantic')
mock.module('../services/conversation-semantic', () => ({
  ...realSemantic,
  embeddingProvider: () => (state.hasProvider ? { model: 'test', embed: async () => [] } : null),
  embeddingKeyFingerprint: () => state.fingerprint,
  indexPendingMessages: async () => {
    state.indexCalls++
    if (state.indexError) throw state.indexError
    return 0
  },
}))

const { EmbeddingProviderError } = realSemantic
const {
  indexerPauseMs,
  runChannelIndexer,
  _channelIndexerBackoffForTests,
  _resetChannelIndexerBackoffForTests,
} = await import('../jobs/run-channel-workers')

const KEY = 'sk-live-do-not-log-this-9f2a'

function providerRejection(status: number, code: string | null, type: string | null = null): Error {
  return new EmbeddingProviderError({
    status,
    provider: 'openai',
    info: { code, type, message: 'Your account is not active, please check your billing details.' },
  })
}

const rejections = () => ({
  billing: providerRejection(429, 'billing_not_active', 'insufficient_quota'),
  quota: providerRejection(429, 'insufficient_quota'),
  unauthorized: providerRejection(401, null, 'invalid_api_key'),
  rateLimit: providerRejection(429, 'rate_limit_exceeded'),
  serverError: providerRejection(500, null, 'server_error'),
})

/** Every console.warn line the worker emitted. */
function warnings(spy: ReturnType<typeof spyOn>): string[] {
  return spy.mock.calls.map((args: unknown[]) => String(args[0]))
}

const errorCount = () => state.claims.filter((name) => name === 'channels-indexer-full').length

let warn: ReturnType<typeof spyOn>

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(CLOCK_START)
  _resetChannelIndexerBackoffForTests()
  state.minuteClaim = true
  state.fullClaim = true
  state.hasProvider = true
  state.fingerprint = 'fingerprint-old'
  state.claims = []
  state.indexCalls = 0
  state.chunkingCalls = 0
  state.chunkEmbedCalls = 0
  state.indexError = null
  state.chunkError = null
  warn = spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warn.mockRestore()
  _resetChannelIndexerBackoffForTests()
  jest.useRealTimers()
})

describe('a dead provider key pauses the indexer', () => {
  it('pauses on billing_not_active and makes no provider call on the next ticks', async () => {
    state.indexError = rejections().billing

    await runChannelIndexer()
    expect(state.indexCalls).toBe(1)
    const pause = _channelIndexerBackoffForTests()
    expect(pause?.reason).toBe('openai rejected the key (429 billing_not_active)')
    expect(pause?.attempts).toBe(1)
    expect(pause?.delayMs).toBe(5 * 60_000)

    // Two more ticks while paused.
    jest.advanceTimersByTime(60_000)
    await runChannelIndexer()
    jest.advanceTimersByTime(60_000)
    await runChannelIndexer()

    expect(state.indexCalls).toBe(1)
    // The trip tick stopped at the message pass, so nothing was embedded at all.
    expect(state.chunkEmbedCalls).toBe(0)
    const lines = warnings(warn).filter((line) => line.includes('Search indexer paused'))
    expect(lines).toHaveLength(3)
    // The line carries the provider's own code, and never the key.
    for (const line of lines) {
      expect(line).toContain('429 billing_not_active')
      expect(line).not.toContain(KEY)
    }
    // One line per tick is all a paused indexer emits — the tick-failed line
    // is not also logged, so the alert sees a steady 1/min rather than a spike.
    expect(warnings(warn).filter((line) => line.includes('tick failed'))).toHaveLength(0)
  })

  it('pauses on a 401, naming the code the provider gave', async () => {
    state.indexError = rejections().unauthorized

    await runChannelIndexer()

    expect(state.indexCalls).toBe(1)
    expect(_channelIndexerBackoffForTests()?.reason).toBe('openai rejected the key (401 invalid_api_key)')
  })

  it('pauses on a 403 that carries no code at all', async () => {
    state.indexError = providerRejection(403, null)

    await runChannelIndexer()

    expect(_channelIndexerBackoffForTests()?.reason).toBe('openai rejected the key (403)')
  })

  it('pauses when embedPendingChunks is the one that trips it', async () => {
    // Attachment *chunk* embedding shares the provider, so it shares the pause.
    state.chunkError = rejections().quota

    await runChannelIndexer()
    expect(state.indexCalls).toBe(1)
    expect(_channelIndexerBackoffForTests()?.attempts).toBe(1)

    jest.advanceTimersByTime(60_000)
    await runChannelIndexer()
    expect(state.chunkEmbedCalls).toBe(1)
  })
})

describe('the pause ladder', () => {
  it('starts at 5 minutes, doubles and caps at 60', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(indexerPauseMs)).toEqual([
      5 * 60_000,
      10 * 60_000,
      20 * 60_000,
      40 * 60_000,
      60 * 60_000,
      60 * 60_000,
      60 * 60_000,
      60 * 60_000,
    ])
  })

  it('doubles the applied pause across consecutive rejections', async () => {
    state.indexError = rejections().billing

    await runChannelIndexer()
    expect(_channelIndexerBackoffForTests()?.delayMs).toBe(5 * 60_000)

    // Wait out the first pause: the next tick asks the provider again and is
    // rejected again, so the ladder moves up a rung.
    jest.advanceTimersByTime(5 * 60_000 + 1)
    await runChannelIndexer()
    expect(state.indexCalls).toBe(2)
    expect(_channelIndexerBackoffForTests()?.attempts).toBe(2)
    expect(_channelIndexerBackoffForTests()?.delayMs).toBe(10 * 60_000)
  })
})

describe('what clears the pause', () => {
  it('resumes on the next tick when the resolved key changes', async () => {
    state.indexError = rejections().billing
    await runChannelIndexer()
    const paused = _channelIndexerBackoffForTests()
    expect(paused).not.toBeNull()

    // An admin replaces the key in admin → Model catalog → Provider keys.
    state.indexError = null
    state.fingerprint = 'fingerprint-new'
    jest.advanceTimersByTime(60_000)
    await runChannelIndexer()

    expect(state.indexCalls).toBe(2)
    expect(_channelIndexerBackoffForTests()).toBeNull()
    // A new key is a new problem: the next rejection restarts at 5 minutes.
    state.indexError = rejections().billing
    await runChannelIndexer()
    expect(_channelIndexerBackoffForTests()?.attempts).toBe(1)
  })

  it('clears on the first successful embed', async () => {
    state.indexError = rejections().billing
    await runChannelIndexer()
    expect(_channelIndexerBackoffForTests()).not.toBeNull()

    state.indexError = null
    jest.advanceTimersByTime(6 * 60_000)
    await runChannelIndexer()

    expect(_channelIndexerBackoffForTests()).toBeNull()
  })
})

describe('retryable failures still retry', () => {
  it('does not pause on a plain 429 rate limit', async () => {
    state.indexError = rejections().rateLimit

    await expect(runChannelIndexer()).rejects.toThrow('429 rate_limit_exceeded')
    expect(_channelIndexerBackoffForTests()).toBeNull()
  })

  it('does not pause on a 500', async () => {
    state.indexError = rejections().serverError

    await expect(runChannelIndexer()).rejects.toThrow('(500 server_error)')
    expect(_channelIndexerBackoffForTests()).toBeNull()
  })
})

describe('what keeps running while paused', () => {
  it('takes no channels-indexer-full claim', async () => {
    state.indexError = rejections().billing
    await runChannelIndexer()
    expect(errorCount()).toBe(1)

    jest.advanceTimersByTime(60_000)
    await runChannelIndexer()

    // The hourly 90-day pass is the region's scarcest resource: a paused pod
    // must not burn it (QA's api-00668 case).
    expect(errorCount()).toBe(1)
    expect(state.claims.filter((name) => name === 'channels-indexer')).toHaveLength(2)
  })

  it('still chunks attachments, which cost no provider call', async () => {
    state.indexError = rejections().billing
    await runChannelIndexer()
    expect(state.chunkingCalls).toBe(1)

    jest.advanceTimersByTime(60_000)
    await runChannelIndexer()
    expect(state.chunkingCalls).toBe(2)
    // …but their embedding does not run.
    expect(state.chunkEmbedCalls).toBe(0)
  })
})
