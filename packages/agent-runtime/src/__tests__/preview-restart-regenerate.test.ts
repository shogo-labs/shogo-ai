// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-617 — `POST /preview/restart?regenerate=1`.
 *
 * A plain restart reuses whatever `server.tsx` + `src/generated/` are on disk,
 * so a workspace whose generated code is missing or stale (a bundled image, a
 * generate that raced the install) had no HTTP way to regenerate: `sync()` was
 * reachable only through the agent's `server_sync` tool. The flag extends the
 * existing restart routes — no new route, no new agent tool — and a plain
 * restart must behave exactly as before.
 *
 * The routes themselves are one-liners over `restartPreview`; these tests drive
 * that helper, and check each of the three routes delegates to it.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { restartPreview, previewRestartWantsRegenerate } from '../preview-restart'

/** Minimal stand-in for a Hono `Context` as far as the helper reads it. */
function ctx(query: Record<string, string> = {}, body?: unknown) {
  return {
    req: {
      query: (key: string) => query[key],
      json: async () => {
        if (body === undefined) throw new SyntaxError('Unexpected end of JSON input')
        return body
      },
    },
  } as any
}

function fakeManager() {
  const calls = { restart: 0, sync: 0 }
  const pm = {
    restart: async () => {
      calls.restart++
      return { mode: 'already-started', port: 8080, timings: {} }
    },
    sync: async () => {
      calls.sync++
      return { ok: true, phase: 'healthy' as const }
    },
  } as any
  return { pm, calls }
}

describe('previewRestartWantsRegenerate', () => {
  it('reads the query flag', async () => {
    expect(await previewRestartWantsRegenerate(ctx({ regenerate: '1' }))).toBe(true)
    expect(await previewRestartWantsRegenerate(ctx({ regenerate: 'true' }))).toBe(true)
    expect(await previewRestartWantsRegenerate(ctx({ regenerate: '0' }))).toBe(false)
    expect(await previewRestartWantsRegenerate(ctx({}))).toBe(false)
  })

  it('acknowledges a JSON body, and survives no body at all', async () => {
    expect(await previewRestartWantsRegenerate(ctx({}, { regenerate: true }))).toBe(true)
    expect(await previewRestartWantsRegenerate(ctx({}, { regenerate: false }))).toBe(false)
    expect(await previewRestartWantsRegenerate(ctx())).toBe(false)
  })

  it('lets an explicit query 0 override a body that asks for regenerate', async () => {
    expect(await previewRestartWantsRegenerate(ctx({ regenerate: '0' }, { regenerate: true }))).toBe(false)
  })
})

describe('restartPreview', () => {
  it('plain restart does not regenerate', async () => {
    const { pm, calls } = fakeManager()
    const result = await restartPreview(pm, ctx())
    expect(calls).toEqual({ restart: 1, sync: 0 })
    expect(result).toEqual({ mode: 'already-started', port: 8080, timings: {} })
  })

  it('?regenerate=1 runs sync() after the restart and merges its result', async () => {
    const { pm, calls } = fakeManager()
    const result = await restartPreview(pm, ctx({ regenerate: '1' }))
    expect(calls).toEqual({ restart: 1, sync: 1 })
    expect(result).toMatchObject({ mode: 'already-started', ok: true, phase: 'healthy' })
  })

  it('a JSON body { regenerate: true } regenerates too', async () => {
    const { pm, calls } = fakeManager()
    await restartPreview(pm, ctx({}, { regenerate: true }))
    expect(calls).toEqual({ restart: 1, sync: 1 })
  })
})

describe('the restart routes', () => {
  const source = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf-8')

  function handlerBody(path: string): string {
    const start = source.indexOf(`app.post('${path}'`)
    if (start < 0) throw new Error(`route not found: app.post('${path}')`)
    const next = source.indexOf('\napp.', start + 1)
    return source.slice(start, next < 0 ? undefined : next)
  }

  for (const path of ['/preview/restart', '/preview/rebuild', '/p/:projectId/preview/restart']) {
    it(`POST ${path} delegates to restartPreview (so the flag works everywhere)`, () => {
      const body = handlerBody(path)
      expect(body).toContain('restartPreview(pm, c)')
      expect(body).not.toContain('pm.restart()')
    })
  }
})
