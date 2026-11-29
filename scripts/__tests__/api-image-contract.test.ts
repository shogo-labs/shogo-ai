import { describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join, resolve } from 'path'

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

const bunPin = (dockerfile: string) => {
  const src = read(dockerfile)
  return src.match(/bun-v(\d+\.\d+\.\d+)/)?.[1] ?? src.match(/oven\/bun:(\d+\.\d+\.\d+)/)?.[1] ?? null
}

describe('API image contract', () => {
  const dockerfile = read('apps/api/Dockerfile')

  it('ships every workspace package the API depends on (else it crashes at boot with Cannot find module)', () => {
    const pkgs = workspacePackages()
    const api = [...pkgs.values()].find((p) => p.dir === 'apps/api')!
    const missing = closure(pkgs, api.name)
      .filter((p) => p.dir !== 'apps/api' && !dockerfile.includes(`COPY --from=workspace /app/${p.dir} `))
      .map((p) => p.dir)
    expect(missing).toEqual([])
  })

  it('declares every workspace package apps/api imports (the closure above only follows declared deps)', () => {
    const pkgs = workspacePackages()
    const api = [...pkgs.values()].find((p) => p.dir === 'apps/api')!
    const imported = new Set<string>()
    const scan = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'node_modules') scan(full)
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          for (const m of readFileSync(full, 'utf8').matchAll(/from ['"](@shogo(?:-ai)?\/[a-z0-9-]+)/g)) imported.add(m[1])
        }
      }
    }
    scan(join(root, 'apps/api/src'))
    const undeclared = [...imported].filter((name) => pkgs.has(name) && !api.deps.includes(name))
    expect(undeclared).toEqual([])
  })

  it('installs git and fails the build if it is missing', () => {
    expect(dockerfile).toMatch(/apt-get install[^\n]*\n?[^\n]*\bgit\b/)
    expect(dockerfile).toContain('command -v git')
  })

  // `apps/api/src` also reaches into other workspace packages with relative paths
  // (`../../../../packages/shared-app/src/lib/conversion-events`). Those are
  // invisible to the two cases above, which follow package.json deps and `@shogo/*`
  // imports, so a file the image never copies only surfaced when staging's new
  // revision exited at boot with `Cannot find module` (#1144 buddy-look, then
  // SHO-611 conversion-events). This case closes that gap.
  const copiedPaths = [...dockerfile.matchAll(/COPY --from=workspace(?:\s+--chown=\S+)*\s+\/app\/(\S+)/g)].map((m) => m[1])

  const resolveModulePath = (spec: string): string | null => {
    for (const candidate of [spec, `${spec}.ts`, `${spec}.tsx`, `${spec}/index.ts`, `${spec}/index.tsx`]) {
      if (existsSync(join(root, candidate))) return candidate
    }
    return null
  }

  const relativePackageImports = (): Map<string, string[]> => {
    const byFile = new Map<string, string[]>()
    const scan = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'node_modules') scan(full)
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          const hits: string[] = []
          for (const m of readFileSync(full, 'utf8').matchAll(/from ['"](?:\.\.\/)+packages\/([^'"]+)['"]/g)) {
            const resolved = resolveModulePath(`packages/${m[1]}`)
            if (resolved) hits.push(resolved)
          }
          if (hits.length) byFile.set(full.slice(root.length + 1), hits)
        }
      }
    }
    scan(join(root, 'apps/api/src'))
    return byFile
  }

  it('ships every file apps/api imports out of another package by relative path', () => {
    const byFile = relativePackageImports()
    expect(byFile.size).toBeGreaterThan(0)
    const missing: string[] = []
    for (const [importer, targets] of byFile) {
      for (const target of targets) {
        const shipped = copiedPaths.some((cp) => target === cp || target.startsWith(`${cp}/`))
        if (!shipped) missing.push(`${importer} -> ${target}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('rebuilds the API image when one of those files changes', () => {
    const apiTrigger = read('.github/workflows/deploy.yml')
      .split('\n')
      .find((line) => line.includes('API_APP=$(has_match'))
    expect(apiTrigger).toBeDefined()
    const shipped = [...new Set([...relativePackageImports().values()].flat())].filter(
      (p) => !copiedPaths.some((cp) => p !== cp && p.startsWith(`${cp}/`)),
    )
    const unbuilt = shipped.filter((file) => !apiTrigger!.includes(file.replace(/\./g, '\\.')))
    expect(unbuilt).toEqual([])
  })

  it('pins the same Bun as the images it is built from and deploys alongside', () => {
    const pins = Object.fromEntries(
      ['apps/api/Dockerfile', 'docker/workspace-deps/Dockerfile', 'packages/agent-runtime/Dockerfile.base'].map((f) => [
        f,
        bunPin(f),
      ]),
    )
    const api = pins['apps/api/Dockerfile']
    expect(api).not.toBeNull()
    expect(pins).toEqual(Object.fromEntries(Object.keys(pins).map((f) => [f, api])))
  })
})
