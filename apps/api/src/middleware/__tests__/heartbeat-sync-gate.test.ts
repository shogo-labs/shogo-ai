// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret-heartbeat-sync'

import { describe, test, expect } from 'bun:test'
import { Hono } from 'hono'

const { apiAuthGate, isGatePublicPath } = await import('../api-auth-gate')

function buildApp(): Hono {
  const app = new Hono()
  app.use('/api/*', async (c, next) => {
    c.set('auth', { isAuthenticated: false })
    await next()
  })
  app.use('/api/*', apiAuthGate)
  app.all('/api/*', (c) => c.json({ ok: true }))
  return app
}

describe('heartbeat sync is matched exactly (SEC-25)', () => {
  test('only PUT /api/projects/:id/heartbeat/sync skips the gate', async () => {
    expect(isGatePublicPath('/api/projects/p1/heartbeat/sync')).toBe(true)
    for (const path of [
      '/api/projects/p1/files/x/heartbeat/sync',
      '/api/projects/p1/preview/heartbeat/sync',
      '/api/projects/p1/database/proxy/heartbeat/sync',
      '/api/workspaces/heartbeat/sync',
      '/api/projects/p1/heartbeat/syncz',
    ]) {
      expect(isGatePublicPath(path)).toBe(false)
    }
  })

  test('a suffixed path is refused unauthenticated', async () => {
    const res = await buildApp().fetch(new Request('http://x/api/projects/p1/files/a/heartbeat/sync'))
    expect(res.status).toBe(401)
  })
})
