// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  MetalAgentRestartingError,
  MetalHostUnreachableError,
  MetalWarmPoolController,
  NoMetalHostError,
  _setAgentRestartRetry,
  isAssignTimeout,
  parseHostCounterName,
  workspaceRuntimeKey,
} from '../metal-warm-pool-controller'
import {
  MetalPlacementRegistry,
  _setMetalPlacementRegistry,
  getMetalPlacementRegistry,
} from '../metal-placement-registry'
import { isMetalEnabled, isMetalEligibleProject, rolloutBucket } from '../metal-eligibility'

const REG = {
  hostId: 'ash-1',
  meshIp: '10.8.0.2',
  agentPort: 9900,
  region: 'us',
  arch: 'x64',
  capacity: { poolSize: 4, memMiB: 2048, vcpus: 2 },
  load: { available: 1, assigned: 0, suspended: 0 },
}

function fakeEnv() {
  return async () => ({ PROJECT_ID: 'p' })
}

/**
 * Stub for the published env builder (5th ctor arg). MUST be injected by any
 * test that exercises a published runtime: the real `buildPublishedProjectEnv`
 * reads the project row and now throws `ProjectNotFoundError` when it's absent,
 * so falling through to the default turns a unit test into a DB dependency.
 */
function fakePublishedEnv() {
  return async (projectId: string, subdomain: string, opts?: { alwaysOn?: boolean }) => ({
    PROJECT_ID: projectId,
    SHOGO_PUBLISHED_MODE: 'true',
    PUBLISHED_SUBDOMAIN: subdomain,
    ...(opts?.alwaysOn ? { SHOGO_ALWAYS_ON: '1' } : {}),
  })
}

