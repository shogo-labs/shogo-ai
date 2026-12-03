// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Prune the monorepo `node_modules` down to the agent-runtime closure (SHO-649).
 *
 * Why this exists
 * ---------------
 * The runtime image used to ship the WHOLE monorepo install — four copies of
 * `next`, react-native 0.76 + 0.81, monaco, echarts and everything apps/web,
 * apps/mobile and apps/api need — as a single 4.0 GB layer, then re-linked it
 * with a second 2.0 GB `bun install` layer. Nothing in the runtime image can
 * import any of that: the runtime boots `packages/agent-runtime/src/server.ts`
 * and each user project brings its own `node_modules`.
 *
 * This script runs inside `docker/workspace-deps/Dockerfile` after
 * `build:packages` and writes `/app/runtime-deps`, an overlay that mirrors the
 * `/app` resolution roots the runtime boots with:
 *
 *   - `node_modules/.bun/<spec>/node_modules/<pkg>` — the store entries of the
 *     transitive closure of `@shogo/agent-runtime`'s workspace packages,
 *   - `node_modules/<name>`, `packages/<dir>/node_modules/<name>`,
 *     `node_modules/.bun/node_modules/<name>` and the `.bin` dirs — the links
 *     that resolve them, recreated as relative symlinks so they stay valid
 *     wherever the overlay lands.
 *
 * Copying store entries alone is not enough: every `packages/<dir>/dist` looks
 * in its OWN node_modules first, a store package looks beside itself, and Bun's
 * isolated linker keeps a name → entry fallback map at `.bun/node_modules`. All
 * of them have to be in the overlay or the gateway dies on the first import
 * with `Cannot find package`.
 *
 * The closure is derived from the package.jsons and the actual symlinks on
 * disk — never a hardcoded list — so adding a dependency to the runtime (or to
 * a package it imports) needs no change here. `runtime-image-contract.test.ts`
 * (scripts/__tests__) asserts the runtime Dockerfile ships exactly this
 * closure, that every link in the output resolves, and that the Dockerfile can
 * no longer copy the full tree.
 *
 * Usage:
 *   bun run scripts/prune-runtime-node-modules.ts \
 *     [--root /app] [--out /app/runtime-deps] [--entry @shogo/agent-runtime] \
 *     [--check-only]
 *
 * Output on stdout is a JSON summary; logs go to stderr so the summary stays
 * machine-readable.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'fs'
import { basename, dirname, join, relative, resolve, sep } from 'path'

const log = (msg: string) => console.error(`[prune-runtime] ${msg}`)

