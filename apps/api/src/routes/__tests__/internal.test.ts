// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, beforeEach, describe, expect, test, mock } from 'bun:test'
import { verifySharedFileToken } from '../../lib/shared-file-token'

// ─── Mocks ───────────────────────────────────────────────────────────────────

const store = {
  podIdentity: null as null | { serviceAccountName: string; namespace: string },
  runtimeVerify: null as null | { ok: boolean; reason?: string; projectId?: string; format?: string },
  workspaceVerify: null as null | { ok: boolean; reason?: string; workspaceId?: string },
  resolvedWorkspaceId: null as null | string,
  warmPoolCalls: [] as string[],
  workspaceEnvCalls: [] as Array<{ workspaceId: string; members: string[]; opts: any }>,
  workspaceEnvThrow: null as null | Error,
  previewVerify: null as null | { projectId: string; exp: number },
  warmPoolEnv: { foo: 'bar' } as any,
  warmPoolThrow: null as null | Error,
  prismaProject: null as null | { id: string },
  prismaProjectThrow: null as null | Error,
  prismaProjectFindUnique: null as any,
  prismaProjectFindUniqueThrow: null as null | Error,
  agentConfigUpdate: { count: 1 },
  agentConfigUpdateThrow: null as null | Error,
  agentConfigFind: null as any,
  agentConfigFindThrow: null as null | Error,
  agentConfigUpdateOne: { ok: true } as any,
  heartbeatError: null as null | { code: string; message: string },
  heartbeatThrow: null as null | Error,
  heartbeatCalls: [] as Array<{ projectId: string; patch: any; opts: any }>,
  override: null as any,
  experiment: null as any,
  overrideThrow: null as null | Error,
  recordMetricThrow: null as null | Error,
  recordEvalThrow: null as null | Error,
  evalRow: { id: 'ev1', passRate: 0.9 } as any,
  recordedMetric: null as any,
  recordedEval: null as any,
  previewVerifyThrow: null as null | Error,
  runtimeVerifyThrow: null as null | Error,
  checkpointExisting: null as null | { id: string },
  checkpointFindThrow: null as null | Error,
  checkpointCreateThrow: null as null | Error,
  createdCheckpoint: null as any,
  publishResult: null as any,
  publishThrow: null as null | Error,
  publishCalledWith: null as any,
  workspaceMember: null as null | { id: string },
  workspaceProjects: [] as Array<{ id: string; name: string; description: string | null; createdBy: string | null; hidden?: boolean }>,
  projectFindManyCalledWith: null as any,
}

// The route is a thin shim over the heartbeat config service; its real
// scheduling behaviour is covered by heartbeat-config.service.test.ts.
class MockHeartbeatConfigError extends Error {
  constructor(public code: string, message: string) { super(message) }
}
mock.module('../../services/heartbeat-config.service', () => ({
  HeartbeatConfigError: MockHeartbeatConfigError,
  updateHeartbeatConfig: async (projectId: string, patch: any, opts: any) => {
    store.heartbeatCalls.push({ projectId, patch, opts })
    if (store.heartbeatThrow) throw store.heartbeatThrow
    if (store.heartbeatError) throw new MockHeartbeatConfigError(store.heartbeatError.code, store.heartbeatError.message)
    return {
      config: { nextHeartbeatAt: patch.heartbeatEnabled === false ? null : new Date(Date.now() + 60_000) },
      previousEnabled: false,
    }
  },
}))

mock.module('../../lib/k8s-auth', () => ({
  validatePodToken: async (_t: string) => store.podIdentity,
}))

mock.module('../../lib/runtime-token', () => ({
  getSigningSecret: () => 'test-runtime-secret',
  verifyRuntimeToken: (_t: string, _p?: string) => {
    if (store.runtimeVerifyThrow) throw store.runtimeVerifyThrow
    return store.runtimeVerify ?? { ok: false, reason: 'bad' }
  },
}))

mock.module('../../lib/workspace-runtime-token', () => ({
  verifyWorkspaceRuntimeToken: (_t: string) =>
    store.workspaceVerify ?? { ok: false, reason: 'malformed' },
  deriveWorkspaceRuntimeToken: (_workspaceId: string) => 'mock-token',
}))

mock.module('../../lib/project-runtime-token', () => ({
  resolveProjectWorkspaceId: async (_p: string) => store.resolvedWorkspaceId,
}))

mock.module('../../lib/preview-token', () => ({
  verifyPreviewToken: async (_t: string) => { if (store.previewVerifyThrow) throw store.previewVerifyThrow; return store.previewVerify },
}))

mock.module('../../lib/warm-pool-controller', () => ({
  getWarmPoolController: () => ({
    buildProjectEnv: async (p: string) => {
      store.warmPoolCalls.push(p)
      if (store.warmPoolThrow) throw store.warmPoolThrow
      return store.warmPoolEnv
    },
  }),
}))

// The env builder reaches billing/model-registry/prisma; what this route owes it
// is the right target (which workspace, which members, which substrate) and the
// returned `AI_PROXY_*` subset. Real minting + member derivation are covered by
// lib/runtime/__tests__/workspace-runtime-members.test.ts.
mock.module('../../lib/runtime/build-workspace-env', () => ({
  buildWorkspaceEnv: async (workspaceId: string, members: string[], opts: any = {}) => {
    store.workspaceEnvCalls.push({ workspaceId, members, opts })
    if (store.workspaceEnvThrow) throw store.workspaceEnvThrow
    const tokens = Object.fromEntries(members.map((m) => [m, `fresh-token-${m}`]))
    return {
      WORKSPACE_ID: workspaceId,
      WORKSPACE_PROJECT_IDS: members.join(','),
      WORKSPACE_AVAILABLE_PROJECTS: '[{"id":"p9"}]',
      AI_PROXY_URL: 'http://api.test/api/ai/v1',
      AI_PROXY_TOKENS: JSON.stringify(tokens),
      AI_PROXY_TOKEN: members[0] ? tokens[members[0]] : 'fresh-token-workspace',
    }
  },
}))

mock.module('../../lib/prisma', () => ({
  prisma: {
    // The cross-workspace authorizer asks which instance owns a target
    // (SHO-389). Nothing is hosted here, so every target answers "not here".
    workspace: {
      findUnique: async () => null,
    },
    project: {
      findFirst: async () => {
        if (store.prismaProjectThrow) throw store.prismaProjectThrow
        return store.prismaProject
      },
      findUnique: async () => {
        if (store.prismaProjectFindUniqueThrow) throw store.prismaProjectFindUniqueThrow
        return store.prismaProjectFindUnique
      },
      findMany: async (args: any) => {
        store.projectFindManyCalledWith = args
        // Mimic Prisma: apply the `hidden` filter the route passes in so the
        // test can assert hidden projects never reach the response, exactly
        // as a real hidden:false where-clause would filter them at the DB.
        const clauses = args?.where?.AND ?? [args?.where ?? {}]
        const hiddenFilter = clauses.find((w: any) => w && 'hidden' in w)?.hidden
        return store.workspaceProjects.filter((p) =>
          hiddenFilter === undefined ? true : Boolean(p.hidden) === hiddenFilter,
        )
      },
    },
    user: {
      findUnique: async () => ({ role: 'user' }),
    },
    member: {
      findFirst: async () => store.workspaceMember,
      findMany: async () =>
        store.workspaceMember ? [{ role: 'member', projectId: null, isBillingAdmin: false }] : [],
    },
    agentConfig: {
      updateMany: async () => {
        if (store.agentConfigUpdateThrow) throw store.agentConfigUpdateThrow
        return store.agentConfigUpdate
      },
      findUnique: async () => {
        if (store.agentConfigFindThrow) throw store.agentConfigFindThrow
        return store.agentConfigFind
      },
      update: async () => store.agentConfigUpdateOne,
    },
    projectCheckpoint: {
      findFirst: async () => {
        if (store.checkpointFindThrow) throw store.checkpointFindThrow
        return store.checkpointExisting
      },
      create: async (args: any) => {
        if (store.checkpointCreateThrow) throw store.checkpointCreateThrow
        store.createdCheckpoint = args.data
        return { id: 'cp-new' }
      },
    },
  },
}))

