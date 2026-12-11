// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Unit tests for src/middleware/auth.ts — wave-1.
// Covers every branch of authMiddleware (apiKey / runtimeToken / tunnel /
// session), requireAuth (public-prefix bypass, authError, 401),
// requirePermission, requireProjectAccess (tunnel skip, runtime-token scope,
// super-admin, 404, 403, happy path), apiKeyOrSession (401/503/200), and
// authorizeProject (401 / 400 / 404 / apiKey / runtimeToken / tunnel /
// session-membership).

import { beforeEach, describe, expect, it, mock, beforeAll, afterAll, spyOn } from 'bun:test'
import { tunnelHeaders } from '../../__tests__/helpers/tunnel-auth'
import { TUNNEL_SECRET_HEADER } from '../../lib/tunnel-auth-secret'

// ---------------------------------------------------------------------------
// Mocks for every collaborator imported by auth.ts.
// ---------------------------------------------------------------------------

let resolveApiKeyImpl: (key: string, opts?: any) => Promise<any> = async () => null
let verifyRuntimeTokenImpl: (token: string, fallback?: string) => any = () => ({ ok: false })
let getSessionImpl: (args: any) => Promise<any> = async () => null

let projectFindUniqueImpl: (args: any) => Promise<any> = async () => null
let userFindUniqueImpl: (args: any) => Promise<any> = async () => null
let memberFindManyImpl: (args: any) => Promise<any[]> = async () => []

type MemberRow = { userId: string; workspaceId: string | null; projectId: string | null; role: string; isBillingAdmin?: boolean }

/** `member.findMany` honoring the engine's `{ userId, OR: [...] }` filter. */
function membersFrom(rows: MemberRow[]) {
  return async (args: any) =>
    rows
      .filter(
        (r) =>
          r.userId === args.where.userId &&
          args.where.OR.some((cond: any) =>
            'workspaceId' in cond
              ? r.workspaceId === cond.workspaceId && r.projectId === null
              : r.projectId === cond.projectId,
          ),
      )
      .map((r) => ({ role: r.role, projectId: r.projectId, isBillingAdmin: !!r.isBillingAdmin }))
}

function project(id: string, workspaceId: string, visibility = 'workspace') {
  return { id, workspaceId, visibility }
}

mock.module('../../routes/api-keys', () => ({
  resolveApiKey: (key: string, opts?: any) => resolveApiKeyImpl(key, opts),
}))

mock.module('../../lib/runtime-token', () => ({
  verifyRuntimeToken: (token: string, fallback?: string) => verifyRuntimeTokenImpl(token, fallback),
}))

mock.module('../../auth', () => ({
  auth: {
    api: {
      getSession: (args: any) => getSessionImpl(args),
    },
  },
}))

mock.module('../../lib/prisma', () => ({
  prisma: {
    project: { findUnique: (args: any) => projectFindUniqueImpl(args) },
    user: {
      findUnique: (args: any) => userFindUniqueImpl(args),
      findFirst: async () => ({ id: 'local-owner' }),
    },
    member: { findMany: (args: any) => memberFindManyImpl(args) },
    platformSetting: { findUnique: async () => null },
  },
}))

const { requirePermission, _setRbacModeForTests } = await import('../../lib/authz')
beforeAll(() => _setRbacModeForTests('shadow'))
afterAll(() => _setRbacModeForTests(null))

const {
  authMiddleware,
  requireAuth,
  requireProjectAccess,
  apiKeyOrSession,
  authorizeProject,
  isProjectReservedTopLevelPath,
  PROJECT_RESERVED_TOP_LEVEL_PATHS,
} = await import('../auth')

// ---------------------------------------------------------------------------
// Test helpers.
// ---------------------------------------------------------------------------

interface FakeJsonResponse {
  body: any
  status: number
}

function makeContext(opts: {
  headers?: Record<string, string>
  url?: string
  params?: Record<string, string>
  query?: Record<string, string>
  auth?: any
  method?: string
}) {
  const store: Record<string, any> = {}
  if (opts.auth !== undefined) store.auth = opts.auth
  const headers = opts.headers ?? {}
  const params = opts.params ?? {}
  const query = opts.query ?? {}
  const url = opts.url ?? 'http://localhost/api/test'

  const ctx: any = {
    get: (k: string) => store[k],
    set: (k: string, v: any) => {
      store[k] = v
    },
    req: {
      url,
      method: opts.method ?? 'GET',
      raw: { headers: new Headers(headers) },
      header: (name: string) => headers[name.toLowerCase()] ?? headers[name],
      param: (name: string) => params[name],
      query: (name: string) => query[name],
      path: new URL(url).pathname,
    },
    json: (body: any, status?: number): FakeJsonResponse => ({
      body,
      status: status ?? 200,
    }),
    _store: store,
  }
  return ctx
}

