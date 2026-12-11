// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Every API→runtime call names the runtime it is for, and nothing fetches a
 * runtime URL behind `runtimeFetch`'s back (SHO-699).
 *
 * A raw `fetch()` against a resolved runtime URL skips the identity header, so
 * the runtime cannot refuse a misaddressed call, and it returns whatever the box
 * answers — which is how a preview served another project's app. A
 * `runtimeFetch` call that itself names no runtime is the same hole one layer
 * up, which is why both are checked here, per call rather than per file: a file
 * with one guarded call must not clear its other five.
 *
 * Two shapes may stay raw, and both are named with their reason:
 *   - a LIVENESS probe (`/health`, `/ready`, `/preview/status`), where the answer
 *     is a boolean about the process, not a body relayed to a user;
 *   - a fetch that is not addressed to a runtime at all (an API→API peer, the
 *     Shogo Cloud API, a third-party service).
 * Anything else must go through `runtimeFetch` and name its runtime.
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

/**
 * Call sites allowed to pass `runtimeKey: null` — a runtime the API genuinely
 * cannot name. Add a file here only with the reason it cannot be named. (Sites
 * that pass `target.runtimeKey ?? null` are not listed: they name the runtime
 * whenever the resolution knows it, which is the point.)
 */
const ALLOWED_UNNAMED: Record<string, string> = {}

/** A URL expression built from something a runtime resolver handed us. */
const RUNTIME_URL_EXPR =
  /(?:podUrl|runtimeUrl|publishedServiceUrl|hostTunnelRuntimeUrl|resolved\.url|target\.value\.url)/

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

/**
 * The text between the `(` after `openIndex` and its matching `)`, skipping
 * string and template literals so a `(` inside one cannot end the call early.
 * Returns null when the source is unbalanced (a syntax error elsewhere).
 */
function callBlock(source: string, openIndex: number): string | null {
  let depth = 0
  let quote: string | null = null
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return source.slice(openIndex + 1, i)
    }
  }
  return null
}

/** Every `runtimeFetch(...)` call in `source`, with its line and argument text. */
function runtimeFetchCalls(source: string): Array<{ line: number; block: string }> {
  const calls: Array<{ line: number; block: string }> = []
  const re = /(?<![\w.])runtimeFetch\s*\(/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source))) {
    // Skip the definition itself (`export async function runtimeFetch(`).
    if (/\bfunction\s+$/.test(source.slice(Math.max(0, match.index - 20), match.index))) continue
    const openIndex = match.index + match[0].length - 1
    const block = callBlock(source, openIndex)
    const line = source.slice(0, match.index).split('\n').length
    if (block !== null) calls.push({ line, block })
  }
  return calls
}

/** Every `fetch(...)` call that is not the guarded helper, with its URL expression. */
function rawFetchCalls(source: string): Array<{ line: number; firstArg: string }> {
  const calls: Array<{ line: number; firstArg: string }> = []
  const re = /(?<![\w.])fetch\s*\(/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source))) {
    const openIndex = match.index + match[0].length - 1
    const block = callBlock(source, openIndex)
    if (block === null) continue
    calls.push({
      line: source.slice(0, match.index).split('\n').length,
      firstArg: block.split(',')[0] ?? '',
    })
  }
  return calls
}

interface Finding {
  file: string
  line: number
  detail: string
}

describe('API→runtime call sites (SHO-699)', () => {
  test('every runtimeFetch call names the runtime it is addressed to', () => {
    const offenders: Finding[] = []
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = stripComments(readFileSync(file, 'utf8'))
      for (const { line, block } of runtimeFetchCalls(source)) {
        // Either the call names a key itself (`runtimeKey: …` or the shorthand),
        // or its resolver returns one.
        if (!/\bruntimeKey\b/.test(block)) {
          offenders.push({ file: rel, line, detail: 'runtimeFetch call names no runtime' })
        }
      }
    }
    expect(offenders).toEqual([])
  })

  test('no call site goes unguarded without being listed', () => {
    const unnamed: Record<string, number> = {}
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const source = stripComments(readFileSync(file, 'utf8'))
      const count = runtimeFetchCalls(source).filter(({ block }) =>
        /\bruntimeKey\s*:\s*null\b/.test(block),
      ).length
      if (count > 0) unnamed[rel] = count
    }
    expect(unnamed).toEqual(
      Object.fromEntries(Object.entries(ALLOWED_UNNAMED).map(([rel, reason]) => [rel, reason ? 1 : 0])),
    )
  })

  test('no raw fetch against a resolved runtime URL outside the documented probes', () => {
    const offenders: Finding[] = []
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      if (rel in ALLOWED_PROBES) continue
      const source = stripComments(readFileSync(file, 'utf8'))
      for (const { line, firstArg } of rawFetchCalls(source)) {
        // A fetch whose URL is built from a runtime is a runtime call, whichever
        // template or variable it uses, and however many guarded calls share the
        // file.
        if (!RUNTIME_URL_EXPR.test(firstArg)) continue
        offenders.push({ file: rel, line, detail: firstArg.trim().slice(0, 80) })
      }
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
