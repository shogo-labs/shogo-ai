// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-757 — the origin requires the header our Cloudflare zone stamps.
 *
 * Cloudflare's IP ranges are shared, so anyone can point their own Cloudflare
 * account at our origin IP with our `Host` header and reach the origin with our
 * WAF, bot rules and rate limits out of the picture. The zone's
 * `http_request_late_transform` rule sets `x-shogo-edge-auth` (overwriting any
 * client value); `edgeOriginGate` refuses a Studio/API-host request without it
 * in `enforce` mode and reports it in `report` mode.
 *
 * Also covers the `/api/admin*` path canonicalisation: Hono's router
 * percent-decodes before matching, so `/api/%61dmin/pods` would reach an admin
 * handler even though the WAF's IP rule matched the normalized path only.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import {
  EDGE_PROXY_HEADER,
  edgeOriginGate,
  getEdgeOriginMode,
  isObfuscatedAdminPath,
  isStudioOrApiHost,
  rejectObfuscatedAdminPath,
} from '../middleware/api-auth-gate'

const SECRET = 'edge-origin-test-secret'

const ENV_KEYS = [
  'SHOGO_EDGE_PROXY_SECRET',
  'SHOGO_EDGE_ORIGIN_MODE',
  'ALLOWED_ORIGINS',
  'APP_URL',
  'SHOGO_CLOUD_URL',
  'NEXT_PUBLIC_APP_URL',
  'SHOGO_TUNNEL_WS_URL',
] as const

let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = {}
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

function buildApp(): Hono {
  const app = new Hono()
  app.use('/api/*', edgeOriginGate)
  app.use('/api/*', rejectObfuscatedAdminPath)
  app.all('/api/admin/pods', (c) => c.json({ admin: true }))
  app.all('/api/admin', (c) => c.json({ admin: true }))
  app.all('/api/*', (c) => c.json({ reached: true }))
  return app
}

function request(app: Hono, path: string, headers: Record<string, string> = {}) {
  return app.fetch(new Request(`http://origin.test${path}`, { headers }))
}

describe('edge origin gate — mode matrix', () => {
  test('off by default: no secret changes nothing, even with the header missing', async () => {
    const app = buildApp()
    expect(getEdgeOriginMode()).toBe('off')
    const res = await request(app, '/api/health', { host: 'studio.shogo.ai' })
    expect(res.status).toBe(200)
  })

  test('secret set but mode unset (or off) enforces nothing', async () => {
    process.env.SHOGO_EDGE_PROXY_SECRET = SECRET
    const app = buildApp()
    expect(getEdgeOriginMode()).toBe('off')
    expect((await request(app, '/api/health', { host: 'studio.shogo.ai' })).status).toBe(200)

    process.env.SHOGO_EDGE_ORIGIN_MODE = 'off'
    expect(getEdgeOriginMode()).toBe('off')
    expect((await request(app, '/api/health', { host: 'studio.shogo.ai' })).status).toBe(200)
  })

  test('mode enforce without a secret is still off', async () => {
    process.env.SHOGO_EDGE_ORIGIN_MODE = 'enforce'
    const app = buildApp()
    expect(getEdgeOriginMode()).toBe('off')
    expect((await request(app, '/api/health', { host: 'studio.shogo.ai' })).status).toBe(200)
  })

  test('enforce: a Studio/API host without the header (or a wrong one) is 403 edge_required', async () => {
    process.env.SHOGO_EDGE_PROXY_SECRET = SECRET
    process.env.SHOGO_EDGE_ORIGIN_MODE = 'enforce'
    const app = buildApp()

    for (const host of [
      'studio.shogo.ai',
      'api.shogo.ai',
      'eu.studio.shogo.ai',
      'tunnel.shogo.ai',
      'eu.tunnel.shogo.ai',
      'studio.staging.shogo.ai',
      'api-staging.shogo.ai',
      'tunnel.staging.shogo.ai',
      'STUDIO.SHOGO.AI:443',
    ]) {
      const missing = await request(app, '/api/health', { host })
      expect(missing.status).toBe(403)
      expect(await missing.json()).toEqual({ error: 'edge_required' })

      const wrong = await request(app, '/api/health', { host, [EDGE_PROXY_HEADER]: 'not-the-secret' })
      expect(wrong.status).toBe(403)
    }

    const ok = await request(app, '/api/health', { host: 'studio.shogo.ai', [EDGE_PROXY_HEADER]: SECRET })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ reached: true })
  })

  test('report: serves the request and logs a marker line', async () => {
    process.env.SHOGO_EDGE_PROXY_SECRET = SECRET
    process.env.SHOGO_EDGE_ORIGIN_MODE = 'report'
    const app = buildApp()
    const originalWarn = console.warn
    const lines: string[] = []
    console.warn = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      const res = await request(app, '/api/health', { host: 'studio.shogo.ai' })
      expect(res.status).toBe(200)
      expect(lines.some((l) => l.includes('[edge-origin] missing edge header') && l.includes('host=studio.shogo.ai'))).toBe(true)
    } finally {
      console.warn = originalWarn
    }
  })

  test('report: a valid header is served without a marker', async () => {
    process.env.SHOGO_EDGE_PROXY_SECRET = SECRET
    process.env.SHOGO_EDGE_ORIGIN_MODE = 'report'
    const app = buildApp()
    const originalWarn = console.warn
    const lines: string[] = []
    console.warn = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }
    try {
      const res = await request(app, '/api/health', { host: 'studio.shogo.ai', [EDGE_PROXY_HEADER]: SECRET })
      expect(res.status).toBe(200)
      expect(lines).toHaveLength(0)
    } finally {
      console.warn = originalWarn
    }
  })
})

