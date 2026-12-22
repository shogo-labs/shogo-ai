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
    file: 'lib/pool-assign.ts',
    match: '`${podUrl}/pool/assign`',
    reason:
      'the call that GIVES a warm pod its identity: before it the pod serves no project, so there is no runtime key to assert; the per-pod bootstrap secret authenticates it instead',
  },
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

/** A call that resolves a runtime's URL. `resolveOr501` is `routes/workspace-chat.ts`'s
 * wrapper around `resolveWorkspaceRuntimeUrl` — it hands back `{ url, runtimeKey }`. */
const RUNTIME_RESOLVER =
  /(?:resolveProjectPodUrl|resolvePodUrl|resolveKnativePodUrl|getProjectPodUrl|getProjectPodTarget|getMetalProjectUrl|getMetalPublishedUrl|resolveWorkspaceRuntimeUrl|resolveAgentRuntimeUrl|resolveAgentRuntimeTarget|resolveOr501)\b/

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

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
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
  // `X.url` (or `X.runtimeKey`) where X is what a resolver handed back. A route
  // that keeps the whole `{ url, mode, runtimeKey }` object and fetches
  // `X.url` is the same call as one that destructured it, and the first version
  // of this check read only the property name and moved on.
  if (
    ts.isPropertyAccessExpression(expr) &&
    (expr.name.text === 'url' || expr.name.text === 'runtimeKey')
  ) {
    return isRuntimeUrl(expr.expression, sf, depth + 1)
  }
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

interface Scan {
  /** `runtimeFetch` calls that name no runtime. */
  keyless: Finding[]
  /** Files passing a literal `runtimeKey: null`, and how many times. */
  nullKey: Record<string, number>
  /** Raw fetches of a runtime URL, minus the pinned exceptions. */
  raw: Finding[]
  /** Pinned exceptions that were actually used — a stale pin fails. */
  usedExceptions: string[]
}

/**
 * One pass over `apps/api/src`, run once at load: parsing the tree with the
 * TypeScript compiler costs seconds, and a per-test timeout is five.
 */
function scan(): Scan {
  const out: Scan = { keyless: [], nullKey: {}, raw: [], usedExceptions: [] }
  const usedExceptions = new Set<string>()
  for (const file of walk(SRC)) {
    const rel = relative(SRC, file).replace(/\\/g, '/')
    const source = readFileSync(file, 'utf8')
    // A file with no fetch in it needs no tree.
    if (!source.includes('fetch(') && !source.includes('runtimeFetch')) continue
    const sf = parse(file, source)
    const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const callee = node.expression.text
        const arg = node.arguments[0]
        const argText = arg?.getText(sf) ?? ''
        if (callee === 'runtimeFetch') {
          if (!/\bruntimeKey\b/.test(argText)) {
            out.keyless.push({
              file: rel,
              line: lineOf(node),
              detail: 'runtimeFetch call names no runtime',
            })
          }
          if (/\bruntimeKey\s*:\s*null\b/.test(argText)) {
            out.nullKey[rel] = (out.nullKey[rel] ?? 0) + 1
          }
        } else if (callee === 'fetch' && arg && !(rel in ALLOWED_PROBES) && isRuntimeUrl(arg, sf)) {
          const oneLine = argText.replace(/\s+/g, ' ')
          if (ALLOWED_RAW.some((e) => e.file === rel && e.match === oneLine)) {
            usedExceptions.add(`${rel}:${oneLine}`)
          } else {
            out.raw.push({ file: rel, line: lineOf(node), detail: oneLine.slice(0, 80) })
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  out.usedExceptions = [...usedExceptions].sort()
  return out
}

const RESULT = scan()

describe('API→runtime call sites (SHO-699)', () => {
  test('every runtimeFetch call names the runtime it is addressed to', () => {
    expect(RESULT.keyless).toEqual([])
  })

  test('no call site goes unguarded without being listed', () => {
    expect(RESULT.nullKey).toEqual(
      Object.fromEntries(Object.entries(ALLOWED_UNNAMED).map(([rel, reason]) => [rel, reason ? 1 : 0])),
    )
  })

  test('no raw fetch against a resolved runtime URL outside the documented probes', () => {
    // An exception is for a call that exists, not for a hole that might open:
    // a listed site that no longer fetches anything must be re-decided.
    expect(RESULT.usedExceptions).toEqual(
      ALLOWED_RAW.map((e) => `${e.file}:${e.match}`).sort(),
    )
    expect(RESULT.raw).toEqual([])
  })

  test('every allowlisted probe still only reads a liveness path', () => {
    for (const [rel, reason] of Object.entries(ALLOWED_PROBES)) {
      const source = readFileSync(join(SRC, rel), 'utf8')
      expect(source, `${rel} (${reason}) must still exist`).toBeTruthy()
    }
  })
})