describe('MetalWarmPoolController', () => {
  // Isolate the shared placement registry (lease/placement state) per test so
  // reused projectIds don't leak state between cases. In prod this is Redis-
  // backed and shared across replicas; here it's a fresh in-memory instance.
  beforeEach(() => {
    _setMetalPlacementRegistry(new MetalPlacementRegistry(() => null))
  })
  afterEach(() => {
    _setMetalPlacementRegistry(null)
    _setAgentRestartRetry(null)
  })

  it('isolates anchored project canvases within the same workspace', () => {
    expect(workspaceRuntimeKey('workspace-1', 'project-a')).toBe('ws:proj:project-a')
    expect(workspaceRuntimeKey('workspace-1', 'project-b')).toBe('ws:proj:project-b')
    expect(workspaceRuntimeKey('workspace-1')).toBe('ws:workspace-1')
  })

  it('throws NoMetalHostError when no host has registered', async () => {
    const c = new MetalWarmPoolController(fakeEnv(), (async () => new Response()) as any)
    await expect(c.getMetalProjectUrl('p1')).rejects.toBeInstanceOf(NoMetalHostError)
  })

  it('assigns via a live host and records a cold-miss', async () => {
    let body: any
    const fetchImpl = (async (url: string, init: any) => {
      body = JSON.parse(init.body)
      return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost(REG)

    const url = await c.getMetalProjectUrl('p1')
    expect(url).toBe('http://10.8.0.2:8080')
    expect(body.projectId).toBe('p1')

    const status = c.getStatus()
    expect(status.stats.assigned).toBe(1)
    expect(status.stats.coldMiss).toBe(1)
    expect(status.stats.snapshotHitRate).toBe(0) // 0 resumes / (0+1)
    expect(status.projects).toBe(1)
  })

  it('records a resume (snapshot hit) with wake latency', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'resumed', source: 'local', readyMs: 42 }), {
        status: 200,
      })) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1')
    const status = c.getStatus()
    expect(status.stats.resumed).toBe(1)
    expect(status.stats.coldMiss).toBe(0)
    expect(status.stats.snapshotHitRate).toBe(1)
  })

  it('is sticky: a project returns to the same host', async () => {
    const seen: string[] = []
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      seen.push(new URL(url).host)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'resumed', source: 'local' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2' })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3' })

    await c.getMetalProjectUrl('p1')
    // Force a real re-resolve (the 2nd call would otherwise hit the URL cache).
    c.invalidateUrlCache('p1')
    await c.getMetalProjectUrl('p1')
    // both calls hit whichever host was chosen first
    expect(seen[0]).toBe(seen[1])
  })

  it('serves a repeat resolve from the URL cache without re-hitting the host', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost(REG)

    const a = await c.getMetalProjectUrl('p1')
    const b = await c.getMetalProjectUrl('p1') // cache hit — no /assign
    expect(a).toBe(b)
    expect(calls).toBe(1)
    const s = c.getStatus()
    expect(s.stats.cacheHit).toBe(1)
    expect(s.stats.coldMiss).toBe(1) // only the first (real) resolve is a cold miss

    // Invalidating forces the next resolve back to the host.
    c.invalidateUrlCache('p1')
    await c.getMetalProjectUrl('p1')
    expect(calls).toBe(2)
  })

  it('records an already-running re-attach (reused) as a warm hit, not a cold miss', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned', reused: true }), {
        status: 200,
      })) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1')
    const s = c.getStatus()
    expect(s.stats.reused).toBe(1)
    expect(s.stats.coldMiss).toBe(0)
    expect(s.stats.assigned).toBe(0)
    expect(s.stats.warmHitRate).toBe(1) // avoided a cold boot
    expect(s.stats.snapshotHitRate).toBe(null) // not a snapshot resume either
  })

  it('a stop invalidates the cached URL so the next open re-resolves', async () => {
    let calls = 0
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      calls++
      const p = new URL(url).pathname
      if (p === '/stop') return new Response(JSON.stringify({ suspended: true }), { status: 200 })
      return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1') // assign (calls=1)
    await c.stopProject('p1') // stop (calls=2) — drops the cache
    await c.getMetalProjectUrl('p1') // must re-assign (calls=3), not serve stale
    expect(calls).toBe(3)
  })

  describe('recycleRuntime', () => {
    it('asks the owning host to recycle with the open env, and drops the cached URL', async () => {
      const posts: Array<{ path: string; body: any }> = []
      const fetchImpl = (async (url: string, init: any) => {
        const p = new URL(url).pathname
        posts.push({ path: p, body: init?.body ? JSON.parse(init.body) : null })
        if (p === '/recycle') {
          return new Response(
            JSON.stringify({ ok: true, aborted: false, steps: [{ step: 'destroy', ok: true }] }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
      }) as any
      const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
      c.registerHost(REG)
      await c.getMetalProjectUrl('p1')

      const r = await c.recycleRuntime('p1', {
        reason: 'support ticket',
        buildEnv: async () => ({ RUNTIME_AUTH_SECRET: 'tok' }),
      })
      expect(r).toMatchObject({ found: true, ok: true, hostId: 'ash-1' })
      expect(posts.at(-1)).toEqual({
        path: '/recycle',
        body: { projectId: 'p1', force: false, reason: 'support ticket', env: { RUNTIME_AUTH_SECRET: 'tok' } },
      })

      // The next open must go back to the host (cold boot), not a cached URL.
      await c.getMetalProjectUrl('p1')
      expect(posts.at(-1)?.path).toBe('/assign')
    })

    it('reports an aborted recycle (409) as not ok, with the step report', async () => {
      const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
        if (new URL(url).pathname === '/recycle') {
          return new Response(
            JSON.stringify({ ok: false, aborted: true, steps: [{ step: 'data', ok: false, detail: 'S3 503' }] }),
            { status: 409 },
          )
        }
        return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
      }) as any
      const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
      c.registerHost(REG)
      await c.getMetalProjectUrl('p1')

      const r = await c.recycleRuntime('p1')
      expect(r.ok).toBe(false)
      expect(r.report?.steps).toEqual([{ step: 'data', ok: false, detail: 'S3 503' }])
    })

    it('reports not found when no host holds the runtime', async () => {
      const c = new MetalWarmPoolController(fakeEnv(), (async () => new Response()) as any)
      expect(await c.recycleRuntime('nowhere')).toEqual({ found: false, ok: false })
    })
  })

  it('cordon drains: a cordoned host takes no new placements', async () => {
    const seen: string[] = []
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      seen.push(new URL(url).hostname)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2' })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3' })

    await c.setHostCordon('ash-1', true)
    // Every new placement must avoid the cordoned host.
    await c.getMetalProjectUrl('p1')
    await c.getMetalProjectUrl('p2')
    await c.getMetalProjectUrl('p3')
    expect(seen.every((h) => h === '10.8.0.3')).toBe(true)

    const fleet = await c.getFleetStatus()
    expect(fleet.hosts.find((h) => h.hostId === 'ash-1')?.cordoned).toBe(true)
    expect(fleet.hosts.find((h) => h.hostId === 'ash-2')?.cordoned).toBe(false)

    // Uncordon restores eligibility.
    await c.setHostCordon('ash-1', false)
    const fleet2 = await c.getFleetStatus()
    expect(fleet2.hosts.find((h) => h.hostId === 'ash-1')?.cordoned).toBe(false)
  })

  it('cordoning the only host yields NoMetalHostError', async () => {
    const c = new MetalWarmPoolController(fakeEnv(), (async () => new Response()) as any)
    c.registerHost(REG)
    await c.setHostCordon('ash-1', true)
    await expect(c.getMetalProjectUrl('p1')).rejects.toBeInstanceOf(NoMetalHostError)
  })

  it('fails over to another host when the first errors, dropping stickiness', async () => {
    let calls = 0
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      calls++
      if (new URL(url).host === '10.8.0.2:9900') throw new Error('conn refused')
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2', load: { available: 1, assigned: 0, suspended: 0 } })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3', load: { available: 1, assigned: 5, suspended: 0 } })

    const url = await c.getMetalProjectUrl('p1')
    expect(url).toBe('http://guest:8080')
    expect(calls).toBe(2) // first host threw, second succeeded
    expect(c.getStatus().stats.hostErrors).toBe(1)
  })

  it('does NOT fail over when the first host merely times out — that is how split brain starts', async () => {
    // The agent keeps booting after we stop listening, so a timed-out assign
    // most likely leaves a live VM on that host. Failing over would put the
    // same project on a second host, with two divergent workspaces racing to
    // write the same S3 keys. Cold boots after a runtime image change routinely
    // outlast the assign timeout, so this is the common case, not the rare one.
    let calls = 0
    const hosts: string[] = []
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      calls++
      hosts.push(new URL(url).host)
      if (new URL(url).host === '10.8.0.2:9900') {
        throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
      }
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2', load: { available: 1, assigned: 0, suspended: 0 } })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3', load: { available: 1, assigned: 5, suspended: 0 } })

    await expect(c.getMetalProjectUrl('p-timeout')).rejects.toThrow()
    expect(calls).toBe(1) // the second host was never asked
    expect(hosts).toEqual(['10.8.0.2:9900'])

    // And the timed-out host is remembered as the owner, so the retry lands
    // back on the machine that is actually bringing the project up.
    const placed = await getMetalPlacementRegistry().getPlacement('p-timeout')
    expect(placed?.hostId).toBe('ash-1')
  })

  it('still fails over when a host genuinely refuses', async () => {
    // The counterpart: a refusal means the host does not have the project, so
    // moving on is correct and must keep working.
    let calls = 0
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      calls++
      if (new URL(url).host === '10.8.0.2:9900') throw new Error('conn refused')
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2', load: { available: 1, assigned: 0, suspended: 0 } })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3', load: { available: 1, assigned: 5, suspended: 0 } })

    expect(await c.getMetalProjectUrl('p-refused')).toBe('http://guest:8080')
    expect(calls).toBe(2)
  })

  it('does NOT fail over when the owner host is unreachable — its VM outlives an agent restart', async () => {
    // Past the restart retry window (covered in metal-switchover.integration.test.ts).
    _setAgentRestartRetry({ shortMs: 0, longMs: 0 })
    const assigns: string[] = []
    const fetchImpl = (async (url: string) => {
      const host = new URL(url).host
      if (host === '10.8.0.2:9900') throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' })
      assigns.push(host)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2' })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3' })
    await getMetalPlacementRegistry().setPlacement('p-owned', 'ash-1', 'local')

    await expect(c.getMetalProjectUrl('p-owned')).rejects.toBeInstanceOf(MetalHostUnreachableError)
    expect(assigns).toEqual([])
    expect((await getMetalPlacementRegistry().getPlacement('p-owned'))?.hostId).toBe('ash-1')
  })

  it('does NOT fail over when the agent is still adopting its VMs (503 x-metal-restarting) (SHO-720)', async () => {
    // The startup gate: the owner is up and re-adopting the microVMs that
    // survived its restart, so it refuses /assign with the drain's retryable 503.
    // Its VMs are alive, so a second host must never be booted for this key —
    // that is exactly how the adopted VM (and its unsaved work) got orphaned.
    _setAgentRestartRetry({ shortMs: 0, longMs: 0 })
    const assigns: string[] = []
    const fetchImpl = (async (url: string) => {
      const host = new URL(url).host
      if (host === '10.8.0.2:9900') {
        return new Response('restarting', { status: 503, headers: { 'x-metal-restarting': '1' } })
      }
      assigns.push(host)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2' })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3' })
    await getMetalPlacementRegistry().setPlacement('p-adopting', 'ash-1', 'local')

    await expect(c.getMetalProjectUrl('p-adopting')).rejects.toBeInstanceOf(MetalAgentRestartingError)
    expect(assigns).toEqual([]) // the other host was never asked
    expect((await getMetalPlacementRegistry().getPlacement('p-adopting'))?.hostId).toBe('ash-1')
  })

  it('without a placement, asks the hosts and lands on the one already running the key', async () => {
    const assigns: string[] = []
    const fetchImpl = (async (url: string) => {
      const u = new URL(url)
      if (u.pathname === '/status') return Response.json({ state: u.host === '10.8.0.3:9900' ? 'assigned' : 'none' })
      assigns.push(u.host)
      return new Response(JSON.stringify({ url: 'http://guest:8080', reused: true }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2', load: { available: 4, assigned: 0, suspended: 0 } })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3', load: { available: 1, assigned: 3, suspended: 0 } })

    await c.getMetalProjectUrl('p-orphan')
    expect(assigns).toEqual(['10.8.0.3:9900'])
    expect((await getMetalPlacementRegistry().getPlacement('p-orphan'))?.hostId).toBe('ash-2')
  })

  it('a failed assign only clears the placement while it still names that host', async () => {
    const reg = getMetalPlacementRegistry()
    await reg.setPlacement('p-moved', 'ash-2', 'local')
    await reg.clearPlacement('p-moved', 'ash-1')
    expect((await reg.getPlacement('p-moved'))?.hostId).toBe('ash-2')
    await reg.clearPlacement('p-moved', 'ash-2')
    expect(await reg.getPlacement('p-moved')).toBeNull()
  })

  it('classifies the abort shapes a fetch can actually produce', () => {
    // Matched by name/code rather than message, which differs across runtimes.
    expect(isAssignTimeout(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(true)
    expect(isAssignTimeout(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe(true)
    expect(isAssignTimeout(Object.assign(new Error('x'), { code: 'UND_ERR_HEADERS_TIMEOUT' }))).toBe(true)
    expect(isAssignTimeout({ cause: { code: 'ETIMEDOUT' } })).toBe(true)
    // A refusal is not a timeout, and must still trigger failover.
    expect(isAssignTimeout(Object.assign(new Error('conn refused'), { code: 'ECONNREFUSED' }))).toBe(false)
    expect(isAssignTimeout(new Error('boom'))).toBe(false)
    expect(isAssignTimeout(null)).toBe(false)
  })

  it('treats hosts past the TTL as not live', async () => {
    let clock = 1_000_000
    const fetchImpl = (async () => new Response(JSON.stringify({ url: 'http://g:8080' }), { status: 200 })) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl, () => clock)
    c.registerHost(REG)
    expect(c.liveHosts().length).toBe(1)
    clock += 91_000 // > default 90s TTL
    expect(c.liveHosts().length).toBe(0)
    await expect(c.getMetalProjectUrl('p1')).rejects.toBeInstanceOf(NoMetalHostError)
  })

  it('resolves via a host known only through the shared registry (cross-replica)', async () => {
    // Simulate a multi-replica deployment: the node-agent's heartbeat landed on
    // a SIBLING api pod, so this controller never saw registerHost() — but the
    // sibling published the host to the shared registry. Without registry-aware
    // discovery this would NoMetalHostError and (in metal-only mode) 503.
    const shared = new MetalPlacementRegistry(() => null)
    _setMetalPlacementRegistry(shared)
    await shared.upsertHost({ ...REG, lastSeenAt: Date.now() })

    const fetchImpl = (async () =>
      new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })) as any
    // NOTE: no c.registerHost(...) — this pod has an empty in-memory host map.
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl, Date.now, shared)
    expect(c.liveHosts().length).toBe(0) // in-memory view is empty
    expect(await c.liveHostCount()).toBe(1) // but the fleet view sees the sibling's host

    const url = await c.getMetalProjectUrl('p1')
    expect(url).toBe('http://10.8.0.2:8080')
  })

  // --- class-aware placement (Phase 1 docker project class) ---------------

  it('prefers a docker-capable host for a docker-class assign, even though it sorts second by load', async () => {
    const seen: string[] = []
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      seen.push(new URL(url).hostname)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const dockerEnv = () => async () => ({ PROJECT_ID: 'p', SHOGO_RUNTIME_CLASS: 'docker' })
    const c = new MetalWarmPoolController(dockerEnv(), fetchImpl)
    // ash-1 has the lower load (would sort first) but does not support docker.
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2', load: { available: 1, assigned: 0, suspended: 0 } })
    // ash-2 has higher load but DOES advertise docker support.
    c.registerHost({
      ...REG,
      hostId: 'ash-2',
      meshIp: '10.8.0.3',
      load: { available: 1, assigned: 5, suspended: 0 },
      classes: [
        { vmClass: 'standard', supported: true, poolSize: 4, available: 1 },
        { vmClass: 'docker', supported: true, poolSize: 1, available: 1 },
      ],
    })

    await c.getMetalProjectUrl('p1')
    expect(seen).toEqual(['10.8.0.3'])
  })

  it('falls back to a standard-only host for a docker-class assign when none supports it (fail-closed lives on the agent)', async () => {
    const seen: string[] = []
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      seen.push(new URL(url).hostname)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const dockerEnv = () => async () => ({ PROJECT_ID: 'p', SHOGO_RUNTIME_CLASS: 'docker' })
    const c = new MetalWarmPoolController(dockerEnv(), fetchImpl)
    c.registerHost(REG) // no `classes` at all — an older agent, treated as standard-only
    await c.getMetalProjectUrl('p1')
    expect(seen).toEqual(['10.8.0.2'])
  })

  it('never moves a project off its sticky host to chase docker support', async () => {
    const seen: string[] = []
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/status')) return Response.json({ state: 'none' })
      seen.push(new URL(url).hostname)
      return new Response(JSON.stringify({ url: 'http://guest:8080', mode: 'resumed', source: 'local' }), { status: 200 })
    }) as any
    const dockerEnv = () => async () => ({ PROJECT_ID: 'p', SHOGO_RUNTIME_CLASS: 'docker' })
    const c = new MetalWarmPoolController(dockerEnv(), fetchImpl)
    // ash-1 does not support docker, but already holds this project's snapshot.
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2', load: { available: 1, assigned: 0, suspended: 0 } })
    c.registerHost({
      ...REG,
      hostId: 'ash-2',
      meshIp: '10.8.0.3',
      load: { available: 1, assigned: 0, suspended: 0 },
      classes: [{ vmClass: 'docker', supported: true, poolSize: 1, available: 1 }],
    })
    await getMetalPlacementRegistry().setPlacement('p1', 'ash-1', 'local')

    await c.getMetalProjectUrl('p1')
    expect(seen).toEqual(['10.8.0.2'])
  })

  it('dedupes concurrent resolves for the same project', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      await new Promise((r) => setTimeout(r, 10))
      return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost(REG)
    const [a, b] = await Promise.all([c.getMetalProjectUrl('p1'), c.getMetalProjectUrl('p1')])
    expect(a).toBe(b)
    expect(calls).toBe(1)
  })

  // --- published site runtime (published:{id}) ----------------------------

  it('getMetalPublishedUrl assigns a published VM under a distinct key and publishes placement', async () => {
    const assignBodies: any[] = []
    const fetchImpl = (async (url: string, init: any) => {
      assignBodies.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const reg = new MetalPlacementRegistry(() => null)
    _setMetalPlacementRegistry(reg)
    // Published env builder is the 5th ctor arg; assert published-mode env flows through.
    const pubEnv = async (id: string, subdomain: string, opts?: { alwaysOn?: boolean }) => ({
      PROJECT_ID: id,
      SHOGO_PUBLISHED_MODE: 'true',
      PUBLISHED_SUBDOMAIN: subdomain,
      ...(opts?.alwaysOn ? { SHOGO_ALWAYS_ON: '1' } : {}),
    })
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl, Date.now, reg, pubEnv)
    c.registerHost(REG)

    const res = await c.getMetalPublishedUrl('p1', 'my-site', { alwaysOn: true })
    expect(res.url).toBe('http://10.8.0.2:8080')
    // The assign carried the published:{id} runtime key + published-mode env.
    expect(assignBodies[0].projectId).toBe('published:p1')
    expect(assignBodies[0].env.SHOGO_PUBLISHED_MODE).toBe('true')
    expect(assignBodies[0].env.SHOGO_ALWAYS_ON).toBe('1')
    // Subdomain → placement is published for the edge proxy / wake.
    const placed = await reg.getPublishedPlacement('my-site')
    expect(placed?.projectId).toBe('p1')
    expect(placed?.alwaysOn).toBe(true)
  })

  it('published + dev runtimes for one project are independent VMs', async () => {
    const keys: string[] = []
    const fetchImpl = (async (_url: string, init: any) => {
      keys.push(JSON.parse(init.body).projectId)
      return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl, Date.now, undefined, fakePublishedEnv())
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')
    await c.getMetalPublishedUrl('p1', 'my-site')
    expect(keys).toContain('p1')
    expect(keys).toContain('published:p1')
  })

  it('destroyPublished tears down the published VM and clears its subdomain placement', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })) as any
    const reg = new MetalPlacementRegistry(() => null)
    _setMetalPlacementRegistry(reg)
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl, Date.now, reg, fakePublishedEnv())
    c.registerHost(REG)

    await c.getMetalPublishedUrl('p1', 'my-site')
    expect(await reg.getPublishedPlacement('my-site')).not.toBeNull()
    await c.destroyPublished('p1', 'my-site')
    expect(await reg.getPublishedPlacement('my-site')).toBeNull()
  })

  describe('releaseForeignPublished', () => {
    function setup(recycle: () => Response) {
      const paths: string[] = []
      const fetchImpl = (async (url: string) => {
        const p = new URL(url).pathname
        paths.push(p)
        if (p === '/recycle') return recycle()
        return new Response(JSON.stringify({ url: 'http://g:8080', mode: 'assigned' }), { status: 200 })
      }) as any
      let clock = 1_000_000
      const reg = new MetalPlacementRegistry(() => null)
      _setMetalPlacementRegistry(reg)
      const c = new MetalWarmPoolController(fakeEnv(), fetchImpl, () => clock, reg, fakePublishedEnv())
      c.registerHost(REG)
      return { c, reg, paths, advance: (ms: number) => (clock += ms) }
    }
    const recycled = () => new Response(JSON.stringify({ ok: true, aborted: false, steps: [] }), { status: 200 })

    it('recycles the local copy, then forgets its placements so this region never resolves it again', async () => {
      const { c, reg, paths } = setup(recycled)
      await c.getMetalPublishedUrl('p1', 'my-site', { alwaysOn: true })

      const r = await c.releaseForeignPublished('p1', 'my-site', 'eu-frankfurt-1')
      expect(r).toMatchObject({ found: true, ok: true, hostId: 'ash-1' })
      expect(paths).toContain('/recycle')
      expect(await reg.getPlacement('published:p1')).toBeNull()
      expect(await reg.getPublishedPlacement('my-site')).toBeNull()
    })

    it('keeps the placement when the backup fails, so a later attempt finds the copy again', async () => {
      const { c, reg, advance } = setup(
        () => new Response(JSON.stringify({ ok: false, aborted: true, steps: [{ step: 'data', ok: false }] }), { status: 409 }),
      )
      await c.getMetalPublishedUrl('p1', 'my-site')

      expect((await c.releaseForeignPublished('p1', 'my-site', 'eu-frankfurt-1'))?.ok).toBe(false)
      expect(await reg.getPlacement('published:p1')).not.toBeNull()
      expect(await reg.getPublishedPlacement('my-site')).not.toBeNull()
      advance(10 * 60_000)
      expect((await c.releaseForeignPublished('p1', 'my-site', 'eu-frankfurt-1'))?.found).toBe(true)
    })

    it('tries at most once per interval per site', async () => {
      const { c, paths, advance } = setup(recycled)
      expect(await c.releaseForeignPublished('p1', 'my-site', 'eu-frankfurt-1')).toEqual({ found: false, ok: false })
      expect(await c.releaseForeignPublished('p1', 'my-site', 'eu-frankfurt-1')).toBeNull()
      expect(await c.releaseForeignPublished('p2', 'other-site', 'eu-frankfurt-1')).toEqual({ found: false, ok: false })
      advance(10 * 60_000)
      expect(await c.releaseForeignPublished('p1', 'my-site', 'eu-frankfurt-1')).toEqual({ found: false, ok: false })
      expect(paths).not.toContain('/recycle')
    })
  })
})

