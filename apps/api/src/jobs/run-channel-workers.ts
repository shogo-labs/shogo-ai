// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Background work for workspace channels.
 *
 * Multi-region: the tables these workers write (conversation_messages,
 * scheduled_messages, chat_reminders, chat_user_settings, embeddings)
 * replicate between regions, and `withGlobalJobLock` is a Postgres advisory
 * lock on THIS region's database - it does not coordinate across regions. So
 * each worker is home-partitioned instead: it only touches workspaces homed
 * in this region (`homeRegionWorkspaceWhere()`), which keeps every region's
 * write set disjoint. The lock stays, but only to serialize pods within one
 * region so they don't repeat the same work (duplicate emails, embeddings).
 */

import { withGlobalJobLock } from '../lib/global-job-lock'
import { claimRegionPeriod } from '../lib/region-period-claim'
import { runDigestPass } from '../services/chat-digest'
import { fireDueReminders, sendDueScheduledMessages } from '../services/chat-items'
import {
  embeddingKeyFingerprint,
  embeddingProvider,
  EmbeddingProviderError,
  indexPendingMessages,
  INDEX_FAST_WINDOW_MS,
  INDEX_WINDOW_MS,
} from '../services/conversation-semantic'
import { chunkPendingAttachments, embedPendingChunks } from '../services/conversation-file-index'

const DIGEST_INTERVAL_MS = 10 * 60 * 1000
const SCHEDULER_INTERVAL_MS = 15_000
/** Shogo Mail: the undo window is 10 s, so sends go out within a few seconds of it closing. */
const MAIL_INTERVAL_MS = 5_000
/** Domain re-checks and IMAP account pulls are slower work; each keeps its own due time. */
const MAIL_SLOW_INTERVAL_MS = 60_000
const INDEXER_INTERVAL_MS = 60_000
const INDEXER_MAX_BATCHES = 5
/** The hourly backstop that catches what the fast window cannot see. */
const INDEXER_FULL_PASS_INTERVAL_MS = 60 * 60_000
/**
 * The full pass is a repair pass, not the steady-state one, so it does not need
 * the old per-minute throughput. It is still 5x a minute's worth, which clears a
 * backlog (a fresh deploy, a provider outage) in hours rather than days.
 */
const INDEXER_FULL_PASS_MAX_BATCHES = 25

export async function runChannelEmailDigest(): Promise<void> {
  await withGlobalJobLock('channels-email-digest', async () => {
    await runDigestPass()
  })
}

export async function runChannelScheduler(): Promise<void> {
  await withGlobalJobLock('channels-scheduler', async () => {
    await sendDueScheduledMessages()
    await fireDueReminders()
  })
}

/** Send scheduled email whose undo window or send-later time passed, and wake snoozed threads. */
export async function runMailSender(): Promise<void> {
  await withGlobalJobLock('mail-sender', async () => {
    const { sendDueMail, wakeSnoozedThreads } = await import('../services/mail/mail.service')
    await sendDueMail()
    await wakeSnoozedThreads()
  })
}

/** Re-check domains still waiting on DNS, and pull new mail for connected IMAP accounts. */
export async function runMailSync(): Promise<void> {
  await withGlobalJobLock('mail-sync', async () => {
    const { recheckPendingDomains } = await import('../services/mail/mail.service')
    const { syncDueAccounts } = await import('../services/mail/imap-account')
    await recheckPendingDomains()
    await syncDueAccounts()
  })
}

/**
 * The per-region-period claim is what makes this run once a minute rather than
 * once a pod: `withGlobalJobLock` only serialises pods inside a region, and
 * every pod's 60 s timer fires at its own boot offset, so each one ran the
 * whole pass (SHO-347: ~7.8 passes a minute in US, not 1).
 *
 * The message query reads a 30 min `createdAt` window on every tick — the
 * index-backed range — and a full 90-day pass once an hour through a second
 * claim, for the messages the fast window cannot see: an old message whose
 * embedding was deleted by an edit or a file re-extract, and an agent reply
 * that finished more than 30 min after it started.
 *
 * A rejected key pauses the embedding work (below) instead of paying for a
 * failed call every minute for weeks (SHO-664).
 */