let nextCalled = 0
const next = async () => {
  nextCalled += 1
}

beforeEach(() => {
  nextCalled = 0
  resolveApiKeyImpl = async () => null
  verifyRuntimeTokenImpl = () => ({ ok: false })
  getSessionImpl = async () => null
  projectFindUniqueImpl = async () => null
  userFindUniqueImpl = async () => null
  memberFindManyImpl = async () => []
})

// ---------------------------------------------------------------------------
// authMiddleware
// ---------------------------------------------------------------------------

describe('authMiddleware — apiKey path', () => {
  it('sets auth from a valid shogo_sk_ key and calls next', async () => {
    resolveApiKeyImpl = async () => ({ userId: 'u1', workspaceId: 'w1' })
    const c = makeContext({ headers: { authorization: 'Bearer shogo_sk_abc' } })
    await authMiddleware(c, next)
    expect(nextCalled).toBe(1)
    expect(c.get('auth')).toEqual({
      userId: 'u1',
      workspaceId: 'w1',
      isAuthenticated: true,
      via: 'apiKey',
    })
  })

  it('remembers the resolution (and forwards the device version) for route-level auth (SHO-160)', async () => {
    let seenOpts: any
    resolveApiKeyImpl = async (_key, opts) => { seenOpts = opts; return { userId: 'u1', workspaceId: 'w1' } }
    const c = makeContext({
      headers: { authorization: 'Bearer shogo_sk_abc', 'x-shogo-device-app-version': '2.3.10' },
    })
    await authMiddleware(c, next)
    expect(seenOpts).toEqual({ deviceAppVersion: '2.3.10' })
    expect(c.get('apiKeyResolution')).toEqual({ key: 'shogo_sk_abc', result: { userId: 'u1', workspaceId: 'w1' } })
  })

  it('falls through when resolveApiKey returns null', async () => {
    resolveApiKeyImpl = async () => null
    getSessionImpl = async () => null
    const c = makeContext({ headers: { authorization: 'Bearer shogo_sk_invalid' } })
    await authMiddleware(c, next)
    expect(nextCalled).toBe(1)
    expect(c.get('auth')).toEqual({ isAuthenticated: false })
  })

  it('swallows errors from resolveApiKey and falls through', async () => {
    resolveApiKeyImpl = async () => {
      throw new Error('boom')
    }
    const c = makeContext({ headers: { authorization: 'Bearer shogo_sk_x' } })
    await authMiddleware(c, next)
    expect(nextCalled).toBe(1)
    expect(c.get('auth').isAuthenticated).toBe(false)
  })
})

