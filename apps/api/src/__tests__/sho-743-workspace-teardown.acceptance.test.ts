// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-743 §A — deleting a workspace must leave no runtime assigned on the fleet.
 *
 * A workspace delete cascades its project rows through Prisma, so the project
 * DELETE hook (the only thing that destroys a project's metal runtime) never
 * runs. Staging's single host carried 14 microVMs belonging to workspaces that
 * no longer existed, and every project-boot spec on the critical path reded
 * behind them.
 *
 * The fake is the HOST (its HTTP API and the set of runtimes it holds), not the
 * teardown: `prepareWorkspaceDeletion` → `destroyWorkspaceRuntimes` → the real
 * controller → `/destroy` on the fake host. No VM is booted.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { MetalWarmPoolController, _setMetalWarmPoolController } from '../lib/metal-warm-pool-controller'
import { MetalPlacementRegistry, _setMetalPlacementRegistry } from '../lib/metal-placement-registry'
import { destroyWorkspaceRuntimes } from '../lib/substrate/router'
import { MetalSubstrate } from '../lib/substrate/metal-substrate'
import { prepareWorkspaceDeletion } from '../services/workspace-deletion.service'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const PROJECT_A = '22222222-2222-4222-8222-222222222222'
const PROJECT_B = '33333333-3333-4333-8333-333333333333'

const HOST = {
  hostId: 'latitude-dal-1',
  meshIp: '10.8.0.2',
  agentPort: 9900,
  region: 'us',
  arch: 'x64',
  capacity: { poolSize: 6, memMiB: 4096, vcpus: 2 },
  load: { available: 0, assigned: 0, suspended: 0 },
}

/** The fleet, as one host that really holds the runtimes it was assigned. */
function fakeHost() {
  const assigned = new Set<string>()
  const destroyed: string[] = []
  const calls: Array<{ path: string; body: any }> = []
  const impl = (async (url: string, init: any) => {
    const path = new URL(url).pathname
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ path, body })
    if (path === '/assign') {
      assigned.add(body.projectId)
      return new Response(JSON.stringify({ url: 'http://10.8.0.2:8080', mode: 'assigned' }), { status: 200 })
    }
    if (path === '/vms') {
      return new Response(
        JSON.stringify({ assigned: [...assigned].map((projectId) => ({ projectId, url: 'http://10.8.0.2:8080' })) }),
        { status: 200 },
      )
    }
    if (path === '/destroy') {
      destroyed.push(body.projectId)
      assigned.delete(body.projectId)
      return new Response(JSON.stringify({ ok: true, stoppedVm: true, removedLocal: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as any
  return { impl, assigned, destroyed, calls }
}

const fakeEnv = () => async () => ({ PROJECT_ID: 'p' })

function fakePrisma(projectIds: string[]) {
  return {
    workspace: { findUnique: async () => ({ id: WORKSPACE_ID, children: [] }) },
    subscription: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    instanceSubscription: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
    courseEnrollment: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    marketplaceInstall: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    project: { findMany: async () => projectIds.map((id) => ({ id })) },
  }
}

/** A knative substrate that is present in the fan-out but holds nothing. */
const fakeKnative = { kind: 'knative', destroy: async () => {} } as any

describe('SHO-743 workspace delete tears down its runtimes', () => {
  let controller: MetalWarmPoolController

  beforeEach(() => {
    _setMetalPlacementRegistry(new MetalPlacementRegistry(() => null))
  })
  afterEach(() => {
    _setMetalPlacementRegistry(null)
    _setMetalWarmPoolController(null)
  })

  it('destroys both projects’ runtimes and the workspace runtime, leaving none assigned', async () => {
    const host = fakeHost()
    controller = new MetalWarmPoolController(fakeEnv(), host.impl)
    controller.registerHost(HOST)
    _setMetalWarmPoolController(controller)

    // Every key a live workspace of two projects holds: each project's dev
    // runtime under both of its key forms, each project's published microVM, and
    // the workspace session runtime.
    const keys = [
      `ws:proj:${PROJECT_A}`,
      PROJECT_A,
      `published:${PROJECT_A}`,
      `ws:proj:${PROJECT_B}`,
      PROJECT_B,
      `published:${PROJECT_B}`,
      `ws:${WORKSPACE_ID}`,
    ]
    for (const key of keys) await controller.getMetalProjectUrl(key)
    expect(host.assigned.size).toBe(keys.length)

    const result = await prepareWorkspaceDeletion(WORKSPACE_ID, {
      prisma: fakePrisma([PROJECT_A, PROJECT_B]),
      chargeOverage: async () => 0,
      purgeBuckets: async () => ({ deleted: 0, projects: 0 }),
      teardownRuntimes: (workspaceId, projectIds) =>
        destroyWorkspaceRuntimes(workspaceId, projectIds, {
          _isKubernetes: () => true,
          _isMetalEnabled: () => true,
          _metalSubstrate: new MetalSubstrate(controller),
          _knativeSubstrate: fakeKnative,
          _metalController: controller,
        }),
    })

    expect(result.ok).toBe(true)
    // Nothing the workspace held is still running on the host.
    expect([...host.assigned]).toEqual([])
    for (const key of keys) expect(host.destroyed).toContain(key)
    expect(result.ok && result.runtimes).toEqual({ keys: keys.length, failures: 0 })
  })

  it('answers the delete inside its budget when a host stops responding', async () => {
    // A /destroy that never answers costs the full host timeout per key; the
    // owner's delete must not hang on it, and every key must be reported so the
    // reaper finishes the job.
    const host = fakeHost()
    const hanging = (async (url: string, init: any) => {
      if (new URL(url).pathname === '/destroy') return new Promise<Response>(() => {})
      return host.impl(url, init)
    }) as any
    controller = new MetalWarmPoolController(fakeEnv(), hanging)
    controller.registerHost(HOST)
    _setMetalWarmPoolController(controller)
    await controller.getMetalProjectUrl(`ws:proj:${PROJECT_A}`)

    const started = Date.now()
    const result = await prepareWorkspaceDeletion(WORKSPACE_ID, {
      prisma: fakePrisma([PROJECT_A]),
      chargeOverage: async () => 0,
      purgeBuckets: async () => ({ deleted: 0, projects: 0 }),
      teardownRuntimes: (workspaceId, projectIds) =>
        destroyWorkspaceRuntimes(workspaceId, projectIds, {
          _isKubernetes: () => true,
          _isMetalEnabled: () => true,
          _metalSubstrate: new MetalSubstrate(controller),
          _knativeSubstrate: fakeKnative,
          _metalController: controller,
          budgetMs: 50,
        }),
    })

    expect(Date.now() - started).toBeLessThan(5000)
    expect(result.ok).toBe(true)
    // 2 preview keys + published + workspace runtime, all unconfirmed.
    expect(result.ok && (result.runtimes?.failures ?? 0)).toBeGreaterThan(0)
  })

  it('reports a host that refuses instead of claiming the teardown worked', async () => {
    const host = fakeHost()
    const refusing = (async (url: string, init: any) => {
      if (new URL(url).pathname === '/destroy') {
        return new Response(JSON.stringify({ ok: false, error: 'fc process stuck' }), { status: 500 })
      }
      return host.impl(url, init)
    }) as any
    controller = new MetalWarmPoolController(fakeEnv(), refusing)
    controller.registerHost(HOST)
    _setMetalWarmPoolController(controller)
    await controller.getMetalProjectUrl(`ws:proj:${PROJECT_A}`)

    const result = await prepareWorkspaceDeletion(WORKSPACE_ID, {
      prisma: fakePrisma([PROJECT_A]),
      chargeOverage: async () => 0,
      purgeBuckets: async () => ({ deleted: 0, projects: 0 }),
      teardownRuntimes: (workspaceId, projectIds) =>
        destroyWorkspaceRuntimes(workspaceId, projectIds, {
          _isKubernetes: () => true,
          _isMetalEnabled: () => true,
          _metalSubstrate: new MetalSubstrate(controller),
          _knativeSubstrate: fakeKnative,
          _metalController: controller,
        }),
    })

    // The delete still happens — the owner asked for it — but the failure is on
    // the record rather than swallowed, so the orphan reaper can retry the key.
    expect(result.ok).toBe(true)
    expect(result.ok && (result.runtimes?.failures ?? 0)).toBeGreaterThan(0)
  })
})