describe('metal eligibility', () => {
  const orig = { ...process.env }
  beforeEach(() => {
    delete process.env.SHOGO_METAL_ENABLED
    delete process.env.METAL_PROJECT_ALLOWLIST
    delete process.env.METAL_ROLLOUT_PERCENT
  })
  afterEach(() => {
    process.env.SHOGO_METAL_ENABLED = orig.SHOGO_METAL_ENABLED
    process.env.METAL_PROJECT_ALLOWLIST = orig.METAL_PROJECT_ALLOWLIST
    process.env.METAL_ROLLOUT_PERCENT = orig.METAL_ROLLOUT_PERCENT
  })

  it('is disabled by default', () => {
    expect(isMetalEnabled()).toBe(false)
  })

  it('honours the global enable flag', () => {
    process.env.SHOGO_METAL_ENABLED = 'true'
    expect(isMetalEnabled()).toBe(true)
  })

  it('allowlist forces eligibility regardless of rollout percent', () => {
    process.env.METAL_PROJECT_ALLOWLIST = 'a, b ,c'
    expect(isMetalEligibleProject('b')).toBe(true)
    expect(isMetalEligibleProject('z')).toBe(false)
  })

  it('percentage rollout is stable per project', () => {
    process.env.METAL_ROLLOUT_PERCENT = '100'
    expect(isMetalEligibleProject('anything')).toBe(true)
    process.env.METAL_ROLLOUT_PERCENT = '0'
    expect(isMetalEligibleProject('anything')).toBe(false)
    // deterministic bucketing
    expect(rolloutBucket('proj-x')).toBe(rolloutBucket('proj-x'))
    expect(rolloutBucket('proj-x')).toBeGreaterThanOrEqual(0)
    expect(rolloutBucket('proj-x')).toBeLessThan(100)
  })
})

