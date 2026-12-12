// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Runtime-token auth middleware tests
 *
 * Covers `authMiddleware`, `authorizeProject`, `requireProjectAccess`
 * for the new `via: 'runtimeToken'` path.
 *
 * Run: bun test apps/api/src/__tests__/auth-runtime-token.test.ts
 */

import { describe, test, expect, mock, beforeAll, afterAll, beforeEach } from 'bun:test'
import { Hono } from 'hono'
import { tunnelSecretHeaders } from './helpers/tunnel-auth'

const mockPrisma = {
  project: {
    findUnique: mock((_args: any) => Promise.resolve(null as any)),
  },
  workspace: {
    findUnique: mock((_args: any) => Promise.resolve(null as any)),
  },
  user: {
    findUnique: mock((_args: any) => Promise.resolve(null as any)),
  },
  member: {
    findMany: mock((_args: any) => Promise.resolve([] as any[])),
  },
  platformSetting: {
    findUnique: mock((_args: any) => Promise.resolve(null as any)),
  },
}

type MemberRow = { userId: string; workspaceId: string | null; projectId: string | null; role: string }

/** `member.findMany` honoring the engine's `{ userId, OR: [...] }` filter. */
function membersFrom(rows: MemberRow[]) {
  return (args: any) =>
    Promise.resolve(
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
        .map((r) => ({ role: r.role, projectId: r.projectId, isBillingAdmin: false })) as any[],
    )
}
const authGetSessionMock = mock(() => Promise.resolve(null as any))
const resolveApiKeyMock = mock(() => Promise.resolve(null as any))

mock.module('../lib/prisma', () => ({ prisma: mockPrisma }))
mock.module('../auth', () => ({
  auth: {
    api: {
      getSession: authGetSessionMock,
    },
  },
}))
mock.module('../routes/api-keys', () => ({
  resolveApiKey: resolveApiKeyMock,
}))

process.env.AI_PROXY_SECRET =
  process.env.AI_PROXY_SECRET ?? 'test-signing-secret-for-runtime-token'

const { _setRbacModeForTests } = await import('../lib/authz')
beforeAll(() => _setRbacModeForTests('shadow'))
afterAll(() => _setRbacModeForTests(null))

const { deriveRuntimeToken, RUNTIME_TOKEN_V1_PREFIX } = await import(
  '../lib/runtime-token'
)
const { deriveWorkspaceRuntimeToken } = await import('../lib/workspace-runtime-token')
const {
  apiKeyOrSession,
  authMiddleware,
  authorizeProject,
  isProjectReservedTopLevelPath,
  isWorkspaceRootLfs,
  requireAuth,
  requireProjectAccess,
  workspaceRootLfsId,
} = await import('../middleware/auth')

// ─── Git LFS route (real router, mocked object storage) ──────────────
// Drives the batch/verify routes through the real `authMiddleware` +
// `requireProjectAccess` chain for the bare-workspace-root case (SHO-368).
const lfsHeads = new Map<string, number>()
mock.module('../lib/s3', () => ({
  headLfsObject: async (key: string) => {
    const oid = key.split('/').pop()!
    return lfsHeads.has(oid) ? { size: lfsHeads.get(oid)! } : null
  },
  getLfsPresignedReadUrl: async (key: string) => `https://oci.example/get/${key}?sig=read`,
  getLfsPresignedWriteUrl: async (key: string) => `https://oci.example/put/${key}?sig=write`,
}))
const { gitLfsRoutes } = await import('../routes/git-lfs')

/**
 * Helper: derive a legacy (pre-v1) bare-hex token for the same
 * projectId. Used to assert that the rollout compatibility path in
 * `verifyRuntimeToken` still works while long-running pods carry
 * pre-v1 `RUNTIME_AUTH_SECRET` env vars.
 */
async function deriveLegacyHexToken(projectId: string): Promise<string> {
  const { createHmac } = await import('crypto')
  const secret =
    process.env.AI_PROXY_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    process.env.PREVIEW_TOKEN_SECRET ||
    'shogo-dev-only-runtime-token-secret'
  return createHmac('sha256', secret)
    .update(`runtime-auth:${projectId}`)
    .digest('hex')
}

type AuthCtx = any
function makeCtx(opts: {
  headers?: Record<string, string>
  query?: Record<string, string>
  params?: Record<string, string>
  url?: string
  method?: string
}): { c: any; stored: { auth?: AuthCtx }; calledNext: { called: boolean } } {
  const stored: { auth?: AuthCtx } = {}
  const calledNext = { called: false }
  const headers = opts.headers ?? {}
  const query = opts.query ?? {}
  const params = opts.params ?? {}
  const url = opts.url ?? 'http://localhost/api/voice/signed-url'
  let jsonBody: any = undefined
  let jsonStatus: number | undefined = undefined
  const c: any = {
    req: {
      header: (name: string) => headers[name.toLowerCase()] ?? headers[name],
      query: (name: string) => query[name],
      param: (name: string) => params[name],
      url,
      method: opts.method ?? 'GET',
      path: new URL(url).pathname,
      raw: { headers: new Headers() },
    },
    set: (key: string, val: AuthCtx) => {
      if (key === 'auth') stored.auth = val
    },
    get: (key: string) => (key === 'auth' ? stored.auth : undefined),
    json: (body: any, status?: number) => {
      jsonBody = body
      jsonStatus = status
      return { body, status }
    },
    _response: () => ({ body: jsonBody, status: jsonStatus }),
  }
  return { c, stored, calledNext }
}

beforeEach(() => {
  mockPrisma.project.findUnique.mockReset()
  mockPrisma.workspace.findUnique.mockReset()
  mockPrisma.user.findUnique.mockReset()
  mockPrisma.member.findMany.mockReset()
  mockPrisma.member.findMany.mockImplementation(() => Promise.resolve([]))
  authGetSessionMock.mockReset()
  authGetSessionMock.mockImplementation(() => Promise.resolve(null))
  resolveApiKeyMock.mockReset()
  resolveApiKeyMock.mockImplementation(() => Promise.resolve(null))
})

