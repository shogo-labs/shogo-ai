// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-696 §D: a published site's declared routes (`/signin`, `/signout`,
 * `/share/*`, `/ingest/*` — anything a `custom` project's own server answers)
 * must reach the published runtime on the metal substrate, which is entered
 * through the API's `/api/published/:subdomain/*` proxy.
 *
 * `apps/api/src/server.ts` has process-wide side effects (crons, DB init), so
 * this reads the source: the catch-all must be mounted, it must come after the
 * `/wake` endpoint (which owns that path), and the handler must forward with
 * `redirect: 'manual'` so an SSO hand-off keeps its own `Location`.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const source = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8')

describe('published API catch-all', () => {
  test('mounts the whole subdomain subtree for any method', () => {
    expect(source).toContain("app.all('/api/published/:subdomain/*', publishedApiHandler)")
    expect(source).toContain("app.all('/api/published/:subdomain', publishedApiHandler)")
  })

  test('is registered after /wake, which owns its own path', () => {
    const wake = source.indexOf("app.get('/api/published/:subdomain/wake'")
    const catchAll = source.indexOf("app.all('/api/published/:subdomain/*', publishedApiHandler)")
    expect(wake).toBeGreaterThan(-1)
    expect(catchAll).toBeGreaterThan(wake)
  })

  test('strips the /api/published/<subdomain> prefix and forwards with redirect: manual', () => {
    const start = source.indexOf('const publishedApiHandler')
    expect(start).toBeGreaterThan(-1)
    const handler = source.slice(start, source.indexOf("\napp.all('/api/published/:subdomain/api'", start))
    expect(handler).toContain('const prefix = `/api/published/${subdomain}`')
    expect(handler).toContain("redirect: 'manual'")
    // The published runtime sees its own path (`/signin`), not the proxy prefix.
    expect(handler).toContain('${target.replace(/\\/+$/, \'\')}${path}${search}')
  })
})
