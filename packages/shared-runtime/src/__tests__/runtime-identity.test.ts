// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The runtime half of the identity guard (SHO-699).
 *
 * A request carries `x-shogo-runtime-for: <runtimeKey>`. A runtime that is not
 * that runtime answers `421 runtime_misrouted` before any handler runs — the
 * dist/static preview, the API sidecar proxy and a POST route alike — and every
 * response it does serve is stamped with the key it answered for.
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

mock.module('../ai-proxy', () => ({
  configureAIProxy: () => ({ useProxy: false, env: {} }),
}))

global.fetch = mock(() => Promise.resolve({ ok: true, status: 200, json: async () => ({}), text: async () => '' })) as any

import { createRuntimeApp } from '../server-framework'
import {
  RUNTIME_FOR_HEADER,
  RUNTIME_MISROUTED_CODE,
  isRuntimeIdentity,
  responseRuntimeKey,
  runtimeIdentityKeys,
} from '../runtime-identity'

const dirs: string[] = []
const live: any[] = []
const originalEnv = { ...process.env }

function mkDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'runtime-identity-'))
  dirs.push(d)
  return d
}

/**
 * A runtime with the three shapes the incident could reach: the built SPA at
 * the root (dist/static preview), the project's API sidecar proxy under `/api`,
 * and an ordinary POST route.
 */
async function buildRuntime(name: string): Promise<{ app: any }> {
  const runtime = await createRuntimeApp({
    name,
    workDir: mkDir(),
    runtimeType: 'unified',
    authPrefixes: [],
    async onAssign() {},
  })
  live.push(runtime)
  // Static/dist preview: the built SPA is served at the root and unknown paths.
  runtime.app.get('/', (c) => c.html('<html>own app</html>'))
  runtime.app.get('/assets/:file', (c) => c.text(`asset ${c.req.param('file')}`))
  // The API sidecar proxy.
  runtime.app.all('/api/*', (c) => c.json({ from: 'sidecar' }))
  // An ordinary POST route.
  runtime.app.post('/agent/chat', (c) => c.json({ ok: true }))
  return runtime
}

beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.PROJECT_ID = 'proj-a'
  process.env.RUNTIME_AUTH_SECRET = 'test-secret'
  process.env.SHOGO_API_URL = 'http://api.test.local'
  delete process.env.WARM_POOL_MODE
  delete process.env.WORKSPACE_RUNTIME
  delete process.env.WORKSPACE_ID
  delete process.env.WORKSPACE_ANCHOR_PROJECT_ID
  delete process.env.SHOGO_PUBLISHED_MODE
})

afterEach(() => {
  for (const r of live.splice(0)) {
    try { r.tokenRefresh?.stop() } catch {}
  }
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
  process.env = { ...originalEnv }
})

describe('runtimeIdentityKeys', () => {
  test('a plain project runtime answers to its projectId', () => {
    expect(runtimeIdentityKeys({ env: { PROJECT_ID: 'proj-a' } as any })).toEqual(['proj-a'])
    expect(isRuntimeIdentity('proj-a', { env: { PROJECT_ID: 'proj-a' } as any })).toBe(true)
    expect(isRuntimeIdentity('proj-b', { env: { PROJECT_ID: 'proj-a' } as any })).toBe(false)
  })

  test('a workspace runtime answers to ws:<id> and ws:proj:<anchor>', () => {
    const env = {
      PROJECT_ID: 'proj-a',
      WORKSPACE_RUNTIME: 'true',
      WORKSPACE_ID: 'ws-1',
      WORKSPACE_ANCHOR_PROJECT_ID: 'proj-a',
    } as any
    const keys = runtimeIdentityKeys({ env })
    expect(keys).toContain('ws:ws-1')
    expect(keys).toContain('ws:proj:proj-a')
    expect(isRuntimeIdentity('ws:ws-1', { env })).toBe(true)
    expect(isRuntimeIdentity('ws:proj:proj-a', { env })).toBe(true)
    expect(isRuntimeIdentity('ws:proj:proj-b', { env })).toBe(false)
  })

  test('a published runtime answers to published:<id>', () => {
    const env = { PROJECT_ID: 'proj-a', SHOGO_PUBLISHED_MODE: 'true' } as any
    expect(runtimeIdentityKeys({ env })).toContain('published:proj-a')
  })

  test('an unbound warm-pool pod answers to nothing', () => {
    const env = { PROJECT_ID: '__POOL__', WARM_POOL_MODE: 'true' } as any
    expect(runtimeIdentityKeys({ env })).toEqual([])
    expect(isRuntimeIdentity('__POOL__', { env })).toBe(false)
    expect(isRuntimeIdentity('proj-a', { env })).toBe(false)
  })

  test('the response key is the requested one when it names us, else our primary key', () => {
    const env = { PROJECT_ID: 'proj-a', SHOGO_PUBLISHED_MODE: 'true' } as any
    expect(responseRuntimeKey('published:proj-a', { env })).toBe('published:proj-a')
    expect(responseRuntimeKey(null, { env })).toBe('proj-a')
    expect(responseRuntimeKey('proj-other', { env })).toBe('proj-a')
  })
})

