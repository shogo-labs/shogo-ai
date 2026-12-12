// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The `knock` → `drift` chat message tone backfill (SHO-719) runs once against
 * the US primary on deploy, so what matters is that it moves exactly the rows it
 * is meant to, leaves every other tone alone, and is safe to run twice.
 */
import { describe, expect, test } from 'bun:test'
import {
  NEW_MESSAGE_TONE,
  OLD_MESSAGE_TONE,
  PRIMARY_REGION,
  backfillMessageToneDrift,
  messageToneBackfillRefusal,
  type MessageToneSettingsClient,
} from '../lib/message-tone-drift'

/** A stand-in for `prisma.chatUserSettings` over an in-memory list of tones. */
function fakeSettings(tones: string[]) {
  const rows = [...tones]
  const calls = { count: 0, updateMany: 0 }
  const client: MessageToneSettingsClient & { calls: typeof calls } = {
    calls,
    async count({ where }) {
      calls.count += 1
      return rows.filter((tone) => tone === where.messageTone).length
    },
    async updateMany({ where, data }) {
      calls.updateMany += 1
      let count = 0
      for (let i = 0; i < rows.length; i += 1) {
        if (rows[i] !== where.messageTone) continue
        rows[i] = data.messageTone
        count += 1
      }
      return { count }
    },
  }
  return { rows, client }
}

describe('backfillMessageToneDrift', () => {
  test('a dry run reports how many rows are due and writes nothing', async () => {
    const { rows, client } = fakeSettings([OLD_MESSAGE_TONE, OLD_MESSAGE_TONE, 'glass'])

    const result = await backfillMessageToneDrift(client, { apply: false })

    expect(result).toEqual({ due: 2, written: 0 })
    expect(client.calls.updateMany).toBe(0)
    expect(rows).toEqual([OLD_MESSAGE_TONE, OLD_MESSAGE_TONE, 'glass'])
  })

  test('an apply moves the old default and leaves every other tone alone', async () => {
    const { rows, client } = fakeSettings([OLD_MESSAGE_TONE, 'glass', OLD_MESSAGE_TONE, 'chirp', 'ember'])

    const result = await backfillMessageToneDrift(client, { apply: true })

    expect(result).toEqual({ due: 2, written: 2 })
    expect(rows).toEqual([NEW_MESSAGE_TONE, 'glass', NEW_MESSAGE_TONE, 'chirp', 'ember'])
  })

  test('a second run writes nothing, so a partially failed run can just be repeated', async () => {
    const { client } = fakeSettings([OLD_MESSAGE_TONE, OLD_MESSAGE_TONE])
    await backfillMessageToneDrift(client, { apply: true })

    expect(await backfillMessageToneDrift(client, { apply: true })).toEqual({ due: 0, written: 0 })
  })

  test('an empty table is a no-op rather than an error', async () => {
    const { client } = fakeSettings([])

    expect(await backfillMessageToneDrift(client, { apply: true })).toEqual({ due: 0, written: 0 })
    expect(client.calls.updateMany).toBe(0)
  })
})

describe('messageToneBackfillRefusal', () => {
  test('applying in the peer region is refused without --force', () => {
    expect(messageToneBackfillRefusal('eu-central-1', { apply: true, force: false })).toContain('is not the primary')
  })

  test('the primary region, a dry run, an unset region and --force all pass', () => {
    expect(messageToneBackfillRefusal(PRIMARY_REGION, { apply: true, force: false })).toBeNull()
    expect(messageToneBackfillRefusal('eu-central-1', { apply: false, force: false })).toBeNull()
    expect(messageToneBackfillRefusal(null, { apply: true, force: false })).toBeNull()
    expect(messageToneBackfillRefusal('eu-central-1', { apply: true, force: true })).toBeNull()
  })
})
