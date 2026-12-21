// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-713 QA e2e — a banned workspace owner is refused, never 5xx'd.
 *
 * #ops saw banned accounts answered with 500 from every runtime-resolving route
 * (and 503 "Runtime unavailable" from the WebSocket bridges). A ban is a known,
 * expected state, so it must be one 403 with one code and one message.
 *
 * This boots the real cloud `server.ts` on a real SQLite database with the
 * runtime resolvers stubbed to raise `SignupTrustHoldError('account_banned')`,
 * then drives the routes that reach them: the preview (`sandbox/url`), runtime
 * start/restart, the project agent-proxy, and a shared-file link. A regression
 * here shows up as the exact 500/502/503 that polluted the 5xx rate.
 *
 * QA round 1 found the shared-file link answering `503 runtime_unavailable`
 * ("please retry"): `resolveAgentProxyPodUrl` *returns* the refusal
 * (`{ ok: false, status: 403 }`) rather than throwing, and the route dropped it
 * with `continue` before falling back to that 503. Both token scopes (project
 * and workspace) are pinned below, because only one of them throws.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho713-banned-403.e2e.test.ts
 */
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches (K8s/metal runtime resolution).
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE
process.env.BETTER_AUTH_SECRET = 'sho713-e2e-secret-0123456789abcdef'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3997'
process.env.APP_URL = 'http://127.0.0.1:3997'

const BASE = 'http://127.0.0.1:3997'

// ─── stubs ──────────────────────────────────────────────────────────────────
// Everything below replaces the *runtime* layer only: the routes, auth
// middleware, database and error handler stay real.

const realMetal = await import('../lib/metal-eligibility')
mock.module('../lib/metal-eligibility', () => ({
  ...realMetal,
  isKubernetes: () => true,
  isMetalEnabled: () => true,
  isMetalEligibleProject: () => true,
}))
mock.module('../lib/metal-drain', () => ({ drainLiveKnativeUrl: async () => null }))

const holdError = async () => {
  const { SignupTrustHoldError } = await import('../lib/signup-trust')
  throw new SignupTrustHoldError('account_banned')
}

const realPodUrl = await import('../lib/resolve-pod-url')
mock.module('../lib/resolve-pod-url', () => ({ ...realPodUrl, resolveProjectPodUrl: holdError }))

const realWorkspaceRuntime = await import('../lib/resolve-workspace-runtime-url')
mock.module('../lib/resolve-workspace-runtime-url', () => ({
  ...realWorkspaceRuntime,
  resolveWorkspaceRuntimeUrl: holdError,
}))

const realChatFetch = await import('../lib/chat-runtime-fetch')
mock.module('../lib/chat-runtime-fetch', () => ({
  ...realChatFetch,
  fetchFromProjectRuntime: holdError,
  fetchFromWorkspaceRuntime: holdError,
}))

// Only Better Auth's session lookup is stubbed: `x-test-user` names the signed-in
// user, so membership checks still run against the real database (same approach
// as qa-sho451-billing-page.acceptance.test.ts).
mock.module('../auth', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = headers.get('x-test-user')
        if (!id) return null
        return { user: { id, email: `${id}@example.com`, name: id }, session: { id: `s-${id}` } }
      },
    },
    handler: () => new Response('not found', { status: 404 }),
  },
  parseCookieHeader: (header: string, name: string) => {
    if (!header) return null
    for (const part of header.split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0) continue
      if (part.slice(0, eq).trim() !== name) continue
      return decodeURIComponent(part.slice(eq + 1).trim())
    }
    return null
  },
}))

const server = (await import('../server')).default as any
const db = prisma as any

const { SIGNUP_TRUST_MESSAGES } = await import('../lib/signup-trust')
const { signSharedFileToken } = await import('../lib/shared-file-token')
const { sharedFileRoutes } = await import('../routes/shared-files')

afterAll(async () => {
  await db.$disconnect?.()
})

// ─── fixtures ───────────────────────────────────────────────────────────────

/** A team workspace owned by `owner`, with one project. */
async function fixture() {
  const suffix = crypto.randomUUID().slice(0, 8)
  const owner = await db.user.create({
    data: { name: `owner-${suffix}`, email: `owner-${suffix}@example.com` },
  })
  const workspace = await db.workspace.create({
    data: { name: `Banned ${suffix}`, slug: `banned-${suffix}`, kind: 'team' },
  })
  await db.member.create({
    data: { userId: owner.id, workspaceId: workspace.id, role: 'owner', projectId: null },
  })
  const project = await db.project.create({
    data: { name: `Project ${suffix}`, workspaceId: workspace.id, createdBy: owner.id },
  })
  return { owner, workspace, project }
}

