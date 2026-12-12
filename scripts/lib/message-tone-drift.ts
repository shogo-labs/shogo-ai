// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Core of the one-off chat message tone backfill (SHO-719): every settings row
 * still holding the old default, `knock`, becomes `drift`.
 *
 * Why this is not in the migration: `chat_user_settings` is a published table,
 * so every region runs the same UPDATE against its own primary and the same
 * logical rows get written twice (SHO-344; RUNBOOK §3, enforced by
 * `bun run check:migration-ids`). The Postgres migration is DDL only and this
 * runs once against the US primary, whose writes replicate out. The desktop
 * SQLite migration carries the same statement directly — one writer per machine.
 *
 * Kept free of Prisma so it can be exercised without a database: the CLI wrapper
 * is `scripts/backfill-message-tone-drift.ts`.
 */

/** The tone the column default used to stamp on every settings row. */
export const OLD_MESSAGE_TONE = 'knock'
/** The tone those rows move to. */
export const NEW_MESSAGE_TONE = 'drift'
/** Region whose writes replicate to the peer, so the copy runs there once. */
export const PRIMARY_REGION = 'us-ashburn-1'

/** The slice of the Prisma client this needs, so a test can pass a fake. */
export interface MessageToneSettingsClient {
  count(args: { where: { messageTone: string } }): Promise<number>
  updateMany(args: {
    where: { messageTone: string }
    data: { messageTone: string }
  }): Promise<{ count: number }>
}

export interface MessageToneBackfillResult {
  /** Rows still holding the old default when the run started. */
  due: number
  /** Rows actually rewritten (always 0 on a dry run). */
  written: number
}

/**
 * Counts the rows still on the old default, and rewrites them when `apply` is
 * set. Idempotent: a second run finds nothing, so a partially failed run can
 * simply be run again.
 */
export async function backfillMessageToneDrift(
  client: MessageToneSettingsClient,
  opts: { apply: boolean },
): Promise<MessageToneBackfillResult> {
  const where = { messageTone: OLD_MESSAGE_TONE }
  const due = await client.count({ where })
  if (!opts.apply || due === 0) return { due, written: 0 }

  const { count } = await client.updateMany({
    where,
    data: { messageTone: NEW_MESSAGE_TONE },
  })
  return { due, written: count }
}

/**
 * Why an `--apply` in this region would be wrong, or null when it is fine.
 *
 * Both regions run their own primary, so applying in EU as well would race the
 * peer's copy of the same rows. `--force` exists for a real EU-primary cutover,
 * not for convenience.
 */
export function messageToneBackfillRefusal(
  region: string | null,
  opts: { apply: boolean; force: boolean },
): string | null {
  if (!opts.apply || opts.force || !region) return null
  if (region === PRIMARY_REGION) return null
  return (
    `Refusing to apply: REGION_ID=${region} is not the primary ${PRIMARY_REGION}.\n` +
    'Run this once against the US primary (its writes replicate to EU), or pass --force if you really mean to.'
  )
}
