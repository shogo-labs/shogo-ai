// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A reserved-domain hostname for Shogo's own projects (SHO-721).
 *
 * `learn.shogo.ai` used to be un-attachable: `validateCustomHostname` rejected
 * every hostname under `RESERVED_DOMAIN_SUFFIXES` with `invalid_hostname`, with
 * no way to override it. The guard stays for customers; Shogo's own projects may
 * claim a *free single-label* `<label>.shogo.ai`.
 *
 * Who counts as Shogo comes from data we already have, via `isPlatformRequester`
 * in `routes/publish.ts`: the caller is a platform super-admin, or the project's
 * workspace is owned by one (the agent path has no user id at all).
 *
 * No Cloudflare call is made — `cloudflare-custom-hostnames` is mocked.
 *
 * Run: bun --smol test apps/api/src/__tests__/custom-domains-platform.test.ts
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'

process.env.AI_PROXY_SECRET =
  process.env.AI_PROXY_SECRET ?? 'test-signing-secret-for-platform-domains'

const store = {
  /** The project every handler resolves; `publishedSubdomain` makes it published. */
  project: null as any,
  /** A workspace owner row, when the workspace is owned by a super-admin. */
  ownerRow: null as any,
  /** The user `getAdminAccess` resolves for the caller. */
  user: null as any,
  rows: [] as any[],
  cfConfigured: true,
  createdHostnames: [] as string[],
  /** Which lookups actually ran — a normal domain must not run any. */
  queries: [] as string[],
  resolvedUserId: null as string | null,
  apiKey: null as any,
}

mock.module('../lib/prisma', () => ({
  prisma: {
    project: {
      findUnique: async () => {
        store.queries.push('project.findUnique')
        return store.project
      },
    },
    member: {
      findFirst: async () => {
        store.queries.push('member.findFirst')
        return store.ownerRow
      },
    },
    user: {
      findUnique: async () => {
        store.queries.push('user.findUnique')
        return store.user
      },
    },
    customDomain: {
      findUnique: async ({ where }: any) =>
        store.rows.find((r) => r.hostname === where.hostname || r.id === where.id) ?? null,
      findMany: async () => store.rows,
      create: async ({ data }: any) => {
        const row = { id: `row-${store.rows.length + 1}`, ...data }
        store.rows.push(row)
        return row
      },
      update: async ({ where, data }: any) => {
        const row = store.rows.find((r) => r.id === where.id)
        if (row) Object.assign(row, data)
        return row
      },
      updateMany: async () => ({ count: 0 }),
      deleteMany: async () => ({ count: 0 }),
    },
    $transaction: async (ops: any[]) => Promise.all(ops),
  },
}))

mock.module('../lib/k8s-auth', () => ({
  validatePodToken: async () => null,
}))

// Spread the real modules: publish.ts imports other names from them.
const realProjectRuntimeToken = await import('../lib/project-runtime-token')
mock.module('../lib/project-runtime-token', () => ({
  ...realProjectRuntimeToken,
  resolveProjectWorkspaceId: async () => null,
}))

const realApiKeyRequest = await import('../lib/api-key-request')
mock.module('../lib/api-key-request', () => ({
  ...realApiKeyRequest,
  resolveApiKeyForRequest: async () => store.apiKey,
}))

mock.module('../services/published-sites.service', () => ({
  getUploadedSiteState: async () => ({ published: true }),
  publishUploadedSite: async () => ({ ok: true }),
  unpublishUploadedSite: async () => ({ ok: true }),
  updateUploadedSiteSettings: async () => ({ ok: true }),
  resolveHostProject: async () => ({ ok: true, project: { id: 'host-1' } }),
}))

const realCloudflare = await import('../lib/cloudflare-custom-hostnames')

mock.module('../lib/cloudflare-custom-hostnames', () => ({
  ...realCloudflare,
  getCustomHostnamesConfig: () =>
    store.cfConfigured ? { fallbackOrigin: 'fallback.shogo.one' } : null,
  createCustomHostname: async (hostname: string) => {
    store.createdHostnames.push(hostname)
    return { id: `cf-${hostname}`, sslStatus: 'pending_validation', errors: [] }
  },
  deleteCustomHostname: async () => {},
  retriggerCustomHostname: async () => {},
  putHostnameMapping: async () => {},
  deleteHostnameMapping: async () => {},
}))