/**
 * The control plane must actually SEND the credential the agents are about to
 * start requiring. It did not: production API pods have no
 * `METAL_REGISTER_TOKEN`, so every outbound control call went out bare, which
 * is why :9900 could be left unauthenticated for as long as it was. These pin
 * the header on so enforcement cannot be turned on into an outage.
 */
describe('control-plane auth headers', () => {
  const orig = { ...process.env }
  const captured: Array<{ url: string; headers: Record<string, string> }> = []

  const capturingFetch = (async (url: string, init: any) => {
    captured.push({ url, headers: { ...(init?.headers ?? {}) } })
    return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
  }) as any

  const headersFor = (suffix: string) => captured.find((c) => c.url.endsWith(suffix))?.headers ?? {}

  beforeEach(() => {
    captured.length = 0
    _setMetalPlacementRegistry(new MetalPlacementRegistry(() => null))
    delete process.env.METAL_REGISTER_TOKEN
    delete process.env.SHOGO_INTERNAL_SECRET
  })
  afterEach(() => {
    _setMetalPlacementRegistry(null)
    process.env.METAL_REGISTER_TOKEN = orig.METAL_REGISTER_TOKEN
    process.env.SHOGO_INTERNAL_SECRET = orig.SHOGO_INTERNAL_SECRET
  })

  it('falls back to SHOGO_INTERNAL_SECRET — the production shape, where the other name is unset', async () => {
    process.env.SHOGO_INTERNAL_SECRET = 'shared-secret'
    const c = new MetalWarmPoolController(fakeEnv(), capturingFetch)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1')

    expect(headersFor('/assign').Authorization).toBe('Bearer shared-secret')
  })

  it('prefers METAL_REGISTER_TOKEN when both are set', async () => {
    process.env.METAL_REGISTER_TOKEN = 'explicit-token'
    process.env.SHOGO_INTERNAL_SECRET = 'shared-secret'
    const c = new MetalWarmPoolController(fakeEnv(), capturingFetch)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1')

    expect(headersFor('/assign').Authorization).toBe('Bearer explicit-token')
  })

  it('sends no header when neither is configured, rather than an empty bearer', async () => {
    // An `Authorization: Bearer ` would read as a mismatch rather than a
    // missing credential and muddy the observe-mode counter we gate on.
    const c = new MetalWarmPoolController(fakeEnv(), capturingFetch)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1')

    expect(headersFor('/assign').Authorization).toBeUndefined()
  })

  it('touch carries the bearer too — the call that used to hardcode its headers', async () => {
    // /touch is the highest-frequency call in the system and bypassed
    // agentHeaders() entirely, so under enforcement it would have been the
    // loudest failure: every active project losing its keep-alive and being
    // idle-suspended out from under the user.
    process.env.SHOGO_INTERNAL_SECRET = 'shared-secret'
    const c = new MetalWarmPoolController(fakeEnv(), capturingFetch)
    c.registerHost(REG)
    await c.getMetalProjectUrl('p1')

    await c.touch('p1')

    expect(headersFor('/touch').Authorization).toBe('Bearer shared-secret')
    expect(headersFor('/touch')['Content-Type']).toBe('application/json')
  })

  it('every host call is credentialed, not just the ones with a test', async () => {
    process.env.SHOGO_INTERNAL_SECRET = 'shared-secret'
    const c = new MetalWarmPoolController(fakeEnv(), capturingFetch)
    c.registerHost(REG)

    await c.getMetalProjectUrl('p1')
    await c.touch('p1')
    await c.getProjectStatus('p1').catch(() => {})
    await c.stopProject('p1').catch(() => {})
    await c.recycleRuntime('p1').catch(() => {})
    await c.listProjects().catch(() => {})

    expect(captured.length).toBeGreaterThan(1)
    const bare = captured.filter((c) => !c.headers.Authorization).map((c) => c.url)
    expect(bare).toEqual([])
  })
})