describe('authMiddleware — runtime-token path', () => {
  it('authenticates via x-runtime-token with a project-scoped owner', async () => {
    verifyRuntimeTokenImpl = () => ({ ok: true, projectId: 'p1' })
    projectFindUniqueImpl = async () => ({
      workspaceId: 'w-rt',
      members: [{ userId: 'owner-1' }],
      workspace: { members: [] },
    })
    const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_xx' } })
    await authMiddleware(c, next)
    expect(nextCalled).toBe(1)
    expect(c.get('auth')).toEqual({
      userId: 'owner-1',
      workspaceId: 'w-rt',
      projectId: 'p1',
      isAuthenticated: true,
      via: 'runtimeToken',
    })
  })

  it('falls back to workspace-scoped owner when no project-scoped owner exists', async () => {
    verifyRuntimeTokenImpl = () => ({ ok: true, projectId: 'p2' })
    projectFindUniqueImpl = async () => ({
      workspaceId: 'w2',
      members: [],
      workspace: { members: [{ userId: 'ws-owner' }] },
    })
    const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_yy' } })
    await authMiddleware(c, next)
    expect(c.get('auth').userId).toBe('ws-owner')
    expect(c.get('auth').via).toBe('runtimeToken')
  })

  it('treats Authorization: Bearer <token> (non shogo_sk_) as a runtime token', async () => {
    verifyRuntimeTokenImpl = () => ({ ok: true, projectId: 'pX' })
    projectFindUniqueImpl = async () => ({
      workspaceId: 'wX',
      members: [{ userId: 'oX' }],
      workspace: { members: [] },
    })
    const c = makeContext({ headers: { authorization: 'Bearer rt_v1_aaa' } })
    await authMiddleware(c, next)
    expect(c.get('auth').via).toBe('runtimeToken')
    expect(c.get('auth').projectId).toBe('pX')
  })

  it('passes legacy fallback projectId from query string into verifyRuntimeToken', async () => {
    let captured: string | undefined
    verifyRuntimeTokenImpl = (_t, fb) => {
      captured = fb
      return { ok: false }
    }
    getSessionImpl = async () => null
    const c = makeContext({
      headers: { 'x-runtime-token': 'bare-hex' },
      query: { projectId: 'q-pid' },
    })
    await authMiddleware(c, next)
    expect(captured).toBe('q-pid')
  })

  it('passes legacy fallback projectId from route param when query missing', async () => {
    let captured: string | undefined
    verifyRuntimeTokenImpl = (_t, fb) => {
      captured = fb
      return { ok: false }
    }
    const c = makeContext({
      headers: { 'x-runtime-token': 'bare-hex' },
      params: { projectId: 'param-pid' },
    })
    await authMiddleware(c, next)
    expect(captured).toBe('param-pid')
  })

  it('falls through when verifyRuntimeToken returns ok:false', async () => {
    verifyRuntimeTokenImpl = () => ({ ok: false })
    const c = makeContext({ headers: { 'x-runtime-token': 'bad' } })
    await authMiddleware(c, next)
    expect(c.get('auth').isAuthenticated).toBe(false)
  })

  it('answers 410 project_gone when the token verifies but its project row is gone (SHO-554)', async () => {
    verifyRuntimeTokenImpl = () => ({ ok: true, projectId: 'nope' })
    projectFindUniqueImpl = async () => null
    const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_a' } })
    const res: any = await authMiddleware(c, next)
    expect(nextCalled).toBe(0)
    // Never falls through to session auth: the HMAC proves the id was issued.
    expect(c.get('auth')).toBeUndefined()
    expect(res.status).toBe(410)
    expect(res.body.error.code).toBe('project_gone')
  })

  it('a ws:/published: scope is a runtime key, not a projects.id — still falls through', async () => {
    // These can never be a `projects.id`, so a miss says nothing about deletion.
    for (const projectId of ['ws:workspace-1', 'published:proj-1']) {
      verifyRuntimeTokenImpl = () => ({ ok: true, projectId })
      projectFindUniqueImpl = async () => null
      const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_ws' } })
      await authMiddleware(c, next)
      expect(c.get('auth').isAuthenticated).toBe(false)
    }
  })

  it('warns and falls through when project has no resolvable owner', async () => {
    verifyRuntimeTokenImpl = () => ({ ok: true, projectId: 'p3' })
    projectFindUniqueImpl = async () => ({
      workspaceId: 'w3',
      members: [],
      workspace: { members: [] },
    })
    const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_b' } })
    await authMiddleware(c, next)
    expect(c.get('auth').isAuthenticated).toBe(false)
  })

  it('warns and falls through when verifyRuntimeToken throws', async () => {
    verifyRuntimeTokenImpl = () => {
      throw new Error('missing signing secret')
    }
    const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_c' } })
    await authMiddleware(c, next)
    expect(c.get('auth').isAuthenticated).toBe(false)
  })

  it('warns and falls through when verifyRuntimeToken throws a non-Error', async () => {
    verifyRuntimeTokenImpl = () => {
      throw 'string error'
    }
    const c = makeContext({ headers: { 'x-runtime-token': 'rt_v1_d' } })
    await authMiddleware(c, next)
    expect(c.get('auth').isAuthenticated).toBe(false)
  })
})

