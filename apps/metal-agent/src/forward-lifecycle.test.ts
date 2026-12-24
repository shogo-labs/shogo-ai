// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-699 — a free must never race a re-assign.
 *
 * The incident's host state: a project was reported idle-suspended while its VM
 * was still assigned and running, and it had no port-forward entry. That is
 * exactly what an unconditional `fwd.remove(id)` after a reap pass produces when
 * a `/resume` re-binds the VM in between: the resume installs a fresh forward
 * and the stop path deletes it.
 */

import { describe, test, expect } from 'bun:test'
import { settleForward, settleForwards, type ForwardSettlement } from './forward-lifecycle'

interface FakePool {
  assigned: Map<string, string>
  getAssigned(projectId: string): { handle: { guestIp: string } } | undefined
}

function fakePool(assigned: Record<string, string> = {}): FakePool {
  const map = new Map(Object.entries(assigned))
  return {
    assigned: map,
    getAssigned(projectId: string) {
      const guestIp = map.get(projectId)
      return guestIp ? { handle: { guestIp } } : undefined
    },
  }
}

function fakeForwards() {
  const installed = new Map<string, string>()
  const removed: string[] = []
  const log: string[] = []
  const fwd: ForwardSettlement = {
    async ensure(projectId, guestIp) {
      installed.set(projectId, guestIp)
      return `http://host:20009`
    },
    remove(projectId) {
      removed.push(projectId)
      installed.delete(projectId)
      return undefined as any
    },
  }
  return { fwd, installed, removed, log }
}

describe('settleForward', () => {
  test('a stopped VM loses its forward', async () => {
    const fwd = fakeForwards()
    const r = await settleForward(fwd.fwd, fakePool(), 'proj-a')
    expect(r.kept).toBe(false)
    expect(fwd.removed).toEqual(['proj-a'])
  })

  test('a re-assigned VM keeps its forward (the 047 state)', async () => {
    const fwd = fakeForwards()
    // The reap pass reported it suspended, but the resume re-bound it first.
    const pool = fakePool({ 'proj-a': '172.16.1.2' })
    const r = await settleForward(fwd.fwd, pool, 'proj-a')
    expect(r.kept).toBe(true)
    expect(fwd.removed).toEqual([])
    expect(fwd.installed.get('proj-a')).toBe('172.16.1.2')
  })

  test('a re-assigned VM whose forward was already deleted gets it back', async () => {
    const fwd = fakeForwards()
    const pool = fakePool({ 'proj-a': '172.16.1.2' })
    await settleForward(fwd.fwd, pool, 'proj-a')
    expect(fwd.installed.get('proj-a')).toBe('172.16.1.2')
    expect(fwd.removed).toEqual([])
  })

  test('a batch settles each id from the pool, not from what the pass reported', async () => {
    const fwd = fakeForwards()
    // `pass` reported both suspended; only proj-b is really gone.
    const pool = fakePool({ 'proj-a': '172.16.255.226' })
    const kept = await settleForwards(fwd.fwd, pool, ['proj-a', 'proj-b'])
    expect(kept).toEqual(['proj-a'])
    expect(fwd.removed).toEqual(['proj-b'])
  })

  test('a failed re-ensure is logged, never thrown, and still keeps the VM listed', async () => {
    const pool = fakePool({ 'proj-a': '172.16.1.2' })
    const messages: string[] = []
    const fwd: ForwardSettlement = {
      async ensure() {
        throw new Error('iptables: Resource temporarily unavailable')
      },
      remove() {},
    }
    const r = await settleForward(fwd, pool, 'proj-a', (m) => messages.push(m))
    expect(r.kept).toBe(true)
    expect(messages.join(' ')).toContain('could not keep the forward')
  })
})
