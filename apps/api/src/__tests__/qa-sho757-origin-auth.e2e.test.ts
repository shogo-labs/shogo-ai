// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-757 QA e2e — the Studio/API origin serves only traffic our Cloudflare
 * zone stamped, and an obfuscated admin path never reaches an admin router.
 *
 * Boots the real cloud `server.ts` on a real SQLite database (only Better
 * Auth's session lookup is stubbed) and drives the acceptance criteria through
 * `server.fetch`, so the wiring in `server.ts` (middleware order, the host
 * predicate, the encoded-path guard) is what is being proven — not the
 * middleware in isolation:
 *
 *   - enforce: a Studio/API host with no `x-shogo-origin-auth`, or a wrong
 *     value, is 403 `{error:"edge_required"}`; the right value is served.
 *     `off`, and `enforce` with the secret unset, change nothing.
 *   - report: served, and the miss is logged.
 *   - `X-Original-Host` can add a protected host (the Studio nginx → API hop)
 *     but can never excuse a Studio `Host`.
 *   - preview, published, custom-domain, loopback and in-cluster hosts are
 *     never touched.
 *   - the Workers' `x-shogo-edge-auth` is not this header, and a user-app proxy
 *     path on a Studio host carrying only `x-shogo-origin-auth` is still
 *     refused (the reason this is a separate header/secret at all).
 *   - `/api/%61dmin/...` (Hono decodes before routing) is refused before the
 *     admin router — the canonical path reaches auth and answers 401.
 *
 * Run: bun test apps/api/src/__tests__/qa-sho757-origin-auth.e2e.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

// Build the SQLite client while the local flag is on, then clear it so
// `server.ts` takes the cloud branches.
const { prisma } = await import('../lib/prisma')
delete process.env.SHOGO_LOCAL_MODE
process.env.BETTER_AUTH_SECRET = 'sho757-e2e-secret-0123456789abcdef'
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3997'
process.env.APP_URL = 'http://127.0.0.1:3997'

// Only Better Auth's session lookup is stubbed: `x-test-user` names the signed-in
// user, so membership and role checks still run against the real database (same
// approach as qa-sho713-banned-403.e2e.test.ts).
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
  parseCookieHeader: () => null,
}))

const server = (await import('../server')).default as any
const db = prisma as any

// A real super_admin, so an admin route that matched answers 200 and a
// non-match answers 404 — the control the admin-variant assertions need.
let superAdminId = ''

beforeAll(async () => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const user = await db.user.create({
    data: {
      name: `qa-757-super-${suffix}`,
      email: `qa-757-super-${suffix}@example.com`,
      role: 'super_admin',
    },
  })
  superAdminId = user.id
})