mock.module('../../services/cost-analytics.service', () => ({
  resolveSubagentModelOverride: async () => {
    if (store.overrideThrow) throw store.overrideThrow
    return store.override
  },
  pickExperimentModel: async () => store.experiment,
  recordAgentCostMetric: async (input: any) => {
    if (store.recordMetricThrow) throw store.recordMetricThrow
    store.recordedMetric = input
  },
  recordAgentEvalResult: async (input: any) => {
    if (store.recordEvalThrow) throw store.recordEvalThrow
    store.recordedEval = input
    return store.evalRow
  },
}))

// The internal POST publish route lazily `await import('./publish')` and calls
// startPublish; mock it so the heavy build/Knative pipeline never runs.
mock.module('../publish', () => ({
  startPublish: async (projectId: string, opts: any) => {
    store.publishCalledWith = { projectId, opts }
    if (store.publishThrow) throw store.publishThrow
    return store.publishResult
  },
  // The GET's stale-lease helpers (SHO-542): these tests are about the route's
  // shape, so report the row's status as-is and never write back.
  resolveReportedPublishStatus: (row: any) => ({
    status: row.publishStatus ?? null,
    error: null,
    interrupted: false,
  }),
  markPublishInterrupted: async () => {},
  markEnvironmentPublishInterrupted: async () => {},
  // `publishError` holds `code` or `code: detail`; the route splits it so the
  // body can carry the bare code and the reason separately.
  splitPublishError: (stored: string | null | undefined) => {
    if (!stored) return { code: null, detail: null }
    const at = stored.indexOf(': ')
    if (at === -1) return { code: stored, detail: null }
    return { code: stored.slice(0, at), detail: stored.slice(at + 2) || null }
  },
}))

// The provision route lazily imports the Stripe-backed billing service; mock it
// so these tests never touch a wallet or Stripe.
const billingProvision = {
  setUsageBasedPricingLocal: async (_workspaceId: string, _opts: any): Promise<any> => ({}),
  chargeOverageBlocks: async (_workspaceId: string, _opts: any): Promise<number> => 1,
}
mock.module('../../services/billing.service', () => ({
  OVERAGE_REQUIRES_PAID_PLAN: 'overage_requires_paid_plan',
  setUsageBasedPricingLocal: (workspaceId: string, opts: any) =>
    billingProvision.setUsageBasedPricingLocal(workspaceId, opts),
  chargeOverageBlocks: (workspaceId: string, opts: any) =>
    billingProvision.chargeOverageBlocks(workspaceId, opts),
}))

const app = (await import('../internal')).default
const { runtimeInternalRoutes } = await import('../internal-runtime-routes')

beforeEach(() => {
  store.podIdentity = { serviceAccountName: 'runtime', namespace: 'shogo' }
  store.runtimeVerify = { ok: true, projectId: 'proj-1', format: 'v1' }
  store.workspaceVerify = null
  store.resolvedWorkspaceId = null
  store.previewVerify = { projectId: 'proj-1', exp: 1700000000 }
  store.warmPoolEnv = { foo: 'bar' }
  store.warmPoolThrow = null
  store.heartbeatError = null
  store.heartbeatThrow = null
  store.heartbeatCalls = []
  store.prismaProject = { id: 'proj-99' }
  store.prismaProjectThrow = null
  store.prismaProjectFindUnique = null
  store.prismaProjectFindUniqueThrow = null
  store.agentConfigUpdateThrow = null
  store.agentConfigFind = { projectId: 'proj-1', heartbeatEnabled: true, heartbeatInterval: 300 }
  store.agentConfigFindThrow = null
  store.override = null
  store.experiment = null
  store.overrideThrow = null
  store.recordMetricThrow = null
  store.recordEvalThrow = null
  store.recordedMetric = null
  store.recordedEval = null
  store.previewVerifyThrow = null
  store.runtimeVerifyThrow = null
  store.checkpointExisting = null
  store.checkpointFindThrow = null
  store.checkpointCreateThrow = null
  store.createdCheckpoint = null
  store.publishResult = null
  store.publishThrow = null
  store.publishCalledWith = null
  store.workspaceMember = { id: 'member-1' }
  store.workspaceProjects = []
  store.projectFindManyCalledWith = null
  store.warmPoolCalls = []
  store.workspaceEnvCalls = []
  store.workspaceEnvThrow = null
  delete process.env.SHOGO_LOCAL_MODE
})

afterEach(() => { delete process.env.SHOGO_LOCAL_MODE })

const SA = { Authorization: 'Bearer sa-token' }
const JSON_H = { 'content-type': 'application/json' }

// ─── GET /workspaces/:workspaceId/projects ──────────────────────────────────

describe('GET /workspaces/:workspaceId/projects', () => {
  test('excludes hidden projects from the accessible catalog', async () => {
    store.workspaceProjects = [
      { id: 'proj-visible', name: 'Visible', description: null, createdBy: 'user-1', hidden: false },
      { id: 'proj-hidden', name: 'Hidden Builder Delegate', description: null, createdBy: 'user-1', hidden: true },
    ]
    const res = await app.request('/workspaces/ws-1/projects?userId=user-1', { headers: SA })
    expect(res.status).toBe(200)
    const json = await res.json() as { projects: Array<{ id: string }> }
    expect(json.projects.map((p) => p.id)).toEqual(['proj-visible'])
    expect(store.projectFindManyCalledWith?.where?.AND?.[0]).toMatchObject({ workspaceId: 'ws-1', hidden: false })
  })
})

// ─── GET /pod-config/:projectId ─────────────────────────────────────────────

describe('GET /pod-config/:projectId', () => {
  test('429 after rate limit exceeded', async () => {
    const pid = `rl-${Math.random()}`
    for (let i = 0; i < 5; i++) await app.request(`/pod-config/${pid}`, { headers: SA })
    const res = await app.request(`/pod-config/${pid}`, { headers: SA })
    expect(res.status).toBe(429)
  })
  test('401 when Authorization header missing', async () => {
    const res = await app.request('/pod-config/p1')
    expect(res.status).toBe(401)
  })
  test('401 when Authorization is not Bearer', async () => {
    const res = await app.request('/pod-config/p1b', { headers: { Authorization: 'Basic xx' } })
    expect(res.status).toBe(401)
  })
  test('403 when validatePodToken returns null', async () => {
    store.podIdentity = null
    const res = await app.request('/pod-config/p2', { headers: SA })
    expect(res.status).toBe(403)
  })
  test('200 returns projectId + env', async () => {
    const res = await app.request('/pod-config/p3', { headers: SA })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ projectId: 'p3', env: { foo: 'bar' } })
  })
  test('500 when warm pool builder throws', async () => {
    store.warmPoolThrow = new Error('vault down')
    const res = await app.request('/pod-config/p4', { headers: SA })
    expect(res.status).toBe(500)
  })

  // SHO-348: a metal guest has no ServiceAccount file, so its refresh loop must
  // authenticate with the runtime's own token — otherwise it 401'd every tick
  // and its AI_PROXY_TOKEN never rotated.
  test('200 for a valid x-runtime-token (metal guest)', async () => {
    store.runtimeVerify = { ok: true, projectId: 'p5', format: 'v1' }
    store.warmPoolEnv = { AI_PROXY_TOKEN: 'fresh' }
    const res = await app.request('/pod-config/p5', { headers: { 'x-runtime-token': 'rt_v1_p5_x' } })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ projectId: 'p5', env: { AI_PROXY_TOKEN: 'fresh' } })
  })

  test('401 for a wrong x-runtime-token', async () => {
    store.runtimeVerify = { ok: false, reason: 'bad_hmac' }
    const res = await app.request('/pod-config/p6', { headers: { 'x-runtime-token': 'rt_v1_p6_bad' } })
    expect(res.status).toBe(401)
  })
})

/**
 * SHO-560. A merged-root workspace runtime calls itself `ws:<workspaceId>` (or
 * `ws:proj:<anchor>`), never a project id. `buildProjectEnv` cannot answer for
 * those keys, so every refresh tick 401'd with `workspace_token_mismatch` and
 * the runtime's AI proxy token expired for good — turns then ended with 0
 * tokens. These pin the key's auth matrix, not the env contents (that is
 * lib/runtime/__tests__/workspace-runtime-members.test.ts).
 */