export interface WorkspacePkg {
  name: string
  /** Repo-relative dir, e.g. `packages/agent-runtime`. */
  dir: string
  /** Workspace deps declared in dependencies/optionalDependencies/peerDependencies. */
  deps: string[]
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/**
 * Expand the root `workspaces` globs (only the `*` form the repo uses) into the
 * workspace packages that actually exist on disk.
 */
export function workspacePackages(root: string): Map<string, WorkspacePkg> {
  const rootPkg = readJson(join(root, 'package.json'))
  const patterns: string[] = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : []
  const byName = new Map<string, WorkspacePkg>()

  const expand = (pattern: string): string[] => {
    const parts = pattern.split('/')
    let dirs = ['']
    for (const part of parts) {
      if (part === '*') {
        dirs = dirs.flatMap((d) => {
          const abs = join(root, d)
          if (!existsSync(abs)) return []
          return readdirSync(abs, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => (d ? `${d}/${e.name}` : e.name))
        })
      } else {
        dirs = dirs.map((d) => (d ? `${d}/${part}` : part)).filter((d) => existsSync(join(root, d)))
      }
    }
    return dirs
  }

  for (const pattern of patterns) {
    for (const dir of expand(pattern)) {
      const file = join(root, dir, 'package.json')
      if (!existsSync(file)) continue
      const json = readJson(file)
      if (!json.name) continue
      const declared = { ...json.dependencies, ...json.optionalDependencies, ...json.peerDependencies }
      const deps = Object.entries(declared)
        .filter(([, v]) => String(v).startsWith('workspace:'))
        .map(([k]) => k)
      byName.set(json.name, { name: json.name, dir, deps })
    }
  }
  return byName
}

/** Transitive workspace closure of `entry` (the workspace packages it needs). */
export function workspaceClosure(pkgs: Map<string, WorkspacePkg>, entry: string): WorkspacePkg[] {
  const seen = new Map<string, WorkspacePkg>()
  const walk = (name: string) => {
    const pkg = pkgs.get(name)
    if (!pkg || seen.has(name)) return
    seen.set(name, pkg)
    pkg.deps.forEach(walk)
  }
  walk(entry)
  return [...seen.values()]
}

/**
 * Workspace packages the runtime image ships that `@shogo/agent-runtime` does
 * not import: `@shogo-ai/worker` (packages/shogo-worker) is the CLI a paired
 * machine runs against the runtime. The runtime Dockerfile copied it before
 * the prune and still does, so its dependency links must be in the pruned tree
 * as well. Add to this list — not to a second hardcoded list in the Dockerfile
 * or the test — if another such package is ever shipped.
 */
export const RUNTIME_EXTRA_ROOTS = ['@shogo-ai/worker']

/** Every workspace package (and its dependency closure) the runtime image ships. */
export function runtimeWorkspaceClosure(pkgs: Map<string, WorkspacePkg>, entry = '@shogo/agent-runtime'): WorkspacePkg[] {
  const seen = new Map<string, WorkspacePkg>()
  for (const root of [entry, ...RUNTIME_EXTRA_ROOTS]) {
    for (const pkg of workspaceClosure(pkgs, root)) seen.set(pkg.name, pkg)
  }
  return [...seen.values()]
}

export interface PruneResult {
  entry: string
  closure: string[]
  /** Repo-relative paths under node_modules that were copied (store entries). */
  storeEntries: string[]
  /** How many dependency symlinks were recreated in the output tree. */
  storeLinkCount: number
  /** `app-relative link -> target` pairs that make the tree resolvable. */
  links: Array<{ destRel: string; targetRel: string }>
  bytes: number
  /** Declared runtime deps of a shipped workspace package that do not resolve. */
  missingWorkspaceLinks: string[]
}

/**
 * Packages that must never appear in the runtime tree: they belong to apps/web,
 * apps/mobile or the desktop shell, and nothing the runtime boots imports them.
 * (react-native / expo / three DO appear — they are declared peer deps of
 * `@shogo-ai/sdk` and `@shogo/voice`, so they are part of the runtime closure.
 * They are the reason the pruned tree is ~1.6 GB rather than the ~0.5 GB an
 * agent-runtime-only install would take. Dropping them is *not* a simple
 * optional-peer filter: the same peer channel carries the Prisma pg/libsql
 * adapters and better-sqlite3, which packages/db loads lazily at runtime.)
 */
const FORBIDDEN = ['next', 'monaco-editor', 'echarts', 'electron', '@shopify/react-native-skia']

function dirSize(dir: string): number {
  let total = 0
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isSymbolicLink()) continue
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else total += st.size
    }
  }
  walk(dir)
  return total
}