/**
 * Helper: shape of the `project.findUnique` result expected by the
 * runtime-token branch of `authMiddleware` post the owner-resolution
 * refactor (see apps/api/src/lib/runtime-token.md §3).
 */
function projectWithOwners(opts: {
  workspaceId: string
  projectOwnerUserId?: string
  workspaceOwnerUserId?: string
}) {
  return {
    workspaceId: opts.workspaceId,
    members: opts.projectOwnerUserId
      ? [{ userId: opts.projectOwnerUserId }]
      : [],
    workspace: {
      members: opts.workspaceOwnerUserId
        ? [{ userId: opts.workspaceOwnerUserId }]
        : [],
    },
  }
}

describe('authMiddleware — runtime-token path', () => {
  test('API key auth stamps workspace-scoped auth and skips later auth modes', async () => {
    resolveApiKeyMock.mockImplementationOnce(() => Promise.resolve({
      userId: 'user_api',
      workspaceId: 'ws_api',
    }))
    const { c, stored, calledNext } = makeCtx({
      headers: { authorization: 'Bearer shogo_sk_valid' },
    })

    await authMiddleware(c, async () => { calledNext.called = true })

    expect(calledNext.called).toBe(true)
    expect(stored.auth).toEqual({
      userId: 'user_api',
      workspaceId: 'ws_api',
      isAuthenticated: true,
      via: 'apiKey',
    })
    expect(authGetSessionMock).not.toHaveBeenCalled()
  })

  test('API key resolver errors fall through to unauthenticated session result', async () => {
    resolveApiKeyMock.mockImplementationOnce(() => Promise.reject(new Error('api key db down')))
    const { c, stored } = makeCtx({
      headers: { authorization: 'Bearer shogo_sk_broken' },
    })

    await authMiddleware(c, async () => {})

    expect(stored.auth?.isAuthenticated).toBe(false)
  })

  test('v1 token sets via: runtimeToken with real owner userId (no query/param projectId needed)', async () => {
    const projectId = 'proj_abc'
    const ownerId = 'user_owner_abc'
    const token = deriveRuntimeToken(projectId)
    expect(token.startsWith(RUNTIME_TOKEN_V1_PREFIX)).toBe(true)
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(
        projectWithOwners({ workspaceId: 'ws_1', projectOwnerUserId: ownerId }),
      ),
    )

    // Deliberately omit query + param. v1 tokens self-identify, so
    // auth must succeed against wildcard-middleware routes where
    // `c.req.param('projectId')` returns undefined. This is the whole
    // point of the v1 format — see runtime-token.md "What the token is".
    const { c, stored, calledNext } = makeCtx({
      headers: { 'x-runtime-token': token },
    })
    await authMiddleware(c, async () => {
      calledNext.called = true
    })

    expect(calledNext.called).toBe(true)
    expect(stored.auth?.isAuthenticated).toBe(true)
    expect(stored.auth?.via).toBe('runtimeToken')
    expect(stored.auth?.projectId).toBe(projectId)
    expect(stored.auth?.workspaceId).toBe('ws_1')
    // Post the owner-resolution change, userId is a real user row, not
    // a synthetic `runtime:<projectId>` string.
    expect(stored.auth?.userId).toBe(ownerId)
  })

  test('v1 token resolves scope via :projectId route param (wildcard-middleware safe)', async () => {
    // Regression test for the bug that motivated v1 tokens:
    // `c.req.param('projectId')` returns undefined from wildcard
    // middleware, so prior (legacy-hex) callers to
    // `GET /api/voice/calls/:projectId` got 401 even with a valid
    // token. v1 tokens fix this at the verifier — the route param
    // doesn't need to be resolvable in middleware.
    const projectId = 'proj_path_param'
    const ownerId = 'user_owner_path'
    const token = deriveRuntimeToken(projectId)
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(
        projectWithOwners({ workspaceId: 'ws_path', projectOwnerUserId: ownerId }),
      ),
    )

    const { c, stored, calledNext } = makeCtx({
      headers: { 'x-runtime-token': token },
      // Simulate what real Hono does for wildcard middleware: param()
      // for the matched downstream route returns undefined. Note we
      // also omit query — the token alone must carry scope.
      params: {},
    })
    await authMiddleware(c, async () => {
      calledNext.called = true
    })

    expect(calledNext.called).toBe(true)
    expect(stored.auth?.via).toBe('runtimeToken')
    expect(stored.auth?.projectId).toBe(projectId)
  })

  test('valid token via Authorization: Bearer header also works', async () => {
    const projectId = 'proj_bearer'
    const ownerId = 'user_owner_bearer'
    const token = deriveRuntimeToken(projectId)
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(
        projectWithOwners({ workspaceId: 'ws_2', projectOwnerUserId: ownerId }),
      ),
    )

    const { c, stored } = makeCtx({
      headers: { authorization: `Bearer ${token}` },
      query: { projectId },
    })
    await authMiddleware(c, async () => {})

    expect(stored.auth?.via).toBe('runtimeToken')
    expect(stored.auth?.projectId).toBe(projectId)
    expect(stored.auth?.userId).toBe(ownerId)
  })

  test('Bearer shogo_sk_ is NOT treated as runtime-token', async () => {
    const { c, stored } = makeCtx({
      headers: { authorization: 'Bearer shogo_sk_bogus' },
      query: { projectId: 'any' },
    })
    await authMiddleware(c, async () => {})
    // apiKey path is tried first + returns null → falls through. runtime-token
    // path must NOT try to validate a shogo_sk_* value as a runtime token.
    expect(stored.auth?.via).not.toBe('runtimeToken')
  })

  test('wrong token → does not set runtimeToken auth, falls through', async () => {
    const projectId = 'proj_wrong'
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(
        projectWithOwners({
          workspaceId: 'ws_3',
          projectOwnerUserId: 'user_owner_3',
        }),
      ),
    )

    const { c, stored } = makeCtx({
      headers: { 'x-runtime-token': 'deadbeef'.repeat(8) },
      query: { projectId },
    })
    await authMiddleware(c, async () => {})

    expect(stored.auth?.isAuthenticated).toBe(false)
    expect(stored.auth?.via).toBeUndefined()
  })

  test('legacy bare-hex token without query/param projectId → falls through', async () => {
    // Rollout-compat path: pre-v1 pods still hold bare-hex tokens in
    // `RUNTIME_AUTH_SECRET`. Those need a `?projectId=` (or resolvable
    // path param) to scope; without one, we refuse rather than brute-
    // force the scope. v1 tokens don't need this because the scope is
    // baked in — see the v1 happy-path test above.
    const token = await deriveLegacyHexToken('some-project')
    const { c, stored } = makeCtx({
      headers: { 'x-runtime-token': token },
      // no projectId query or param
    })
    await authMiddleware(c, async () => {})
    expect(stored.auth?.via).toBeUndefined()
    expect(stored.auth?.isAuthenticated).toBe(false)
  })

  test('legacy bare-hex token + matching ?projectId= → authenticates (rollout compat)', async () => {
    const projectId = 'proj_legacy_ok'
    const ownerId = 'user_owner_legacy'
    const token = await deriveLegacyHexToken(projectId)
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(
        projectWithOwners({
          workspaceId: 'ws_legacy',
          projectOwnerUserId: ownerId,
        }),
      ),
    )

    const { c, stored } = makeCtx({
      headers: { 'x-runtime-token': token },
      query: { projectId },
    })
    await authMiddleware(c, async () => {})
    expect(stored.auth?.via).toBe('runtimeToken')
    expect(stored.auth?.projectId).toBe(projectId)
    expect(stored.auth?.userId).toBe(ownerId)
  })

  test('valid token whose project row is gone → 410 project_gone (SHO-554)', async () => {
    // A verified HMAC proves the caller was issued this project id, so the
    // request is for a DELETED project, not an unauthenticated one. Answering
    // 401 here made a deleted project's hourly LFS push look like a bad
    // credential for 14 days and could never be told apart from one.
    const projectId = 'proj_missing'
    const token = deriveRuntimeToken(projectId)
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(null),
    )

    const { c, stored } = makeCtx({
      headers: { 'x-runtime-token': token },
      query: { projectId },
      url: 'http://localhost/api/projects/proj_missing/files',
    })
    await authMiddleware(c, async () => {})

    expect(stored.auth?.via).toBeUndefined()
    expect(c._response().status).toBe(410)
    expect(c._response().body).toEqual({
      error: {
        code: 'project_gone',
        message: 'This project has been deleted — its runtime is being torn down',
      },
    })
  })

  test('v1 token authenticates as the embedded projectId, ignoring query hint', async () => {
    // Security-relevant: a v1 token for project X cannot be "redirected"
    // to authenticate as project Y by passing `?projectId=Y`. The scope
    // comes from the token, not the caller-supplied hint. Scope
    // mismatch against the target route is caught by `authorizeProject`
    // downstream (→ 403), which is tested separately.
    const x = 'proj_x'
    const y = 'proj_y'
    const token = deriveRuntimeToken(x)

    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve(
        projectWithOwners({
          workspaceId: 'ws_x',
          projectOwnerUserId: 'user_owner_x',
        }),
      ),
    )

    const { c, stored } = makeCtx({
      headers: { 'x-runtime-token': token },
      query: { projectId: y },
    })
    await authMiddleware(c, async () => {})
    expect(stored.auth?.via).toBe('runtimeToken')
    expect(stored.auth?.projectId).toBe(x)
    expect(stored.auth?.projectId).not.toBe(y)
  })

  test('v1 token with tampered HMAC → falls through', async () => {
    // Swap the last hex char of the HMAC suffix; keep the rest intact.
    const projectId = 'proj_tamper'
    const good = deriveRuntimeToken(projectId)
    const last = good.slice(-1)
    const swapped = last === '0' ? '1' : '0'
    const bad = good.slice(0, -1) + swapped

    const { c, stored } = makeCtx({
      headers: { 'x-runtime-token': bad },
    })
    await authMiddleware(c, async () => {})
    expect(stored.auth?.via).toBeUndefined()
    expect(stored.auth?.isAuthenticated).toBe(false)
  })

  describe('workspace token on the LFS routes', () => {
    const lfsUrl = (projectId: string, op = 'batch') =>
      `http://localhost/api/projects/${projectId}/git/info/lfs/objects/${op}`

    test('authenticates as the path project when it is in the token workspace', async () => {
      mockPrisma.project.findUnique.mockImplementation(() =>
        Promise.resolve(projectWithOwners({ workspaceId: 'ws_lfs', workspaceOwnerUserId: 'user_ws_owner' })),
      )
      for (const op of ['batch', 'verify']) {
        const { c, stored, calledNext } = makeCtx({
          headers: { authorization: `Bearer ${deriveWorkspaceRuntimeToken('ws_lfs')}` },
          url: lfsUrl('proj_lfs', op),
          method: 'POST',
        })
        await authMiddleware(c, async () => { calledNext.called = true })
        expect(calledNext.called).toBe(true)
        expect(stored.auth).toEqual({
          userId: 'user_ws_owner',
          workspaceId: 'ws_lfs',
          projectId: 'proj_lfs',
          isAuthenticated: true,
          via: 'runtimeToken',
        })
      }
    })

    test('a project in another workspace is refused', async () => {
      mockPrisma.project.findUnique.mockImplementation(() =>
        Promise.resolve(projectWithOwners({ workspaceId: 'ws_other', workspaceOwnerUserId: 'user_other' })),
      )
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': deriveWorkspaceRuntimeToken('ws_lfs') },
        url: lfsUrl('proj_elsewhere'),
        method: 'POST',
      })
      await authMiddleware(c, async () => {})
      expect(stored.auth?.via).toBeUndefined()
      expect(stored.auth?.isAuthenticated).toBe(false)
    })

    test('other project routes still refuse a workspace token', async () => {
      mockPrisma.project.findUnique.mockImplementation(() =>
        Promise.resolve(projectWithOwners({ workspaceId: 'ws_lfs', workspaceOwnerUserId: 'user_ws_owner' })),
      )
      for (const url of [
        'http://localhost/api/projects/proj_lfs/git/git-receive-pack',
        'http://localhost/api/projects/proj_lfs/git/info/lfs/objects/batch/extra',
        'http://localhost/api/projects/proj_lfs/chat',
      ]) {
        const { c, stored } = makeCtx({
          headers: { 'x-runtime-token': deriveWorkspaceRuntimeToken('ws_lfs') },
          url,
          method: 'POST',
        })
        await authMiddleware(c, async () => {})
        expect(stored.auth?.via).toBeUndefined()
      }
      expect(mockPrisma.project.findUnique).not.toHaveBeenCalled()
    })

    test('a tampered workspace token is refused', async () => {
      const good = deriveWorkspaceRuntimeToken('ws_lfs')
      const bad = good.slice(0, -1) + (good.endsWith('0') ? '1' : '0')
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': bad },
        url: lfsUrl('proj_lfs'),
        method: 'POST',
      })
      await authMiddleware(c, async () => {})
      expect(stored.auth?.via).toBeUndefined()
      expect(mockPrisma.project.findUnique).not.toHaveBeenCalled()
    })
  })

  test('falls through to session path when no runtime token present', async () => {
    const { c, stored } = makeCtx({})
    await authMiddleware(c, async () => {})
    // No session either (mocked to null) → isAuthenticated: false
    expect(stored.auth?.isAuthenticated).toBe(false)
  })

  test('runtime token verifier errors are caught and session fallback still runs', async () => {
    const saved = process.env.AI_PROXY_SECRET
    delete process.env.AI_PROXY_SECRET
    process.env.NODE_ENV = 'production'
    try {
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': 'legacy-token-needs-secret' },
        query: { projectId: 'proj_secret' },
      })

      await authMiddleware(c, async () => {})

      expect(stored.auth?.isAuthenticated).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.AI_PROXY_SECRET
      else process.env.AI_PROXY_SECRET = saved
      delete process.env.NODE_ENV
    }
  })

  test('tunnel headers stamp trusted tunnel auth only on the desktop, with the tunnel secret', async () => {
    const saved = process.env.SHOGO_LOCAL_MODE
    process.env.SHOGO_LOCAL_MODE = 'true'
    try {
      const { c, stored, calledNext } = makeCtx({
        headers: {
          'x-tunnel-auth-user-id': 'user_tunnel',
          'x-tunnel-auth-email': 'tunnel@example.com',
          'x-tunnel-auth-name': 'Tunnel User',
          ...tunnelSecretHeaders(),
        },
      })

      await authMiddleware(c, async () => { calledNext.called = true })

      expect(calledNext.called).toBe(true)
      expect(stored.auth).toEqual({
        userId: 'user_tunnel',
        email: 'tunnel@example.com',
        name: 'Tunnel User',
        isAuthenticated: true,
        tunnelAuthenticated: true,
        via: 'tunnel',
      })
    } finally {
      if (saved === undefined) delete process.env.SHOGO_LOCAL_MODE
      else process.env.SHOGO_LOCAL_MODE = saved
    }
  })

  test('tunnel headers are ignored in cloud mode even with the secret (SHO-654)', async () => {
    const saved = process.env.SHOGO_LOCAL_MODE
    delete process.env.SHOGO_LOCAL_MODE
    try {
      const { c, stored } = makeCtx({
        headers: { 'x-tunnel-auth-user-id': 'user_tunnel', ...tunnelSecretHeaders() },
      })

      await authMiddleware(c, async () => {})

      expect(stored.auth?.isAuthenticated).toBe(false)
      expect(stored.auth?.tunnelAuthenticated).toBeUndefined()
    } finally {
      if (saved !== undefined) process.env.SHOGO_LOCAL_MODE = saved
    }
  })

  test('session auth stamps user metadata and session errors set authError', async () => {
    authGetSessionMock.mockImplementationOnce(() => Promise.resolve({
      user: { id: 'user_session', email: 's@example.com', name: null },
    }))
    const sessionCtx = makeCtx({})
    await authMiddleware(sessionCtx.c, async () => {})
    expect(sessionCtx.stored.auth).toEqual({
      userId: 'user_session',
      email: 's@example.com',
      name: undefined,
      isAuthenticated: true,
      via: 'session',
    })

    authGetSessionMock.mockImplementationOnce(() => Promise.reject(new Error('session db down')))
    const errorCtx = makeCtx({})
    await authMiddleware(errorCtx.c, async () => {})
    expect(errorCtx.stored.auth).toEqual({
      isAuthenticated: false,
      authError: true,
    })
  })
})