describe('GET /pod-config/ws:… (workspace runtime key)', () => {
  const WS_TOKEN = { 'x-runtime-token': 'wrt_v1_W_token' }
  /**
   * A workspace runtime's `x-runtime-token` is a `wrt_v1_` token, so the project
   * verifier has to miss for the workspace verifier to judge it — same order the
   * real `authenticateRuntimeToken` uses.
   */
  const asWorkspaceToken = (workspaceId: string) => {
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId }
  }

  test('200 for a `ws:` key carrying that workspace’s own token', async () => {
    asWorkspaceToken('W')
    const res = await app.request('/pod-config/ws%3AW', { headers: WS_TOKEN })
    expect(res.status).toBe(200)
    const body = await res.json() as { projectId: string; env: Record<string, string> }
    expect(body.projectId).toBe('ws:W')
    // Only AI proxy credentials: a refresh never rewrites live topology.
    expect(Object.keys(body.env).sort()).toEqual(['AI_PROXY_TOKEN', 'AI_PROXY_TOKENS', 'AI_PROXY_URL'])
    expect(body.env.AI_PROXY_TOKEN).toBe('fresh-token-workspace')
    expect(store.workspaceEnvCalls).toHaveLength(1)
    expect(store.workspaceEnvCalls[0]).toMatchObject({ workspaceId: 'W', members: [] })
    expect(store.warmPoolCalls).toEqual([])
  })

  test('200 for an SA bearer on a `ws:` key, and never buildProjectEnv', async () => {
    const res = await app.request('/pod-config/ws%3AW-sa', { headers: SA })
    expect(res.status).toBe(200)
    expect(store.workspaceEnvCalls[0]).toMatchObject({ workspaceId: 'W-sa', members: [] })
    expect(store.warmPoolCalls).toEqual([])
  })

  test('401 when the token belongs to another workspace', async () => {
    asWorkspaceToken('OTHER')
    const res = await app.request('/pod-config/ws%3AW-other', { headers: WS_TOKEN })
    expect(res.status).toBe(401)
    const body = await res.json() as { error: string }
    expect(body.error).toContain('workspace_runtime_key_mismatch')
    expect(body.error).toContain('tokenWorkspace=OTHER')
    expect(store.workspaceEnvCalls).toEqual([])
  })

  test('401 when a project token is used on a `ws:` key', async () => {
    store.runtimeVerify = { ok: true, projectId: 'p1', format: 'v1' }
    const res = await app.request('/pod-config/ws%3AW-proj', { headers: { 'x-runtime-token': 'rt_v1_p1_x' } })
    expect(res.status).toBe(401)
    const body = await res.json() as { error: string }
    expect(body.error).toContain('tokenProject=p1')
    expect(store.workspaceEnvCalls).toEqual([])
  })

  test('401 without credentials', async () => {
    const res = await app.request('/pod-config/ws%3AW-anon')
    expect(res.status).toBe(401)
  })

  test('200 for `ws:proj:<anchor>` resolved into the token’s workspace, with the anchor as the member', async () => {
    asWorkspaceToken('W')
    store.resolvedWorkspaceId = 'W'
    const res = await app.request('/pod-config/ws%3Aproj%3Ap1', { headers: WS_TOKEN })
    expect(res.status).toBe(200)
    const body = await res.json() as { env: Record<string, string> }
    expect(JSON.parse(body.env.AI_PROXY_TOKENS)).toEqual({ p1: 'fresh-token-p1' })
    expect(body.env.AI_PROXY_TOKEN).toBe('fresh-token-p1')
  })

  test('401 for `ws:proj:<anchor>` in another workspace', async () => {
    asWorkspaceToken('W')
    store.resolvedWorkspaceId = 'OTHER'
    const res = await app.request('/pod-config/ws%3Aproj%3Ap2', { headers: WS_TOKEN })
    expect(res.status).toBe(401)
    expect(store.workspaceEnvCalls).toEqual([])
  })

  test('404 for `ws:proj:<anchor>` naming no project', async () => {
    asWorkspaceToken('W')
    store.resolvedWorkspaceId = null
    const res = await app.request('/pod-config/ws%3Aproj%3Amissing', { headers: WS_TOKEN })
    expect(res.status).toBe(404)
  })

  test('400 for a key that starts `ws:` but names nothing', async () => {
    const bare = await app.request('/pod-config/ws%3A', { headers: SA })
    expect(bare.status).toBe(400)
    const anchorless = await app.request('/pod-config/ws%3Aproj%3A', { headers: SA })
    expect(anchorless.status).toBe(400)
  })

  test('500 when the env builder throws', async () => {
    asWorkspaceToken('W')
    store.workspaceEnvThrow = new Error('vault down')
    const res = await app.request('/pod-config/ws%3AW', { headers: WS_TOKEN })
    expect(res.status).toBe(500)
  })
})

// ─── GET /whoami/:serviceName ───────────────────────────────────────────────

describe('GET /whoami/:serviceName', () => {
  test('400 on invalid service name', async () => {
    const res = await app.request('/whoami/Bad_Name!', { headers: SA })
    expect(res.status).toBe(400)
  })
  test('401 when no Authorization header', async () => {
    const res = await app.request('/whoami/svc-foo')
    expect(res.status).toBe(401)
  })
  test('401 when Authorization is not Bearer', async () => {
    const res = await app.request('/whoami/svc-foo', { headers: { Authorization: 'X' } })
    expect(res.status).toBe(401)
  })
  test('403 when validatePodToken returns null', async () => {
    store.podIdentity = null
    const res = await app.request('/whoami/svc-foo', { headers: SA })
    expect(res.status).toBe(403)
  })
  test('200 returns projectId', async () => {
    const res = await app.request('/whoami/svc-foo', { headers: SA })
    const body = await res.json()
    expect(body).toEqual({ projectId: 'proj-99' })
  })
  test('200 with null projectId when not found', async () => {
    store.prismaProject = null
    const res = await app.request('/whoami/svc-foo', { headers: SA })
    expect((await res.json()).projectId).toBeNull()
  })
  test('500 when prisma throws', async () => {
    store.prismaProjectThrow = new Error('db')
    const res = await app.request('/whoami/svc-foo', { headers: SA })
    expect(res.status).toBe(500)
  })
})

// ─── POST /heartbeat/complete ───────────────────────────────────────────────