describe('node-agent gauges on the heartbeat', () => {
  it('keeps the gauges a host reports, so the durability series can be emitted', () => {
    // The durability gauges are the only signal that a VM cannot save its work
    // (SHO-442). They travel on the heartbeat and are read back off the live
    // host view by the fleet batch callback; dropping them here would leave the
    // alert with no series at all.
    const c = new MetalWarmPoolController(fakeEnv(), (async () => new Response('{}')) as any)
    c.registerHost({
      ...REG,
      gauges: {
        metal_repo_untrusted_vms: 2,
        metal_repo_untrusted_oldest_seconds: 5400,
        metal_repo_unsaved_seconds: 1800,
      },
    })

    const host = c.liveHosts()[0]
    expect(host.gauges).toEqual({
      metal_repo_untrusted_vms: 2,
      metal_repo_untrusted_oldest_seconds: 5400,
      metal_repo_unsaved_seconds: 1800,
    })
  })

  it('an old agent that reports no gauges is not an error', () => {
    const c = new MetalWarmPoolController(fakeEnv(), (async () => new Response('{}')) as any)
    c.registerHost(REG)

    expect(c.liveHosts()[0].gauges).toBeUndefined()
  })
})

describe('parseHostCounterName', () => {
  it('passes a bare counter through', () => {
    expect(parseHostCounterName('metal_resume_cold_miss_total')).toEqual({ counter: 'metal_resume_cold_miss_total' })
  })

  it('lifts prometheus-style labels into attributes', () => {
    expect(parseHostCounterName('metal_stale_snapshot_skipped_by_reason_total{reason="member_data"}')).toEqual({
      counter: 'metal_stale_snapshot_skipped_by_reason_total',
      reason: 'member_data',
    })
    expect(parseHostCounterName('metal_control_unauthenticated_total{path="/vms",reason="missing"}')).toEqual({
      counter: 'metal_control_unauthenticated_total',
      path: '/vms',
      reason: 'missing',
    })
  })

  it('never lets a label overwrite the counter or host identity', () => {
    expect(parseHostCounterName('x{counter="y",host_id="h",reason="r"}')).toEqual({ counter: 'x', reason: 'r' })
  })
})