describe('authorizeProject — runtimeToken branch', () => {
  test('rejects missing auth, invalid project ids, and unknown projects', async () => {
    const unauth = makeCtx({})
    expect(await authorizeProject(unauth.c, 'proj', 'project:read')).toMatchObject({
      ok: false,
      status: 401,
      code: 'unauthorized',
    })

    const badProject = makeCtx({})
    badProject.stored.auth = { isAuthenticated: true, userId: 'user_1' }
    expect(await authorizeProject(badProject.c, '', 'project:read')).toMatchObject({
      ok: false,
      status: 400,
      code: 'bad_request',
    })

    mockPrisma.project.findUnique.mockImplementationOnce(() => Promise.resolve(null))
    expect(await authorizeProject(badProject.c, 'missing', 'project:read')).toMatchObject({
      ok: false,
      status: 404,
      code: 'not_found',
    })
  })

  test('API key authorization requires matching workspace', async () => {
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve({ id: 'proj_api', workspaceId: 'ws_project', visibility: 'workspace' }),
    )
    const { c, stored } = makeCtx({})
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_api',
      workspaceId: 'ws_other',
      via: 'apiKey',
    }

    expect(await authorizeProject(c, 'proj_api', 'project:read')).toMatchObject({
      ok: false,
      status: 404,
      code: 'not_found',
    })

    stored.auth.workspaceId = 'ws_project'
    mockPrisma.member.findMany.mockImplementation(
      membersFrom([{ userId: 'user_api', workspaceId: 'ws_project', projectId: null, role: 'member' }]),
    )
    expect(await authorizeProject(c, 'proj_api', 'project:read')).toEqual({
      ok: true,
      workspaceId: 'ws_project',
      projectId: 'proj_api',
    })
  })

  test('tunnel auth is trusted and session auth checks workspace membership', async () => {
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve({ id: 'proj_session', workspaceId: 'ws_session', visibility: 'workspace' }),
    )
    const { c, stored } = makeCtx({})
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_tunnel',
      tunnelAuthenticated: true,
    }
    expect(await authorizeProject(c, 'proj_session', 'project:read')).toEqual({
      ok: true,
      workspaceId: 'ws_session',
      projectId: 'proj_session',
    })

    stored.auth = { isAuthenticated: true, userId: 'user_session', via: 'session' }
    mockPrisma.member.findMany.mockImplementationOnce(
      membersFrom([{ userId: 'user_session', workspaceId: 'ws_elsewhere', projectId: null, role: 'owner' }]),
    )
    expect(await authorizeProject(c, 'proj_session', 'project:read')).toMatchObject({
      ok: false,
      status: 404,
    })

    mockPrisma.member.findMany.mockImplementationOnce(
      membersFrom([{ userId: 'user_session', workspaceId: 'ws_session', projectId: null, role: 'member' }]),
    )
    expect(await authorizeProject(c, 'proj_session', 'project:read')).toEqual({
      ok: true,
      workspaceId: 'ws_session',
      projectId: 'proj_session',
    })
  })

  test('matching projectId → ok', async () => {
    const projectId = 'proj_ok'
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve({ id: projectId, workspaceId: 'ws_ok', visibility: 'workspace' }),
    )

    const { c, stored } = makeCtx({})
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_owner_ok',
      workspaceId: 'ws_ok',
      projectId,
      via: 'runtimeToken',
    }
    const result = await authorizeProject(c, projectId, 'project:read')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.projectId).toBe(projectId)
      expect(result.workspaceId).toBe('ws_ok')
    }
  })

  test('mismatched projectId → 404, same as a missing project', async () => {
    const tokenProject = 'proj_a'
    const requestedProject = 'proj_b'
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve({ id: requestedProject, workspaceId: 'ws_b', visibility: 'workspace' }),
    )

    const { c, stored } = makeCtx({})
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_owner_a',
      workspaceId: 'ws_a',
      projectId: tokenProject,
      via: 'runtimeToken',
    }
    const result = await authorizeProject(c, requestedProject, 'project:read')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(404)
      expect(result.code).toBe('not_found')
    }
  })

  test('runtime-token caller does NOT hit prisma.user.findUnique', async () => {
    const projectId = 'proj_no_user_lookup'
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve({ id: projectId, workspaceId: 'ws_1', visibility: 'workspace' }),
    )

    const { c, stored } = makeCtx({})
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_owner_no_lookup',
      workspaceId: 'ws_1',
      projectId,
      via: 'runtimeToken',
    }
    await authorizeProject(c, projectId, 'project:read')

    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled()
    expect(mockPrisma.member.findMany).not.toHaveBeenCalled()
  })
})