describe('POST /heartbeat/complete', () => {
  test('400 when projectId missing', async () => {
    const res = await app.request('/heartbeat/complete', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/heartbeat/complete', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(401)
  })
  test('200 happy path with SA token', async () => {
    const res = await app.request('/heartbeat/complete', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })
  test('200 with runtime token in local mode', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p1' }
    const res = await app.request('/heartbeat/complete', {
      method: 'POST',
      headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(200)
  })
  test('200 with runtime token in production (metal: no SA token, no SHOGO_LOCAL_MODE)', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p1' }
    const res = await app.request('/heartbeat/complete', {
      method: 'POST',
      headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(200)
  })
  test('200 when SA token fails TokenReview but a valid runtime token is also present', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p1' }
    const res = await app.request('/heartbeat/complete', {
      method: 'POST',
      headers: { Authorization: 'Bearer stale-sa', 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(200)
  })
  test('401 when runtime token mismatches projectId in local mode', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'other' }
    const res = await app.request('/heartbeat/complete', {
      method: 'POST',
      headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(401)
  })
  test('401 when runtime token verify fails', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'expired' }
    const res = await app.request('/heartbeat/complete', {
      method: 'POST',
      headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(401)
  })
  test('500 when prisma updateMany throws', async () => {
    store.agentConfigUpdateThrow = new Error('db')
    const res = await app.request('/heartbeat/complete', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ projectId: 'p1' }),
    })
    expect(res.status).toBe(500)
  })
})

// ─── PUT /heartbeat/config/:projectId ───────────────────────────────────────

describe('PUT /heartbeat/config/:projectId', () => {
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/heartbeat/config/p1', {
      method: 'PUT', headers: { ...JSON_H }, body: JSON.stringify({}),
    })
    expect(res.status).toBe(401)
  })
  test('404 when agent config not found', async () => {
    store.heartbeatError = { code: 'not_found', message: 'nope' }
    const res = await app.request('/heartbeat/config/p1', {
      method: 'PUT', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ heartbeatEnabled: true }),
    })
    expect(res.status).toBe(404)
  })
  test('402 when the workspace plan does not allow heartbeats', async () => {
    store.heartbeatError = { code: 'paywall', message: 'upgrade to enable heartbeat' }
    const res = await app.request('/heartbeat/config/p1', {
      method: 'PUT', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ heartbeatEnabled: true }),
    })
    expect(res.status).toBe(402)
    const body = await res.json()
    expect(body.error.code).toBe('paywall')
  })
  test('200 enables, schedules next heartbeat, and goes through the config service', async () => {
    const res = await app.request('/heartbeat/config/p1', {
      method: 'PUT', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({
        heartbeatEnabled: true, heartbeatInterval: 120,
        quietHoursStart: '22:00', quietHoursEnd: '07:00', quietHoursTimezone: 'UTC',
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.nextHeartbeatAt).toBeTruthy()
    expect(store.heartbeatCalls).toHaveLength(1)
    expect(store.heartbeatCalls[0].projectId).toBe('p1')
    expect(store.heartbeatCalls[0].patch).toMatchObject({ heartbeatEnabled: true, heartbeatInterval: 120, quietHoursStart: '22:00' })
    expect(store.heartbeatCalls[0].opts).toMatchObject({ alwaysReschedule: true })
  })
  test('200 disables and clears next heartbeat', async () => {
    const res = await app.request('/heartbeat/config/p1', {
      method: 'PUT', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ heartbeatEnabled: false }),
    })
    const body = await res.json()
    expect(body.nextHeartbeatAt).toBeNull()
  })
  test('500 when the config service throws', async () => {
    store.heartbeatThrow = new Error('db')
    const res = await app.request('/heartbeat/config/p1', {
      method: 'PUT', headers: { ...SA, ...JSON_H }, body: JSON.stringify({}),
    })
    expect(res.status).toBe(500)
  })
})

// ─── POST /validate-preview-token ───────────────────────────────────────────

describe('POST /validate-preview-token', () => {
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(401)
  })
  test('400 when body is not JSON', async () => {
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: '{not-json',
    })
    expect(res.status).toBe(400)
  })
  test('400 when token missing', async () => {
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })
  test('400 when token is not a string', async () => {
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 123 }),
    })
    expect(res.status).toBe(400)
  })
  test('200 valid: false when verify returns null', async () => {
    store.previewVerify = null
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    const body = await res.json()
    expect(body).toEqual({ valid: false })
  })
  test('200 valid: true with payload', async () => {
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    const body = await res.json()
    expect(body).toEqual({ valid: true, projectId: 'proj-1', exp: 1700000000 })
  })
})

// ─── POST /validate-runtime-token ───────────────────────────────────────────

describe('POST /validate-runtime-token', () => {
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(401)
  })
  test('400 when body is not JSON', async () => {
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: '!',
    })
    expect(res.status).toBe(400)
  })
  test('400 when token missing', async () => {
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })
  test('200 valid: false when verify fails', async () => {
    store.runtimeVerify = { ok: false, reason: 'bad-sig' }
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    const body = await res.json()
    expect(body).toEqual({ valid: false, reason: 'bad-sig' })
  })
  test('200 valid: true with payload', async () => {
    store.runtimeVerify = { ok: true, projectId: 'p1', format: 'v1' }
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 't', expectedProjectId: 'p1' }),
    })
    const body = await res.json()
    expect(body).toEqual({ valid: true, projectId: 'p1', format: 'v1' })
  })
  test('200 valid workspace token returns workspaceId', async () => {
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 'wrt_v1_ws-1_abc' }),
    })
    const body = await res.json()
    expect(body).toEqual({ valid: true, workspaceId: 'ws-1', format: 'wrt_v1' })
  })
  test('rejects a workspace token the verifier does not accept', async () => {
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: false, reason: 'bad_hmac' }
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 'wrt_v1_ws-1_nope' }),
    })
    const body = await res.json()
    expect(body).toEqual({ valid: false, reason: 'bad_hmac' })
  })
})

// ─── GET /subagent-overrides/resolve ────────────────────────────────────────

describe('GET /subagent-overrides/resolve', () => {
  test('400 when workspaceId missing', async () => {
    const res = await app.request('/subagent-overrides/resolve?agentType=reviewer', { headers: SA })
    expect(res.status).toBe(400)
  })
  test('400 when agentType missing', async () => {
    const res = await app.request('/subagent-overrides/resolve?workspaceId=w1', { headers: SA })
    expect(res.status).toBe(400)
  })
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/subagent-overrides/resolve?workspaceId=w1&agentType=reviewer')
    expect(res.status).toBe(401)
  })
  test('200 returns override when present', async () => {
    store.override = { model: 'haiku', provider: 'anthropic', source: 'workspace' }
    const res = await app.request('/subagent-overrides/resolve?workspaceId=w1&agentType=reviewer&projectId=p1&bucketKey=run-1', { headers: SA })
    const body = await res.json()
    expect(body.override).toBeTruthy()
    expect(body.experiment).toBeNull()
  })
  test('200 falls back to experiment when no override', async () => {
    store.experiment = { model: 'sonnet', source: 'experiment' }
    const res = await app.request('/subagent-overrides/resolve?workspaceId=w1&agentType=reviewer', { headers: SA })
    const body = await res.json()
    expect(body.override).toBeNull()
    expect(body.experiment.model).toBe('sonnet')
  })
  test('500 when resolve throws', async () => {
    store.overrideThrow = new Error('boom')
    const res = await app.request('/subagent-overrides/resolve?workspaceId=w1&agentType=reviewer', { headers: SA })
    expect(res.status).toBe(500)
  })
})

// ─── POST /agent-cost-metrics ───────────────────────────────────────────────