afterAll(async () => {
  await db.user.deleteMany({ where: { id: superAdminId } }).catch(() => {})
  await db.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

const SECRET = 'qa-757-origin-auth-secret'
const EDGE_SECRET = 'qa-757-edge-proxy-secret'
const ORIGIN_HEADER = 'x-shogo-origin-auth'
const ENV_KEYS = [
  'SHOGO_ORIGIN_AUTH_MODE',
  'SHOGO_ORIGIN_AUTH_SECRET',
  'SHOGO_ORIGIN_AUTH_REPORT_SAMPLE',
  'SHOGO_EDGE_PROXY_SECRET',
] as const

let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env.SHOGO_EDGE_PROXY_SECRET = EDGE_SECRET
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

function setAuth(mode: string | undefined, secret: string | undefined) {
  if (mode === undefined) delete process.env.SHOGO_ORIGIN_AUTH_MODE
  else process.env.SHOGO_ORIGIN_AUTH_MODE = mode
  if (secret === undefined) delete process.env.SHOGO_ORIGIN_AUTH_SECRET
  else process.env.SHOGO_ORIGIN_AUTH_SECRET = secret
}

/**
 * A request as the real HTTP server would see it: the `Host` header is always
 * present on the wire, so it is set explicitly here (a constructed `Request`
 * carries the host only in the URL).
 */
function request(host: string, path: string, headers: Record<string, string> = {}) {
  return server.fetch(new Request(`http://${host}${path}`, { headers: { host, ...headers } }))
}

const STACKS = '/api/tech-stacks'
const TUNNEL_WS = '/api/instances/ws'
const STUDIO_HOSTS = [
  'studio.shogo.ai',
  'eu.studio.shogo.ai',
  'api.shogo.ai',
  'studio.staging.shogo.ai',
  'api-staging.shogo.ai',
]
// The tunnel host serves the instance WebSocket and nothing else (SEC-36), so
// its "served" control is the tunnel path (401 without a token, not 403).
const TUNNEL_HOSTS = ['tunnel.shogo.ai', 'eu.tunnel.shogo.ai', 'tunnel.staging.shogo.ai']
const NON_STUDIO_HOSTS = [
  '580b192d-e6bd-410e-833b-f0c473ef6890.preview.shogo.ai',
  'samsara-api.shogo.one',
  'playsamsara.com',
  'localhost:37301',
  '127.0.0.1:8002',
  'api.shogo-system.svc.cluster.local',
  'api.shogo-staging-system.svc.cluster.local:8002',
]

describe('SHO-757 enforce: Studio/API hosts require the zone header', () => {
  test('no header or a wrong value is 403 edge_required; the right value is served', async () => {
    setAuth('enforce', SECRET)
    for (const host of STUDIO_HOSTS) {
      const missing = await request(host, STACKS)
      expect({ host, status: missing.status }).toEqual({ host, status: 403 })
      expect(await missing.json()).toEqual({ error: 'edge_required' })

      const wrong = await request(host, STACKS, { [ORIGIN_HEADER]: `${SECRET}-nope` })
      expect({ host, status: wrong.status }).toEqual({ host, status: 403 })

      const ok = await request(host, STACKS, { [ORIGIN_HEADER]: SECRET })
      expect({ host, status: ok.status }).toEqual({ host, status: 200 })
    }
    for (const host of TUNNEL_HOSTS) {
      const missing = await request(host, TUNNEL_WS)
      expect({ host, status: missing.status }).toEqual({ host, status: 403 })
      const wrong = await request(host, TUNNEL_WS, { [ORIGIN_HEADER]: `${SECRET}-nope` })
      expect({ host, status: wrong.status }).toEqual({ host, status: 403 })
      // Past the gate the tunnel asks for its token, not for the zone header.
      const ok = await request(host, TUNNEL_WS, { [ORIGIN_HEADER]: SECRET })
      expect(ok.status).not.toBe(403)
    }
  })

  test('the Workers\' x-shogo-edge-auth is not proof of the zone', async () => {
    setAuth('enforce', SECRET)
    const res = await request('studio.shogo.ai', STACKS, { 'x-shogo-edge-auth': SECRET })
    expect(res.status).toBe(403)
  })

  test('X-Original-Host adds a protected host but never excuses a Studio Host', async () => {
    setAuth('enforce', SECRET)
    // The Studio nginx → in-cluster API hop: cluster Host, browser host in
    // X-Original-Host, header forwarded from the browser request.
    const hop = await request('api.shogo-system.svc.cluster.local', STACKS, {
      'x-original-host': 'studio.shogo.ai',
    })
    expect(hop.status).toBe(403)
    const hopOk = await request('api.shogo-system.svc.cluster.local', STACKS, {
      'x-original-host': 'studio.shogo.ai',
      [ORIGIN_HEADER]: SECRET,
    })
    expect(hopOk.status).toBe(200)

    // A client cannot dodge the check by naming a non-Studio host.
    for (const dodge of ['localhost', 'evil.example', '580b192d-e6bd-410e-833b-f0c473ef6890.preview.shogo.ai']) {
      const res = await request('studio.shogo.ai', STACKS, { 'x-original-host': dodge })
      expect({ dodge, status: res.status }).toEqual({ dodge, status: 403 })
    }
  })

  test('preview, published, custom-domain, loopback and in-cluster hosts are untouched', async () => {
    setAuth('enforce', SECRET)
    for (const host of NON_STUDIO_HOSTS) {
      const res = await request(host, STACKS)
      expect({ host, status: res.status }).toEqual({ host, status: 200 })
    }
  })
})

describe('SHO-757 report / off: nothing is enforced until both sides are wired', () => {
  test('report serves the request and logs the miss, sampled on', async () => {
    setAuth('report', SECRET)
    process.env.SHOGO_ORIGIN_AUTH_REPORT_SAMPLE = '1'
    const lines: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      const res = await request('studio.shogo.ai', STACKS)
      expect(res.status).toBe(200)
    } finally {
      console.warn = originalWarn
    }
    expect(lines.some((l) => l.includes('[OriginAuth]') && l.includes(STACKS))).toBe(true)
  })

  test('report with the right header serves and logs nothing', async () => {
    setAuth('report', SECRET)
    process.env.SHOGO_ORIGIN_AUTH_REPORT_SAMPLE = '1'
    const lines: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      const res = await request('studio.shogo.ai', STACKS, { [ORIGIN_HEADER]: SECRET })
      expect(res.status).toBe(200)
    } finally {
      console.warn = originalWarn
    }
    expect(lines.filter((l) => l.includes('[OriginAuth]'))).toEqual([])
  })

  test('off, unset mode and enforce-without-secret all change nothing', async () => {
    setAuth(undefined, undefined)
    expect((await request('studio.shogo.ai', STACKS)).status).toBe(200)

    setAuth('enforce', undefined)
    expect((await request('studio.shogo.ai', STACKS)).status).toBe(200)

    setAuth('enforce', '')
    expect((await request('studio.shogo.ai', STACKS)).status).toBe(200)

    setAuth('off', SECRET)
    expect((await request('studio.shogo.ai', STACKS)).status).toBe(200)
  })
})