export async function runChannelIndexer(): Promise<void> {
  await withGlobalJobLock('channels-indexer', async () => {
    if (!(await claimRegionPeriod('channels-indexer', INDEXER_INTERVAL_MS))) return
    // File chunks back reading and keyword search, so they're cut even without an embedding provider.
    for (let i = 0; i < INDEXER_MAX_BATCHES; i++) {
      if (!(await chunkPendingAttachments())) break
    }
    if (!embeddingProvider()) return
    // A key rotated in admin → Model catalog → Provider keys changes the
    // fingerprint, so indexing resumes on the next tick instead of waiting out
    // the pause. This is why the state holds a hash and never the key.
    if (indexerBackoff && indexerBackoff.keyFingerprint !== embeddingKeyFingerprint()) clearIndexerBackoff()
    if (indexerBackoff && Date.now() < indexerBackoff.until) {
      // No provider call and no region claim: a paused pod must not burn the
      // region's hourly full pass. One line a minute here is what
      // ChannelsIndexerStalled matches, so a pause cannot look like silence.
      console.warn(pauseLine(indexerBackoff))
      return
    }
    try {
      const fullPass = await claimRegionPeriod('channels-indexer-full', INDEXER_FULL_PASS_INTERVAL_MS)
      const windowMs = fullPass ? INDEX_WINDOW_MS : INDEX_FAST_WINDOW_MS
      const maxBatches = fullPass ? INDEXER_FULL_PASS_MAX_BATCHES : INDEXER_MAX_BATCHES
      for (let i = 0; i < maxBatches; i++) {
        if (!(await indexPendingMessages(new Date(), undefined, windowMs))) break
      }
      for (let i = 0; i < INDEXER_MAX_BATCHES; i++) {
        if (!(await embedPendingChunks())) break
      }
    } catch (error) {
      // One error type covers both passes, so either one tripping it pauses both.
      if (error instanceof EmbeddingProviderError && !error.retryable) {
        pauseIndexer(error)
        return
      }
      throw error
    }
    clearIndexerBackoff()
  })
}

/**
 * Why the indexer stopped asking the provider, and when it will try again.
 *
 * `keyFingerprint` is a hash of the resolved key, so a rotation (a new
 * fingerprint) clears the pause without anyone touching the process, and the
 * key itself is never held here. `attempts` drives the doubling.
 */
interface IndexerBackoff {
  keyFingerprint: string | null
  until: number
  attempts: number
  delayMs: number
  reason: string
}

/** First pause 5 min, doubling per consecutive rejection, never longer than an hour. */
const INDEXER_BACKOFF_BASE_MS = 5 * 60_000
const INDEXER_BACKOFF_MAX_MS = 60 * 60_000

/** The pause after `attempts` consecutive rejections: 5 min, doubling, capped at 60. */
export function indexerPauseMs(attempts: number): number {
  return Math.min(INDEXER_BACKOFF_BASE_MS * 2 ** (attempts - 1), INDEXER_BACKOFF_MAX_MS)
}

let indexerBackoff: IndexerBackoff | null = null

function pauseLine(state: IndexerBackoff): string {
  return `[Channels] Search indexer paused: ${state.reason}; next try ${new Date(state.until).toISOString()}`
}

function clearIndexerBackoff(): void {
  indexerBackoff = null
}

function pauseIndexer(error: EmbeddingProviderError): void {
  const keyFingerprint = embeddingKeyFingerprint()
  // A rejection after a key change is a fresh problem: start the ladder over.
  const attempts = (indexerBackoff?.keyFingerprint === keyFingerprint ? indexerBackoff.attempts : 0) + 1
  const delayMs = indexerPauseMs(attempts)
  indexerBackoff = {
    keyFingerprint,
    until: Date.now() + delayMs,
    attempts,
    delayMs,
    reason: `${error.provider} rejected the key (${error.label})`,
  }
  console.warn(pauseLine(indexerBackoff))
}

/** Test seam: the pause as the worker sees it, or null when it is running. */
export function _channelIndexerBackoffForTests(): IndexerBackoff | null {
  return indexerBackoff ? { ...indexerBackoff } : null
}

export function _resetChannelIndexerBackoffForTests(): void {
  clearIndexerBackoff()
}

const timers: ReturnType<typeof setInterval>[] = []

function every(ms: number, label: string, fn: () => Promise<void>) {
  const tick = () => {
    void fn().catch((error) => console.error(`[Channels] ${label} tick failed:`, error))
  }
  const timer = setInterval(tick, ms)
  ;(timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.()
  timers.push(timer)
}

export function startChannelWorkers(): () => void {
  if (timers.length) return stopChannelWorkers
  every(DIGEST_INTERVAL_MS, 'Email digest', runChannelEmailDigest)
  every(SCHEDULER_INTERVAL_MS, 'Scheduler', runChannelScheduler)
  every(INDEXER_INTERVAL_MS, 'Search indexer', runChannelIndexer)
  every(MAIL_INTERVAL_MS, 'Mail sender', runMailSender)
  every(MAIL_SLOW_INTERVAL_MS, 'Mail sync', runMailSync)
  return stopChannelWorkers
}

export function stopChannelWorkers(): void {
  while (timers.length) clearInterval(timers.pop()!)
}