describe('agent restart tolerance', () => {
  class NoSleepController extends MetalWarmPoolController {
    slept: number[] = []
    protected override sleep(ms: number): Promise<void> {
      this.slept.push(ms)
      return Promise.resolve()
    }
  }
  const restarting = () => new Response('restarting', { status: 503, headers: { 'x-metal-restarting': '1' } })
  const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  const assigned = () => Response.json({ url: 'http://10.8.0.2:8080', mode: 'resumed', source: 'local' })

  beforeEach(() => {
    _setMetalPlacementRegistry(new MetalPlacementRegistry(() => null))
  })
  afterEach(() => {
    _setMetalPlacementRegistry(null)
    _setAgentRestartRetry(null)
  })

  it('rides out a draining agent (503 x-metal-restarting) on /assign', async () => {
    let calls = 0
    const c = new NoSleepController(fakeEnv(), (async () => (++calls <= 2 ? restarting() : assigned())) as any)
    c.registerHost(REG)
    expect(await c.getMetalProjectUrl('p1')).toBe('http://10.8.0.2:8080')
    expect(calls).toBe(3)
    expect(c.slept).toEqual([250, 500])
  })

  it('rides out a refused connection while the agent restarts', async () => {
    let calls = 0
    const c = new NoSleepController(fakeEnv(), (async () => {
      if (++calls <= 3) throw refused()
      return assigned()
    }) as any)
    c.registerHost(REG)
    expect(await c.getMetalProjectUrl('p1')).toBe('http://10.8.0.2:8080')
    expect(calls).toBe(4)
  })

  it('does not retry an ordinary 503 or other errors', async () => {
    let calls = 0
    const c = new NoSleepController(fakeEnv(), (async () => {
      calls++
      return new Response('nope', { status: 503 })
    }) as any)
    c.registerHost(REG)
    await c.getRuntimeHostStatus('p1')
    await c.getMetalProjectUrl('p1').catch(() => {})
    expect(c.slept).toEqual([])
  })

  it('a host that announced its restart gets the longer budget', async () => {
    _setAgentRestartRetry({ shortMs: 1_000, longMs: 10_000 })
    const attempts = async (restartingHost: boolean) => {
      let calls = 0
      const c = new NoSleepController(fakeEnv(), (async (url: string) => {
        if (url.endsWith('/status')) {
          calls++
          throw refused()
        }
        return assigned()
      }) as any)
      c.registerHost({ ...REG, ...(restartingHost ? { restarting: true } : {}) })
      await c.getMetalProjectUrl('p1')
      expect(await c.getRuntimeHostStatus('p1')).toBeNull()
      return { calls, slept: c.slept.reduce((a, b) => a + b, 0) }
    }
    const short = await attempts(false)
    const long = await attempts(true)
    expect(short.slept).toBeLessThanOrEqual(1_000)
    expect(long.slept).toBeLessThanOrEqual(10_000)
    expect(long.calls).toBeGreaterThan(short.calls)
  })
})