delete process.env.SHOGO_LOCAL_MODE
const { Hono } = await import('hono')
const { deriveRuntimeToken } = await import('../lib/runtime-token')
const { addCustomDomain, validateCustomHostname, PLATFORM_HOSTNAME_LABELS } = await import(
  '../routes/publish'
)
const { publishRoutes } = await import('../routes/publish')
const internalApp = (await import('../routes/internal')).default
const publishedSitesApp = (await import('../routes/published-sites')).default()

const PROJECT_ID = 'f296bf66-learn'
const PLATFORM_WORKSPACE = 'ws-shogo'
const CUSTOMER_WORKSPACE = 'ws-customer'
const JSON_H = { 'content-type': 'application/json' }

function project(workspaceId: string) {
  return { publishedSubdomain: 'learn-app', workspaceId, createdBy: null }
}

/** The panel's session route, with the caller the session would resolve. */
async function postAsSession(hostname: string) {
  const app = new Hono()
  app.route('/', publishRoutes({ resolveUserId: async () => store.resolvedUserId }))
  return app.request(`/projects/${PROJECT_ID}/domains`, {
    method: 'POST',
    headers: JSON_H,
    body: JSON.stringify({ hostname }),
  })
}

beforeEach(() => {
  store.project = project(PLATFORM_WORKSPACE)
  store.ownerRow = null
  store.user = null
  store.rows = []
  store.cfConfigured = true
  store.createdHostnames = []
  store.queries = []
  store.resolvedUserId = null
  store.apiKey = null
})

describe('validateCustomHostname: reserved zones', () => {
  test('every reserved hostname is still refused for a customer, same message', () => {
    for (const hostname of ['foo.shogo.ai', 'shogo.ai', 'foo.shogo.one', 'x.preview.shogo.ai']) {
      const res = validateCustomHostname(hostname)
      expect(res).toEqual({ valid: false, reason: 'This domain is managed by Shogo' })
    }
  })

  test('a platform requester gets a free single-label shogo.ai name', () => {
    expect(validateCustomHostname('learn.shogo.ai', { allowPlatformReserved: true })).toEqual({
      valid: true,
      hostname: 'learn.shogo.ai',
    })
  })

  test('a platform requester is still refused bare zones, other zones and deeper names', () => {
    const refused = [
      'shogo.ai',
      'shogo.one',
      'shogo.app',
      'shogo.dev',
      'foo.shogo.one',
      'foo.shogo.app',
      'foo.shogo.dev',
      'x.preview.shogo.ai',
      'a.b.shogo.ai',
    ]
    for (const hostname of refused) {
      const res = validateCustomHostname(hostname, { allowPlatformReserved: true })
      expect(res.valid).toBe(false)
    }
  })

  test('a platform requester is still refused every name the platform serves itself', () => {
    for (const label of PLATFORM_HOSTNAME_LABELS) {
      const res = validateCustomHostname(`${label}.shogo.ai`, { allowPlatformReserved: true })
      expect(res.valid).toBe(false)
    }
    for (const label of ['staging', 'staging-eu']) {
      expect(validateCustomHostname(`${label}.shogo.ai`, { allowPlatformReserved: true }).valid).toBe(
        false,
      )
    }
    // ... and `learn` is not in the set, which is the whole point.
    expect(PLATFORM_HOSTNAME_LABELS.has('learn')).toBe(false)
  })

  test('ordinary domains are unaffected either way', () => {
    expect(validateCustomHostname('app.acme.com')).toEqual({ valid: true, hostname: 'app.acme.com' })
    expect(validateCustomHostname('  App.ACME.com. ', { allowPlatformReserved: true })).toEqual({
      valid: true,
      hostname: 'app.acme.com',
    })
  })
})

