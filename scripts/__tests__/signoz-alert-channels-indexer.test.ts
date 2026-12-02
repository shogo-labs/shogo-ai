// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `ChannelsIndexerStalled` must match both ways the indexer can stall, and its
 * runbook must name the fix that actually works (SHO-664).
 *
 * The rule already existed and already fired on the 2026-11-28 outage — and
 * then ran for another 4 days, because its runbook told the on-call to change a
 * GitHub secret and roll the API, while the fix was a key rotation in admin.
 * Two things changed with SHO-664 and both are pinned here:
 *
 *   1. a rejected key now *pauses* the indexer, which logs a different line, so
 *      a filter on the failure line alone would go quiet exactly when the key
 *      is dead;
 *   2. the error text carries the provider's own code, so the runbook is
 *      organised around `429 billing_not_active` rather than a bare `429`.
 *
 * The log lines this matches are asserted against the source that emits them,
 * so renaming either side fails here instead of in production.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const ALERT_PATH = join(REPO_ROOT, 'terraform/modules/signoz/alerts/channels-indexer-stalled.yaml')
const WORKER_PATH = join(REPO_ROOT, 'apps/api/src/jobs/run-channel-workers.ts')

const alert = readFileSync(ALERT_PATH, 'utf-8')
const workers = readFileSync(WORKER_PATH, 'utf-8')

/** The `body LIKE '<sql>'` clauses of the rule's filter. */
function likeClauses(yaml: string): string[] {
  const filter = yaml.match(/filter:\s*\n\s*expression:\s*"([^"]+)"/)?.[1] ?? ''
  return [...filter.matchAll(/body LIKE '([^']+)'/g)].map((m) => m[1])
}

/** SQL `LIKE` with `%` only, which is all this filter uses. */
function matchesLike(line: string, pattern: string): boolean {
  const regex = new RegExp(`^${pattern.split('%').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return regex.test(line)
}

const filterMatches = (line: string) => likeClauses(alert).some((pattern) => matchesLike(line, pattern))

/** The exact line runChannelIndexer logs on every tick while paused. */
function pauseLine(): string {
  const template = workers.match(/`(\[Channels\] Search indexer paused: [^`]*)`/)?.[1]
  if (!template) throw new Error('no pause line found in run-channel-workers.ts')
  return template
    .replace(/\$\{state\.reason\}/, 'openai rejected the key (429 billing_not_active)')
    .replace(/\$\{new Date\(state\.until\)\.toISOString\(\)\}/, '2026-12-02T10:05:00.000Z')
}

describe('ChannelsIndexerStalled', () => {
  test('its filter matches a retryable failure line', () => {
    const line =
      '[Channels] Search indexer tick failed: EmbeddingProviderError: Embedding request failed (429 rate_limit_exceeded): Rate limit reached for requests.'
    expect(filterMatches(line)).toBe(true)
  })

  test('its filter matches the pause line the indexer now logs', () => {
    const line = pauseLine()
    // Sanity: this is a real line, not an empty template match.
    expect(line).toContain('Search indexer paused: openai rejected the key (429 billing_not_active)')
    expect(filterMatches(line)).toBe(true)
  })

  test('its filter does not match the other workers on the same helper', () => {
    expect(filterMatches('[Channels] Scheduler tick failed: Error: boom')).toBe(false)
    expect(filterMatches('[Channels] Email digest tick failed: Error: boom')).toBe(false)
  })

  test('the runbook names the admin fix and keeps the secret route as the fallback', () => {
    expect(alert).toContain('admin → Model catalog → Provider keys')
    expect(alert).toContain('billing_not_active')
    // The old runbook's only fix was a GitHub secret + api roll, which is why
    // the outage outlived the page. It stays, but as the env-only fallback.
    expect(alert).toContain('api-secrets')
  })

  test('the runbook states the real drain rate, not the old 5-batches-per-minute', () => {
    expect(alert).not.toContain('5) batches per minute')
    expect(alert).toContain('1,600 messages per')
    // The numbers the runbook quotes must be the ones the worker uses.
    expect(workers).toContain('INDEXER_FULL_PASS_MAX_BATCHES = 25')
    expect(workers).toContain('INDEXER_MAX_BATCHES = 5')
  })

  test('the runbook explains the pause and its backoff', () => {
    expect(alert).toContain('Search indexer paused')
    expect(alert).toContain('doubling, capped at 60 min')
  })
})