describe('authMiddleware — tunnel path', () => {
  const previous = process.env.SHOGO_LOCAL_MODE
  beforeEach(() => {
    // Cloud mode is the default here: step 3 must not run at all (SHO-654).
    delete process.env.SHOGO_LOCAL_MODE
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.SHOGO_LOCAL_MODE
    else process.env.SHOGO_LOCAL_MODE = previous
  })

  // ---- cloud: never believes the header -------------------------------------

  it('does not authenticate a cloud request that only carries x-tunnel-auth-user-id', async () => {
    getSessionImpl = async () => null
    const c = makeContext({ headers: { 'x-tunnel-auth-user-id': 'victim-user' } })
    await authMiddleware(c, next)
    expect(c.get('auth')).toEqual({ isAuthenticated: false })
  })

  it('does not authenticate a cloud request even when it also presents the secret', async () => {
    getSessionImpl = async () => null
    const c = makeContext({ headers: tunnelHeaders('victim-user') })
    await authMiddleware(c, next)
    expect(c.get('auth').isAuthenticated).toBe(false)
    expect(c.get('auth').tunnelAuthenticated).toBeUndefined()
  })

  it('logs one line per client-supplied tunnel header in cloud mode', async () => {
    getSessionImpl = async () => null
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const c = makeContext({ headers: { 'x-tunnel-auth-user-id': 'victim-user' } })
      await authMiddleware(c, next)
      const lines = warn.mock.calls.filter((args: any[]) =>
        String(args[0]).includes('ignoring client-supplied x-tunnel-auth'),
      )
      expect(lines.length).toBe(1)
      expect((lines[0][1] as any).reason).toContain('cloud mode')
    } finally {
      warn.mockRestore()
    }
  })

  it('still authenticates a cloud request from its session cookie', async () => {
    getSessionImpl = async () => ({ user: { id: 'real-user', email: 'r@e.com', name: 'R' } })
    const c = makeContext({ headers: { 'x-tunnel-auth-user-id': 'victim-user' } })
    await authMiddleware(c, next)
    expect(c.get('auth')).toMatchObject({ userId: 'real-user', via: 'session' })
  })

  // ---- desktop: only this process's tunnel ----------------------------------

  describe('on the desktop', () => {
    beforeEach(() => {
      process.env.SHOGO_LOCAL_MODE = 'true'
    })

    it('sets auth from the tunnel headers when the secret matches', async () => {
      const c = makeContext({
        headers: tunnelHeaders('tunnel-user', {
          'x-tunnel-auth-email': 'u@e.com',
          'x-tunnel-auth-name': 'U',
        }),
      })
      await authMiddleware(c, next)
      expect(c.get('auth')).toEqual({
        userId: 'tunnel-user',
        email: 'u@e.com',
        name: 'U',
        isAuthenticated: true,
        tunnelAuthenticated: true,
        via: 'tunnel',
      })
    })

    it('handles missing email/name headers gracefully', async () => {
      const c = makeContext({ headers: tunnelHeaders('just-id') })
      await authMiddleware(c, next)
      expect(c.get('auth').email).toBeUndefined()
      expect(c.get('auth').name).toBeUndefined()
      expect(c.get('auth').tunnelAuthenticated).toBe(true)
    })

    it('refuses the bare header with no secret and falls through to the session', async () => {
      getSessionImpl = async () => null
      const c = makeContext({ headers: { 'x-tunnel-auth-user-id': 'spoofer' } })
      await authMiddleware(c, next)
      expect(c.get('auth')).toEqual({ isAuthenticated: false })
      expect(c.get('auth').tunnelAuthenticated).toBeUndefined()
    })

    it('refuses a wrong secret', async () => {
      getSessionImpl = async () => null
      const c = makeContext({
        headers: { 'x-tunnel-auth-user-id': 'spoofer', [TUNNEL_SECRET_HEADER]: 'not-the-secret' },
      })
      await authMiddleware(c, next)
      expect(c.get('auth').isAuthenticated).toBe(false)
    })

    it('a bare header with a valid session cookie is just that session', async () => {
      getSessionImpl = async () => ({ user: { id: 'desk-owner', email: 'o@e.com', name: 'O' } })
      const c = makeContext({ headers: { 'x-tunnel-auth-user-id': 'spoofer' } })
      await authMiddleware(c, next)
      expect(c.get('auth')).toMatchObject({ userId: 'desk-owner', via: 'session' })
      expect(c.get('auth').tunnelAuthenticated).toBeUndefined()
    })

    // One user (SHO-285): pairing rewrote the desktop's local user row to the
    // cloud account's id, so the id the cloud stamps is the desktop's own user.
    // There is no translation and no local-user header any more.
    it('acts as the cloud account id the tunnel stamps, with no translation', async () => {
      const c = makeContext({ headers: tunnelHeaders('cloud-owner-a') })
      c.res = new Response('{}', { headers: { 'content-type': 'application/json' } })
      await authMiddleware(c, next)
      expect(c.get('auth').userId).toBe('cloud-owner-a')
      expect(c.get('auth').via).toBe('tunnel')
      expect(c.res.headers.get('x-shogo-local-user-id')).toBeNull()
    })

    it('keeps an id the desktop has a user for', async () => {
      userFindUniqueImpl = async (args: any) => (args.where.id === 'local-user-b' ? { id: 'local-user-b' } : null)
      const c = makeContext({ headers: tunnelHeaders('local-user-b') })
      await authMiddleware(c, next)
      expect(c.get('auth').userId).toBe('local-user-b')
    })
  })
})

