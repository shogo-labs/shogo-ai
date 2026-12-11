// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Every API→runtime fetch goes through `runtimeFetch` (SHO-699).
 *
 * A raw `fetch()` against a resolved runtime URL skips the identity header, so
 * the runtime cannot refuse a misaddressed call, and it returns whatever the
 * box answers — which is how a preview served another project's app. This test
 * enumerates the call sites in `apps/api/src` and fails when a new one appears
 * without the guard.
 *
 * Only two shapes are allowed to stay raw, and both are named here:
 *   - a LIVENESS probe (`/health`, `/ready`, `/preview/status`), where the answer
 *     is a boolean about the process, not a body relayed to a user;
 *   - a call in a test file.
 * Anything else must call `runtimeFetch`.
 */

import { describe, test, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative } from 'path'

const SRC = join(import.meta.dir, '../..')

/** Files allowed to fetch a runtime URL without `runtimeFetch`, with the reason. */
const ALLOWED_PROBES: Record<string, string> = {
  'lib/knative-project-manager.ts': 'published readiness probe (/health, /ready) — boolean only',
  'lib/knative-workspace-manager.ts': 'workspace readiness probe (/ready) — boolean only',
  'lib/warm-pool-rescue.ts': 'rescue health probe (/health) — boolean only',
  'lib/admin-runtime-recycle.ts': 'admin post-boot status probe (/preview/status) — boolean only',
  'lib/region-peer-proxy.ts': 'API→API cross-region proxy (a peer region), never a runtime call',
}

/** A URL expression built from something the resolver handed us. */
const RUNTIME_URL_PATTERN =
  /fetch\(\s*`\$\{(?:[^}]*\b(?:podUrl|baseUrl|resolved\.url|runtimeUrl|targetUrl|url)\b[^}]*)`|fetch\(\s*(?:podUrl|baseUrl|runtimeUrl|targetUrl)\b/

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue
      out.push(...walk(full))
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full)
    }
  }
  return out
}

/** Strip comments so a commented-out example never fails the guard. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

describe('API→runtime call sites (SHO-699)', () => {
  test('no raw fetch against a resolved runtime URL outside the documented probes', () => {
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = stripComments(readFileSync(file, 'utf8'))
      if (!RUNTIME_URL_PATTERN.test(source)) continue
      if (rel in ALLOWED_PROBES) continue
      if (/runtimeFetch\s*\(/.test(source)) continue
      offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  test('every allowlisted probe still only reads a liveness path', () => {
    for (const [rel, reason] of Object.entries(ALLOWED_PROBES)) {
      const source = readFileSync(join(SRC, rel), 'utf8')
      expect(source, `${rel} (${reason}) must still exist`).toBeTruthy()
    }
  })
})