describe('edge origin gate — hosts', () => {
  beforeEach(() => {
    process.env.SHOGO_EDGE_PROXY_SECRET = SECRET
    process.env.SHOGO_EDGE_ORIGIN_MODE = 'enforce'
  })

  test('non-Studio hosts are not touched: previews, published apps, customer domains, localhost, in-cluster names, probes', async () => {
    const app = buildApp()
    for (const host of [
      '580b192d-e6bd-410e-833b-f0c473ef6890.preview.shogo.ai',
      'samsara.shogo.one',
      'playsamsara.com',
      'localhost:3000',
      '127.0.0.1:8002',
      'api.shogo-production-system.svc.cluster.local',
      '10.0.0.5:8012',
      'learn.shogo.ai',
      'evil.example.com',
    ]) {
      const res = await request(app, '/api/health', { host })
      expect(res.status).toBe(200)
    }
  })

  test('the Studio nginx hop (internal Host + X-Original-Host) is checked', async () => {
    const app = buildApp()
    const internal = { host: 'api.shogo-production-system.svc.cluster.local' }

    const missing = await request(app, '/api/health', { ...internal, 'x-original-host': 'studio.shogo.ai' })
    expect(missing.status).toBe(403)

    const ok = await request(app, '/api/health', {
      ...internal,
      'x-original-host': 'studio.shogo.ai',
      [EDGE_PROXY_HEADER]: SECRET,
    })
    expect(ok.status).toBe(200)
  })

  test('X-Original-Host cannot be used to dodge the check', async () => {
    const app = buildApp()
    const res = await request(app, '/api/health', {
      host: 'studio.shogo.ai',
      'x-original-host': '580b192d-e6bd-410e-833b-f0c473ef6890.preview.shogo.ai',
    })
    expect(res.status).toBe(403)
  })

  test('hosts configured through the environment count as Studio/API hosts', async () => {
    process.env.ALLOWED_ORIGINS = 'https://studio.staging.shogo.ai,https://shogo.ai'
    const app = buildApp()
    expect((await request(app, '/api/health', { host: 'studio.staging.shogo.ai' })).status).toBe(403)
    expect((await request(app, '/api/health', { host: 'shogo.ai' })).status).toBe(403)
  })

  test('isStudioOrApiHost enumerates the real host set instead of a loose regex', () => {
    expect(isStudioOrApiHost('api-staging.shogo.ai')).toBe(true)
    expect(isStudioOrApiHost('studio.shogo.ai')).toBe(true)
    expect(isStudioOrApiHost('eu.studio.shogo.ai')).toBe(true)
    expect(isStudioOrApiHost('api.shogo.ai')).toBe(true)
    // What the old `^(?:api|studio|eu\.studio)\.[a-z0-9.-]+$` regex wrongly took as ours:
    expect(isStudioOrApiHost('studio.evil.example')).toBe(false)
    expect(isStudioOrApiHost('api.attacker.shogo.ai.evil.com')).toBe(false)
    expect(isStudioOrApiHost('localhost')).toBe(false)
    expect(isStudioOrApiHost(undefined)).toBe(false)
  })
})