describe('POST /agent-cost-metrics', () => {
  test('400 when body is not JSON', async () => {
    const res = await app.request('/agent-cost-metrics', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: '!',
    })
    expect(res.status).toBe(400)
  })
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/agent-cost-metrics', {
      method: 'POST', headers: { ...JSON_H },
      body: JSON.stringify({ workspaceId: 'w', agentType: 't', model: 'm' }),
    })
    expect(res.status).toBe(401)
  })
  test('400 when required fields missing', async () => {
    const res = await app.request('/agent-cost-metrics', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ workspaceId: 'w' }),
    })
    expect(res.status).toBe(400)
  })
  test('200 happy path applies numberOr defaults + boolean flags', async () => {
    const res = await app.request('/agent-cost-metrics', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({
        workspaceId: 'w', projectId: 'p', agentRunId: 'r1',
        agentType: 'reviewer', model: 'sonnet',
        inputTokens: 1, outputTokens: 2,
        // cachedInputTokens omitted -> numberOr fallback
        toolCalls: 'not-a-number', // numberOr fallback
        creditCost: NaN, // Infinity check fallback
        wallTimeMs: 10,
        success: false, hitMaxTurns: true, loopDetected: true,
        escalated: true, responseEmpty: true,
      }),
    })
    expect(res.status).toBe(200)
    expect(store.recordedMetric.success).toBe(false)
    expect(store.recordedMetric.hitMaxTurns).toBe(true)
    expect(store.recordedMetric.cachedInputTokens).toBe(0)
    expect(store.recordedMetric.toolCalls).toBe(0)
    expect(store.recordedMetric.creditCost).toBe(0)
  })
  test('200 default success=true when not present', async () => {
    const res = await app.request('/agent-cost-metrics', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ workspaceId: 'w', agentType: 't', model: 'm' }),
    })
    expect(res.status).toBe(200)
    expect(store.recordedMetric.success).toBe(true)
  })
  test('500 when recordAgentCostMetric throws', async () => {
    store.recordMetricThrow = new Error('db')
    const res = await app.request('/agent-cost-metrics', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ workspaceId: 'w', agentType: 't', model: 'm' }),
    })
    expect(res.status).toBe(500)
  })

  // The target workspace arrives in the body, so it cannot be inferred from
  // the URL. A runtime token is a project/workspace capability an agent can
  // read out of its own env — without a cross-check any pod could write
  // analytics rows (and skew model-quality scoring) for another workspace.
  describe('workspace scoping for runtime-token callers', () => {
    test('200 when a project token resolves to the body workspaceId', async () => {
      delete process.env.SHOGO_LOCAL_MODE
      store.podIdentity = null
      store.runtimeVerify = { ok: true, projectId: 'proj-1' }
      store.resolvedWorkspaceId = 'ws-1'
      const res = await app.request('/agent-cost-metrics', {
        method: 'POST', headers: { 'x-runtime-token': 'rt', ...JSON_H },
        body: JSON.stringify({ workspaceId: 'ws-1', projectId: 'proj-1', agentType: 't', model: 'm' }),
      })
      expect(res.status).toBe(200)
    })

    test('403 when a project token belongs to a different workspace', async () => {
      delete process.env.SHOGO_LOCAL_MODE
      store.podIdentity = null
      store.runtimeVerify = { ok: true, projectId: 'proj-1' }
      store.resolvedWorkspaceId = 'ws-mine'
      const res = await app.request('/agent-cost-metrics', {
        method: 'POST', headers: { 'x-runtime-token': 'rt', ...JSON_H },
        body: JSON.stringify({ workspaceId: 'ws-someone-else', projectId: 'proj-1', agentType: 't', model: 'm' }),
      })
      // A valid token for another workspace is a cross-workspace refusal, not a
      // bad credential (SHO-389).
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('cross_workspace_forbidden')
      expect(store.recordedMetric).toBeNull()
    })

    test('403 when a workspace token targets another workspace', async () => {
      delete process.env.SHOGO_LOCAL_MODE
      store.podIdentity = null
      store.runtimeVerify = { ok: false, reason: 'malformed' }
      store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
      const res = await app.request('/agent-cost-metrics', {
        method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H },
        body: JSON.stringify({ workspaceId: 'ws-2', agentType: 't', model: 'm' }),
      })
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('cross_workspace_forbidden')
      expect(store.recordedMetric).toBeNull()
    })

    test('200 when a workspace token targets its own workspace', async () => {
      delete process.env.SHOGO_LOCAL_MODE
      store.podIdentity = null
      store.runtimeVerify = { ok: false, reason: 'malformed' }
      store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
      const res = await app.request('/agent-cost-metrics', {
        method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H },
        body: JSON.stringify({ workspaceId: 'ws-1', agentType: 't', model: 'm' }),
      })
      expect(res.status).toBe(200)
    })

    test('SA callers stay unrestricted (cluster-internal)', async () => {
      store.resolvedWorkspaceId = 'ws-unrelated'
      const res = await app.request('/agent-cost-metrics', {
        method: 'POST', headers: { ...SA, ...JSON_H },
        body: JSON.stringify({ workspaceId: 'any-ws', agentType: 't', model: 'm' }),
      })
      expect(res.status).toBe(200)
    })
  })
})

// ─── POST /agent-eval-results ───────────────────────────────────────────────

describe('POST /agent-eval-results', () => {
  test('400 when body is not JSON', async () => {
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: '!',
    })
    expect(res.status).toBe(400)
  })
  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...JSON_H },
      body: JSON.stringify({ agentType: 't', model: 'm', suite: 's' }),
    })
    expect(res.status).toBe(401)
  })
  test('400 when required fields missing', async () => {
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ agentType: 't' }),
    })
    expect(res.status).toBe(400)
  })
  // A workspaceId-less row is the global anchor every workspace's
  // recommendation gate reads, so writing one needs a cluster credential.
  test('401 when a runtime token tries to write a global (workspace-less) row', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'proj-1' }
    store.resolvedWorkspaceId = 'ws-1'
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ agentType: 't', model: 'm', suite: 's', totalCases: 2, passedCases: 1 }),
    })
    expect(res.status).toBe(401)
    expect(store.recordedEval).toBeNull()
  })
  test('200 when a runtime token writes a row scoped to its own workspace', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'proj-1' }
    store.resolvedWorkspaceId = 'ws-1'
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({
        workspaceId: 'ws-1', agentType: 't', model: 'm', suite: 's',
        totalCases: 2, passedCases: 1,
      }),
    })
    expect(res.status).toBe(200)
    expect(store.recordedEval.workspaceId).toBe('ws-1')
  })
  test('400 when totalCases <= 0', async () => {
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ agentType: 't', model: 'm', suite: 's', totalCases: 0, passedCases: 0 }),
    })
    expect(res.status).toBe(400)
  })
  test('400 when passedCases out of range', async () => {
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ agentType: 't', model: 'm', suite: 's', totalCases: 10, passedCases: -1 }),
    })
    expect(res.status).toBe(400)
    const res2 = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ agentType: 't', model: 'm', suite: 's', totalCases: 10, passedCases: 11 }),
    })
    expect(res2.status).toBe(400)
  })
  test('200 happy path with full payload', async () => {
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({
        workspaceId: 'w', agentType: 't', model: 'm', provider: 'anthropic',
        suite: 'nightly', totalCases: 10, passedCases: 9,
        avgWallTimeMs: 100, avgCreditCost: 0.05,
        commitSha: 'abc', metadata: { branch: 'main' },
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ ok: true, id: 'ev1', passRate: 0.9 })
    expect(store.recordedEval.metadata).toEqual({ branch: 'main' })
  })
  test('200 with minimal payload — null workspace, no metadata', async () => {
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({
        agentType: 't', model: 'm', suite: 's', totalCases: 5, passedCases: 5,
      }),
    })
    expect(res.status).toBe(200)
    expect(store.recordedEval.workspaceId).toBeNull()
    expect(store.recordedEval.metadata).toBeUndefined()
  })
  test('500 when recordAgentEvalResult throws', async () => {
    store.recordEvalThrow = new Error('db')
    const res = await app.request('/agent-eval-results', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ agentType: 't', model: 'm', suite: 's', totalCases: 1, passedCases: 1 }),
    })
    expect(res.status).toBe(500)
  })
})