describe('requireProjectAccess — runtimeToken branch', () => {
  test('rejects missing auth and allows tunnel-authenticated requests', async () => {
    const unauth = makeCtx({ params: { projectId: 'proj' } })
    await requireProjectAccess(unauth.c, async () => {})
    expect(unauth.c._response().status).toBe(401)

    let nextCalled = false
    const tunnel = makeCtx({ params: { projectId: 'proj' } })
    tunnel.stored.auth = {
      isAuthenticated: true,
      userId: 'user_tunnel',
      tunnelAuthenticated: true,
    }
    await requireProjectAccess(tunnel.c, async () => { nextCalled = true })
    expect(nextCalled).toBe(true)
  })

  test('rejects missing project id before database checks', async () => {
    const { c, stored } = makeCtx({})
    stored.auth = { isAuthenticated: true, userId: 'user_1' }

    await requireProjectAccess(c, async () => {})

    expect(c._response().status).toBe(400)
  })

  test('matching projectId → calls next()', async () => {
    const projectId = 'proj_access_ok'
    let nextCalled = false
    mockPrisma.project.findUnique.mockImplementation(() =>
      Promise.resolve({ id: projectId, workspaceId: 'ws_1', visibility: 'workspace' }),
    )
    const { c, stored } = makeCtx({ params: { projectId } })
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_owner_access_ok',
      workspaceId: 'ws_1',
      projectId,
      via: 'runtimeToken',
    }
    await requireProjectAccess(c, async () => {
      nextCalled = true
    })
    expect(nextCalled).toBe(true)
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled()
    expect(mockPrisma.member.findMany).not.toHaveBeenCalled()
  })

  test('mismatched projectId → 403, no next()', async () => {
    let nextCalled = false
    const { c, stored } = makeCtx({ params: { projectId: 'proj_wrong' } })
    stored.auth = {
      isAuthenticated: true,
      userId: 'user_owner_right',
      workspaceId: 'ws_1',
      projectId: 'proj_right',
      via: 'runtimeToken',
    }
    await requireProjectAccess(c, async () => {
      nextCalled = true
    })
    expect(nextCalled).toBe(false)
    const resp = (c as any)._response()
    expect(resp.status).toBe(403)
  })

  test('super admins bypass membership checks', async () => {
    let nextCalled = false
    const { c, stored } = makeCtx({ params: { projectId: 'proj_super' } })
    stored.auth = { isAuthenticated: true, userId: 'user_super' }
    mockPrisma.user.findUnique.mockImplementationOnce(() => Promise.resolve({ role: 'super_admin' }))
    mockPrisma.project.findUnique.mockImplementationOnce(() =>
      Promise.resolve({ id: 'proj_super', workspaceId: 'ws_other', visibility: 'restricted' }),
    )

    await requireProjectAccess(c, async () => { nextCalled = true })

    expect(nextCalled).toBe(true)
  })

  test('session project access handles missing project, missing member, and member success', async () => {
    const missing = makeCtx({ params: { projectId: 'proj_missing' } })
    missing.stored.auth = { isAuthenticated: true, userId: 'user_1' }
    mockPrisma.user.findUnique.mockImplementationOnce(() => Promise.resolve({ role: 'user' }))
    mockPrisma.project.findUnique.mockImplementationOnce(() => Promise.resolve(null))
    await requireProjectAccess(missing.c, async () => {})
    expect(missing.c._response().status).toBe(404)

    const denied = makeCtx({ params: { projectId: 'proj_denied' } })
    denied.stored.auth = { isAuthenticated: true, userId: 'user_1' }
    mockPrisma.user.findUnique.mockImplementationOnce(() => Promise.resolve({ role: 'user' }))
    mockPrisma.project.findUnique.mockImplementationOnce(() =>
      Promise.resolve({ id: 'proj_denied', workspaceId: 'ws_1', visibility: 'workspace' }),
    )
    mockPrisma.member.findMany.mockImplementationOnce(
      membersFrom([{ userId: 'user_1', workspaceId: 'ws_other', projectId: null, role: 'owner' }]),
    )
    await requireProjectAccess(denied.c, async () => {})
    expect(denied.c._response().status).toBe(404)

    let nextCalled = false
    const allowed = makeCtx({ params: { projectId: 'proj_allowed' } })
    allowed.stored.auth = { isAuthenticated: true, userId: 'user_1' }
    mockPrisma.user.findUnique.mockImplementationOnce(() => Promise.resolve({ role: 'user' }))
    mockPrisma.project.findUnique.mockImplementationOnce(() =>
      Promise.resolve({ id: 'proj_allowed', workspaceId: 'ws_1', visibility: 'workspace' }),
    )
    mockPrisma.member.findMany.mockImplementationOnce(
      membersFrom([{ userId: 'user_1', workspaceId: 'ws_1', projectId: null, role: 'member' }]),
    )
    await requireProjectAccess(allowed.c, async () => { nextCalled = true })
    expect(nextCalled).toBe(true)
  })
})

