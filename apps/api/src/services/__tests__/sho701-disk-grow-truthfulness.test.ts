// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `applyDiskSize` — a grow is only a success when the runtime says it grew.
 *
 * The bug (SHO-701): the size column was written, the host reported nothing
 * useful, and Settings showed a plain success while the guest stayed at the old
 * size — and the next suspend then had no drive to snapshot. The three answers
 * a caller must be able to tell apart are:
 *
 *   - the runtime grew (no `growError`, no `pending`);
 *   - the runtime is not live, so the saved size applies on the next open
 *     (`pending: 'next_open'`);
 *   - the grow failed, with the guest's own reason (`growError`).
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { ResizeOutcome } from '../../lib/substrate/types'

const updates: Array<{ model: 'project' | 'workspace'; data: any }> = []

mock.module('../../lib/prisma', () => ({
  prisma: {
    project: {
      update: async ({ data }: any) => {
        updates.push({ model: 'project', data })
        return {}
      },
    },
    workspace: {
      update: async ({ data }: any) => {
        updates.push({ model: 'workspace', data })
        return {}
      },
    },
  },
}))

let projectOutcomes: ResizeOutcome[] = []
let workspaceOutcomes: ResizeOutcome[] = []
let resizeCalls = 0

mock.module('../../lib/substrate/router', () => ({
  resizeProjectRuntime: async () => {
    resizeCalls++
    return projectOutcomes
  },
  resizeWorkspaceRuntime: async () => {
    resizeCalls++
    return workspaceOutcomes
  },
}))

const { applyDiskSize } = await import('../disk-auto-grow.service')

const opts = { sizeGiB: 40, instanceSize: 'micro' as const, substrate: 'metal' as const }

describe('applyDiskSize reports what actually happened', () => {
  beforeEach(() => {
    updates.length = 0
    resizeCalls = 0
    projectOutcomes = []
    workspaceOutcomes = []
  })

  it('saves the size and reports a real grow as done', async () => {
    projectOutcomes = [{ key: 'p1', disk: { fromMiB: 20 * 1024, toMiB: 40 * 1024 } }]
    expect(await applyDiskSize({ kind: 'project', id: 'p1' }, opts)).toEqual({})
    expect(updates[0]).toMatchObject({ model: 'project', data: { workspaceDiskGiB: 40 } })
  })

  it('passes `pending: next_open` through when nothing was live to grow', async () => {
    // The host said the runtime is placed nowhere: the size is saved and the
    // next open applies it. A bare `{}` here read as "grew" in the UI.
    projectOutcomes = [
      { key: 'p1', pending: 'next_open' },
      { key: 'ws:proj:p1', pending: 'next_open' },
    ]
    expect(await applyDiskSize({ kind: 'project', id: 'p1' }, opts)).toEqual({ pending: 'next_open' })
  })

  it('reports a host that cannot grow drives as a growError, not a success', async () => {
    projectOutcomes = [{ key: 'p1', disk: 'unsupported' }]
    expect(await applyDiskSize({ kind: 'project', id: 'p1' }, opts)).toEqual({
      growError: 'the live runtime did not grow (unsupported)',
    })
  })

  it('carries the host\'s own grow error to the caller', async () => {
    // The missing-drive / guest-did-not-grow errors: the operator needs the
    // reason, and Settings must show it verbatim.
    projectOutcomes = [{ key: 'p1', error: 'workspace drive file missing for fcvm-888 (project p1)' }]
    expect(await applyDiskSize({ kind: 'project', id: 'p1' }, opts)).toEqual({
      growError: 'workspace drive file missing for fcvm-888 (project p1)',
    })
  })

  it('does the same for a workspace runtime drive', async () => {
    workspaceOutcomes = [{ key: 'ws:w1', pending: 'next_open' }]
    expect(await applyDiskSize({ kind: 'workspace', id: 'w1' }, opts)).toEqual({ pending: 'next_open' })

    workspaceOutcomes = [{ key: 'ws:w1', error: 'the guest did not grow' }]
    expect(await applyDiskSize({ kind: 'workspace', id: 'w1' }, opts)).toEqual({
      growError: 'the guest did not grow',
    })
  })

  it('never touches a runtime on a non-metal substrate', async () => {
    expect(
      await applyDiskSize({ kind: 'project', id: 'p1' }, { ...opts, substrate: 'knative' as const }),
    ).toEqual({})
    expect(resizeCalls).toBe(0)
  })
})
