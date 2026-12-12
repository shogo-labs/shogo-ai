// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The release-impact script for SHO-720 (scripts/ops/metal-duplicate-opens.ts).
 *
 * Its whole job is to turn a window of agent logs into "how many keys had a cold
 * boot overlap the adoption of their own live VM", so it has to read the exact
 * lines the agent writes at 06:03 on release day — and it has to NOT report the
 * healthy case, where an /assign after adoption simply hands back the adopted
 * VM (`reused`, no `stale=`).
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { findDuplicateOpens, findEvictedUndurableSnapshots, parseLog } from '../ops/metal-duplicate-opens'

// The fixtures are the real dal-2 lines from 2026-12-12 and one test passes
// "now" as a window end, so pin the clock to the incident: a later assertion
// that ends up comparing against the wall clock must not drift (SHO-505).
beforeAll(() => setSystemTime(new Date('2026-12-12T12:00:00Z')))
afterAll(() => setSystemTime())

const LOG = [
  // Before the restart: the last time the member was ever saved.
  '2026-12-12T05:30:48Z metal-agent[1]: [pool] saved workspace member backup for c7d51ded (2006600123 bytes)',
  '2026-12-12T06:00:58Z metal-agent[1]: [pool] workspace member backup failed for c7d51ded: export timed out after 60000ms',
  // The restart: adopt() finishes AFTER the /assign was served.
  '2026-12-12T06:03:50Z metal-agent[1]: [pool] opened c7d51ded mode=assigned stale=member_data total=91000ms',
  '2026-12-12T06:03:56Z metal-agent[1]: [pool] adopted 47 live microVM(s) across restart: 9f9d03b0, dada9b45, c7d51ded',
  '2026-12-12T06:03:58Z metal-agent[1]: [pool] opened 9f9d03b0 mode=assigned stale=member_data total=30000ms',
  // The forward following the new VM is what orphaned the adopted one.
  '2026-12-12T06:04:19Z metal-agent[1]: [fwd] reconcile: c7d51ded forward points at 172.16.255.66, VM is 172.16.0.38 — re-pointing',
  // A project that was assigned correctly after adoption: reused, no stale=.
  '2026-12-12T06:05:00Z metal-agent[1]: [pool] opened 3f00ba11 mode=assigned reused=true total=12ms',
].join('\n')

describe('metal-duplicate-opens', () => {
  test('finds the keys whose cold boot overlapped their own adoption', () => {
    const found = findDuplicateOpens(parseLog(LOG, new Date('2026-12-12T12:00:00Z')))

    expect(found.map((f) => f.key).sort()).toEqual(['9f9d03b0', 'c7d51ded'])
    const nada = found.find((f) => f.key === 'c7d51ded')!
    expect(nada.staleReason).toBe('member_data')
    expect(nada.adoptedAt).toBe(Date.parse('2026-12-12T06:03:56Z'))
    expect(nada.openedAt).toBe(Date.parse('2026-12-12T06:03:50Z'))
    // The backup it should have had — the one 33 minutes before the restart.
    expect(nada.lastBackupAt).toBe(Date.parse('2026-12-12T05:30:48Z'))
    expect(nada.repointLine).toContain('re-pointing')
  })

  test('reports nothing for an open that reuses the adopted VM', () => {
    const healthy = [
      '2026-12-12T06:03:56Z metal-agent[1]: [pool] adopted 1 live microVM(s) across restart: abc123',
      '2026-12-12T06:03:58Z metal-agent[1]: [pool] opened abc123 mode=assigned reused=true total=9ms',
    ].join('\n')
    expect(findDuplicateOpens(parseLog(healthy))).toEqual([])
  })

  test('ignores a cold boot for a key that was not in the adopt list', () => {
    const other = [
      '2026-12-12T06:03:56Z metal-agent[1]: [pool] adopted 1 live microVM(s) across restart: abc123',
      '2026-12-12T06:04:30Z metal-agent[1]: [pool] opened zzz999 mode=assigned stale=no_snapshot total=20000ms',
    ].join('\n')
    expect(findDuplicateOpens(parseLog(other))).toEqual([])
  })

  test('only counts an overlap inside the window', () => {
    const late = [
      '2026-12-12T06:03:56Z metal-agent[1]: [pool] adopted 1 live microVM(s) across restart: abc123',
      '2026-12-12T09:30:00Z metal-agent[1]: [pool] opened abc123 mode=assigned stale=member_data total=20000ms',
    ].join('\n')
    expect(findDuplicateOpens(parseLog(late), 10 * 60_000)).toEqual([])
    expect(findDuplicateOpens(parseLog(late), 4 * 60 * 60_000).length).toBe(1)
  })

  test('finds path-2 keys: a refused retire whose snapshot was then evicted (SHO-720 section E)', () => {
    const log = [
      '2026-12-12T06:23:45Z dal-2 metal-agent[1]: [pool] retiring e058f60b aborted ({"step":"data","ok":false,"detail":"data_untrusted"}) — suspending instead',
      '2026-12-12T06:25:15Z dal-2 metal-agent[1]: [pool] local snapshot for e058f60b is stale (rootfs sz1-mt2 != sz9-mt9) — evicting and cold-booting for fresh guest code',
      // A key whose work DID reach durable storage between the two lines is safe.
      '2026-12-12T07:00:00Z dal-1 metal-agent[1]: [pool] retiring be7448b6 aborted ({"step":"source","ok":false}) — suspending instead',
      '2026-12-12T07:01:00Z dal-1 metal-agent[1]: [pool] saved source backup for be7448b6 (1200 bytes)',
      '2026-12-12T07:02:00Z dal-1 metal-agent[1]: [pool] local snapshot for be7448b6 is stale (rootfs sz1-mt2 != sz9-mt9) — evicting and cold-booting for fresh guest code',
    ].join('\n')

    const found = findEvictedUndurableSnapshots(parseLog(log))

    expect(found.map((f) => f.key)).toEqual(['e058f60b'])
    expect(found[0].suspendedAt).toBe(Date.parse('2026-12-12T06:23:45Z'))
    expect(found[0].evictedAt).toBe(Date.parse('2026-12-12T06:25:15Z'))
  })

  test('reads journald` short-iso lines', () => {
    const journal = [
      '2026-12-12T06:03:56+0000 dal-2 metal-agent[42]: [pool] adopted 1 live microVM(s) across restart: abc123',
      '2026-12-12T06:04:10+0000 dal-2 metal-agent[42]: [pool] opened abc123 mode=assigned stale=no_snapshot total=1ms',
    ].join('\n')
    const found = findDuplicateOpens(parseLog(journal))
    expect(found.length).toBe(1)
    expect(found[0].openedAt).toBe(Date.parse('2026-12-12T06:04:10Z'))
  })
})