describe('MetalWarmPoolController.backupProjectSource', () => {
  beforeEach(() => {
    _setMetalPlacementRegistry(new MetalPlacementRegistry(() => null))
  })
  afterEach(() => {
    _setMetalPlacementRegistry(null)
  })

  it('separates a runtime that failed to write from a host that could not be asked', async () => {
    const asked: string[] = []
    const fetchImpl = (async (url: string, init: any) => {
      const host = new URL(url).hostname
      asked.push(`${host}${new URL(url).pathname}:${JSON.parse(init.body).projectId}`)
      if (host === '10.8.0.2') return Response.json({ hostId: 'ash-1', saved: ['ws:proj:p1'], failed: [] })
      if (host === '10.8.0.3') {
        return Response.json({ hostId: 'ash-2', saved: [], failed: [{ runtimeKey: 'ws:w1', reason: 'source quarantined' }] })
      }
      if (host === '10.8.0.4') return new Response('not found', { status: 404 })
      throw new Error('connect ECONNREFUSED')
    }) as any
    const c = new MetalWarmPoolController(fakeEnv(), fetchImpl)
    c.registerHost({ ...REG, hostId: 'ash-1', meshIp: '10.8.0.2' })
    c.registerHost({ ...REG, hostId: 'ash-2', meshIp: '10.8.0.3' })
    c.registerHost({ ...REG, hostId: 'ash-3', meshIp: '10.8.0.4' })
    c.registerHost({ ...REG, hostId: 'ash-4', meshIp: '10.8.0.5' })

    const out = await c.backupProjectSource('p1')
    expect(asked.sort()).toEqual([
      '10.8.0.2/backup-source:p1',
      '10.8.0.3/backup-source:p1',
      '10.8.0.4/backup-source:p1',
      '10.8.0.5/backup-source:p1',
    ])
    expect(out.saved).toEqual(['ws:proj:p1'])
    expect(out.failed).toEqual([{ hostId: 'ash-2', runtimeKey: 'ws:w1', reason: 'source quarantined' }])
    expect(out.unreachable.map((u) => u.hostId).sort()).toEqual(['ash-3', 'ash-4'])
    expect(out.unreachable.find((u) => u.hostId === 'ash-3')?.reason).toBe('host agent predates /backup-source')
  })
})
