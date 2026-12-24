// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The cloud API's Bun body cap must never be the tightest limit in the path.
 *
 * Before SHO-661 `server.ts`'s `export default` set no `maxRequestBodySize`, so
 * Bun's 128 MB default answered 413 before the import route (which allows
 * 500 MB on Pro+) ran at all. These assertions read the sources the runtime
 * actually boots from, so a new cap added anywhere else fails here first.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { API_MAX_REQUEST_BODY_BYTES } from '../request-body-limit'

const apiRoot = join(import.meta.dir, '..', '..')
const serverSource = readFileSync(join(apiRoot, 'server.ts'), 'utf8')
const localServerSource = readFileSync(join(apiRoot, 'local-server.ts'), 'utf8')
const entrySource = readFileSync(join(apiRoot, 'entry.ts'), 'utf8')
const routeSource = readFileSync(join(apiRoot, 'routes', 'project-export-import.ts'), 'utf8')

/** `const NAME = 500 * 1024 * 1024` → 524288000. */
function declaredBytes(source: string, name: string): number {
  const match = new RegExp(`${name}\\s*=\\s*([0-9\\s*+()-]+)\\b`).exec(source)
  if (!match) throw new Error(`could not find ${name}`)
  const expression = match[1].replace(/\s+/g, '')
  if (!/^[0-9*+()-]+$/.test(expression)) throw new Error(`unexpected expression for ${name}`)
  return Function(`return (${expression})`)() as number
}

describe('API request-body cap (SHO-661)', () => {
  it('is set on the Bun server that cloud boots', () => {
    expect(serverSource).toContain('maxRequestBodySize: API_MAX_REQUEST_BODY_BYTES,')
  })

  it('leaves the local server unbounded (SHO-627)', () => {
    expect(localServerSource).toContain('maxRequestBodySize: Number.MAX_SAFE_INTEGER')
  })

  it('is booted by cloud: the API entry serves server.ts’s default export', () => {
    // `apps/api/Dockerfile` runs `src/entry.ts`; without this hop the cap above
    // would sit in a module nothing serves on cloud.
    expect(entrySource).toContain(": await import('./server')")
    expect(entrySource).toContain('export default server.default')
  })

  it('sits above the Pro+ import cap and the Hono body limit', () => {
    const proCap = declaredBytes(routeSource, 'MAX_TOTAL_SIZE_PRO')
    expect(proCap).toBe(500 * 1024 * 1024)

    const bodyLimits = [...serverSource.matchAll(/bodyLimit\(\{\s*maxSize:\s*([0-9\s*+()-]+)\s*\}\)/g)].map(
      (m) => Function(`return (${m[1].replace(/\s+/g, '')})`)(),
    )
    expect(bodyLimits.length).toBeGreaterThan(0)
    expect(Math.max(...bodyLimits)).toBe(500 * 1024 * 1024)

    expect(API_MAX_REQUEST_BODY_BYTES).toBeGreaterThanOrEqual(proCap)
    expect(API_MAX_REQUEST_BODY_BYTES).toBeGreaterThanOrEqual(Math.max(...bodyLimits))
  })
})
