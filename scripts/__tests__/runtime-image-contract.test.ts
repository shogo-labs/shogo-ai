import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'path'

const root = resolve(import.meta.dir, '../..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

type Pkg = { name: string; dir: string; deps: string[] }

function workspacePackages(): Map<string, Pkg> {
  const byName = new Map<string, Pkg>()
  for (const parent of ['apps', 'packages']) {
    for (const child of readdirSync(join(root, parent))) {
      const file = join(root, parent, child, 'package.json')
      if (!existsSync(file)) continue
      const json = JSON.parse(readFileSync(file, 'utf8'))
      const deps = Object.entries({ ...json.dependencies, ...json.peerDependencies })
        .filter(([, v]) => String(v).startsWith('workspace:'))
        .map(([k]) => k)
      byName.set(json.name, { name: json.name, dir: `${parent}/${child}`, deps })
    }
  }
  return byName
}

function closure(pkgs: Map<string, Pkg>, start: string): Pkg[] {
  const seen = new Map<string, Pkg>()
  const walk = (name: string) => {
    const pkg = pkgs.get(name)
    if (!pkg || seen.has(name)) return
    seen.set(name, pkg)
    pkg.deps.forEach(walk)
  }
  walk(start)
  return [...seen.values()]
}

describe('agent-runtime image contract', () => {
  const dockerfile = read('packages/agent-runtime/Dockerfile')
  const pkgs = workspacePackages()
  const runtime = [...pkgs.values()].find((p) => p.dir === 'packages/agent-runtime')!

  it('ships every workspace package agent-runtime depends on (else the gateway never starts: Cannot find package)', () => {
    const missing = closure(pkgs, runtime.name)
      .filter((p) => !dockerfile.includes(`COPY --from=workspace /app/${p.dir} `))
      .map((p) => p.dir)
    expect(missing).toEqual([])
  })

  it('declares every workspace package agent-runtime/src imports (the closure above only follows declared deps)', () => {
    const imported = new Set<string>()
    const scan = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!['__tests__', 'node_modules', 'tech-stacks'].includes(entry.name)) scan(full)
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          for (const m of readFileSync(full, 'utf8').matchAll(/from ['"](@shogo(?:-ai)?\/[a-z0-9-]+)/g)) imported.add(m[1])
        }
      }
    }
    scan(join(root, 'packages/agent-runtime/src'))
    const undeclared = [...imported].filter((name) => pkgs.has(name) && name !== runtime.name && !runtime.deps.includes(name))
    expect(undeclared).toEqual([])
  })

  it('declares every npm package agent-runtime/src imports (a hoisted phantom dep disappears with the pruned tree)', () => {
    // SHO-649: the runtime shipped with a dead gateway because
    // canvas-file-watcher.ts imported `chokidar`, which only the ROOT
    // package.json devDependencies declared. The full monorepo tree hoisted it
    // to /app/node_modules, so it resolved by accident; the pruned tree copies
    // declared dependencies only, so the import vanished at boot. Scan with
    // Bun's parser rather than a regex: prompts and generated-code template
    // strings are full of import lines that are not imports.
    const json = JSON.parse(read('packages/agent-runtime/package.json'))
    const declared = new Set(Object.keys({ ...json.dependencies, ...json.optionalDependencies, ...json.peerDependencies }))
    // `fs`, `path`, … are imported without the `node:` prefix all over the tree.
    const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`), 'bun'])
    const bare = new Map<string, string>()
    const scan = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!['__tests__', 'node_modules', 'tech-stacks'].includes(entry.name)) scan(full)
          continue
        }
        if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue
        const loader = entry.name.endsWith('.tsx') ? 'tsx' : 'ts'
        let scanned: { imports: { path: string }[] }
        try {
          scanned = new Bun.Transpiler({ loader }).scan(readFileSync(full, 'utf8')) as typeof scanned
        } catch (err: any) {
          throw new Error(`cannot parse ${full.slice(root.length + 1)}: ${err?.message ?? err}`)
        }
        for (const { path } of scanned.imports) {
          if (/^(\.|\/|node:|bun:|#)/.test(path) || builtins.has(path)) continue
          const name = path.startsWith('@') ? path.split('/').slice(0, 2).join('/') : path.split('/')[0]
          if (declared.has(name) || name.startsWith('@shogo/') || name.startsWith('@shogo-ai/')) continue
          bare.set(name, `${name} ← ${full.slice(root.length + 1)}`)
        }
      }
    }
    scan(join(root, 'packages/agent-runtime/src'))
    expect([...bare.keys()].length ? [...bare.values()] : []).toEqual([])
  })
})

/**
 * The heavy tech-stack caches live on the HOST, not in the image (SHO-650).
 *
 * Every VM used to pay ~1.5 GB of rootfs for the expo-app and expo-three bun
 * caches (986 MB + 484 MB), although only mobile and 3D projects read them. They
 * are built into a separate stack-cache image and shipped as a read-only drive
 * instead. The react-app tree stays: every warm-pool pod pre-seeds it.
 *
 * Asserting it here is what stops the prewarms quietly coming back — the base
 * image grows either way, and nothing else in CI notices 1.5 GB.
 */
describe('stack cache is a host artifact, not an image layer', () => {
  const base = read('packages/agent-runtime/Dockerfile.base')
  const stack = read('packages/agent-runtime/Dockerfile.stack-cache')

  it('the base image carries no expo tree in /app/.bun/cache', () => {
    expect(base).not.toContain('tech-stacks/expo-three/starter/package.json')
    expect(base).not.toContain('tech-stacks/expo-app/starter/package.json')
    expect(base).not.toContain('BUN_INSTALL_CACHE_DIR=/opt/stack-cache')
  })

  it('the base image still carries the react runtime-template prewarm', () => {
    expect(base).toContain('templates/runtime-template/package.json')
    expect(base).toContain('/tmp/react-prewarm')
  })

  it('the stack-cache image builds both expo trees FROM the same base, into its own cache dir', () => {
    // Same base on purpose: bun's version and cache format must match the guest.
    expect(stack).toContain('FROM ${BASE_IMAGE}')
    expect(stack).toContain('BUN_INSTALL_CACHE_DIR=/opt/stack-cache/bun')
    for (const tree of ['expo-three', 'expo-app']) {
      expect(stack).toContain(`tech-stacks/${tree}/starter/package.json`)
      // The prewarm source must exist: a renamed starter would ship an empty cache.
      expect(existsSync(join(root, `packages/agent-runtime/tech-stacks/${tree}/starter/package.json`))).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// SHO-649 — the runtime image ships a pruned dependency tree, not the monorepo
// ---------------------------------------------------------------------------
describe('agent-runtime image ships the pruned closure (SHO-649)', () => {
  const dockerfile = read('packages/agent-runtime/Dockerfile')
  const workspaceDeps = read('docker/workspace-deps/Dockerfile')
  const scriptPath = 'scripts/prune-runtime-node-modules.ts'

  it('can never COPY the full monorepo node_modules again', () => {
    // 4.0 GB of next/react-native/monaco/echarts that only apps/web,
    // apps/mobile and apps/api import. Copying it also re-introduces the
    // relink `bun install` layer this card removed.
    expect(dockerfile).not.toMatch(/COPY\s+--from=workspace\s+\/app\/node_modules\b/)
    expect(dockerfile).not.toMatch(/--from=\$\{WORKSPACE_DEPS\}\s+\/app\/node_modules\b/)
  })

  it('copies the pruned tree built by the prune script', () => {
    // The overlay carries node_modules AND the per-package link dirs, so it is
    // copied from the stage root onto /app — not just `node_modules`.
    expect(dockerfile).toContain('COPY --from=workspace /app/runtime-deps/ ./')
    expect(workspaceDeps).toContain(`bun run ${scriptPath}`)
  })

  it('does not re-run bun install in the runtime image (the 2.0 GB relink layer)', () => {
    expect(dockerfile).not.toMatch(/^\s*RUN[\s\S]*?bun install/m)
  })

  it('ships exactly the workspace closure of agent-runtime — no hardcoded second list', () => {
    const { workspacePackages, runtimeWorkspaceClosure } = require(`../../${scriptPath}`) as typeof import('../prune-runtime-node-modules')
    const closure = runtimeWorkspaceClosure(workspacePackages(root))
    expect(closure.length).toBeGreaterThan(5)

    const copied = [...dockerfile.matchAll(/COPY --from=workspace \/app\/(packages\/[a-z0-9-]+) \.\/\1/g)].map((m) => m[1])
    expect(new Set(copied)).toEqual(new Set(closure.map((p) => p.dir)))
  })
})

describe('prune-runtime-node-modules copies only the closure', () => {
  // Hermetic fixture with Bun's isolated-linker layout (the layout the image
  // has): store entries under node_modules/.bun/<pkg>@<version>/node_modules/
  // <pkg>, linked from each dependent's own node_modules dir.
  let tmp: string

  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    writeFileSync(join(tmp, rel), content)
  }
  const link = (rel: string, target: string) => {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true })
    symlinkSync(target, join(tmp, rel))
  }
  const storeEntry = (spec: string) => {
    const at = spec.lastIndexOf('@')
    const name = spec.slice(0, at)
    const dir = `node_modules/.bun/${spec}/node_modules/${name}`
    write(`${dir}/package.json`, JSON.stringify({ name }))
    write(`${dir}/index.js`, 'module.exports = 1\n')
    return `../../../${dir}`
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'prune-runtime-'))
    write('package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }))
    write('packages/a/package.json', JSON.stringify({ name: 'a', dependencies: { b: 'workspace:*', 'left-pad': '^1', '@scope/pkg': '^2', alpha: '^1' } }))
    write('packages/b/package.json', JSON.stringify({ name: 'b', dependencies: { c: 'workspace:*', 'is-number': '^7' }, devDependencies: { tsup: '^8' } }))
    write('packages/c/package.json', JSON.stringify({ name: 'c', dependencies: {} }))
    write('packages/d/package.json', JSON.stringify({ name: 'd', dependencies: { next: '^15' } }))

    link('packages/a/node_modules/b', '../../b')
    link('packages/a/node_modules/left-pad', storeEntry('left-pad@1.0.0'))
    link('packages/b/node_modules/c', '../../c')
    link('packages/b/node_modules/is-number', storeEntry('is-number@7.0.0'))
    link('packages/b/node_modules/tsup', storeEntry('tsup@8.0.0'))
    link('packages/d/node_modules/next', storeEntry('next@15.0.0'))

    // Scoped deps are linked through a real `@scope` directory, not a symlink
    // named `@scope/pkg` — the shape Bun's isolated linker actually produces
    // (and the shape that silently dropped @composio/core from the runtime
    // tree the first time this script ran). Bun's store dir uses a `+`:
    // .bun/@scope+pkg@2.0.0/node_modules/@scope/pkg.
    const scopedTarget = 'node_modules/.bun/@scope+pkg@2.0.0/node_modules/@scope/pkg'
    write(`${scopedTarget}/package.json`, JSON.stringify({ name: '@scope/pkg' }))
    write(`${scopedTarget}/index.js`, 'module.exports = 1\n')
    mkdirSync(join(tmp, 'packages/a/node_modules/@scope'), { recursive: true })
    symlinkSync(`../../../../${scopedTarget}`, join(tmp, 'packages/a/node_modules/@scope/pkg'))

    // A store package resolves ITS deps through symlinks that live beside it in
    // the store entry (`.bun/alpha@1.0.0/node_modules/left-pad -> ../../left-pad@…`),
    // not inside its own dir. Copying only the package dir loses them — that is
    // how the runtime lost `ai` → `@ai-sdk/gateway` and died at boot.
    const alphaDir = 'node_modules/.bun/alpha@1.0.0/node_modules/alpha'
    write(`${alphaDir}/package.json`, JSON.stringify({ name: 'alpha', dependencies: { 'left-pad': '^1' } }))
    write(`${alphaDir}/index.js`, 'module.exports = 2\n')
    link('packages/a/node_modules/alpha', `../../../${alphaDir}`)
    symlinkSync('../../left-pad@1.0.0/node_modules/left-pad', join(tmp, 'node_modules/.bun/alpha@1.0.0/node_modules/left-pad'))
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it('copies the transitive store closure and leaves app-only packages out', () => {
    const { pruneRuntimeNodeModules } = require('../../scripts/prune-runtime-node-modules') as typeof import('../prune-runtime-node-modules')
    const result = pruneRuntimeNodeModules({ root: tmp, out: join(tmp, 'runtime-deps'), entry: 'a' })

    expect(result.closure.sort()).toEqual(['packages/a', 'packages/b', 'packages/c'])
    expect(result.missingWorkspaceLinks).toEqual([])
    expect(result.storeEntries).toContain('.bun/left-pad@1.0.0/node_modules/left-pad')
    expect(result.storeEntries).toContain('.bun/is-number@7.0.0/node_modules/is-number')
    expect(result.storeEntries).toContain('.bun/@scope+pkg@2.0.0/node_modules/@scope/pkg')
    // `d` is not in the closure, so its heavy dependency must not be copied.
    expect(result.storeEntries.some((e) => e.startsWith('.bun/next@'))).toBe(false)
    // A devDependency of a closure package (tsup) must not reach the image.
    expect(result.storeEntries.some((e) => e.startsWith('.bun/tsup@'))).toBe(false)
    expect(existsSync(join(tmp, 'runtime-deps/node_modules/.bun/left-pad@1.0.0/node_modules/left-pad/package.json'))).toBe(true)
    expect(existsSync(join(tmp, 'runtime-deps/node_modules/.bun/next@15.0.0'))).toBe(false)
    // The in-store dependency link is recreated, so alpha can still resolve
    // left-pad from its own store entry at runtime.
    expect(lstatSync(join(tmp, 'runtime-deps/node_modules/.bun/alpha@1.0.0/node_modules/left-pad')).isSymbolicLink()).toBe(true)
  })

  it('fails loudly when a declared workspace dependency never linked', () => {
    rmSync(join(tmp, 'packages/b/node_modules/c'), { force: true })
    const { pruneRuntimeNodeModules } = require('../../scripts/prune-runtime-node-modules') as typeof import('../prune-runtime-node-modules')
    const result = pruneRuntimeNodeModules({ root: tmp, out: join(tmp, 'runtime-deps'), entry: 'a', checkOnly: true })
    expect(result.missingWorkspaceLinks).toEqual(['b -> c'])
  })

  it('recreates every link the runtime resolves through (and none dangle)', () => {
    // The image previously COPYd store entries only: the packages were there and
    // nothing could resolve them, because each `packages/<pkg>/dist` looks in its
    // OWN node_modules first and the store package looks beside itself. Both link
    // dirs have to be in the overlay, or the gateway dies on the first import.
    mkdirSync(join(tmp, 'packages/a/node_modules/.bin'), { recursive: true })
    symlinkSync('../../../../node_modules/.bun/left-pad@1.0.0/node_modules/left-pad/index.js', join(tmp, 'packages/a/node_modules/.bin/left-pad'))

    const { pruneRuntimeNodeModules } = require('../../scripts/prune-runtime-node-modules') as typeof import('../prune-runtime-node-modules')
    pruneRuntimeNodeModules({ root: tmp, out: join(tmp, 'runtime-deps'), entry: 'a' })
    const out = join(tmp, 'runtime-deps')

    const linkOf = (rel: string) => {
      const p = join(out, rel)
      expect(lstatSync(p).isSymbolicLink()).toBe(true)
      return readlinkSync(p)
    }
    // per-package: what `packages/a/dist` resolves `left-pad` through
    expect(linkOf('packages/a/node_modules/left-pad')).toContain('.bun/left-pad@1.0.0')
    expect(linkOf('packages/a/node_modules/@scope/pkg')).toContain('.bun/@scope+pkg@2.0.0')
    expect(linkOf('packages/a/node_modules/alpha')).toContain('.bun/alpha@1.0.0')
    // workspace member stays a path into the copied source, not a store entry
    expect(linkOf('packages/a/node_modules/b')).toBe('../../b')
    // store sibling: how alpha resolves left-pad — the copied entry, not the
    // install's own dir
    const copiedLeftPad = realpathSync(join(out, 'node_modules/.bun/left-pad@1.0.0/node_modules/left-pad'))
    expect(realpathSync(join(out, 'node_modules/.bun/alpha@1.0.0/node_modules/left-pad'))).toBe(copiedLeftPad)
    expect(realpathSync(join(out, 'packages/a/node_modules/left-pad'))).toBe(copiedLeftPad)
    // bins: how the LSP layer finds pyright / typescript-language-server
    expect(realpathSync(join(out, 'packages/a/node_modules/.bin/left-pad'))).toBe(join(copiedLeftPad, 'index.js'))

    // The store's own package must stay a real dir: linking it to itself
    // replaces the copy with a symlink loop and the runtime cannot load it.
    expect(lstatSync(join(out, 'node_modules/.bun/alpha@1.0.0/node_modules/alpha')).isDirectory()).toBe(true)
    expect(readFileSync(join(out, 'node_modules/.bun/alpha@1.0.0/node_modules/alpha/package.json'), 'utf8')).toContain('alpha')

    const walkLinks = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = join(dir, e.name)
        if (lstatSync(p).isSymbolicLink()) return [p]
        return e.isDirectory() ? walkLinks(p) : []
      })
    // Every store link must land on a copied entry. Workspace-member links
    // (`packages/b/node_modules/c -> ../../c`) point at the source dirs the
    // Dockerfile copies separately, so they dangle in this fixture by design.
    const dangling = walkLinks(out).filter((p) => !existsSync(p) && readlinkSync(p).includes('node_modules'))
    expect(dangling).toEqual([])
  })
})