describe('requireAuth, apiKeyOrSession helpers', () => {
  test('requireAuth allows public unauthenticated paths and rejects private paths', async () => {
    let publicNext = false
    const publicCtx = makeCtx({ url: 'http://localhost/api/health' })
    publicCtx.stored.auth = { isAuthenticated: false }
    await requireAuth(publicCtx.c, async () => { publicNext = true })
    expect(publicNext).toBe(true)

    const privateCtx = makeCtx({ url: 'http://localhost/api/projects' })
    privateCtx.stored.auth = { isAuthenticated: false }
    await requireAuth(privateCtx.c, async () => {})
    expect(privateCtx.c._response().status).toBe(401)

    const errorCtx = makeCtx({ url: 'http://localhost/api/projects' })
    errorCtx.stored.auth = { isAuthenticated: false, authError: true }
    await requireAuth(errorCtx.c, async () => {})
    expect(errorCtx.c._response().status).toBe(503)
  })

  // Regression for the desktop/CLI Cloud-sign-in flow: anonymous calls to
  // /api/cli/login/start (and /poll, /state) must pass through requireAuth.
  // If anything 401s these in middleware before the route handler runs, the
  // user-facing failure is `Cloud rejected /api/cli/login/start (HTTP 401):
  // {"error":{"code":"unauthorized","message":"Authentication required"}}`
  // — that exact symptom shipped in v1.7.x. See ../middleware/auth.ts.
  test('requireAuth allows /api/cli/login/{start,poll,state} unauthenticated', async () => {
    for (const path of [
      '/api/cli/login/start',
      '/api/cli/login/poll',
      '/api/cli/login/state',
    ]) {
      let nextCalled = false
      const ctx = makeCtx({ url: `http://localhost${path}` })
      ctx.stored.auth = { isAuthenticated: false }
      await requireAuth(ctx.c, async () => { nextCalled = true })
      expect(nextCalled).toBe(true)
    }
  })

  test('requireAuth passes authenticated users through', async () => {
    let authNext = false
    const authCtx = makeCtx({})
    authCtx.stored.auth = { isAuthenticated: true, userId: 'user_1' }
    await requireAuth(authCtx.c, async () => { authNext = true })
    expect(authNext).toBe(true)
  })

  test('apiKeyOrSession rejects unauthenticated callers', async () => {
    const apiCtx = makeCtx({})
    apiCtx.stored.auth = { isAuthenticated: false }
    await apiKeyOrSession(apiCtx.c, async () => {})
    expect(apiCtx.c._response().status).toBe(401)

    const apiErrorCtx = makeCtx({})
    apiErrorCtx.stored.auth = { isAuthenticated: false, authError: true }
    await apiKeyOrSession(apiErrorCtx.c, async () => {})
    expect(apiErrorCtx.c._response().status).toBe(503)
  })

  test('apiKeyOrSession allows any authenticated API key or session context', async () => {
    let nextCalled = false
    const { c, stored } = makeCtx({})
    stored.auth = { isAuthenticated: true, userId: 'user_1', via: 'apiKey' }

    await apiKeyOrSession(c, async () => { nextCalled = true })

    expect(nextCalled).toBe(true)
  })

  test('isProjectReservedTopLevelPath recognizes reserved project routes exactly', () => {
    expect(isProjectReservedTopLevelPath('/api/projects/import')).toBe(true)
    expect(isProjectReservedTopLevelPath('/api/projects/import/extra')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// SHO-368 — bare workspace runtime root repo (`ws:<workspaceId>`) LFS
// ---------------------------------------------------------------------------
describe('workspace root repo (ws:<workspaceId>) LFS', () => {
  const WS = 'ws_root_1'
  const ROOT_ID = `ws:${WS}`
  const OID = 'c'.repeat(64)

  function workspaceWithOwner(userId = 'user_ws_owner') {
    return { members: [{ userId }] }
  }

  describe('authMiddleware', () => {
    test('authenticates the root repo from the workspace owner, never a project row', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      for (const op of ['batch', 'verify']) {
        const { c, stored, calledNext } = makeCtx({
          headers: { authorization: `Bearer ${deriveWorkspaceRuntimeToken(WS)}` },
          url: `http://localhost/api/projects/${ROOT_ID}/git/info/lfs/objects/${op}`,
          method: 'POST',
        })
        await authMiddleware(c, async () => { calledNext.called = true })
        expect(calledNext.called).toBe(true)
        expect(stored.auth).toEqual({
          userId: 'user_ws_owner',
          workspaceId: WS,
          projectId: ROOT_ID,
          isAuthenticated: true,
          via: 'runtimeToken',
        })
      }
      expect(mockPrisma.project.findUnique).not.toHaveBeenCalled()
    })

    test('a token for another workspace cannot claim this root repo', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': deriveWorkspaceRuntimeToken('ws_other') },
        url: `http://localhost/api/projects/${ROOT_ID}/git/info/lfs/objects/batch`,
        method: 'POST',
      })
      await authMiddleware(c, async () => {})
      expect(stored.auth?.via).toBeUndefined()
      expect(stored.auth?.isAuthenticated).toBe(false)
    })

    test('ws:proj:<id> is not a workspace root repo', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      mockPrisma.project.findUnique.mockImplementation(() => Promise.resolve(null))
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': deriveWorkspaceRuntimeToken(WS) },
        url: 'http://localhost/api/projects/ws:proj:abc/git/info/lfs/objects/batch',
        method: 'POST',
      })
      await authMiddleware(c, async () => {})
      expect(stored.auth?.via).toBeUndefined()
    })

    test('a workspace with no owner is refused', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve({ members: [] }))
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': deriveWorkspaceRuntimeToken(WS) },
        url: `http://localhost/api/projects/${ROOT_ID}/git/info/lfs/objects/batch`,
        method: 'POST',
      })
      await authMiddleware(c, async () => {})
      expect(stored.auth?.isAuthenticated).toBe(false)
    })

    test('a deleted workspace answers 410 in the LFS envelope (SHO-554)', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(null))
      const { c, stored } = makeCtx({
        headers: { 'x-runtime-token': deriveWorkspaceRuntimeToken(WS) },
        url: `http://localhost/api/projects/${ROOT_ID}/git/info/lfs/objects/batch`,
        method: 'POST',
      })
      const res = (await authMiddleware(c, async () => {})) as Response
      expect(res).toBeInstanceOf(Response)
      expect(res.status).toBe(410)
      expect(res.headers.get('content-type')).toContain('application/vnd.git-lfs+json')
      expect(await res.json()).toEqual({ message: 'project deleted' })
      expect(stored.auth?.isAuthenticated).toBeUndefined()
    })
  })

  describe('requireProjectAccess', () => {
    test('skips the project authorize lookup for the root repo', async () => {
      let nextCalled = false
      const { c, stored } = makeCtx({ params: { projectId: ROOT_ID } })
      stored.auth = {
        isAuthenticated: true,
        userId: 'u',
        workspaceId: WS,
        projectId: ROOT_ID,
        via: 'runtimeToken',
      }
      await requireProjectAccess(c, async () => { nextCalled = true })
      expect(nextCalled).toBe(true)
      expect(mockPrisma.project.findUnique).not.toHaveBeenCalled()
      expect(mockPrisma.member.findMany).not.toHaveBeenCalled()
    })

    test('a ws: id that is not the token workspace is still refused', async () => {
      let nextCalled = false
      const { c, stored } = makeCtx({ params: { projectId: 'ws:other' } })
      stored.auth = {
        isAuthenticated: true,
        userId: 'u',
        workspaceId: WS,
        projectId: 'ws:other',
        via: 'runtimeToken',
      }
      mockPrisma.user.findUnique.mockImplementation(() => Promise.resolve({ role: 'user' }))
      mockPrisma.project.findUnique.mockImplementation(() => Promise.resolve(null))
      await requireProjectAccess(c, async () => { nextCalled = true })
      expect(nextCalled).toBe(false)
      expect(c._response().status).toBe(404)
    })
  })

  describe('batch/verify route end-to-end (real authMiddleware + requireProjectAccess + LFS router)', () => {
    function makeLfsApp() {
      const app = new Hono()
      app.use('/api/*', authMiddleware)
      app.use('/api/projects/:projectId/*', requireProjectAccess)
      app.route('/api', gitLfsRoutes({ workspacesDir: '/tmp/lfs-ws' }))
      return app
    }

    function batch(app: Hono, projectId: string, body: unknown, token?: string) {
      return app.request(`/api/projects/${projectId}/git/info/lfs/objects/batch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/vnd.git-lfs+json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      })
    }

    test('upload returns a presigned PUT under ws:<W>/lfs/objects/...', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      lfsHeads.clear()
      const res = await batch(
        makeLfsApp(),
        ROOT_ID,
        { operation: 'upload', objects: [{ oid: OID, size: 42 }] },
        deriveWorkspaceRuntimeToken(WS),
      )
      expect(res.status).toBe(200)
      const body: any = await res.json()
      expect(body.objects[0].actions.upload.href).toContain(
        `/put/${ROOT_ID}/lfs/objects/${OID.slice(0, 2)}/${OID.slice(2, 4)}/${OID}`,
      )
    })

    test('download returns a presigned GET for an existing object', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      lfsHeads.clear()
      lfsHeads.set(OID, 42)
      const res = await batch(
        makeLfsApp(),
        ROOT_ID,
        { operation: 'download', objects: [{ oid: OID, size: 42 }] },
        deriveWorkspaceRuntimeToken(WS),
      )
      expect(res.status).toBe(200)
      const body: any = await res.json()
      expect(body.objects[0].actions.download.href).toContain(`/get/${ROOT_ID}/lfs/objects/`)
    })

    test('verify returns 200 for a stored object', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      lfsHeads.clear()
      lfsHeads.set(OID, 42)
      const res = await makeLfsApp().request(
        `/api/projects/${ROOT_ID}/git/info/lfs/objects/verify`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/vnd.git-lfs+json',
            authorization: `Bearer ${deriveWorkspaceRuntimeToken(WS)}`,
          },
          body: JSON.stringify({ oid: OID, size: 42 }),
        },
      )
      expect(res.status).toBe(200)
    })

    test('a token for another workspace is refused (401)', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      const res = await batch(
        makeLfsApp(),
        ROOT_ID,
        { operation: 'upload', objects: [{ oid: OID, size: 42 }] },
        deriveWorkspaceRuntimeToken('ws_other'),
      )
      expect(res.status).toBe(401)
    })

    test('a project runtime token cannot claim the root repo (401)', async () => {
      const res = await batch(
        makeLfsApp(),
        ROOT_ID,
        { operation: 'upload', objects: [{ oid: OID, size: 42 }] },
        deriveRuntimeToken(ROOT_ID),
      )
      expect(res.status).toBe(401)
    })

    test('a session cookie is refused (401)', async () => {
      const res = await batch(makeLfsApp(), ROOT_ID, {
        operation: 'upload',
        objects: [{ oid: OID, size: 42 }],
      })
      expect(res.status).toBe(401)
    })

    test('a wrt_v1 token on a non-LFS project route is still refused (401)', async () => {
      mockPrisma.workspace.findUnique.mockImplementation(() => Promise.resolve(workspaceWithOwner()))
      const app = new Hono()
      app.use('/api/*', authMiddleware)
      app.use('/api/projects/:projectId/*', requireProjectAccess)
      app.get('/api/projects/:projectId/files', (c) => c.json({ ok: true }))
      const res = await app.request(`/api/projects/${ROOT_ID}/files`, {
        headers: { authorization: `Bearer ${deriveWorkspaceRuntimeToken(WS)}` },
      })
      expect(res.status).toBe(401)
    })

    // SHO-554 — a verified token for a DELETED project says so, and a live one
    // is unaffected. Driven through the real router chain.
    const liveProject = (projectId: string, workspaceId = 'ws_live') => ({
      id: projectId,
      workspaceId,
      visibility: 'workspace',
      members: [{ userId: 'user_owner_live' }],
      workspace: { members: [{ userId: 'user_owner_live' }] },
    })
    const uploadBody = { operation: 'upload', objects: [{ oid: OID, size: 42 }] }

    test('a deleted project answers 410 on batch, in the LFS envelope', async () => {
      mockPrisma.project.findUnique.mockImplementation(() => Promise.resolve(null))
      const token = deriveRuntimeToken('proj_deleted')
      const res = await batch(makeLfsApp(), 'proj_deleted', uploadBody, token)
      expect(res.status).toBe(410)
      expect(res.headers.get('content-type')).toContain('application/vnd.git-lfs+json')
      expect(await res.json()).toEqual({ message: 'project deleted' })
    })

    test('a deleted project answers 410 on verify too', async () => {
      mockPrisma.project.findUnique.mockImplementation(() => Promise.resolve(null))
      const res = await makeLfsApp().request(
        `/api/projects/proj_deleted/git/info/lfs/objects/verify`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/vnd.git-lfs+json',
            authorization: `Bearer ${deriveRuntimeToken('proj_deleted')}`,
          },
          body: JSON.stringify({ oid: OID, size: 42 }),
        },
      )
      expect(res.status).toBe(410)
    })

    test('a deleted project answers 410 on a plain project route as project_gone', async () => {
      mockPrisma.project.findUnique.mockImplementation(() => Promise.resolve(null))
      const app = new Hono()
      app.use('/api/*', authMiddleware)
      app.use('/api/projects/:projectId/*', requireProjectAccess)
      app.get('/api/projects/:projectId/files', (c) => c.json({ ok: true }))
      const res = await app.request('/api/projects/proj_deleted/files', {
        headers: { authorization: `Bearer ${deriveRuntimeToken('proj_deleted')}` },
      })
      expect(res.status).toBe(410)
      expect(((await res.json()) as any).error.code).toBe('project_gone')
    })

    test('a live project still gets 200 with its own token', async () => {
      mockPrisma.project.findUnique.mockImplementation(() =>
        Promise.resolve(liveProject('proj_live')),
      )
      lfsHeads.clear()
      const res = await batch(makeLfsApp(), 'proj_live', uploadBody, deriveRuntimeToken('proj_live'))
      expect(res.status).toBe(200)
    })

    test('a bad signature is still 401', async () => {
      const good = deriveRuntimeToken('proj_bad_sig')
      const bad = good.slice(0, -1) + (good.endsWith('0') ? '1' : '0')
      const res = await batch(makeLfsApp(), 'proj_bad_sig', uploadBody, bad)
      expect(res.status).toBe(401)
      // Never reached the database: an unverified token names no project.
      expect(mockPrisma.project.findUnique).not.toHaveBeenCalled()
    })

    test("a valid token for project A on project B's LFS batch is still 403 (the Nov dal-1 class)", async () => {
      mockPrisma.project.findUnique.mockImplementation(() =>
        Promise.resolve(liveProject('proj_a', 'ws_a')),
      )
      const res = await batch(makeLfsApp(), 'proj_b', uploadBody, deriveRuntimeToken('proj_a'))
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({
        error: { code: 'forbidden', message: 'Runtime token scope mismatch' },
      })
    })
  })
})