describe('wave-4A-c remaining gaps', () => {
  test('local-mode runtime-token validateAuth without projectId (preview-token route)', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p1' }
    const res = await app.request('/validate-preview-token', {
      method: 'POST',
      headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(200)
  })

  test('500 when verifyPreviewToken itself throws', async () => {
    store.previewVerifyThrow = new Error('jwt boom')
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(500)
  })

  test('500 when verifyRuntimeToken itself throws', async () => {
    store.runtimeVerifyThrow = new Error('rt boom')
    const res = await app.request('/validate-runtime-token', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(500)
  })
})

// ─── GET /projects/:projectId/trust ─────────────────────────────────────────
//
// Authoritative trust read used by the runtime's TrustResolver.
// Bug fixed: trust used to be a spawn-time env snapshot; this endpoint
// is the live source the resolver fetches from at every chat turn (and
// on demand via POST /internal/refresh-trust).
describe('GET /projects/:projectId/trust', () => {
  test('400 when projectId path param is empty', async () => {
    // Hono won't even match the route with an empty :projectId, but
    // verify we don't 500 on weird inputs that resolve to ''.
    const res = await app.request('/projects//trust', { headers: { ...SA } })
    expect([400, 404]).toContain(res.status)
  })

  test('401 when no auth headers', async () => {
    const res = await app.request('/projects/p1/trust')
    expect(res.status).toBe(401)
  })

  test('403 when SA token is invalid and not local mode', async () => {
    store.podIdentity = null
    const res = await app.request('/projects/p1/trust', { headers: { ...SA } })
    expect(res.status).toBe(401)
  })

  test('404 when project does not exist', async () => {
    store.prismaProjectFindUnique = null
    const res = await app.request('/projects/missing/trust', { headers: { ...SA } })
    expect(res.status).toBe(404)
  })

  test('200 returns trusted/external with folder ordering (primary first, then by lastOpenedAt desc)', async () => {
    store.prismaProjectFindUnique = {
      trustLevel: 'trusted',
      workingMode: 'external',
      projectFolders: [
        { path: '/work/older', isPrimary: false, lastOpenedAt: new Date('2026-01-01') },
        { path: '/work/primary', isPrimary: true, lastOpenedAt: new Date('2025-01-01') },
        { path: '/work/newer', isPrimary: false, lastOpenedAt: new Date('2026-05-01') },
      ],
    }
    const res = await app.request('/projects/p1/trust', { headers: { ...SA } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      trustLevel: 'trusted',
      workingMode: 'external',
      linkedFolders: ['/work/primary', '/work/newer', '/work/older'],
    })
  })

  test('200 normalizes unknown trustLevel/workingMode to safe defaults', async () => {
    // The runtime expects strict 'trusted'|'restricted' and 'managed'|'external'.
    // Anything else from the DB must collapse to the safe default
    // (trusted unless explicitly restricted; managed unless explicitly external)
    // so the resolver never sees ambiguous values.
    store.prismaProjectFindUnique = {
      trustLevel: 'something-weird',
      workingMode: null,
      projectFolders: [],
    }
    const res = await app.request('/projects/p1/trust', { headers: { ...SA } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      trustLevel: 'trusted',
      workingMode: 'managed',
      linkedFolders: [],
    })
  })

  test('200 maps restricted/managed combo correctly', async () => {
    store.prismaProjectFindUnique = {
      trustLevel: 'restricted',
      workingMode: 'managed',
      projectFolders: [],
    }
    const res = await app.request('/projects/p1/trust', { headers: { ...SA } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      trustLevel: 'restricted',
      workingMode: 'managed',
      linkedFolders: [],
    })
  })

  test('200 handles folders with null lastOpenedAt (treats as oldest)', async () => {
    store.prismaProjectFindUnique = {
      trustLevel: 'trusted',
      workingMode: 'external',
      projectFolders: [
        { path: '/never-opened', isPrimary: false, lastOpenedAt: null },
        { path: '/opened', isPrimary: false, lastOpenedAt: new Date('2026-05-01') },
      ],
    }
    const res = await app.request('/projects/p1/trust', { headers: { ...SA } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { linkedFolders: string[] }
    expect(body.linkedFolders).toEqual(['/opened', '/never-opened'])
  })

  test('200 with runtime token in local mode', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p-local' }
    store.prismaProjectFindUnique = {
      trustLevel: 'trusted',
      workingMode: 'external',
      projectFolders: [],
    }
    const res = await app.request('/projects/p-local/trust', {
      headers: { 'x-runtime-token': 'rt' },
    })
    expect(res.status).toBe(200)
  })

  test('401 when runtime token belongs to a different project (local mode)', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'someone-else' }
    const res = await app.request('/projects/mine/trust', {
      headers: { 'x-runtime-token': 'rt' },
    })
    expect(res.status).toBe(401)
  })

  test('500 when prisma throws', async () => {
    store.prismaProjectFindUniqueThrow = new Error('db down')
    const res = await app.request('/projects/p1/trust', { headers: { ...SA } })
    expect(res.status).toBe(500)
  })
})

// ─── POST /projects/:projectId/checkpoints/record ───────────────────────────
//
// Pod-owned git_only: the runtime pod commits locally + persists `.git`, then
// POSTs the commit metadata here so the ProjectCheckpoint row exists (the old
// post-receive hook can't fire — there's no per-turn push).
describe('POST /projects/:projectId/checkpoints/record', () => {
  const SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0'
  const body = {
    commitSha: SHA,
    commitMessage: 'auto: turn complete',
    branch: 'main',
    filesChanged: 3,
    additions: 12,
    deletions: 4,
  }

  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/projects/p1/checkpoints/record', {
      method: 'POST', headers: { ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(401)
  })

  test('400 when commitSha missing or malformed', async () => {
    const res = await app.request('/projects/p1/checkpoints/record', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ ...body, commitSha: 'nope!' }),
    })
    expect(res.status).toBe(400)
  })

  test('200 inserts a row with the supplied metadata', async () => {
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    expect((await res.json())).toEqual({ ok: true, id: 'cp-new' })
    expect(store.createdCheckpoint).toMatchObject({
      projectId: 'proj-x',
      commitSha: SHA,
      commitMessage: 'auto: turn complete',
      branch: 'main',
      includesDb: false,
      filesChanged: 3,
      additions: 12,
      deletions: 4,
      isAutomatic: true,
    })
  })

  test('200 dedupes when a row for the sha already exists (no insert)', async () => {
    store.checkpointExisting = { id: 'cp-existing' }
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, id: 'cp-existing', deduped: true })
    expect(store.createdCheckpoint).toBeNull()
  })

  test('falls back to defaults for missing optional fields', async () => {
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ commitSha: SHA }),
    })
    expect(res.status).toBe(200)
    expect(store.createdCheckpoint).toMatchObject({
      commitMessage: '(no message)',
      branch: 'main',
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      isAutomatic: true,
    })
  })

  test('500 when prisma create throws', async () => {
    store.checkpointCreateThrow = new Error('db down')
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(500)
  })
})

describe('validateAuth: local mode with no runtime token header', () => {
  test('returns false (route 401) when SHOGO_LOCAL_MODE=true but x-runtime-token missing', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    const res = await app.request('/validate-preview-token', {
      method: 'POST',
      headers: { ...JSON_H },
      body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(401)
  })
})

// ─── validateAuth: workspace (merged-root) runtime tokens ───────────────────
//
// Workspace runtimes present a `wrt_v1_*` token, which `verifyRuntimeToken`
// rejects as malformed. The local-mode branch must fall back to
// `verifyWorkspaceRuntimeToken` and enforce project→workspace membership for
// project-scoped routes (regression: pod→API 401s for checkpoints, heartbeat,
// cost metrics, etc.).
describe('validateAuth: workspace runtime token', () => {
  const SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0'
  const body = { commitSha: SHA, commitMessage: 'auto', branch: 'main', filesChanged: 0, additions: 0, deletions: 0 }

  test('200 when workspace token is valid and the project belongs to that workspace (production)', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
    store.resolvedWorkspaceId = 'ws-1'
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, id: 'cp-new' })
  })

  test('401 when workspace token is valid but the project is in a different workspace', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
    store.resolvedWorkspaceId = 'ws-other'
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(401)
  })

  test('401 when the project has no workspace mapping', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
    store.resolvedWorkspaceId = null
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(401)
  })

  test('401 when the workspace token fails verification (bad hmac)', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: false, reason: 'bad_hmac' }
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(401)
  })

  test('200 for a route without projectId when the workspace token is valid', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }
    store.previewVerify = { projectId: 'p1', exp: 1700000000 }
    const res = await app.request('/validate-preview-token', {
      method: 'POST', headers: { 'x-runtime-token': 'wrt', ...JSON_H }, body: JSON.stringify({ token: 't' }),
    })
    expect(res.status).toBe(200)
  })

  test('project token still authenticates (regression) without consulting the workspace verifier', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'proj-x' }
    store.workspaceVerify = { ok: false, reason: 'malformed' }
    const res = await app.request('/projects/proj-x/checkpoints/record', {
      method: 'POST', headers: { 'x-runtime-token': 'rt', ...JSON_H }, body: JSON.stringify(body),
    })
    expect(res.status).toBe(200)
  })
})