describe('authMiddleware — session path', () => {
  it('sets auth from a Better Auth session', async () => {
    getSessionImpl = async () => ({
      user: { id: 'user-s', email: 's@e.com', name: 'S' },
    })
    const c = makeContext({})
    await authMiddleware(c, next)
    expect(c.get('auth')).toEqual({
      userId: 'user-s',
      email: 's@e.com',
      name: 'S',
      isAuthenticated: true,
      via: 'session',
    })
  })

  it('handles a session user with null name', async () => {
    getSessionImpl = async () => ({
      user: { id: 'u', email: 'e@e.com', name: null },
    })
    const c = makeContext({})
    await authMiddleware(c, next)
    expect(c.get('auth').name).toBeUndefined()
  })

  it('marks not authenticated when no session is returned', async () => {
    getSessionImpl = async () => null
    const c = makeContext({})
    await authMiddleware(c, next)
    expect(c.get('auth')).toEqual({ isAuthenticated: false })
  })

  it('marks authError when getSession throws', async () => {
    getSessionImpl = async () => {
      throw new Error('db down')
    }
    const c = makeContext({})
    await authMiddleware(c, next)
    expect(c.get('auth')).toEqual({ isAuthenticated: false, authError: true })
  })
})

// ---------------------------------------------------------------------------
// requireAuth
// ---------------------------------------------------------------------------

describe('requireAuth', () => {
  it('calls next when authenticated', async () => {
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    const res = await requireAuth(c, next)
    expect(res).toBeUndefined()
    expect(nextCalled).toBe(1)
  })

  it('bypasses 401 for every PUBLIC_PREFIX path', async () => {
    const prefixes = [
      '/api/auth/sign-in',
      '/api/health',
      '/api/version',
      '/api/config',
      '/api/webhooks/stripe',
      '/api/integrations/connect',
      '/api/invite-links/abc',
      '/api/internal/something',
      '/api/local/projects',
      '/api/ai/proxy',
      '/api/tools/list',
      '/api/api-keys/validate',
      // Heartbeat carries the key in its body, never a bearer header.
      '/api/api-keys/heartbeat',
      '/api/cli/login/start',
    ]
    for (const p of prefixes) {
      const c = makeContext({ url: `http://localhost${p}`, auth: { isAuthenticated: false } })
      const before = nextCalled
      await requireAuth(c, next)
      expect(nextCalled).toBe(before + 1)
    }
  })

  it('returns 503 when authError is set on a non-public path', async () => {
    const c = makeContext({
      url: 'http://localhost/api/projects',
      auth: { isAuthenticated: false, authError: true },
    })
    const res = (await requireAuth(c, next)) as FakeJsonResponse
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('service_unavailable')
  })

  it('returns 401 on a non-public path with no auth set at all', async () => {
    const c = makeContext({ url: 'http://localhost/api/projects' })
    const res = (await requireAuth(c, next)) as FakeJsonResponse
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('unauthorized')
  })

  it('returns 401 when authenticated flag is true but userId missing', async () => {
    const c = makeContext({
      url: 'http://localhost/api/projects',
      auth: { isAuthenticated: true },
    })
    const res = (await requireAuth(c, next)) as FakeJsonResponse
    expect(res.status).toBe(401)
  })
})

// ---------------------------------------------------------------------------
// requirePermission (replaces the removed requireRole)
// ---------------------------------------------------------------------------

