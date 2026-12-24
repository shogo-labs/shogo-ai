// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { metalRoutes } from '../routes/metal'
import { _setMetalWarmPoolController, getMetalWarmPoolController, MetalWarmPoolController } from '../lib/metal-warm-pool-controller'

const app = metalRoutes()

function req(path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  return app.request(path, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
}

const REG = {
  hostId: 'ash-1',
  meshIp: '10.8.0.2',
  agentPort: 9900,
  region: 'us',
  arch: 'x64',
  capacity: { poolSize: 4, memMiB: 2048, vcpus: 2 },
  load: { available: 1, assigned: 0, suspended: 0 },
}

describe('metalRoutes', () => {
  const orig = process.env.METAL_REGISTER_TOKEN
  beforeEach(() => {
    process.env.METAL_REGISTER_TOKEN = 'secret-tok'
    _setMetalWarmPoolController(new MetalWarmPoolController(async () => ({}), (async () => new Response()) as any))
  })
  afterEach(() => {
    if (orig === undefined) delete process.env.METAL_REGISTER_TOKEN
    else process.env.METAL_REGISTER_TOKEN = orig
    _setMetalWarmPoolController(null)
  })

  it('rejects register without a bearer token', async () => {
    const res = await req('/register', { method: 'POST', body: REG })
    expect(res.status).toBe(401)
  })

  it('rejects register with a wrong token', async () => {
    const res = await req('/register', { method: 'POST', body: REG, token: 'nope' })
    expect(res.status).toBe(401)
  })

  it('400s when required fields are missing', async () => {
    const res = await req('/register', { method: 'POST', body: { hostId: 'x' }, token: 'secret-tok' })
    expect(res.status).toBe(400)
  })

  it('registers a host and reflects it in status', async () => {
    const reg = await req('/register', { method: 'POST', body: REG, token: 'secret-tok' })
    expect(reg.status).toBe(200)
    // The heartbeat response also carries the pull-based-deploy `desired`
    // version pointer (null when the control plane can't resolve one in-test).
    const regBody = (await reg.json()) as any
    expect(regBody.ok).toBe(true)
    expect(regBody).toHaveProperty('desired')

    const status = await req('/status', { token: 'secret-tok' })
    expect(status.status).toBe(200)
    const body = (await status.json()) as any
    expect(body.ok).toBe(true)
    expect(body.hosts.total).toBe(1)
    expect(body.hosts.live).toBe(1)
    expect(body.hosts.detail[0].hostId).toBe('ash-1')
  })

  it('returns the idle-suspend directive for the host region', async () => {
    const quiet = (await (await req('/register', { method: 'POST', body: REG, token: 'secret-tok' })).json()) as any
    expect(quiet.idleSuspend).toMatchObject({ tier: 'relaxed', fleetUtilPct: 0 })
    expect(quiet.idleSuspend.idleMs).toBeGreaterThan(0)

    const busy = { ...REG, load: { ...REG.load, assigned: 1000 } }
    const hot = (await (await req('/register', { method: 'POST', body: busy, token: 'secret-tok' })).json()) as any
    expect(hot.idleSuspend.tier).toBe('aggressive')
    expect(hot.idleSuspend.idleMs).toBeLessThan(quiet.idleSuspend.idleMs)
  })

  it('fails closed when no token is configured', async () => {
    delete process.env.METAL_REGISTER_TOKEN
    const res = await req('/register', { method: 'POST', body: REG, token: 'anything' })
    expect(res.status).toBe(401)
  })

  it('ingests the per-class liveness decomposition + fcProcs from the heartbeat', async () => {
    const body = {
      ...REG,
      load: { available: 2, assigned: 5, suspended: 3, fcProcs: 7, liveness: { appActive: 2, agentActive: 1, idleTail: 2 } },
    }
    const reg = await req('/register', { method: 'POST', body, token: 'secret-tok' })
    expect(reg.status).toBe(200)

    const status = await req('/status', { token: 'secret-tok' })
    const detail = ((await status.json()) as any).hosts.detail[0]
    expect(detail.load.fcProcs).toBe(7)
    expect(detail.load.liveness).toEqual({ appActive: 2, agentActive: 1, idleTail: 2 })
  })

  it('leaves liveness undefined for an older agent that omits it', async () => {
    const reg = await req('/register', { method: 'POST', body: REG, token: 'secret-tok' })
    expect(reg.status).toBe(200)
    const status = await req('/status', { token: 'secret-tok' })
    const detail = ((await status.json()) as any).hosts.detail[0]
    expect(detail.load.liveness).toBeUndefined()
  })

  // The gauge half of the node-agent snapshot was dropped here while the counter
  // half went through, so `metal.host.gauge` (and with it `metal_cache_local_bytes`
  // and the durability gauges) had never been received at all. A gauge is state,
  // not a total, so it cannot be reconstructed from `metrics`.
  it('ingests the node-agent gauges so metal.host.gauge has data', async () => {
    const gauges = { metal_cache_local_bytes: 4_242_000_000, metal_data_snapshot_failed_vms: 2 }
    const reg = await req('/register', { method: 'POST', body: { ...REG, gauges }, token: 'secret-tok' })
    expect(reg.status).toBe(200)
    expect(getMetalWarmPoolController().liveHosts()[0].gauges).toEqual(gauges)
  })

  it('leaves gauges undefined for an older agent that omits them', async () => {
    await req('/register', { method: 'POST', body: REG, token: 'secret-tok' })
    expect(getMetalWarmPoolController().liveHosts()[0].gauges).toBeUndefined()
  })

  // A misprovisioned box (no METAL_HOST_ID, or a copy of another host's env)
  // registers with an id that is already taken. Merging it would rewrite a live
  // host's load/disk on every heartbeat, so the incumbent wins — but the second
  // agent must still get its 200 and its directives, or a duplicate id would also
  // mean a dead host.
  it('keeps the incumbent and warns when the same hostId registers from another meshIp', async () => {
    const disk = { totalBytes: 4000, freeBytes: 960, usedPct: 76, cacheBytes: 0, localCount: 7 }
    await req('/register', { method: 'POST', body: { ...REG, disk }, token: 'secret-tok' })

    const clash = await req('/register', {
      method: 'POST',
      body: { ...REG, meshIp: '10.8.0.9', disk: { ...disk, freeBytes: 3520, usedPct: 12 } },
      token: 'secret-tok',
    })
    expect(clash.status).toBe(200)
    const body = (await clash.json()) as any
    expect(body.ok).toBe(true)
    expect(body.warning).toBe('host_id_collision')
    expect(body.hostId).toBe('ash-1')
    expect(body).toHaveProperty('idleSuspend')

    const detail = ((await (await req('/status', { token: 'secret-tok' })).json()) as any).hosts.detail[0]
    expect(detail.meshIp).toBe('10.8.0.2')
    expect(detail.disk.usedPct).toBe(76)
  })

  // This route rebuilds `load` field by field, so a field the agent sends but
  // nobody copies here is dropped in silence — which is what happened to `taps`
  // and would have shipped a permanently empty tap_used_pct gauge, the one
  // leading indicator for a host exhausting its VM address space.
  it('ingests tap occupancy from the heartbeat, and leaves it undefined for an older agent', async () => {
    const body = { ...REG, load: { available: 1, assigned: 2, suspended: 0, taps: { inUse: 119, capacity: 16384 } } }
    expect((await req('/register', { method: 'POST', body, token: 'secret-tok' })).status).toBe(200)

    const status = await req('/status', { token: 'secret-tok' })
    expect(((await status.json()) as any).hosts.detail[0].load.taps).toEqual({ inUse: 119, capacity: 16384 })

    await req('/register', { method: 'POST', body: REG, token: 'secret-tok' })
    const after = await req('/status', { token: 'secret-tok' })
    expect(((await after.json()) as any).hosts.detail[0].load.taps).toBeUndefined()
  })
})

describe('metalRoutes switch-over', () => {
  const orig = process.env.METAL_REGISTER_TOKEN
  let store: InstanceType<typeof import('../lib/metal-rewarm').MemoryRewarmStore>
  beforeEach(async () => {
    process.env.METAL_REGISTER_TOKEN = 'secret-tok'
    _setMetalWarmPoolController(new MetalWarmPoolController(async () => ({}), (async () => new Response()) as any))
    const { MemoryRewarmStore, _setRewarmStore } = await import('../lib/metal-rewarm')
    store = new MemoryRewarmStore()
    _setRewarmStore(store)
  })
  afterEach(async () => {
    if (orig === undefined) delete process.env.METAL_REGISTER_TOKEN
    else process.env.METAL_REGISTER_TOKEN = orig
    _setMetalWarmPoolController(null)
    ;(await import('../lib/metal-rewarm'))._setRewarmStore(null)
  })

  const staged = (version: string) => ({ version, identities: { standard: `sz1-mt-${version}` }, stagedAt: 1 })

  it('records the staged rootfs and restart flag, and tells a host to activate only its own staged version', async () => {
    const first = (await (
      await req('/register', { method: 'POST', body: { ...REG, stagedRootfs: staged('v2'), restarting: true }, token: 'secret-tok' })
    ).json()) as any
    expect(first.activateRootfs).toBeUndefined()

    const { getMetalWarmPoolController } = await import('../lib/metal-warm-pool-controller')
    const host = (await getMetalWarmPoolController().getFleetStatus()).hosts.find((h) => h.hostId === 'ash-1')!
    expect(host.stagedRootfs).toMatchObject({ version: 'v2', identities: { standard: 'sz1-mt-v2' } })
    expect(host.restarting).toBe(true)

    await store.set('activate:us', 'v2')
    const now = (await (
      await req('/register', { method: 'POST', body: { ...REG, stagedRootfs: staged('v2') }, token: 'secret-tok' })
    ).json()) as any
    expect(now.activateRootfs).toBe('v2')

    const other = (await (
      await req('/register', { method: 'POST', body: { ...REG, stagedRootfs: staged('v3') }, token: 'secret-tok' })
    ).json()) as any
    expect(other.activateRootfs).toBeUndefined()
  })

  it('queues a refresh for a VM retired off a superseded rootfs', async () => {
    const { getRefreshStatus } = await import('../lib/metal-rewarm')
    await req('/placement', { method: 'POST', body: { hostId: 'ash-1', projectId: 'ws:proj:p1', event: 'cold' }, token: 'secret-tok' })
    expect((await getRefreshStatus(store)).queued).toBe(0)

    const res = await req('/placement', {
      method: 'POST',
      body: { hostId: 'ash-1', projectId: 'ws:proj:p1', event: 'cold', refresh: 'stale-rootfs' },
      token: 'secret-tok',
    })
    expect(res.status).toBe(200)
    expect((await getRefreshStatus(store)).queued).toBe(1)
  })

  it('queues an always-on VM rotated off a superseded rootfs to run again with no delay', async () => {
    const { getRefreshStatus } = await import('../lib/metal-rewarm')
    await req('/placement', {
      method: 'POST',
      body: { hostId: 'ash-1', projectId: 'ws:proj:ao', event: 'cold', refresh: 'stale-rootfs-always-on' },
      token: 'secret-tok',
    })
    expect(JSON.parse((await store.get('refresh:item:ws:proj:ao'))!)).toMatchObject({ reason: 'stale-rootfs-always-on' })
    expect(await store.zdue('refresh', Date.now(), 10)).toContain('ws:proj:ao')
    expect((await getRefreshStatus(store)).queued).toBeGreaterThan(0)
  })

  it('forwards host memory from the heartbeat', async () => {
    await req('/register', {
      method: 'POST',
      body: { ...REG, load: { available: 1, assigned: 2, suspended: 0, mem: { totalMiB: 1000, availableMiB: 400 } } },
      token: 'secret-tok',
    })
    const body = (await (await req('/fleet', { token: 'secret-tok' })).json()) as any
    expect(body.hosts.find((h: any) => h.hostId === REG.hostId).load.mem).toEqual({ totalMiB: 1000, availableMiB: 400 })
  })
})
