// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-757 — the Studio/API origin only serves traffic that came through our
 * Cloudflare zone, proven by `x-shogo-origin-auth` / `SHOGO_ORIGIN_AUTH_SECRET`.
 * (A different header and secret from the Workers' `x-shogo-edge-auth`: that one
 * unlocks the user-app proxy paths on a Studio host.)
 */
import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'

const {
  ORIGIN_AUTH_HEADER,
  originAuthGate,
  originAuthMode,
  isOriginAuthAuthenticated,
  isStudioOrApiHost,
  isPlatformRequestHost,
} = await import('../api-auth-gate')

const SECRET = 'origin-auth-test-secret'
const ENV_KEYS = ['SHOGO_ORIGIN_AUTH_MODE', 'SHOGO_ORIGIN_AUTH_SECRET'] as const

async function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const previous: Record<string, string | undefined> = {}
  for (const key of ENV_KEYS) previous[key] = process.env[key]
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await fn()
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

function buildApp(): Hono {
  const app = new Hono()
  app.use('/api/*', originAuthGate)
  app.all('/api/*', (c) => c.json({ ok: true }))
  return app
}

function get(path: string, headers: Record<string, string>): Promise<Response> {
  return buildApp().fetch(new Request(`http://api.test${path}`, { headers }))
}

describe('originAuthMode', () => {
  test('off unless both a known mode and a secret are configured', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: undefined, SHOGO_ORIGIN_AUTH_SECRET: undefined }, () => {
      expect(originAuthMode()).toBe('off')
    })
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: undefined }, () => {
      expect(originAuthMode()).toBe('off')
    })
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: '' }, () => {
      expect(originAuthMode()).toBe('off')
    })
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'bogus', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, () => {
      expect(originAuthMode()).toBe('off')
    })
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'report', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, () => {
      expect(originAuthMode()).toBe('report')
    })
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: ' ENFORCE ', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, () => {
      expect(originAuthMode()).toBe('enforce')
    })
  })

  test('isOriginAuthAuthenticated compares against the configured secret only', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_SECRET: SECRET }, () => {
      expect(isOriginAuthAuthenticated(new Headers({ [ORIGIN_AUTH_HEADER]: SECRET }))).toBe(true)
      expect(isOriginAuthAuthenticated(new Headers({ [ORIGIN_AUTH_HEADER]: `${SECRET}x` }))).toBe(false)
      expect(isOriginAuthAuthenticated(new Headers({ [ORIGIN_AUTH_HEADER]: '' }))).toBe(false)
      expect(isOriginAuthAuthenticated(new Headers())).toBe(false)
      // The Workers' header is not this one.
      expect(isOriginAuthAuthenticated(new Headers({ 'x-shogo-edge-auth': SECRET }))).toBe(false)
    })
    await withEnv({ SHOGO_ORIGIN_AUTH_SECRET: undefined }, () => {
      expect(isOriginAuthAuthenticated(new Headers({ [ORIGIN_AUTH_HEADER]: SECRET }))).toBe(false)
    })
  })
})

describe('Studio/API host set', () => {
  test('enumerates the real Studio and API hosts, including api-staging', () => {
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
      expect(isStudioOrApiHost(host)).toBe(true)
    }
  })

  test('leaves user-app hosts, loopback and in-cluster names alone', () => {
    for (const host of [
      '580b192d-e6bd-410e-833b-f0c473ef6890.preview.shogo.ai',
      'samsara-api.shogo.one',
      'playsamsara.com',
      'localhost:37301',
      '127.0.0.1:8002',
      'shogo-api.shogo-system.svc.cluster.local',
      'api.shogo-staging-system.svc.cluster.local:8002',
      'studio.example.com',
      'learn.shogo.ai',
      undefined,
    ]) {
      expect(isStudioOrApiHost(host)).toBe(false)
    }
  })

  test('X-Original-Host adds a protected host but never excuses one', () => {
    // Studio nginx proxies /api/ to the in-cluster API service: Host is the
    // service name, X-Original-Host is the browser's host.
    expect(isPlatformRequestHost(new Headers({ host: 'api.shogo-system.svc.cluster.local', 'x-original-host': 'studio.shogo.ai' }))).toBe(true)
    // A platform Host stays protected whatever the client puts in X-Original-Host.
    expect(isPlatformRequestHost(new Headers({ host: 'studio.shogo.ai', 'x-original-host': 'evil.example' }))).toBe(true)
    expect(isPlatformRequestHost(new Headers({ host: 'studio.shogo.ai', 'x-original-host': 'localhost' }))).toBe(true)
    // Neither is a Studio/API host.
    expect(isPlatformRequestHost(new Headers({ host: 'evil.example', 'x-original-host': 'localhost' }))).toBe(false)
    expect(isPlatformRequestHost(new Headers({ host: 'shogo-api.shogo-system.svc.cluster.local' }))).toBe(false)
  })
})