describe('SHO-757 the zone header never unlocks the user-app proxy', () => {
  test('a user-app proxy path on a Studio host with only x-shogo-origin-auth is still refused', async () => {
    setAuth('enforce', SECRET)
    const paths = [
      '/api/preview/580b192d-e6bd-410e-833b-f0c473ef6890/render/',
      '/api/published/samsara-api/api/health',
    ]
    for (const path of paths) {
      const res = await request('studio.shogo.ai', path, { [ORIGIN_HEADER]: SECRET })
      expect({ path, status: res.status }).toEqual({ path, status: 404 })
    }
  })
})

describe('SHO-757 an obfuscated admin path never reaches an admin router', () => {
  test('a super_admin gets 200 on the canonical path; encoded and case variants are refused', async () => {
    setAuth('enforce', SECRET)
    const withHeader = { [ORIGIN_HEADER]: SECRET, 'x-test-user': superAdminId }

    const canonical = await request('studio.shogo.ai', '/api/admin/users', withHeader)
    expect(canonical.status).toBe(200)

    const variants = [
      '/api/%61dmin/users',
      '/api/ad%6din/users',
      '/api/%61dmin',
      '/api/ADMIN/users',
      '/api//admin/users',
      '/api/admin%2fusers',
      '/api%2fadmin/users',
      '/api/admin/users/',
      '/api/admin/analytics/%6fverview',
    ]
    for (const path of variants) {
      const res = await request('studio.shogo.ai', path, withHeader)
      expect({ path, status: res.status }).toEqual({ path, status: 404 })
    }
  })

  test('without the zone header even the canonical admin path is 403 in enforce mode', async () => {
    setAuth('enforce', SECRET)
    const res = await request('studio.shogo.ai', '/api/admin/users')
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'edge_required' })
  })
})