// ─── GET /projects/:projectId/publish ───────────────────────────────────────
//
// Read-only publish-state probe the agent's `publish` tool uses to tell a first
// publish (no subdomain yet → must confirm with the user) from a republish
// (reuse the live subdomain).
describe('GET /projects/:projectId/publish', () => {
  test('401 when no auth headers', async () => {
    const res = await app.request('/projects/p1/publish')
    expect(res.status).toBe(401)
  })

  test('404 when project does not exist', async () => {
    store.prismaProjectFindUnique = null
    const res = await app.request('/projects/missing/publish', { headers: { ...SA } })
    expect(res.status).toBe(404)
  })

  test('200 reports the live subdomain + flags for a published project', async () => {
    store.prismaProjectFindUnique = {
      publishedSubdomain: 'my-site',
      publishedAt: new Date('2026-01-02T03:04:05.000Z'),
      accessLevel: 'public',
      sitePasswordHash: null,
      publishStatus: 'published',
    }
    const res = await app.request('/projects/p1/publish', { headers: { ...SA } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      // The row this answer describes: production unless the caller asks for
      // staging (SHO-542).
      environment: 'production',
      published: true,
      subdomain: 'my-site',
      publishedAt: new Date('2026-01-02T03:04:05.000Z').getTime(),
      accessLevel: 'public',
      hasPassword: false,
      publishStatus: 'published',
      // A settled publish: no error code or reason, and nothing to describe.
      publishError: null,
      publishErrorMessage: null,
      publishErrorDetails: null,
    })
  })

  test('200 reports unpublished (no subdomain) with hasPassword when a hash is set', async () => {
    store.prismaProjectFindUnique = {
      publishedSubdomain: null,
      publishedAt: null,
      accessLevel: 'password',
      sitePasswordHash: 'argon2-hash',
      publishStatus: null,
    }
    const res = await app.request('/projects/p1/publish', { headers: { ...SA } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      environment: 'production',
      published: false,
      subdomain: null,
      publishedAt: null,
      accessLevel: 'password',
      hasPassword: true,
      publishStatus: null,
      publishError: null,
      publishErrorMessage: null,
      publishErrorDetails: null,
    })
  })

  test('200 with runtime token in production (metal-shaped, no SHOGO_LOCAL_MODE)', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p-local' }
    store.prismaProjectFindUnique = {
      publishedSubdomain: null,
      publishedAt: null,
      accessLevel: 'public',
      sitePasswordHash: null,
      publishStatus: null,
    }
    const res = await app.request('/projects/p-local/publish', {
      headers: { 'x-runtime-token': 'rt' },
    })
    expect(res.status).toBe(200)
  })

  test('500 when prisma throws', async () => {
    store.prismaProjectFindUniqueThrow = new Error('db down')
    const res = await app.request('/projects/p1/publish', { headers: { ...SA } })
    expect(res.status).toBe(500)
  })
})

// ─── POST /projects/:projectId/publish ──────────────────────────────────────
//
// Cluster-internal mirror of the session-authenticated POST /projects/:id/publish
// so the agent's publish tool can deploy `{subdomain}.shogo.one` from the pod.
// Delegates to the shared `publishProject` service (mocked here).
describe('POST /projects/:projectId/publish', () => {
  // Accepted, not finished: the pipeline runs in the background (SHO-542) and
  // the tool follows the GET until it settles.
  const ok = {
    ok: true,
    status: 202,
    accepted: true,
    publishStatus: 'building',
    url: 'https://my-site.shogo.one',
    subdomain: 'my-site',
    environment: 'production',
  }

  test('401 when auth fails', async () => {
    store.podIdentity = null
    const res = await app.request('/projects/p1/publish', {
      method: 'POST', headers: { ...JSON_H }, body: JSON.stringify({ subdomain: 'my-site' }),
    })
    expect(res.status).toBe(401)
  })

  test('400 when body is not JSON', async () => {
    const res = await app.request('/projects/p1/publish', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: '{not-json',
    })
    expect(res.status).toBe(400)
  })

  test('forwards a missing subdomain untouched — the shared runner owns subdomain_required', async () => {
    // The route used to pre-empt the runner with its own check and `?? ''`,
    // which is why a re-publish of a live app could not omit the name (SHO-559).
    // Refusal and fallback both belong to `preparePublish`.
    store.publishResult = {
      ok: false,
      status: 400,
      code: 'subdomain_required',
      message: 'A subdomain is required for the first publish.',
    }
    const res = await app.request('/projects/p1/publish', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('subdomain_required')
    expect(store.publishCalledWith).toEqual({
      projectId: 'p1',
      opts: {
        subdomain: undefined, accessLevel: undefined, password: undefined,
        siteTitle: undefined, siteDescription: undefined,
        environment: 'production',
        allowDataLoss: false,
      },
    })
  })

  test('202 accepts and forwards options to startPublish', async () => {
    store.publishResult = ok
    const res = await app.request('/projects/proj-x/publish', {
      method: 'POST', headers: { ...SA, ...JSON_H },
      body: JSON.stringify({
        subdomain: 'my-site', accessLevel: 'public',
        siteTitle: 'My Site', siteDescription: 'desc',
      }),
    })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({
      ok: true,
      accepted: true,
      status: 'building',
      subdomain: 'my-site',
      url: 'https://my-site.shogo.one',
      environment: 'production',
    })
    expect(store.publishCalledWith).toEqual({
      projectId: 'proj-x',
      opts: {
        subdomain: 'my-site', accessLevel: 'public', password: undefined,
        siteTitle: 'My Site', siteDescription: 'desc',
        environment: 'production',
        // Publishing with a schema change that would destroy data is refused
        // unless the caller explicitly accepts the loss (SHO-308 §1).
        allowDataLoss: false,
      },
    })
  })

  test('maps a structured startPublish refusal to its status + code', async () => {
    store.publishResult = { ok: false, code: 'subdomain_taken', message: 'Taken', status: 409 }
    const res = await app.request('/projects/proj-x/publish', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ subdomain: 'taken' }),
    })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toEqual({ code: 'subdomain_taken', message: 'Taken' })
  })

  test('500 when startPublish throws', async () => {
    store.publishThrow = new Error('knative down')
    const res = await app.request('/projects/proj-x/publish', {
      method: 'POST', headers: { ...SA, ...JSON_H }, body: JSON.stringify({ subdomain: 'my-site' }),
    })
    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('publish_failed')
  })

  test('202 with runtime token in production (metal-shaped, no SHOGO_LOCAL_MODE)', async () => {
    delete process.env.SHOGO_LOCAL_MODE
    store.podIdentity = null
    store.runtimeVerify = { ok: true, projectId: 'p-local' }
    store.publishResult = ok
    const res = await app.request('/projects/p-local/publish', {
      method: 'POST', headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ subdomain: 'my-site' }),
    })
    expect(res.status).toBe(202)
  })
})

// ─── POST /projects/:projectId/shared-files ─────────────────────────────────