export function pruneRuntimeNodeModules(opts: {
  root: string
  out: string
  entry?: string
  checkOnly?: boolean
}): PruneResult {
  const root = realpathSync(resolve(opts.root))
  const out = resolve(opts.out)
  const entry = opts.entry ?? '@shogo/agent-runtime'
  const pkgs = workspacePackages(root)
  const closure = runtimeWorkspaceClosure(pkgs, entry)
  if (closure.length === 0) throw new Error(`workspace closure of ${entry} is empty`)

  const nmRoot = realpathSync(join(root, 'node_modules'))
  const workspaceDirs = [...pkgs.values()].map((p) => realpathSync(join(root, p.dir)))
  const entryDir = pkgs.get(entry)
  if (!entryDir) throw new Error(`${entry} is not a workspace package`)

  // Walk the on-disk resolution graph. Bun's isolated linker puts every package
  // at node_modules/.bun/<name>@<version>/node_modules/<name> and links it from
  // the dependents' own node_modules dirs, so following the symlinks from each
  // closure member collects exactly the store entries that member can reach.
  //
  // Two shapes need an extra hop:
  //   - scoped packages: <pkg>/node_modules/@scope is a real DIRECTORY of
  //     per-name symlinks (`@composio/core -> …/.bun/@composio+core@0.10.0`),
  //     so the scope dir is walked instead of being a link to follow.
  //   - store entries: a store package resolves its own dependencies from the
  //     store entry's node_modules beside it (`.bun/@composio+core@0.10.0+…/
  //     node_modules/@composio/*`), not from inside the package dir. Missing
  //     that hop dropped @composio/client and the runtime died at boot.
  const storeEntries = new Map<string, string>()
  const visitedDirs = new Set<string>()
  const visitedNm = new Set<string>()
  // Every dependency symlink the pruned tree needs, keyed by its app-relative
  // destination. Destinations mirror the install exactly, so the relative link
  // is valid both in `/app/runtime-deps` (where it is written) and in `/app`
  // (where the image COPYs it).
  //
  // Three families exist and all of them are load-bearing:
  //   - store siblings: `.bun/<spec>/node_modules/<name>` — how a store package
  //     finds its own deps,
  //   - per-package dirs: `packages/<dir>/node_modules/<name>` — what resolution
  //     from `packages/<dir>/dist/…` walks FIRST, before /app/node_modules,
  //   - root dirs: `node_modules/<name>` — root package.json deps and anything
  //     a package resolves only through the hoisted root.
  // Copying store entries alone leaves all three empty, and the runtime dies on
  // the first `import` with `Cannot find package`.
  const links = new Map<string, { destRel: string; targetRel: string }>()
  const addLink = (destRel: string, targetRel: string) => {
    // A link can never point at itself or at something nested inside the place
    // it is written — the store's own package sits in the same dir as its
    // siblings, and `tree-sitter-wasms` even has a self-link on disk.
    if (destRel === targetRel || targetRel.startsWith(`${destRel}/`)) return
    const existing = links.get(destRel)
    if (existing) {
      if (existing.targetRel !== targetRel) {
        throw new Error(`conflicting links for ${destRel}: ${existing.targetRel} vs ${targetRel}`)
      }
      return
    }
    links.set(destRel, { destRel, targetRel })
  }

  const linkTo = (full: string): string | null => {
    let target: string
    try {
      target = realpathSync(full)
    } catch {
      return null // dangling link in the store
    }
    if (target.startsWith(nmRoot + sep)) {
      const rel = relative(nmRoot, target)
      if (!storeEntries.has(rel)) {
        storeEntries.set(rel, target)
        visitPackage(target)
      }
      return rel
    }
    if (workspaceDirs.includes(target)) visitPackage(target)
    return null
  }

  /** App-relative join that tolerates an empty base (the root node_modules). */
  const appRel = (base: string, ...parts: string[]): string => (base ? [base, ...parts].join('/') : parts.join('/'))

  /**
   * App-relative path of the package that OWNS a node_modules dir — the base a
   * recreated link hangs off. Workspace packages keep their repo path
   * (`packages/agent-runtime`), store entries keep their spec path
   * (`node_modules/.bun/<spec>`).
   */
  const destBaseFor = (dir: string): string => {
    if (dir === nmRoot || dir.startsWith(nmRoot + sep)) return `node_modules/${relative(nmRoot, dir)}`
    return relative(root, dir)
  }

  /**
   * @param owner realpath of the package that owns `nm` — a store entry's
   *   node_modules also contains the entry's own package, and linking that to
   *   itself would replace the copied dir with a symlink loop.
   */
  const scanNodeModules = (nm: string, allowed: Set<string> | null, destBase: string, owner: string) => {
    let realNm: string
    try {
      realNm = realpathSync(nm)
    } catch {
      return
    }
    const key = `${realNm}::${destBase}::${allowed ? [...allowed].sort().join(',') : '*'}`
    if (visitedNm.has(key)) return
    visitedNm.add(key)
    const wanted = (name: string) => !allowed || allowed.has(name)
    const take = (name: string, full: string) => {
      if (!wanted(name)) return
      try {
        if (realpathSync(full) === owner) return
      } catch {
        return // dangling link in the store
      }
      const targetRel = linkTo(full)
      // Record the link whether the install holds the dep as a symlink into the
      // store or as a real hoisted dir — the output always gets a symlink to the
      // copied entry, at the same position it had in the install.
      if (targetRel) addLink(appRel(destBase, 'node_modules', name), `node_modules/${targetRel}`)
    }
    for (const name of readdirSync(realNm)) {
      if (name === '.bin') continue // recreated by linkBins once the store is known
      const full = join(realNm, name)
      if (name.startsWith('@') && !lstatSync(full).isSymbolicLink()) {
        for (const child of readdirSync(full)) take(`${name}/${child}`, join(full, child))
        continue
      }
      take(name, full)
    }
  }

  /**
   * Recreate a node_modules/.bin dir as links to the copied bins. The runtime
   * finds its language servers through `<dir>/node_modules/.bin/<name>`
   * (`resolveBin` in packages/shared-runtime/src/lsp-service.ts), and `bun run`
   * script bins resolve the same way, so dropping the shims breaks pyright and
   * typescript-language-server with "Could not find language server binary".
   * Only bins whose package is in the copied tree are linked — nothing new is
   * pulled in here.
   */
  const linkBins = (nmDir: string, destBase: string) => {
    const binDir = join(nmDir, '.bin')
    if (!existsSync(binDir)) return
    const prefixes = new Set(storeEntries.keys())
    const owned = (rel: string) => {
      let cur = rel
      while (cur.includes('/')) {
        if (prefixes.has(cur)) return true
        cur = cur.slice(0, cur.lastIndexOf('/'))
      }
      return prefixes.has(cur)
    }
    for (const name of readdirSync(binDir)) {
      let target: string
      try {
        target = realpathSync(join(binDir, name))
      } catch {
        continue // dangling shim
      }
      if (!target.startsWith(nmRoot + sep)) continue
      const rel = relative(nmRoot, target)
      if (!owned(rel)) continue
      addLink(appRel(destBase, 'node_modules', '.bin', name), `node_modules/${rel}`)
    }
  }

  /**
   * A package's DECLARED runtime dependencies. The workspace install is a full
   * install, so every package's node_modules also carries its devDependencies
   * (tsup, happy-dom, @types/*, …); following those would drag the test/build
   * toolchain into the image. Peers and optional deps are included because Bun
   * materializes them and the package may import them at runtime.
   * Returns null when there is no package.json to read (follow everything).
   */
  const declaredDeps = (pkgDir: string): Set<string> | null => {
    try {
      const json = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
      return new Set([
        ...Object.keys(json.dependencies || {}),
        ...Object.keys(json.optionalDependencies || {}),
        ...Object.keys(json.peerDependencies || {}),
      ])
    } catch {
      return null
    }
  }

  const visitPackage = (dir: string) => {
    let real: string
    try {
      real = realpathSync(dir)
    } catch {
      return
    }
    if (visitedDirs.has(real)) return
    visitedDirs.add(real)

    const allowed = declaredDeps(real)
    const own = join(real, 'node_modules')
    if (existsSync(own)) scanNodeModules(own, allowed, destBaseFor(real), real)

    const parent = dirname(real)
    // Only a STORE entry (.bun/<spec>/node_modules) holds its siblings' links.
    // A hoisted layout's <root>/node_modules must never be scanned from here —
    // that would pull the whole monorepo tree back in.
    //
    // Everything in a store entry's own dir is taken, WITHOUT the declared-deps
    // filter: that dir is Bun's resolution view for the package, so it also
    // holds hoisted phantom deps the package imports but never declares
    // (`@opentelemetry/sdk-node` imports `@opentelemetry/otlp-exporter-base`,
    // which only its exporter siblings depend on). The devDependency filter is
    // for workspace packages, whose node_modules is a full install.
    const storeRoot = join(nmRoot, '.bun') + sep
    if (parent.startsWith(storeRoot)) {
      if (basename(parent) === 'node_modules') {
        scanNodeModules(parent, null, destBaseFor(dirname(parent)), real)
      } else if (basename(dirname(parent)) === 'node_modules') {
        // Scoped entry: the owner of `…/@scope/<name>` is the spec dir above the
        // node_modules, not the node_modules itself.
        scanNodeModules(dirname(parent), null, destBaseFor(dirname(dirname(parent))), real)
      }
    }
  }

  for (const pkg of closure) visitPackage(join(root, pkg.dir))

  /** Resolve `name` the way node does from `fromAbs`: own node_modules, then root. */
  const storeEntryFor = (abs: string): string => {
    const rel = relative(nmRoot, abs)
    if (!storeEntries.has(rel)) {
      storeEntries.set(rel, abs)
      visitPackage(abs)
    }
    return rel
  }
  const resolveDep = (fromAbs: string, name: string): { targetRel: string; fromRoot: boolean } | null => {
    const candidates = [join(fromAbs, 'node_modules', name), join(nmRoot, name)]
    for (const [i, cand] of candidates.entries()) {
      let target: string
      try {
        target = realpathSync(cand)
      } catch {
        continue // not installed here
      }
      if (target === nmRoot || target.startsWith(nmRoot + sep)) {
        return { targetRel: `node_modules/${storeEntryFor(target)}`, fromRoot: i === 1 }
      }
      if (workspaceDirs.includes(target)) {
        return { targetRel: relative(root, target), fromRoot: i === 1 }
      }
    }
    return null
  }

  // Every declared runtime dep of every shipped workspace package must resolve,
  // and its link must exist in the output. Peers are linked when the install
  // materialized them but are not fatal when absent — only `dependencies` and
  // `optionalDependencies` are promises the package makes about itself.
  const missingWorkspaceLinks: string[] = []
  for (const pkg of closure) {
    const pkgAbs = realpathSync(join(root, pkg.dir))
    const declared = readJson(join(pkgAbs, 'package.json'))
    const required = Object.keys({ ...declared.dependencies, ...declared.optionalDependencies })
    const peers = Object.keys(declared.peerDependencies ?? {})
    for (const name of new Set([...required, ...peers])) {
      const hit = resolveDep(pkgAbs, name)
      if (!hit) {
        if (required.includes(name)) missingWorkspaceLinks.push(`${pkg.name} -> ${name}`)
        continue
      }
      addLink(hit.fromRoot ? `node_modules/${name}` : `${pkg.dir}/node_modules/${name}`, hit.targetRel)
    }
  }

  // Root deps too: `/app` is the image's WORKDIR and its bins run from there.
  const rootPkg = readJson(join(root, 'package.json'))
  for (const name of Object.keys({ ...rootPkg.dependencies, ...rootPkg.optionalDependencies })) {
    const hit = resolveDep(root, name)
    if (!hit) {
      missingWorkspaceLinks.push(`<root> -> ${name}`)
      continue
    }
    addLink(`node_modules/${name}`, hit.targetRel)
  }

  // `.bin` dirs, last: they can only be recreated once every store entry the
  // tree ends up shipping is known.
  for (const pkg of closure) linkBins(join(root, pkg.dir, 'node_modules'), pkg.dir)
  linkBins(nmRoot, '')
  for (const rel of storeEntries.keys()) {
    const abs = join(nmRoot, rel)
    let nmDir = dirname(abs)
    if (basename(nmDir).startsWith('@')) nmDir = dirname(nmDir)
    if (basename(nmDir) !== 'node_modules') continue
    linkBins(nmDir, destBaseFor(dirname(nmDir)))
  }

  // Bun's isolated linker also keeps a NAME -> store-entry fallback map at
  // `node_modules/.bun/node_modules`. Resolution from inside a store package
  // walks up into it, which is how a package can import a dep it never
  // declared (`@opentelemetry/sdk-node` → `@opentelemetry/otlp-exporter-base`,
  // only its exporter siblings depend on it). Recreate it for every name whose
  // target we already copied — the entry is reachable through the siblings, so
  // this only adds the name, never a package.
  const fallbackDir = join(nmRoot, '.bun', 'node_modules')
  if (existsSync(fallbackDir)) {
    for (const name of readdirSync(fallbackDir)) {
      const full = join(fallbackDir, name)
      const names = name.startsWith('@') && !lstatSync(full).isSymbolicLink()
        ? readdirSync(full).map((child) => `${name}/${child}`)
        : [name]
      for (const n of names) {
        let target: string
        try {
          target = realpathSync(join(fallbackDir, n))
        } catch {
          continue
        }
        if (!target.startsWith(nmRoot + sep)) continue
        const rel = relative(nmRoot, target)
        if (!storeEntries.has(rel)) continue
        addLink(`node_modules/.bun/node_modules/${n}`, `node_modules/${rel}`)
      }
    }
  }

  // Forbidden = packages that belong to the web/mobile apps and must never be in
  // the runtime tree. Store keys are `.bun/<spec>/node_modules/<name>`, so match
  // on the spec (`next@15…`) or the package name.
  const specOf = (rel: string) => rel.slice('.bun/'.length).split('/node_modules/')[0]
  const forbidden = FORBIDDEN.filter((name) =>
    [...storeEntries.keys()].some((rel) => specOf(rel) === name || specOf(rel).startsWith(`${name}@`)),
  )
  if (forbidden.length > 0) {
    throw new Error(`pruned runtime tree contains app-only packages: ${forbidden.join(', ')}`)
  }

  let bytes = 0
  for (const [rel, abs] of storeEntries) {
    bytes += dirSize(abs)
    if (opts.checkOnly) continue
    const dest = join(out, 'node_modules', rel)
    mkdirSync(dirname(dest), { recursive: true })
    rmSync(dest, { recursive: true, force: true })
    cpSync(abs, dest, { recursive: true, dereference: false, verbatimSymlinks: true })
  }

  // Write every link as a relative symlink. Both ends sit under `out`, so the
  // path stays correct when the tree is COPYd to /app.
  if (!opts.checkOnly) {
    for (const link of links.values()) {
      const dest = join(out, link.destRel)
      mkdirSync(dirname(dest), { recursive: true })
      rmSync(dest, { recursive: true, force: true })
      symlinkSync(relative(dirname(dest), join(out, link.targetRel)), dest)
    }
  }

  return {
    entry,
    closure: closure.map((p) => p.dir),
    storeEntries: [...storeEntries.keys()].sort(),
    storeLinkCount: links.size,
    links: [...links.values()].sort((a, b) => a.destRel.localeCompare(b.destRel)),
    bytes,
    missingWorkspaceLinks,
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const arg = (name: string, fallback: string) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : fallback
  }
  const checkOnly = args.includes('--check-only')
  const root = arg('--root', process.env.SHOGO_ROOT || process.cwd())
  const out = arg('--out', join(root, 'runtime-deps'))

  const result = pruneRuntimeNodeModules({ root, out, entry: arg('--entry', '@shogo/agent-runtime'), checkOnly })

  log(`closure (${result.closure.length}): ${result.closure.join(', ')}`)
  log(`store entries: ${result.storeEntries.length}  links: ${result.storeLinkCount}  bytes: ${(result.bytes / 1024 / 1024).toFixed(0)} MB`)
  if (result.missingWorkspaceLinks.length > 0) {
    console.error(`[prune-runtime] FATAL: unresolved workspace deps:\n  ${result.missingWorkspaceLinks.join('\n  ')}`)
    process.exit(1)
  }
  console.log(JSON.stringify(result, null, 2))
}
