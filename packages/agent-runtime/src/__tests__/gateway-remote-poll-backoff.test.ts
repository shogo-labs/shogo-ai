// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Remote-task polling backs off while the same tasks stay running (PERF-24).
 *
 * An idle session polls tasks mirrored from another project's runtime so their
 * results can be injected. That poll was a flat 10 s with no back-off, and each
 * tick is one call into the other runtime: 30,855 s a day in production, with a
 * single target at 10,824 s. A remote task that has run a quarter of an hour is
 * not about to finish, so the interval stretches — and a change in the set of
 * running tasks pulls it back to 10 s, because that is when something happened.
 */

import { describe, expect, test } from 'bun:test'
import { REMOTE_TASK_POLL_BACKOFF, remoteTaskPollInterval } from '../gateway'
import { TaskRegistry } from '../task-registry'

describe('remote task poll interval', () => {
  test('10 s at first, 30 s after two minutes, 60 s after fifteen', () => {
    expect(remoteTaskPollInterval(0)).toBe(10_000)
    expect(remoteTaskPollInterval(2 * 60_000 - 1)).toBe(10_000)
    expect(remoteTaskPollInterval(2 * 60_000)).toBe(30_000)
    expect(remoteTaskPollInterval(15 * 60_000 - 1)).toBe(30_000)
    expect(remoteTaskPollInterval(15 * 60_000)).toBe(60_000)
    expect(remoteTaskPollInterval(6 * 60 * 60_000)).toBe(60_000)
  })

  test('the interval never shrinks as a task runs longer', () => {
    let previous = 0
    for (let ms = 0; ms <= 4 * 60 * 60_000; ms += 60_000) {
      const interval = remoteTaskPollInterval(ms)
      expect(interval).toBeGreaterThanOrEqual(previous)
      previous = interval
    }
    // The table stays ordered longest-first, which is what the lookup assumes.
    expect(REMOTE_TASK_POLL_BACKOFF.map((s) => s.afterMs)).toEqual(
      [...REMOTE_TASK_POLL_BACKOFF.map((s) => s.afterMs)].sort((a, b) => b - a),
    )
  })

  test('a slower base interval is never sped up', () => {
    expect(remoteTaskPollInterval(0, 45_000)).toBe(45_000)
    expect(remoteTaskPollInterval(15 * 60_000, 45_000)).toBe(60_000)
  })
})

describe('runningRemoteKey', () => {
  const client = { get: async () => null } as never

  function registryWith(ids: Array<{ id: string; dormant?: boolean; apiTracked?: boolean }>) {
    const reg = new TaskRegistry({ retentionMs: 10_000, unreadRetentionMs: 10_000 })
    for (const { id, dormant } of ids) {
      reg.registerRemote({ id, source: 'subagent' as never, title: id, dormant, client })
    }
    return reg
  }

  test('names exactly the running remote tasks, in a stable order', () => {
    const a = registryWith([{ id: 'b' }, { id: 'a' }])
    const b = registryWith([{ id: 'a' }, { id: 'b' }])
    expect(a.runningRemoteKey()).toBe(b.runningRemoteKey())
    expect(a.runningRemoteKey()).toBe('a\u0000b')
  })

  test('changes when a task finishes, which is what resets the back-off', async () => {
    let state: { status: string; result?: { summary: string } } | null = null
    const reg = new TaskRegistry({ retentionMs: 10_000, unreadRetentionMs: 10_000 })
    const client = { get: async (id: string) => (id === 'a' ? state : null) } as never
    reg.registerRemote({ id: 'a', source: 'subagent' as never, title: 'a', client })
    reg.registerRemote({ id: 'b', source: 'subagent' as never, title: 'b', client })
    const before = reg.runningRemoteKey()

    state = { status: 'completed', result: { summary: 'done' } }
    await reg.refreshWhere(() => true)

    expect(reg.runningRemoteKey()).not.toBe(before)
    expect(reg.runningRemoteKey()).toBe('b')
  })

  test('changes when a new remote task is registered', () => {
    const reg = registryWith([{ id: 'a' }])
    const before = reg.runningRemoteKey()
    reg.registerRemote({ id: 'c', source: 'subagent' as never, title: 'c', client })
    expect(reg.runningRemoteKey()).not.toBe(before)
  })

  test('a dormant task is not being polled and does not hold the back-off up', () => {
    const reg = registryWith([{ id: 'a' }, { id: 'z', dormant: true }])
    expect(reg.runningRemoteKey()).toBe('a')
  })

  test('an empty registry is the empty key', () => {
    expect(registryWith([]).runningRemoteKey()).toBe('')
  })
})
