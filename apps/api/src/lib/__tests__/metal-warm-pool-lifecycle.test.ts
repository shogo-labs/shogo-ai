// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * MetalWarmPoolController lifecycle parity — the control-plane side of the new
 * node-agent /status, /stop, /destroy routes (metal analogs of Knative
 * getStatus / scale-to-zero / deleteProject). Verifies the controller resolves
 * the project's placement to the right host and issues the right calls.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { MetalWarmPoolController } from '../metal-warm-pool-controller'
import { MetalPlacementRegistry, _setMetalPlacementRegistry } from '../metal-placement-registry'

const REG = {
  hostId: 'dal-1',
  meshIp: '10.8.0.2',
  agentPort: 9900,
  region: 'us',
  arch: 'x64',
  capacity: { poolSize: 4, memMiB: 2048, vcpus: 2 },
  load: { available: 1, assigned: 0, suspended: 0 },
}

const fakeEnv = () => async () => ({ PROJECT_ID: 'p' })

/** Records every node-agent call and answers per-path. */
function recordingFetch() {
  const calls: Array<{ path: string; body: any }> = []
  const impl = (async (url: string, init: any) => {
    const path = new URL(url).pathname
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ path, body })
    if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
    if (path === '/status')
      return new Response(JSON.stringify({ exists: true, ready: true, replicas: 1, url: 'http://10.8.0.2:8080' }), { status: 200 })
    if (path === '/vms')
      return new Response(
        JSON.stringify({ assigned: [{ projectId: 'p1', url: 'http://10.8.0.2:8080' }], suspended: [{ projectId: 'p2' }] }),
        { status: 200 },
      )
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as any
  return { impl, calls }
}