describe('originAuthGate', () => {
  test('off: nothing changes, with or without the header', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: undefined, SHOGO_ORIGIN_AUTH_SECRET: undefined }, async () => {
      expect((await get('/api/projects', { host: 'studio.shogo.ai' })).status).toBe(200)
      expect((await get('/api/projects', { host: 'api.shogo.ai' })).status).toBe(200)
    })
  })

  test('off also when the mode is enforce but the secret is unset', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: undefined }, async () => {
      expect((await get('/api/projects', { host: 'studio.shogo.ai' })).status).toBe(200)
    })
  })

  test('enforce: a Studio/API host without the header is 403 edge_required', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, async () => {
      for (const host of ['studio.shogo.ai', 'api.shogo.ai', 'eu.studio.shogo.ai', 'tunnel.shogo.ai', 'api-staging.shogo.ai']) {
        const res = await get('/api/projects', { host })
        expect(res.status).toBe(403)
        expect(await res.json()).toEqual({ error: 'edge_required' })
      }
      // Behind the Studio nginx: cluster-internal Host, Studio X-Original-Host.
      const proxied = await get('/api/projects', {
        host: 'api.shogo-production-system.svc.cluster.local',
        'x-original-host': 'studio.shogo.ai',
      })
      expect(proxied.status).toBe(403)
    })
  })

  test('enforce: a wrong secret, the Worker header, and a spoofed X-Original-Host are all 403', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, async () => {
      expect((await get('/api/projects', { host: 'studio.shogo.ai', [ORIGIN_AUTH_HEADER]: 'wrong' })).status).toBe(403)
      expect((await get('/api/projects', { host: 'studio.shogo.ai', 'x-shogo-edge-auth': SECRET })).status).toBe(403)
      // Trying to look like a user-app host does not excuse the platform Host.
      expect((await get('/api/projects', { host: 'studio.shogo.ai', 'x-original-host': 'evil.example' })).status).toBe(403)
    })
  })

  test('enforce: the right header is served', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, async () => {
      const res = await get('/api/projects', { host: 'studio.shogo.ai', [ORIGIN_AUTH_HEADER]: SECRET })
      expect(res.status).toBe(200)
      const proxied = await get('/api/projects', {
        host: 'api.shogo-production-system.svc.cluster.local',
        'x-original-host': 'studio.shogo.ai',
        [ORIGIN_AUTH_HEADER]: SECRET,
      })
      expect(proxied.status).toBe(200)
    })
  })

  test('enforce: preview, published, custom-domain, loopback and in-cluster hosts are untouched', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'enforce', SHOGO_ORIGIN_AUTH_SECRET: SECRET }, async () => {
      for (const host of [
        '580b192d-e6bd-410e-833b-f0c473ef6890.preview.shogo.ai',
        'samsara-api.shogo.one',
        'playsamsara.com',
        'localhost:37301',
        'shogo-api.shogo-system.svc.cluster.local',
        '127.0.0.1:8002',
      ]) {
        expect((await get('/api/preview/580b192d/render/', { host })).status).toBe(200)
      }
    })
  })

  test('report: serves the request and logs the miss', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'report', SHOGO_ORIGIN_AUTH_SECRET: SECRET, SHOGO_ORIGIN_AUTH_REPORT_SAMPLE: '1' }, async () => {
      const lines: string[] = []
      const originalWarn = console.warn
      console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
      try {
        const res = await get('/api/projects/report-probe-757', { host: 'studio.shogo.ai' })
        expect(res.status).toBe(200)
      } finally {
        console.warn = originalWarn
      }
      expect(lines.some((l) => l.includes('[OriginAuth]') && l.includes('report-probe-757'))).toBe(true)
    })
  })

  test('report: a valid header is not logged', async () => {
    await withEnv({ SHOGO_ORIGIN_AUTH_MODE: 'report', SHOGO_ORIGIN_AUTH_SECRET: SECRET, SHOGO_ORIGIN_AUTH_REPORT_SAMPLE: '1' }, async () => {
      const lines: string[] = []
      const originalWarn = console.warn
      console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
      try {
        const res = await get('/api/projects/report-probe-ok', {
          host: 'studio.shogo.ai',
          [ORIGIN_AUTH_HEADER]: SECRET,
        })
        expect(res.status).toBe(200)
      } finally {
        console.warn = originalWarn
      }
      expect(lines).toEqual([])
    })
  })
})