describe('obfuscated admin paths', () => {
  /**
   * Mirrors the real stack: the admin routes sit behind the session + super-admin
   * gate (a stand-in that 401s without a session), so the only way a variant can
   * return 200 is by reaching the admin handler with a session.
   */
  function adminApp(): Hono {
    const app = new Hono()
    app.use('/api/*', rejectObfuscatedAdminPath)
    const authGate = async (c: any, next: any) => {
      if (c.req.header('x-test-session') !== 'super-admin') return c.json({ error: 'unauthorized' }, 401)
      return next()
    }
    app.use('/api/admin', authGate)
    app.use('/api/admin/*', authGate)
    app.all('/api/admin/pods', (c) => c.json({ admin: true }))
    app.all('/api/admin', (c) => c.json({ admin: true }))
    app.all('/api/*', (c) => c.json({ reached: true }))
    return app
  }

  test('the canonical path reaches the admin route behind its auth gate', async () => {
    const app = adminApp()
    for (const path of ['/api/admin', '/api/admin/pods']) {
      expect((await request(app, path)).status).toBe(401)
      const ok = await request(app, path, { 'x-test-session': 'super-admin' })
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ admin: true })
    }
  })

  test('percent-encoded, duplicate-slash and encoded-slash variants are refused, not routed', async () => {
    const app = adminApp()
    for (const path of [
      '/api/%61dmin/pods',
      '/api/ad%6din/pods',
      '/api/%61%64%6d%69%6e/pods',
      '/api//admin/pods',
      '/api///admin',
      '/api/ADMIN/pods',
      '/api/admin%2fpods',
      '/api/admin%2Fpods',
    ]) {
      for (const headers of [{}, { 'x-test-session': 'super-admin' }]) {
        const res = await request(app, path, headers)
        expect(res.status).toBe(403)
        expect(await res.json()).toEqual({ error: 'invalid_path' })
      }
    }
  })

  test('a case-variant of the prefix never returns 200 (Hono routes are case-sensitive)', async () => {
    const app = adminApp()
    for (const path of ['/API/Admin/pods', '/api/Admin/pods', '/API/admin']) {
      const res = await request(app, path, { 'x-test-session': 'super-admin' })
      expect(res.status).not.toBe(200)
    }
  })

  test('dot-segment variants never return 200 without a session', async () => {
    const app = adminApp()
    // The runtime's URL parser resolves `..` and `%2e%2e` before the app sees
    // the path, so these arrive as the canonical route and hit the admin auth
    // gate — never a 200 admin payload for an unauthenticated caller.
    for (const path of ['/api/x/../admin/pods', '/api/./admin/pods', '/api/%2e%2e/api/admin/pods']) {
      const res = await request(app, path)
      expect(res.status).not.toBe(200)
      expect(res.status).toBe(401)
    }
  })

  test('sibling paths that merely contain "admin" are untouched', async () => {
    const app = adminApp()
    for (const path of ['/api/administrator', '/api/projects/admin', '/api/admin-tools']) {
      const res = await request(app, path)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ reached: true })
    }
    // The Studio SPA's own /admin route is not an API path and is not refused.
    expect((await request(app, '/admin')).status).toBe(404)
  })

  test('isObfuscatedAdminPath is exact about the canonical form', () => {
    expect(isObfuscatedAdminPath('/api/admin')).toBe(false)
    expect(isObfuscatedAdminPath('/api/admin/')).toBe(false)
    expect(isObfuscatedAdminPath('/api/admin/pods')).toBe(false)
    expect(isObfuscatedAdminPath('/api/admin/pods/')).toBe(false)
    expect(isObfuscatedAdminPath('/api/%61dmin/pods')).toBe(true)
    expect(isObfuscatedAdminPath('/api//admin/pods')).toBe(true)
    expect(isObfuscatedAdminPath('/api/ADMIN/pods')).toBe(true)
    expect(isObfuscatedAdminPath('/api/admin%2fpods')).toBe(true)
    expect(isObfuscatedAdminPath('/api/projects/../admin/pods')).toBe(true)
    expect(isObfuscatedAdminPath('/api/projects/admin')).toBe(false)
    expect(isObfuscatedAdminPath('/api/administrator')).toBe(false)
    expect(isObfuscatedAdminPath('/api/health')).toBe(false)
    // Malformed percent-encoding is not treated as an admin path.
    expect(isObfuscatedAdminPath('/api/projects/100%')).toBe(false)
  })
})