describe('MetalWarmPoolController lifecycle', () => {
  beforeEach(() => {
    _setMetalPlacementRegistry(new MetalPlacementRegistry(() => null))
  })
  afterEach(() => {
    _setMetalPlacementRegistry(null)
  })

  it('getProjectStatus queries the placed host and maps the response', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1') // establishes stickiness/placement

    const status = await c.getProjectStatus('p1')
    expect(status).toEqual({ exists: true, ready: true, replicas: 1, url: 'http://10.8.0.2:8080' })
    expect(calls.some((x) => x.path === '/status' && x.body.projectId === 'p1')).toBe(true)
  })

  it('getProjectStatus reports absent for an unplaced project', async () => {
    const { impl } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    const status = await c.getProjectStatus('never-opened')
    expect(status).toEqual({ exists: false, ready: false, replicas: 0 })
  })

  it('getRuntimeHostStatus returns the host, region and rootfs/activity fields', async () => {
    const body = { exists: true, ready: true, replicas: 1, state: 'assigned', rootfsFresh: false, assignedAt: 5, lastRealActivityAt: 7, realIdleMs: 900, activeStreams: 0 }
    const impl = (async (url: string) => {
      const path = new URL(url).pathname
      if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
      return new Response(JSON.stringify(body), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost({ ...REG, rootfsSha: 'abc' })
    await c.getMetalProjectUrl('ws:proj:p1')

    expect(await c.getRuntimeHostStatus('ws:proj:p1')).toEqual({
      hostId: 'dal-1',
      region: 'us',
      state: 'assigned',
      rootfsFresh: false,
      assignedAt: 5,
      lastRealActivityAt: 7,
      realIdleMs: 900,
      activeStreams: 0,
    })
    expect(await c.getRuntimeHostStatus('ws:proj:never-opened')).toBeNull()
    expect((await c.getFleetStatus()).hosts[0].rootfsSha).toBe('abc')
  })

  it('stopProject POSTs /stop to the placed host', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')

    await c.stopProject('p1')
    expect(calls.some((x) => x.path === '/stop' && x.body.projectId === 'p1')).toBe(true)
  })

  it('stopProject is a no-op when the project is not placed', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    const res = await c.stopProject('never-opened')
    expect(calls.some((x) => x.path === '/stop')).toBe(false)
    expect(res).toEqual({ suspended: false, busy: false })
  })

  it('stopProject reports suspended:true when the agent confirms it', async () => {
    const impl = (async (url: string) => {
      const path = new URL(url).pathname
      if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
      if (path === '/stop') return new Response(JSON.stringify({ ok: true, suspended: true, memBytes: 123 }), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')
    expect(await c.stopProject('p1')).toEqual({ suspended: true, busy: false, memBytes: 123 })
  })

  it('stopProject returns once /status shows the runtime suspended, without waiting for the durable upload', async () => {
    process.env.METAL_STOP_CONFIRM_POLL_MS = '5'
    let statusCalls = 0
    const impl = (async (url: string) => {
      const path = new URL(url).pathname
      if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
      if (path === '/stop') return new Promise<Response>(() => {})
      if (path === '/status') {
        const state = ++statusCalls < 3 ? 'assigned' : 'suspended'
        return new Response(JSON.stringify({ exists: true, ready: state === 'assigned', state }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any
    try {
      const c = new MetalWarmPoolController(fakeEnv(), impl)
      c.registerHost(REG)
      await c.getMetalProjectUrl('p1')
      expect(await c.stopProject('p1')).toEqual({ suspended: true, busy: false })
      expect(statusCalls).toBe(3)
    } finally {
      delete process.env.METAL_STOP_CONFIRM_POLL_MS
    }
  })

  it('stopProject reports busy (not suspended) when the agent refuses an active-message project', async () => {
    const impl = (async (url: string) => {
      const path = new URL(url).pathname
      if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
      if (path === '/stop') return new Response(JSON.stringify({ ok: true, busy: true, suspended: false }), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')
    expect(await c.stopProject('p1')).toEqual({ suspended: false, busy: true })
  })

  it('resizeProject POSTs /resize with alwaysOn=true for a paid (minScale≥1) tier', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')

    await c.resizeProject('p1', { minScale: 1 })
    const resize = calls.find((x) => x.path === '/resize' && x.body.projectId === 'p1')
    expect(resize).toBeDefined()
    expect(resize!.body.alwaysOn).toBe(true)
  })

  it('resizeProject sends alwaysOn=false for a free (minScale 0) tier', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')

    await c.resizeProject('p1', { minScale: 0 })
    const resize = calls.find((x) => x.path === '/resize' && x.body.projectId === 'p1')
    expect(resize!.body.alwaysOn).toBe(false)
  })

  it('resizeProject is a no-op when the project is not placed', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.resizeProject('never-opened', { minScale: 1 })
    expect(calls.some((x) => x.path === '/resize')).toBe(false)
  })

  it('an unplaced runtime answers `pending: next_open`, not a bare key', async () => {
    // A bare `{ key }` is indistinguishable from "grew". The size is only SAVED
    // when the runtime is live nowhere, and the caller has to be able to say so
    // (SHO-701).
    const { impl } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)

    const project = await c.resizeProject('never-opened', { minScale: 1, disk: '40Gi' })
    expect(project.length).toBeGreaterThan(0)
    expect(project.every((o) => o.pending === 'next_open')).toBe(true)

    const workspace = await c.resizeWorkspaceRuntime('w-never-opened', { disk: '40Gi' })
    expect(workspace).toEqual([{ key: expect.any(String), pending: 'next_open' }])
  })

  it('surfaces the host\'s drive grow error as the outcome error', async () => {
    // The host answers `applied.diskError` when the guest did not grow or its
    // drive file was missing. That reason must reach applyDiskSize (and so
    // Settings), not be flattened into 'unsupported' (SHO-701).
    const impl = (async (url: string) => {
      const path = new URL(url).pathname
      if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
      if (path === '/resize')
        return new Response(
          JSON.stringify({
            ok: true,
            applied: {
              alwaysOn: false,
              disk: 'unchanged',
              diskError: 'workspace drive for fcvm-888 is 40960MiB on the host but the guest is still 20480MiB',
            },
          }),
          { status: 200 },
        )
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')

    const outcomes = await c.resizeProject('p1', { minScale: 0, disk: '40Gi' })
    const live = outcomes.find((o) => o.error)
    expect(live?.error).toContain('the guest is still 20480MiB')
  })

  it('destroyProject fans out /destroy to every live host and clears stickiness', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    c.registerHost({ ...REG, hostId: 'dal-2', meshIp: '10.8.0.3' })
    await c.getMetalProjectUrl('p1')

    await c.destroyProject('p1')
    const destroyCalls = calls.filter((x) => x.path === '/destroy' && x.body.projectId === 'p1')
    expect(destroyCalls.length).toBe(2) // both hosts
    // Stickiness cleared → status for a now-unplaced project reports absent.
    const status = await c.getProjectStatus('p1')
    expect(status.exists).toBe(false)
  })

  it('destroyProject still reaches a transiently-stale owner (delete racing a missed heartbeat)', async () => {
    // Regression for a staging leak: the owning box missed a heartbeat right as
    // its project was deleted, so it fell out of the live TTL window and the
    // teardown fanned out to zero hosts — the snapshot leaked. The owner must
    // still be targeted from its last-known placement.
    const { impl, calls } = recordingFetch()
    let clock = 1_000_000
    const c = new MetalWarmPoolController(fakeEnv(), impl, () => clock)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1') // places p1 on dal-1

    clock += 120_000 // > HOST_TTL_MS (90s): dal-1 is now outside the live window

    await c.destroyProject('p1')
    const destroyCalls = calls.filter((x) => x.path === '/destroy' && x.body.projectId === 'p1')
    expect(destroyCalls.length).toBe(1) // reached the stale owner, not zero hosts
  })

  it('reports a host that refused the destroy instead of swallowing it (SHO-743)', async () => {
    const calls: Array<{ path: string; body: any }> = []
    const impl = (async (url: string, init: any) => {
      const path = new URL(url).pathname
      calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined })
      if (path === '/assign') return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
      if (path === '/destroy') {
        return new Response(JSON.stringify({ ok: false, error: 'fc process stuck' }), { status: 500 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)

    const report = await c.destroyProject('p1')
    expect(report.key).toBe('p1')
    expect(report.hosts).toEqual(['dal-1'])
    expect(report.failures).toEqual([{ hostId: 'dal-1', error: 'fc process stuck' }])
    // It still clears routing: the key is not placed any more, and the reaper
    // retries with the hosts it saw.
    expect(await c.getProjectStatus('p1')).toMatchObject({ exists: false })
  })

  it('a destroy that every host confirms reports no failures', async () => {
    const { impl } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    expect(await c.destroyProject('p1')).toMatchObject({ key: 'p1', failures: [] })
  })

  it('reaches a host the caller names even when the key is not placed (SHO-743)', async () => {
    // A workspace delete clears placement with the row, so a reap has no
    // placement to resolve — the audit's own sighting is the way to the host.
    const { impl, calls } = recordingFetch()
    let clock = 1_000_000
    const c = new MetalWarmPoolController(fakeEnv(), impl, () => clock)
    c.registerHost(REG)
    clock += 120_000 // dal-1 is outside the live TTL window now

    const report = await c.destroyProject('ws:11111111-1111-4111-8111-111111111111', { hosts: ['dal-1'] })
    expect(report.hosts).toEqual(['dal-1'])
    expect(
      calls.filter((x) => x.path === '/destroy' && x.body.projectId === 'ws:11111111-1111-4111-8111-111111111111'),
    ).toHaveLength(1)
  })

  it('destroyWorkspace tears down the published VM of every project and the session runtime', async () => {
    const { impl, calls } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)
    const ws = '11111111-1111-4111-8111-111111111111'
    const p1 = '22222222-2222-4222-8222-222222222222'
    const p2 = '33333333-3333-4333-8333-333333333333'

    const report = await c.destroyWorkspace(ws, [p1, p2])
    expect(report.keys).toEqual([`published:${p1}`, `published:${p2}`, `ws:${ws}`])
    expect(report.failures).toEqual([])
    const destroyed = calls.filter((x) => x.path === '/destroy').map((x) => x.body.projectId)
    expect(destroyed.sort()).toEqual([`published:${p1}`, `published:${p2}`, `ws:${ws}`].sort())
  })

  it('listProjects aggregates assigned + suspended across hosts', async () => {
    const { impl } = recordingFetch()
    const c = new MetalWarmPoolController(fakeEnv(), impl)
    c.registerHost(REG)

    const all = await c.listProjects()
    const byId = Object.fromEntries(all.map((p) => [p.projectId, p]))
    expect(byId.p1).toMatchObject({ ready: true, host: 'dal-1', region: 'us' })
    expect(byId.p2).toMatchObject({ ready: false, host: 'dal-1' })
  })
})
