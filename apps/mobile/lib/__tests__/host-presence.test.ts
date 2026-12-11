// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 §B — the presence a hosted workspace learns from `request-connect`,
 * and the switcher list built from it.
 *
 * `GET /api/machines` lists only the viewer's own machines, so a teammate's
 * switcher badged every hosted workspace "offline" — `host?.presence ??
 * 'offline'` — even while the machine was up. The tunnel answer is authorised
 * for any member of the workspace the machine hosts, so it is the one source
 * both an owner and a teammate can read.
 *
 *   bun test apps/mobile/lib/__tests__/host-presence.test.ts
 */

// test-clock: format-only — the fixed dates in `formatOfflineSince` are inputs to
// a display formatter and are never compared against the current time.

import { beforeEach, describe, expect, test } from 'bun:test'
import {
  _resetHostPresenceForTests,
  formatOfflineSince,
  hostPresenceFor,
  hostPresenceSnapshot,
  hostReportFromAnswer,
  mergeHostPresence,
  recordHostPresence,
  subscribeHostPresence,
  type HostPresenceReport,
} from '../host-presence'
import type { WorkspaceHostInfo } from '../workspace-entries'

const REPORT: HostPresenceReport = {
  instanceId: 'inst-drpathak',
  name: 'DrPathak',
  presence: 'offline',
  lastSeenAt: '2026-12-03T00:37:00.000Z',
  isOwner: false,
}

beforeEach(() => {
  _resetHostPresenceForTests()
})

describe('hostReportFromAnswer', () => {
  test('reads the host block request-connect answers with', () => {
    const report = hostReportFromAnswer(
      {
        ok: true,
        status: 'offline',
        host: {
          instanceId: 'inst-drpathak',
          name: 'DrPathak',
          presence: 'offline',
          lastSeenAt: '2026-12-03T00:37:00.000Z',
          isOwner: true,
        },
      },
      'inst-drpathak',
    )

    expect(report).toEqual({
      instanceId: 'inst-drpathak',
      name: 'DrPathak',
      presence: 'offline',
      lastSeenAt: '2026-12-03T00:37:00.000Z',
      isOwner: true,
    })
  })

  test('an answer from a server that does not report a host is ignored', () => {
    expect(hostReportFromAnswer({ ok: true, status: 'requested' }, 'inst-1')).toBeNull()
    expect(hostReportFromAnswer(null, 'inst-1')).toBeNull()
    expect(hostReportFromAnswer({ host: { presence: 'away' } }, 'inst-1')).toBeNull()
  })

  test('a machine with no name still reports its presence', () => {
    expect(hostReportFromAnswer({ host: { presence: 'heartbeat' } }, 'inst-1')).toEqual({
      instanceId: 'inst-1',
      name: null,
      presence: 'heartbeat',
      lastSeenAt: null,
      isOwner: false,
    })
  })
})

describe('the presence store', () => {
  test('a reader gets the latest answer for its instance', () => {
    recordHostPresence(REPORT)

    expect(hostPresenceFor('inst-drpathak')).toEqual(REPORT)
    expect(hostPresenceFor('inst-other')).toBeNull()
  })

  test('a repeated answer keeps the same object, so a poll does not re-render', () => {
    recordHostPresence(REPORT)
    const first = hostPresenceFor('inst-drpathak')

    recordHostPresence({ ...REPORT })

    expect(hostPresenceFor('inst-drpathak')).toBe(first as HostPresenceReport)
  })

  test('a changed answer notifies subscribers and moves the snapshot', () => {
    recordHostPresence(REPORT)
    const before = hostPresenceSnapshot()
    let notified = 0
    const unsubscribe = subscribeHostPresence(() => {
      notified += 1
    })

    recordHostPresence({ ...REPORT, presence: 'online' })

    expect(notified).toBe(1)
    expect(hostPresenceSnapshot()).not.toBe(before)
    expect(hostPresenceSnapshot()[0].presence).toBe('online')
    unsubscribe()
    recordHostPresence({ ...REPORT, presence: 'heartbeat' })
    expect(notified).toBe(1)
  })
})

describe('mergeHostPresence', () => {
  const owned: WorkspaceHostInfo[] = [
    { instanceId: 'inst-mine', hostname: 'My Mac', presence: 'online', lastSeenAt: null },
  ]

  test('a teammate sees a machine it does not own, which /machines never lists', () => {
    const merged = mergeHostPresence([], [REPORT])

    expect(merged).toEqual([
      {
        instanceId: 'inst-drpathak',
        hostname: 'DrPathak',
        presence: 'offline',
        lastSeenAt: '2026-12-03T00:37:00.000Z',
      },
    ])
  })

  test('the owner\'s own /machines rows win: they poll every 30 s and cover more', () => {
    const merged = mergeHostPresence(owned, [
      { ...REPORT, instanceId: 'inst-mine', name: 'Stale Name', presence: 'offline' },
      REPORT,
    ])

    expect(merged[0]).toEqual(owned[0])
    expect(merged).toHaveLength(2)
  })

  test('no tunnel answers leaves the list untouched', () => {
    expect(mergeHostPresence(owned, [])).toBe(owned)
  })
})

describe('formatOfflineSince', () => {
  test('reads as a local day, month and time', () => {
    const at = new Date(2026, 11, 3, 0, 37)
    expect(formatOfflineSince(at.toISOString())).toBe('3 Dec, 00:37')
  })

  test('pads a single-digit time and drops a machine with no heartbeat', () => {
    expect(formatOfflineSince(new Date(2026, 0, 9, 9, 5).toISOString())).toBe('9 Jan, 09:05')
    expect(formatOfflineSince(null)).toBeNull()
    expect(formatOfflineSince('not-a-date')).toBeNull()
  })
})