describe('addCustomDomain: who may use a reserved hostname', () => {
  test('a super-admin session adds learn.shogo.ai and gets the DNS records', async () => {
    store.user = { role: 'super_admin', adminScopes: [] }
    store.resolvedUserId = 'u-russell'

    const res = await postAsSession('learn.shogo.ai')

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.fallbackOrigin).toBe('fallback.shogo.one')
    expect(body.domains.map((d: any) => d.hostname)).toEqual(['learn.shogo.ai'])
    // Not an apex/www, so it is added standalone — no companion registration.
    expect(store.createdHostnames).toEqual(['learn.shogo.ai'])
  })

  test('the agent path allows it when the workspace is owned by a super-admin', async () => {
    store.ownerRow = { id: 'm-owner' }
    store.user = null

    const res = await internalApp.request(`/projects/${PROJECT_ID}/domains`, {
      method: 'POST',
      headers: { ...JSON_H, 'x-runtime-token': deriveRuntimeToken(PROJECT_ID) },
      body: JSON.stringify({ hostname: 'learn.shogo.ai' }),
    })

    expect(res.status).toBe(201)
    expect(store.createdHostnames).toEqual(['learn.shogo.ai'])
  })

  test('the desktop (API key) path uses the key owner as the caller', async () => {
    store.apiKey = { workspaceId: PLATFORM_WORKSPACE, userId: 'u-russell' }
    store.user = { role: 'super_admin', adminScopes: [] }
    // Nobody owns the workspace as far as the DB is concerned: only rule 1 can
    // let this through, so the key's user id must have reached `addCustomDomain`.
    store.ownerRow = null

    const res = await publishedSitesApp.request('/published-sites/src-1/domains', {
      method: 'POST',
      headers: { ...JSON_H, authorization: 'Bearer shogo_sk_test' },
      body: JSON.stringify({ hostname: 'learn.shogo.ai' }),
    })

    expect(res.status).toBe(201)
    expect(store.createdHostnames).toEqual(['learn.shogo.ai'])
  })

  test('a normal user adding foo.shogo.ai gets the same 400 as before', async () => {
    store.project = project(CUSTOMER_WORKSPACE)
    store.user = { role: 'user', adminScopes: [] }
    store.resolvedUserId = 'u-customer'

    const res = await postAsSession('foo.shogo.ai')

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: { code: 'invalid_hostname', message: 'This domain is managed by Shogo' },
    })
    expect(store.createdHostnames).toEqual([])
  })

  test('the agent path refuses a customer workspace the same way', async () => {
    store.project = project(CUSTOMER_WORKSPACE)
    store.ownerRow = null

    const res = await internalApp.request(`/projects/${PROJECT_ID}/domains`, {
      method: 'POST',
      headers: { ...JSON_H, 'x-runtime-token': deriveRuntimeToken(PROJECT_ID) },
      body: JSON.stringify({ hostname: 'foo.shogo.ai' }),
    })

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('invalid_hostname')
  })

  test('a super-admin who is only a member of a customer workspace gets 400', async () => {
    store.project = project(CUSTOMER_WORKSPACE)
    store.ownerRow = null // rule 2 is owner-based, and this super-admin is not the owner
    store.user = { role: 'super_admin', adminScopes: [] }

    const res = await internalApp.request(`/projects/${PROJECT_ID}/domains`, {
      method: 'POST',
      headers: { ...JSON_H, 'x-runtime-token': deriveRuntimeToken(PROJECT_ID) },
      body: JSON.stringify({ hostname: 'foo.shogo.ai' }),
    })

    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toBe('This domain is managed by Shogo')
  })

  test('a platform requester is still refused the names the platform serves', async () => {
    store.ownerRow = { id: 'm-owner' }

    for (const hostname of [
      'shogo.ai',
      'studio.shogo.ai',
      'api.shogo.ai',
      'www.shogo.ai',
      'staging-eu.shogo.ai',
      'tunnel.shogo.ai',
      'foo.shogo.one',
      'foo.shogo.app',
      'x.preview.shogo.ai',
    ]) {
      const res = await addCustomDomain(PROJECT_ID, hostname)
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('invalid_hostname')
    }
    expect(store.createdHostnames).toEqual([])
  })

  test('a normal domain costs no user or membership lookup', async () => {
    store.project = project(CUSTOMER_WORKSPACE)
    store.user = null
    store.ownerRow = null

    const res = await addCustomDomain(PROJECT_ID, 'app.acme.com')

    expect(res.status).toBe(201)
    expect(store.queries).toEqual(['project.findUnique'])
    expect(store.createdHostnames).toEqual(['app.acme.com'])
  })

  test('an already-attached hostname still fails with hostname_taken', async () => {
    store.ownerRow = { id: 'm-owner' }
    store.rows = [{ id: 'row-x', projectId: 'someone-else', hostname: 'learn.shogo.ai' }]

    const res = await addCustomDomain(PROJECT_ID, 'learn.shogo.ai')

    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('hostname_taken')
    expect(store.createdHostnames).toEqual([])
  })
})