describe('requirePermission', () => {
  it('returns 401 when not authenticated', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    const mw = requirePermission('project:read')
    const c = makeContext({ auth: { isAuthenticated: false }, params: { projectId: 'p' } })
    const res = (await mw(c, next)) as FakeJsonResponse
    expect(res.status).toBe(401)
    expect(nextCalled).toBe(0)
  })

  it('returns 400 when the scope cannot be derived', async () => {
    const mw = requirePermission('project:read')
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    const res = (await mw(c, next)) as FakeJsonResponse
    expect(res.status).toBe(400)
    expect(nextCalled).toBe(0)
  })

  it('calls next when the caller holds the permission', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    userFindUniqueImpl = async () => ({ role: 'user' })
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w', projectId: null, role: 'admin' }])
    const mw = requirePermission('project:update')
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' }, params: { projectId: 'p' } })
    await mw(c, next)
    expect(nextCalled).toBe(1)
  })

  it('accepts a custom workspace scope', async () => {
    userFindUniqueImpl = async () => ({ role: 'user' })
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w', projectId: null, role: 'owner' }])
    const mw = requirePermission('workspace:read', () => ({ workspaceId: 'w' }))
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    await mw(c, next)
    expect(nextCalled).toBe(1)
  })

  it('returns 404 for a non-member', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    userFindUniqueImpl = async () => ({ role: 'user' })
    const mw = requirePermission('project:read')
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' }, params: { projectId: 'p' } })
    const res = (await mw(c, next)) as FakeJsonResponse
    expect(res.status).toBe(404)
    expect(nextCalled).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// requireProjectAccess
// ---------------------------------------------------------------------------

describe('requireProjectAccess', () => {
  it('returns 401 with no userId', async () => {
    const c = makeContext({ auth: { isAuthenticated: false } })
    const res = (await requireProjectAccess(c, next)) as FakeJsonResponse
    expect(res.status).toBe(401)
  })

  it('skips DB checks for tunnel-authenticated callers', async () => {
    const c = makeContext({
      auth: { userId: 'u', tunnelAuthenticated: true },
      params: { projectId: 'p' },
    })
    await requireProjectAccess(c, next)
    expect(nextCalled).toBe(1)
  })

  it('returns 400 when projectId param is missing', async () => {
    const c = makeContext({ auth: { userId: 'u' } })
    const res = (await requireProjectAccess(c, next)) as FakeJsonResponse
    expect(res.status).toBe(400)
  })

  it('allows runtime-token callers when scope matches', async () => {
    projectFindUniqueImpl = async () => project('p1', 'w')
    const c = makeContext({
      auth: { userId: 'u', via: 'runtimeToken', projectId: 'p1' },
      params: { projectId: 'p1' },
    })
    await requireProjectAccess(c, next)
    expect(nextCalled).toBe(1)
  })

  it('rejects runtime-token callers when scope mismatches (403)', async () => {
    const c = makeContext({
      auth: { userId: 'u', via: 'runtimeToken', projectId: 'p1' },
      params: { projectId: 'p2' },
    })
    const res = (await requireProjectAccess(c, next)) as FakeJsonResponse
    expect(res.status).toBe(403)
    expect(res.body.error.message).toContain('scope mismatch')
  })

  it('lets super_admin users bypass membership checks', async () => {
    userFindUniqueImpl = async () => ({ role: 'super_admin' })
    projectFindUniqueImpl = async () => project('p', 'w', 'restricted')
    const c = makeContext({ auth: { userId: 'u' }, params: { projectId: 'p' } })
    await requireProjectAccess(c, next)
    expect(nextCalled).toBe(1)
  })

  it('returns 404 when project does not exist', async () => {
    userFindUniqueImpl = async () => ({ role: 'user' })
    projectFindUniqueImpl = async () => null
    const c = makeContext({ auth: { userId: 'u' }, params: { projectId: 'p' } })
    const res = (await requireProjectAccess(c, next)) as FakeJsonResponse
    expect(res.status).toBe(404)
  })

  it('returns 404 when user is not a workspace member', async () => {
    userFindUniqueImpl = async () => ({ role: 'user' })
    projectFindUniqueImpl = async () => project('p', 'w')
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w-other', projectId: null, role: 'owner' }])
    const c = makeContext({ auth: { userId: 'u' }, params: { projectId: 'p' } })
    const res = (await requireProjectAccess(c, next)) as FakeJsonResponse
    expect(res.status).toBe(404)
  })

  it('calls next when user is a workspace member', async () => {
    userFindUniqueImpl = async () => ({ role: 'user' })
    projectFindUniqueImpl = async () => project('p', 'w')
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w', projectId: null, role: 'member' }])
    const c = makeContext({ auth: { userId: 'u' }, params: { projectId: 'p' } })
    await requireProjectAccess(c, next)
    expect(nextCalled).toBe(1)
  })

  it('returns 404 for a restricted project the workspace member cannot read', async () => {
    userFindUniqueImpl = async () => ({ role: 'user' })
    projectFindUniqueImpl = async () => project('p', 'w', 'restricted')
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w', projectId: null, role: 'member' }])
    const c = makeContext({ auth: { userId: 'u' }, params: { projectId: 'p' } })
    const res = (await requireProjectAccess(c, next)) as FakeJsonResponse
    expect(res.status).toBe(404)
    expect(nextCalled).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// apiKeyOrSession
// ---------------------------------------------------------------------------

describe('apiKeyOrSession', () => {
  it('returns 503 when authError is set', async () => {
    const c = makeContext({ auth: { isAuthenticated: false, authError: true } })
    const res = (await apiKeyOrSession(c, next)) as FakeJsonResponse
    expect(res.status).toBe(503)
  })

  it('returns 401 when not authenticated', async () => {
    const c = makeContext({ auth: { isAuthenticated: false } })
    const res = (await apiKeyOrSession(c, next)) as FakeJsonResponse
    expect(res.status).toBe(401)
  })

  it('calls next when authenticated', async () => {
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    const res = await apiKeyOrSession(c, next)
    expect(res).toBeUndefined()
    expect(nextCalled).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// authorizeProject
// ---------------------------------------------------------------------------

describe('authorizeProject', () => {
  it('returns 401 when not authenticated', async () => {
    const c = makeContext({ auth: { isAuthenticated: false } })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(401)
  })

  it('returns 400 when projectId is empty', async () => {
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    const r = await authorizeProject(c, '', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(400)
  })

  it('returns 400 when projectId is not a string', async () => {
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    const r = await authorizeProject(c, 123 as any, 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(400)
  })

  it('returns 404 when project missing', async () => {
    projectFindUniqueImpl = async () => null
    const c = makeContext({ auth: { isAuthenticated: true, userId: 'u' } })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(404)
  })

  it('apiKey: ok when workspace matches', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w', projectId: null, role: 'member' }])
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'apiKey', workspaceId: 'w' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.workspaceId).toBe('w')
  })

  it('apiKey: 404 when workspaceId is missing on auth', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'apiKey' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(404)
  })

  it('apiKey: 404 when workspaceId mismatches', async () => {
    projectFindUniqueImpl = async () => project('p', 'w-other')
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'apiKey', workspaceId: 'w-mine' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(404)
  })

  it('runtimeToken: ok when scope matches', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'runtimeToken', projectId: 'p' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(true)
  })

  it('runtimeToken: 404 when scope mismatches', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'runtimeToken', projectId: 'other' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(404)
  })

  it('tunnel: ok without further DB checks', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', tunnelAuthenticated: true },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(true)
  })

  it('session: ok when caller is a workspace member', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: 'w', projectId: null, role: 'member' }])
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'session' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(true)
  })

  it('session: 404 when caller is not a workspace member', async () => {
    projectFindUniqueImpl = async () => project('p', 'w')
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'session' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.status).toBe(404)
  })

  it('session: ok for a guest with a project-scoped role only', async () => {
    projectFindUniqueImpl = async () => project('p', 'w', 'restricted')
    memberFindManyImpl = membersFrom([{ userId: 'u', workspaceId: null, projectId: 'p', role: 'viewer' }])
    const c = makeContext({
      auth: { isAuthenticated: true, userId: 'u', via: 'session' },
    })
    const r = await authorizeProject(c, 'p', 'project:read')
    expect(r.ok).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// PROJECT_RESERVED_TOP_LEVEL_PATHS
// ---------------------------------------------------------------------------

describe('PROJECT_RESERVED_TOP_LEVEL_PATHS', () => {
  it('contains the import path', () => {
    expect(PROJECT_RESERVED_TOP_LEVEL_PATHS.has('/api/projects/import')).toBe(true)
  })

  it('isProjectReservedTopLevelPath matches set membership', () => {
    expect(isProjectReservedTopLevelPath('/api/projects/import')).toBe(true)
    expect(isProjectReservedTopLevelPath('/api/projects/abc')).toBe(false)
    expect(isProjectReservedTopLevelPath('/api/something/else')).toBe(false)
  })
})