describe('runtime guard middleware', () => {
  test('a request for this runtime is served and stamped', async () => {
    const { app } = await buildRuntime('guard-own')
    const res = await app.request('/', { headers: { [RUNTIME_FOR_HEADER]: 'proj-a' } })
    expect(res.status).toBe(200)
    expect(res.headers.get(RUNTIME_FOR_HEADER)).toBe('proj-a')
  })

  test('a request for another project is refused on the dist/static preview path', async () => {
    const { app } = await buildRuntime('guard-dist')
    for (const path of ['/', '/assets/index.js']) {
      const res = await app.request(path, { headers: { [RUNTIME_FOR_HEADER]: 'proj-b' } })
      expect(res.status).toBe(421)
      const body = (await res.json()) as any
      expect(body.error.code).toBe(RUNTIME_MISROUTED_CODE)
      // It names itself, so the caller can log both keys.
      expect(res.headers.get(RUNTIME_FOR_HEADER)).toBe('proj-a')
    }
  })

  test('a request for another project is refused on the sidecar proxy path', async () => {
    const { app } = await buildRuntime('guard-sidecar')
    const res = await app.request('/api/health', { headers: { [RUNTIME_FOR_HEADER]: 'proj-b' } })
    expect(res.status).toBe(421)
    expect(((await res.json()) as any).error.code).toBe(RUNTIME_MISROUTED_CODE)
  })

  test('a request for another project is refused before a POST handler runs', async () => {
    const { app } = await buildRuntime('guard-post')
    const res = await app.request('/agent/chat', {
      method: 'POST',
      headers: { [RUNTIME_FOR_HEADER]: 'proj-b', 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    expect(res.status).toBe(421)
    expect(((await res.json()) as any).error.code).toBe(RUNTIME_MISROUTED_CODE)
  })

  test('the same POST with the right key reaches the handler', async () => {
    const { app } = await buildRuntime('guard-post-ok')
    const res = await app.request('/agent/chat', {
      method: 'POST',
      headers: { [RUNTIME_FOR_HEADER]: 'proj-a', 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).ok).toBe(true)
  })

  test('an unaddressed request still works (older API) and carries our stamp', async () => {
    const { app } = await buildRuntime('guard-unaddressed')
    const res = await app.request('/')
    expect(res.status).toBe(200)
    expect(res.headers.get(RUNTIME_FOR_HEADER)).toBe('proj-a')
  })

  test('a workspace runtime accepts its own ws: keys and refuses a sibling project', async () => {
    process.env.WORKSPACE_RUNTIME = 'true'
    process.env.WORKSPACE_ID = 'ws-1'
    process.env.WORKSPACE_ANCHOR_PROJECT_ID = 'proj-a'
    const { app } = await buildRuntime('guard-workspace')

    const own = await app.request('/', { headers: { [RUNTIME_FOR_HEADER]: 'ws:proj:proj-a' } })
    expect(own.status).toBe(200)
    expect(own.headers.get(RUNTIME_FOR_HEADER)).toBe('ws:proj:proj-a')

    const session = await app.request('/', { headers: { [RUNTIME_FOR_HEADER]: 'ws:ws-1' } })
    expect(session.status).toBe(200)

    const foreign = await app.request('/', { headers: { [RUNTIME_FOR_HEADER]: 'ws:proj:proj-b' } })
    expect(foreign.status).toBe(421)
  })
})