describe('POST /projects/:projectId/shared-files', () => {
  test('mints a project/workspace-bound expiring URL', async () => {
    const previousOrigin = process.env.SHOGO_PUBLIC_API_URL
    const previousSecret = process.env.BETTER_AUTH_SECRET
    process.env.SHOGO_PUBLIC_API_URL = 'https://api.example'
    process.env.BETTER_AUTH_SECRET = 'internal-shared-file-test-secret'
    store.prismaProjectFindUnique = { workspaceId: 'ws-1' }

    try {
      const res = await app.request('/projects/proj-x/shared-files', {
        method: 'POST',
        headers: { ...SA, ...JSON_H },
        body: JSON.stringify({ path: 'reports/final report.pdf', expiresInDays: 30 }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { url: string; expiresAt: string; path: string }
      expect(body.url).toMatch(/^https:\/\/api\.example\/api\/f\//)
      expect(body.path).toBe('reports/final report.pdf')
      expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now())

      const token = body.url.split('/f/')[1]
      const payload = verifySharedFileToken(token)
      expect(payload?.projectId).toBe('proj-x')
      expect(payload?.workspaceId).toBe('ws-1')
      expect(payload?.path).toBe('reports/final report.pdf')
      expect(payload!.exp - payload!.iat).toBe(7 * 24 * 60 * 60)
    } finally {
      if (previousOrigin === undefined) delete process.env.SHOGO_PUBLIC_API_URL
      else process.env.SHOGO_PUBLIC_API_URL = previousOrigin
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET
      else process.env.BETTER_AUTH_SECRET = previousSecret
    }
  })

  test('rejects traversal paths', async () => {
    const res = await app.request('/projects/proj-x/shared-files', {
      method: 'POST',
      headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ path: '../secret.txt' }),
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('invalid_path')
  })
})

// ─── POST /workspaces/:workspaceId/shared-files ─────────────────────────────

describe('POST /workspaces/:workspaceId/shared-files', () => {
  test('mints a workspace-bound link for the workspace runtime that owns it', async () => {
    const previousOrigin = process.env.SHOGO_PUBLIC_API_URL
    const previousSecret = process.env.BETTER_AUTH_SECRET
    process.env.SHOGO_PUBLIC_API_URL = 'https://api.example'
    process.env.BETTER_AUTH_SECRET = 'internal-shared-file-test-secret'
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-1' }

    try {
      const res = await app.request('/workspaces/ws-1/shared-files', {
        method: 'POST',
        headers: { 'x-runtime-token': 'wrt', ...JSON_H },
        body: JSON.stringify({ path: 'exports/summary.xlsx', expiresInDays: 2 }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { url: string; expiresAt: string; path: string }
      expect(body.url).toMatch(/^https:\/\/api\.example\/api\/f\//)
      expect(body.path).toBe('exports/summary.xlsx')

      const payload = verifySharedFileToken(body.url.split('/f/')[1])
      expect(payload?.workspaceId).toBe('ws-1')
      expect(payload?.projectId).toBeUndefined()
      expect(payload!.exp - payload!.iat).toBe(2 * 24 * 60 * 60)
    } finally {
      if (previousOrigin === undefined) delete process.env.SHOGO_PUBLIC_API_URL
      else process.env.SHOGO_PUBLIC_API_URL = previousOrigin
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET
      else process.env.BETTER_AUTH_SECRET = previousSecret
    }
  })

  test('403 for another workspace token, 401 for a project token', async () => {
    store.podIdentity = null
    store.runtimeVerify = { ok: false, reason: 'malformed' }
    store.workspaceVerify = { ok: true, workspaceId: 'ws-other' }
    const otherWorkspace = await app.request('/workspaces/ws-1/shared-files', {
      method: 'POST',
      headers: { 'x-runtime-token': 'wrt', ...JSON_H },
      body: JSON.stringify({ path: 'exports/summary.xlsx' }),
    })
    // A workspace token for another workspace is refused as a cross-workspace
    // call (SHO-389); a project token that cannot be verified is still a 401.
    expect(otherWorkspace.status).toBe(403)

    store.runtimeVerify = { ok: true, projectId: 'proj-x' }
    store.workspaceVerify = null
    const projectToken = await app.request('/workspaces/ws-1/shared-files', {
      method: 'POST',
      headers: { 'x-runtime-token': 'rt', ...JSON_H },
      body: JSON.stringify({ path: 'exports/summary.xlsx' }),
    })
    expect(projectToken.status).toBe(401)
  })
})

// ─── POST /shared-files: desktop signs the path it can serve ─────────────────

describe('POST /shared-files with a resolved target', () => {
  // Desktop injects the same resolver the download route uses, so a
  // workspace-relative path becomes project-relative before it is signed
  // (SHO-67). Without the option (cloud) the route signs verbatim.
  function desktopApp(paths: Record<string, string>) {
    const asked: Array<{ projectId?: string; path: string }> = []
    const app = runtimeInternalRoutes({
      authenticate: async () => ({ kind: 'sa' }),
      resolveSharedFileTarget: async (scope) => {
        asked.push({ projectId: scope.projectId, path: scope.path })
        const normalizedPath = paths[scope.path]
        return normalizedPath ? { target: `/srv/${normalizedPath}`, normalizedPath } : null
      },
    })
    return { app, asked }
  }

  test('a project link signs the path the download route will resolve', async () => {
    const previousSecret = process.env.BETTER_AUTH_SECRET
    process.env.BETTER_AUTH_SECRET = 'internal-shared-file-test-secret'
    store.prismaProjectFindUnique = { workspaceId: 'ws-1' }
    try {
      const { app: desktop, asked } = desktopApp({ 'proj-x/out/report.mp4': 'out/report.mp4' })
      const res = await desktop.request('/projects/proj-x/shared-files', {
        method: 'POST',
        headers: { ...SA, ...JSON_H },
        body: JSON.stringify({ path: 'proj-x/out/report.mp4' }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { url: string; path: string }
      expect(body.path).toBe('out/report.mp4')
      const payload = verifySharedFileToken(body.url.split('/f/')[1])
      expect(payload?.projectId).toBe('proj-x')
      expect(payload?.workspaceId).toBe('ws-1')
      expect(payload?.path).toBe('out/report.mp4')
      expect(asked).toEqual([{ projectId: 'proj-x', path: 'proj-x/out/report.mp4' }])
    } finally {
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET
      else process.env.BETTER_AUTH_SECRET = previousSecret
    }
  })

  test('a path that does not resolve fails the mint instead of returning a dead URL', async () => {
    store.prismaProjectFindUnique = { workspaceId: 'ws-1' }
    const { app: desktop } = desktopApp({})
    const res = await desktop.request('/projects/proj-x/shared-files', {
      method: 'POST',
      headers: { ...SA, ...JSON_H },
      body: JSON.stringify({ path: 'proj-x/out/missing.mp4' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: { code: string } }
    expect(body.error.code).toBe('file_not_found')
    expect(JSON.stringify(body)).not.toContain('/api/f/')
  })

  test('without a resolver (cloud) the path is signed verbatim', async () => {
    const previousSecret = process.env.BETTER_AUTH_SECRET
    process.env.BETTER_AUTH_SECRET = 'internal-shared-file-test-secret'
    store.prismaProjectFindUnique = { workspaceId: 'ws-1' }
    try {
      const cloud = runtimeInternalRoutes({ authenticate: async () => ({ kind: 'sa' }) })
      const res = await cloud.request('/projects/proj-x/shared-files', {
        method: 'POST',
        headers: { ...SA, ...JSON_H },
        body: JSON.stringify({ path: 'out/report.mp4' }),
      })
      expect(res.status).toBe(200)
      const body = await res.json() as { url: string; path: string }
      expect(body.path).toBe('out/report.mp4')
      expect(verifySharedFileToken(body.url.split('/f/')[1])?.path).toBe('out/report.mp4')
    } finally {
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET
      else process.env.BETTER_AUTH_SECRET = previousSecret
    }
  })
})

// ─── POST /billing/provision — setUsageBasedPricing (SHO-694) ───────────────

describe('POST /billing/provision setUsageBasedPricing', () => {
  const previousSecret = process.env.SHOGO_INTERNAL_SECRET

  beforeEach(() => {
    process.env.SHOGO_INTERNAL_SECRET = 'internal-provision-test-secret'
    billingProvision.setUsageBasedPricingLocal = async () => ({ overageEnabled: true })
  })

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.SHOGO_INTERNAL_SECRET
    else process.env.SHOGO_INTERNAL_SECRET = previousSecret
  })

  const provision = (body: Record<string, unknown>) =>
    app.request('/billing/provision', {
      method: 'POST',
      headers: { 'x-shogo-internal-secret': process.env.SHOGO_INTERNAL_SECRET!, ...JSON_H },
      body: JSON.stringify(body),
    })

  test('surfaces the eligibility refusal to the routed caller as a 409 with its reason', async () => {
    billingProvision.setUsageBasedPricingLocal = async () => {
      throw Object.assign(new Error('overage_requires_paid_plan'), { reason: 'trialing' })
    }

    const res = await provision({ workspaceId: 'ws-1', op: 'setUsageBasedPricing', overageEnabled: true })
    expect(res.status).toBe(409)
    const body = await res.json() as { error: { code: string; reason: string | null } }
    expect(body.error).toEqual({ code: 'overage_requires_paid_plan', reason: 'trialing' })
  })

  test('forwards the prepay reason instead of degrading it to a block', async () => {
    const seen: string[] = []
    billingProvision.chargeOverageBlocks = async (_workspaceId, opts) => {
      seen.push(opts.reason)
      return 0
    }

    for (const reason of ['prepay', 'cap', 'final', 'block']) {
      await provision({ workspaceId: 'ws-1', op: 'chargeOverage', reason })
    }
    // Anything unrecognised stays a `block`, as before.
    await provision({ workspaceId: 'ws-1', op: 'chargeOverage', reason: 'nonsense' })

    expect(seen).toEqual(['prepay', 'cap', 'final', 'block', 'block'])
  })

  test('turning it off is not gated and returns the wallet', async () => {
    const res = await provision({ workspaceId: 'ws-1', op: 'setUsageBasedPricing', overageEnabled: false })
    expect(res.status).toBe(200)
    const body = await res.json() as { overageEnabled: boolean }
    expect(body.overageEnabled).toBe(true)
  })
})