const asUser = (userId: string, path: string, init: RequestInit = {}) =>
  new Request(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-test-user': userId, ...(init.headers ?? {}) },
  })

const expectBanned = async (label: string, res: Response) => {
  const body = (await res.clone().json().catch(() => null)) as any
  expect({ label, status: res.status }).toEqual({ label, status: 403 })
  expect({ label, body }).toEqual({
    label,
    body: { error: { code: 'account_banned', message: SIGNUP_TRUST_MESSAGES.account_banned } },
  })
}

// ─── AC1: the runtime-resolving routes ──────────────────────────────────────

describe('SHO-713 a banned owner is refused on every runtime route', () => {
  test('preview, runtime start/restart and the agent proxy answer 403, not 5xx', async () => {
    const { owner, project } = await fixture()
    const paths: Array<[string, string]> = [
      ['GET', `/api/projects/${project.id}/sandbox/url`],
      ['POST', `/api/projects/${project.id}/runtime/start`],
      ['POST', `/api/projects/${project.id}/runtime/restart`],
      ['GET', `/api/projects/${project.id}/agent-proxy/health`],
    ]
    for (const [method, path] of paths) {
      const res = await server.fetch(asUser(owner.id, path, { method }))
      await expectBanned(`${method} ${path}`, res)
    }
  }, 60_000)

  test('no runtime route answers a banned owner with a 5xx', async () => {
    const { owner, project, workspace } = await fixture()
    const paths: Array<[string, string]> = [
      ['GET', `/api/projects/${project.id}/sandbox/url`],
      ['POST', `/api/projects/${project.id}/runtime/start`],
      ['POST', `/api/projects/${project.id}/runtime/restart`],
      ['POST', `/api/projects/${project.id}/runtime/prewarm`],
      ['GET', `/api/projects/${project.id}/runtime/status`],
      ['GET', `/api/projects/${project.id}/agent-proxy/health`],
      ['GET', `/api/workspaces/${workspace.id}/runtime`],
      ['POST', `/api/workspaces/${workspace.id}/runtime/prewarm`],
    ]
    const answered: string[] = []
    for (const [method, path] of paths) {
      let status: number
      try {
        status = (await server.fetch(asUser(owner.id, path, { method }))).status
      } catch (err: any) {
        status = 0
        answered.push(`${method} ${path} -> threw ${err?.message ?? err}`)
        continue
      }
      if (status >= 500) answered.push(`${method} ${path} -> ${status}`)
    }
    expect(answered).toEqual([])
  }, 60_000)
})

// ─── AC1: shared files (QA round 1's regression) ────────────────────────────

describe('SHO-713 a shared file link to a banned owner is a refusal', () => {
  const token = (projectId: string | null) =>
    signSharedFileToken({
      ...(projectId ? { projectId } : {}),
      workspaceId: 'workspace-1',
      path: 'reports/final.pdf',
      exp: Math.floor(Date.now() / 1000) + 3600,
    } as any)

  test('a project-scope link answers 403 on the first pass, never a retried 503', async () => {
    let resolves = 0
    const r = await import('../lib/signup-trust')
    const app = sharedFileRoutes({
      pinChatToHomeRegion: async () => null,
      pinWorkspaceToHomeRegion: async () => null,
      resolveAgentProxyPodUrl: async () => {
        resolves++
        return { ok: false as const, status: 403 as const, body: r.signupTrustHoldPayload('account_banned') }
      },
      deriveProjectRuntimeToken: async () => 'runtime-secret',
      sleep: async () => {},
    })
    const res = await app.fetch(new Request(`http://api.test/api/f/${token('project-1')}`))
    await expectBanned('project token', res)
    // One resolve, not one per download shape: the refusal is final, so the
    // route must not burn every root on a link that can never work.
    expect(resolves).toBe(1)
  }, 60_000)

  test('a workspace-scope link answers 403 (this path throws the hold)', async () => {
    const app = sharedFileRoutes({
      pinChatToHomeRegion: async () => null,
      pinWorkspaceToHomeRegion: async () => null,
      resolveWorkspaceRuntimeUrl: holdError,
      deriveWorkspaceRuntimeToken: async () => 'runtime-secret',
      sleep: async () => {},
    })
    const res = await app.fetch(new Request(`http://api.test/api/f/${token(null)}`))
    await expectBanned('workspace token', res)
  }, 60_000)
})
