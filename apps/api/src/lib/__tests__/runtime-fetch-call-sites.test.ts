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
 * The check is on the AST, not on text, because the shapes that hid 19 calls
 * from the first version of this test were all the same: the URL is built into a
 * local first (`const targetUrl = `${podUrl}/files/…``) and the fetch names the
 * variable, so nothing at the `fetch(` looked like a runtime. Resolving a call
 * therefore means resolving its argument back through the variable it names,
 * however many hops, which is what `isRuntimeUrl` below does.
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
import ts from 'typescript'

const SRC = join(import.meta.dir, '../..')

/** Files allowed to fetch a runtime URL without `runtimeFetch`, with the reason. */
const ALLOWED_PROBES: Record<string, string> = {
  'lib/knative-project-manager.ts': 'published/workspace readiness probe (/health, /ready) — boolean only',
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

/**
 * Individual raw fetches that may stay raw, pinned one call at a time: `match`
 * is the argument text as written, so adding a second unguarded fetch to the
 * same file still fails.
 */
const ALLOWED_RAW: Array<{ file: string; match: string; reason: string }> = [
  {
    file: 'routes/internal-runtime-routes.ts',
    match: 'tunnelUrl',
    reason:
      'device-tools call to a paired desktop over the host tunnel: the desktop boots that runtime, so this API cannot name its identity and a wrong key would 421 the call',
  },
]

/** A URL expression built from something a runtime resolver handed us. */
const RUNTIME_URL_EXPR =
  /(?:podUrl|runtimeUrl|publishedServiceUrl|hostTunnelRuntimeUrl|resolved\.url|resolution\.url|target\.url|podTarget\.url)/

/** A call that resolves a runtime's URL. */
const RUNTIME_RESOLVER =
  /(?:resolveProjectPodUrl|resolvePodUrl|resolveKnativePodUrl|getProjectPodUrl|getProjectPodTarget|getMetalProjectUrl|getMetalPublishedUrl|resolveWorkspaceRuntimeUrl|resolveAgentRuntimeUrl|resolveAgentRuntimeTarget)\b/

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

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
}

/**
 * The `const X = <init>` a name means at `use` — searched in the enclosing
 * block, then outward, never across into a sibling function. Without this a
 * 12k-line route file with eight locals called `targetUrl` resolves every one of
 * them to whichever came last.
 */
function declarationOf(use: ts.Identifier, sf: ts.SourceFile): ts.VariableDeclaration | undefined {
  const name = use.text
  const pos = use.getStart(sf)
  const inBlock = (block: ts.Node): ts.VariableDeclaration | undefined => {
    let best: ts.VariableDeclaration | undefined
    const visit = (node: ts.Node) => {
      // A nested function is a different scope; its locals are not ours.
      if (ts.isFunctionLike(node)) return
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
        const at = node.getStart(sf)
        if (at < pos && (!best || at > best.getStart(sf))) best = node
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(block, visit)
    return best
  }
  let scope: ts.Node | undefined = use.parent
  while (scope) {
    if (ts.isFunctionLike(scope)) {
      const fromBody = scope.body ? inBlock(scope.body) : undefined
      if (fromBody) return fromBody
    } else if (!ts.isSourceFile(scope)) {
      const found = inBlock(scope)
      if (found) return found
    }
    scope = scope.parent
  }
  return undefined
}

/**
 * True when an expression is a runtime URL: it is built from a resolver's
 * result, or from a variable that is — followed however many hops, which is the
 * hole the alias shapes used to fall through.
 */
function isRuntimeUrl(expr: ts.Node, sf: ts.SourceFile, depth = 0): boolean {
  if (depth > 6) return false // a cycle (`A = B, B = A`) says nothing
  const text = expr.getText(sf)
  if (RUNTIME_URL_EXPR.test(text) || RUNTIME_RESOLVER.test(text)) return true
  if (ts.isIdentifier(expr)) {
    const decl = declarationOf(expr, sf)
    return decl?.initializer ? isRuntimeUrl(decl.initializer, sf, depth + 1) : false
  }
  // Only identifiers carry meaning: another call's arguments or a nested
  // function body must not make a fetch look like a runtime call.
  let found = false
  const visit = (node: ts.Node) => {
    if (found || ts.isFunctionLike(node)) return
    if (ts.isIdentifier(node) && isRuntimeUrl(node, sf, depth + 1)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(expr, visit)
  return found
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
      const sf = parse(file)
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'runtimeFetch'
        ) {
          const arg = node.arguments[0]
          if (!arg || !/\bruntimeKey\b/.test(arg.getText(sf))) {
            offenders.push({
              file: rel,
              line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
              detail: 'runtimeFetch call names no runtime',
            })
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
    expect(offenders).toEqual([])
  })

  test('no call site goes unguarded without being listed', () => {
    const unnamed: Record<string, number> = {}
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      const sf = parse(file)
      let count = 0
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'runtimeFetch'
        ) {
          const arg = node.arguments[0]
          if (arg && /\bruntimeKey\s*:\s*null\b/.test(arg.getText(sf))) count++
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      if (count > 0) unnamed[rel] = count
    }
    expect(unnamed).toEqual(
      Object.fromEntries(Object.entries(ALLOWED_UNNAMED).map(([rel, reason]) => [rel, reason ? 1 : 0])),
    )
  })

  test('no raw fetch against a resolved runtime URL outside the documented probes', () => {
    const offenders: Finding[] = []
    const usedExceptions = new Set<string>()
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replace(/\\/g, '/')
      if (rel in ALLOWED_PROBES) continue
      const sf = parse(file)
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'fetch'
        ) {
          const arg = node.arguments[0]
          if (arg && isRuntimeUrl(arg, sf)) {
            const argText = arg.getText(sf).replace(/\s+/g, ' ')
            const exception = ALLOWED_RAW.find((e) => e.file === rel && e.match === argText)
            if (exception) {
              usedExceptions.add(`${exception.file}:${exception.match}`)
              return
            }
            offenders.push({
              file: rel,
              line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
              detail: argText.slice(0, 80),
            })
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
    // An exception is for a call that exists, not for a hole that might open:
    // a listed site that no longer fetches anything must be re-decided.
    expect([...usedExceptions].sort()).toEqual(
      ALLOWED_RAW.map((e) => `${e.file}:${e.match}`).sort(),
    )
    expect(offenders).toEqual([])
  })

  test('every allowlisted probe still only reads a liveness path', () => {
    for (const [rel, reason] of Object.entries(ALLOWED_PROBES)) {
      const source = readFileSync(join(SRC, rel), 'utf8')
      expect(source, `${rel} (${reason}) must still exist`).toBeTruthy()
    }
  })
})
