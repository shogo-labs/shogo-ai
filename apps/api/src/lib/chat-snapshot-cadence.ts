// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * How often a streaming assistant message is written back to `chat_messages`.
 *
 * Every flush is a whole-row rewrite: SQLite frees the old `parts` overflow
 * chain and writes a new one, so a turn whose `parts` reach a megabyte costs
 * hundreds of page reads and writes *per flush* — and machine sync then reads
 * the whole row again to mirror it (SHO-633). SHO-277 already made the
 * serialisation incremental; this caps the writes themselves.
 *
 * Two kinds of growth, two cadences:
 *
 *  - `text` — the token-by-token drip (and reasoning). It is the bulk of the
 *    writes in a long turn and the least valuable to persist often: a reload
 *    mid-turn is served by the runtime's frame journal, which resumes the turn
 *    from seq 0 and replays it (SHO-274). Ten seconds is the safety net for a
 *    hard kill of the API process, not the way the client gets the text.
 *  - `step` — a tool call finished. That is a real step boundary: the row gains
 *    a tool result, and a person coming back to the chat expects to see the
 *    steps it already ran. Coalesced over a burst so two tools finishing in the
 *    same second still cost one write.
 *
 * Turn end, a stream error and every resume path flush regardless of cadence
 * (`flushAssistantSnapshot`), so the final row is identical to what the old
 * one-per-second schedule produced.
 */

export type SnapshotReason = 'text' | 'step'

/** Minimum gap between two writes of the same turn, per reason. */
export const SNAPSHOT_INTERVAL_MS: Record<SnapshotReason, number> = {
  text: 10_000,
  step: 2_000,
}

const STRENGTH: Record<SnapshotReason, number> = { text: 0, step: 1 }

/**
 * Keep the strongest reason seen since the last write: a pending text write
 * that a tool result improves becomes a step write, never the other way round.
 */
export function strongestSnapshotReason(
  pending: SnapshotReason | null,
  next: SnapshotReason,
): SnapshotReason {
  if (pending === null) return next
  return STRENGTH[next] > STRENGTH[pending] ? next : pending
}

/** How long the scheduler still has to wait for the next write. */
export function snapshotDelayMs(
  reason: SnapshotReason,
  lastWriteAt: number,
  now: number,
): number {
  return Math.max(0, SNAPSHOT_INTERVAL_MS[reason] - (now - lastWriteAt))
}
