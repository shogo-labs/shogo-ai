// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One-off backfill: move every chat settings row still holding the old default
 * message tone (`knock`) onto Drift (SHO-719).
 *
 * Why a script and not a migration step
 * -------------------------------------
 * The schema change (the column default) is DDL, which logical replication does
 * not carry, so it runs in every region's `migrate deploy`. The *data* change is
 * DML, which IS replicated: `chat_user_settings` is a published table, so writing
 * it inside the migration would race the peer's copy of the same rows — the
 * SHO-344 outage shape, and `bun run check:migration-ids` rejects it (RUNBOOK
 * §3). The desktop SQLite tree is a single writer per machine, so its migration
 * carries the same statement directly.
 *
 * So: run this ONCE against the US primary. The rewritten rows replicate out.
 *
 * What it does
 * ------------
 *   * `messageTone = 'knock'` → `'drift'`. Nothing else is touched: any other
 *     tone is a choice someone made, and Soft Knock stays selectable by hand.
 *   * dry run by default. Idempotent — a re-run finds nothing to write.
 *
 * Run it as part of the deploy: until it has, an existing `knock` row keeps
 * playing Soft Knock, because a new column default only applies to rows written
 * after the migration.
 *
 * Usage:
 *   bun scripts/backfill-message-tone-drift.ts            # dry run (default)
 *   bun scripts/backfill-message-tone-drift.ts --apply    # execute
 *   bun scripts/backfill-message-tone-drift.ts --apply --force  # skip region guard
 */

import { prisma } from '../apps/api/src/lib/prisma'
import {
  NEW_MESSAGE_TONE,
  OLD_MESSAGE_TONE,
  backfillMessageToneDrift,
  messageToneBackfillRefusal,
} from './lib/message-tone-drift'

const args = new Set(process.argv.slice(2))
const APPLY = args.has('--apply')
const FORCE = args.has('--force')
const TAG = '[message-tone-drift]'

async function main() {
  const refusal = messageToneBackfillRefusal(process.env.REGION_ID || null, { apply: APPLY, force: FORCE })
  if (refusal) {
    console.error(`${TAG} ${refusal}`)
    process.exit(1)
  }

  console.log(`${TAG} mode=${APPLY ? 'apply' : 'dry-run'}`)
  const { due, written } = await backfillMessageToneDrift(prisma.chatUserSettings, { apply: APPLY })

  console.log(`  rows on '${OLD_MESSAGE_TONE}': ${due}`)
  console.log(`  rows ${APPLY ? 'moved' : 'to move'} to '${NEW_MESSAGE_TONE}': ${written}`)

  if (!APPLY && due > 0) {
    console.log(`\n${TAG} dry run — re-run with --apply to move them.`)
  } else if (due === 0) {
    console.log(`${TAG} nothing to do.`)
  }
  process.exit(0)
}

main().catch((err) => {
  console.error(`${TAG} failed:`, err)
  process.exit(1)
})
